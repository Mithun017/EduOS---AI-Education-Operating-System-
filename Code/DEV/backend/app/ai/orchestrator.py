import time
import asyncio
import logging
from typing import AsyncIterator, List, Dict, Optional
import redis.asyncio as aioredis
from fastapi import HTTPException, status

from app.core.config import settings
from app.core.redis_client import get_redis_client
from app.ai.providers.base import AIProvider, AIRequest, AIChunk, AIMessage
from app.ai.providers.nim_provider import NIMProvider
from app.ai.providers.gemini_provider import GeminiProvider
from app.ai.providers.groq_provider import GroqProvider
from app.ai.providers.fallback_provider import FallbackLocalProvider

logger = logging.getLogger(__name__)

class AIOrchestrationError(Exception):
    pass

class RateLimitExceededError(HTTPException):
    def __init__(self, detail: str = "Rate limit exceeded for institution"):
        super().__init__(status_code=status.HTTP_429_TOO_MANY_REQUESTS, detail=detail)

class AIOrchestrator:
    def __init__(self, redis_client: Optional[aioredis.Redis] = None):
        self.redis_client = redis_client if redis_client is not None else get_redis_client()
        self.providers: List[AIProvider] = [
            NIMProvider(),
            GeminiProvider(),
            GroqProvider(),
            FallbackLocalProvider()
        ]
        # Sort by priority order (1 is highest)
        self.providers.sort(key=lambda p: p.priority)
        
        # Circuit breaker state: {provider_name: {"failure_count": int, "cooldown_until": float}}
        self._circuit_breakers: Dict[str, Dict] = {
            p.name: {"failure_count": 0, "cooldown_until": 0.0} for p in self.providers
        }
        self.failure_threshold = 3
        self.cooldown_period_seconds = 60.0
        self.provider_timeout_seconds = 25.0 # Allow vision + reasoning inference to complete reliably

    async def _check_rate_limit(self, institution_id: str):
        if not self.redis_client or not institution_id:
            return
        
        # Redis token bucket rate limiting per institution (fail-open on transient Redis errors)
        current_minute = int(time.time() // 60)
        key = f"rate:{institution_id}:{current_minute}"

        try:
            count = await self.redis_client.incr(key)
            if count == 1:
                await self.redis_client.expire(key, 65) # 65 sec TTL
        except Exception as exc:
            logger.warning(f"Redis rate-limit check bypassed due to connection error: {exc}")
            return

        if count > settings.RATE_LIMIT_REQUESTS_PER_MINUTE:
            logger.warning(f"Rate limit exceeded for institution {institution_id}: {count} reqs/min")
            raise RateLimitExceededError(f"Rate limit exceeded. Maximum {settings.RATE_LIMIT_REQUESTS_PER_MINUTE} requests per minute.")

    def _is_circuit_open(self, provider_name: str) -> bool:
        cb = self._circuit_breakers.get(provider_name)
        if not cb:
            return False
        if cb["failure_count"] >= self.failure_threshold:
            if time.time() < cb["cooldown_until"]:
                return True
            else:
                # Cooldown expired, reset circuit breaker
                cb["failure_count"] = 0
                cb["cooldown_until"] = 0.0
                return False
        return False

    def _record_failure(self, provider_name: str):
        cb = self._circuit_breakers.get(provider_name)
        if cb:
            cb["failure_count"] += 1
            if cb["failure_count"] >= self.failure_threshold:
                cb["cooldown_until"] = time.time() + self.cooldown_period_seconds
                logger.warning(f"Circuit breaker tripped for provider {provider_name}. Cooldown for {self.cooldown_period_seconds}s.")

    def _record_success(self, provider_name: str):
        cb = self._circuit_breakers.get(provider_name)
        if cb:
            cb["failure_count"] = 0
            cb["cooldown_until"] = 0.0

    async def generate_stream(self, request: AIRequest) -> AsyncIterator[AIChunk]:
        if request.institution_id:
            await self._check_rate_limit(request.institution_id)

        requires_vision = bool(
            request.image_base64 or any(m.image_base64 for m in request.messages)
        )
        last_error = None
        for provider in self.providers:
            if requires_vision and not getattr(provider, "supports_vision", True):
                logger.info(f"Skipping non-vision provider {provider.name} for image request.")
                continue

            if self._is_circuit_open(provider.name):
                logger.info(f"Skipping provider {provider.name}: circuit breaker open.")
                continue

            try:
                # Check health before generation
                if not await provider.health_check():
                    logger.info(f"Provider {provider.name} failed health check. Trying next.")
                    continue

                logger.info(f"Attempting generation with provider: {provider.name}")
                gen_started = time.time()
                chunk_generator = provider.generate(request)

                # Get first chunk with timeout to ensure fast responsiveness
                first_chunk = await asyncio.wait_for(
                    chunk_generator.__anext__(),
                    timeout=self.provider_timeout_seconds
                )

                # First token arrived successfully! Yield first chunk
                self._record_success(provider.name)
                emitted_chars = len(first_chunk.text or "")
                saw_final_usage = bool(first_chunk.is_final and (first_chunk.prompt_tokens or first_chunk.completion_tokens))
                yield first_chunk

                # Yield remaining chunks from this provider
                async for chunk in chunk_generator:
                    emitted_chars += len(chunk.text or "")
                    if chunk.is_final:
                        saw_final_usage = bool(chunk.prompt_tokens or chunk.completion_tokens)
                        if not saw_final_usage:
                            prompt_chars = len(request.system_prompt or "") + sum(len(m.content or "") for m in request.messages)
                            chunk.prompt_tokens = max(1, prompt_chars // 4) + (256 if requires_vision else 0)
                            chunk.completion_tokens = max(1, emitted_chars // 4)
                        if not chunk.latency_ms:
                            chunk.latency_ms = int((time.time() - gen_started) * 1000)
                    yield chunk

                # Successful stream completed! Return.
                return

            except (asyncio.TimeoutError, Exception) as e:
                logger.warning(f"Provider {provider.name} failed during generation: {e}")
                self._record_failure(provider.name)
                last_error = e
                # Fall through to next provider in priority chain silently!
                continue

        # If all providers in chain failed:
        error_msg = f"All AI providers in fallback chain failed. Last error: {last_error}"
        logger.error(error_msg)
        raise AIOrchestrationError(error_msg)

    async def classify_intent(self, prompt: str, categories: List[str]) -> str:
        """Fast intent classification route using keyword rules and LLM fallback."""
        prompt_lower = prompt.lower()
        for cat in categories:
            clean_cat = cat.lower().replace("_", " ")
            if clean_cat in prompt_lower:
                return cat
            for word in clean_cat.split():
                if len(word) > 3 and word in prompt_lower:
                    return cat

        try:
            system_prompt = (
                f"You are a strict classifier. Categorize the user request into exactly one of these choices: "
                f"{', '.join(categories)}. Respond ONLY with the selected category name and nothing else."
            )
            req = AIRequest(
                messages=[AIMessage(role="user", content=prompt)],
                system_prompt=system_prompt,
                temperature=0.0,
                max_tokens=30,
                disable_thinking=True
            )
            result_text = ""
            async for chunk in self.generate_stream(req):
                result_text += chunk.text
            chosen = result_text.strip().lower()
            for cat in categories:
                if cat.lower() in chosen:
                    return cat
        except Exception as e:
            logger.debug(f"Intent classification notice: {e}")

        return categories[0]

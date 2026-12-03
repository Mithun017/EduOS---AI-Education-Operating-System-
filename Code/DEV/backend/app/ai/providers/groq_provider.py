import time
import logging
from typing import AsyncIterator
from groq import AsyncGroq
from app.core.config import settings
from app.ai.providers.base import AIRequest, AIChunk

logger = logging.getLogger(__name__)

class GroqProvider:
    name: str = "groq"
    priority: int = 3
    supports_vision: bool = True

    def __init__(self):
        self.api_key = settings.GROQ_API_KEY
        self._client = None
        if self.api_key and self.api_key != "your_groq_api_key_here":
            self._client = AsyncGroq(api_key=self.api_key)

    async def health_check(self) -> bool:
        return self._client is not None

    async def generate(self, request: AIRequest) -> AsyncIterator[AIChunk]:
        if not self._client:
            raise RuntimeError("Groq provider not configured with valid API key")

        start_time = time.time()
        has_image = bool(request.image_base64 or any(m.image_base64 for m in request.messages))
        formatted_messages = []
        if request.system_prompt:
            formatted_messages.append({"role": "system", "content": request.system_prompt})
        for msg in request.messages:
            img_b64 = msg.image_base64 or (request.image_base64 if msg.role == "user" else None)
            if img_b64:
                clean_b64 = img_b64.split(",")[-1].strip() if "," in img_b64 else img_b64.strip()
                formatted_messages.append({
                    "role": msg.role,
                    "content": [
                        {"type": "text", "text": msg.content or "Transcribe handwriting and content in this image."},
                        {
                            "type": "image_url",
                            "image_url": {"url": f"data:image/png;base64,{clean_b64}"}
                        }
                    ]
                })
            else:
                formatted_messages.append({"role": msg.role, "content": msg.content})

        if has_image:
            models_to_try = [
                "meta-llama/llama-4-scout-17b-16e-instruct",
                "meta-llama/llama-4-maverick-17b-128e-instruct",
            ]
        else:
            models_to_try = ["llama-3.3-70b-versatile", "llama-3.1-8b-instant", "openai/gpt-oss-20b"]
        response_stream = None
        last_err = None

        for model_name in models_to_try:
            try:
                response_stream = await self._client.chat.completions.create(
                    model=model_name,
                    messages=formatted_messages,
                    temperature=request.temperature,
                    max_tokens=request.max_tokens,
                    stream=True,
                    stream_options={"include_usage": True},
                )
                break
            except Exception as e:
                try:
                    response_stream = await self._client.chat.completions.create(
                        model=model_name,
                        messages=formatted_messages,
                        temperature=request.temperature,
                        max_tokens=request.max_tokens,
                        stream=True,
                    )
                    break
                except Exception as inner_e:
                    last_err = inner_e
                    continue

        if not response_stream:
            raise RuntimeError(f"Groq API model streaming failed: {last_err}")

        prompt_tokens = 0
        completion_tokens = 0
        output_chars = 0
        async for chunk in response_stream:
            usage = getattr(chunk, "usage", None)
            if usage:
                prompt_tokens = getattr(usage, "prompt_tokens", 0) or prompt_tokens
                completion_tokens = getattr(usage, "completion_tokens", 0) or completion_tokens
            if chunk.choices and len(chunk.choices) > 0:
                delta = chunk.choices[0].delta.content or ""
                if delta:
                    output_chars += len(delta)
                    yield AIChunk(text=delta, provider_name=self.name)

        if prompt_tokens == 0:
            prompt_chars = len(request.system_prompt or "") + sum(len(m.content or "") for m in request.messages)
            prompt_tokens = max(1, prompt_chars // 4) + (256 if has_image else 0)
        if completion_tokens == 0:
            completion_tokens = max(1, output_chars // 4)

        latency = int((time.time() - start_time) * 1000)
        yield AIChunk(
            text="",
            is_final=True,
            provider_name=self.name,
            prompt_tokens=prompt_tokens,
            completion_tokens=completion_tokens,
            latency_ms=latency,
        )

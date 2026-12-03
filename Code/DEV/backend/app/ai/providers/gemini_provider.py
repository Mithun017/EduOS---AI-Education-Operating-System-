import json
import time
import logging
from typing import AsyncIterator, List, Dict, Any
import httpx
from app.core.config import settings
from app.ai.providers.base import AIRequest, AIChunk

logger = logging.getLogger(__name__)

GEMINI_API_BASE = "https://generativelanguage.googleapis.com/v1beta"


class GeminiProvider:
    """Google Gemini provider using async REST SSE streaming (no deprecated SDK warnings)."""

    name: str = "google_gemini"
    priority: int = 2
    supports_vision: bool = True

    def __init__(self):
        self.api_key = settings.GOOGLE_GEMINI_API_KEY
        self._configured = bool(
            self.api_key and self.api_key != "your_google_gemini_api_key_here"
        )

    async def health_check(self) -> bool:
        return self._configured

    async def generate(self, request: AIRequest) -> AsyncIterator[AIChunk]:
        if not self._configured:
            raise RuntimeError("Google Gemini provider not configured with valid API key")

        start_time = time.time()
        contents: List[Dict[str, Any]] = []
        for msg in request.messages:
            parts: List[Dict[str, Any]] = [{"text": msg.content}] if msg.content else []
            img_b64 = msg.image_base64 or (request.image_base64 if msg.role == "user" else None)
            if img_b64:
                clean_b64 = img_b64.split(",")[-1].strip() if "," in img_b64 else img_b64.strip()
                if clean_b64:
                    parts.append({
                        "inlineData": {
                            "mimeType": "image/png",
                            "data": clean_b64,
                        }
                    })
            contents.append({"role": "user" if msg.role == "user" else "model", "parts": parts})

        payload: Dict[str, Any] = {
            "contents": contents,
            "generationConfig": {
                "temperature": request.temperature,
                "maxOutputTokens": request.max_tokens,
            },
        }
        if request.system_prompt:
            payload["systemInstruction"] = {"parts": [{"text": request.system_prompt}]}

        models_to_try = ["gemini-2.5-flash", "gemini-1.5-flash-latest", "gemini-1.5-flash", "gemini-1.5-pro"]
        last_err = None
        emitted_content = False

        async with httpx.AsyncClient(timeout=25.0) as client:
            for model_name in models_to_try:
                url = f"{GEMINI_API_BASE}/models/{model_name}:streamGenerateContent?alt=sse&key={self.api_key}"
                try:
                    async with client.stream("POST", url, json=payload) as response:
                        if response.status_code != 200:
                            err_body = (await response.aread()).decode("utf-8", errors="ignore")
                            last_err = f"{response.status_code} {err_body[:300]}"
                            continue

                        prompt_tokens = 0
                        completion_tokens = 0
                        output_chars = 0
                        async for line in response.aiter_lines():
                            if not line or not line.startswith("data:"):
                                continue
                            raw_json = line[5:].strip()
                            if not raw_json or raw_json == "[DONE]":
                                continue
                            try:
                                event_data = json.loads(raw_json)
                            except json.JSONDecodeError:
                                continue
                            usage_meta = event_data.get("usageMetadata") or {}
                            if usage_meta:
                                prompt_tokens = int(usage_meta.get("promptTokenCount") or prompt_tokens or 0)
                                completion_tokens = int(usage_meta.get("candidatesTokenCount") or completion_tokens or 0)
                            for candidate in event_data.get("candidates", []):
                                content_obj = candidate.get("content", {})
                                for part in content_obj.get("parts", []):
                                    text_chunk = part.get("text", "")
                                    if text_chunk:
                                        emitted_content = True
                                        output_chars += len(text_chunk)
                                        yield AIChunk(text=text_chunk, provider_name=self.name)

                        if emitted_content:
                            if prompt_tokens == 0:
                                prompt_chars = len(request.system_prompt or "") + sum(len(m.content or "") for m in request.messages)
                                prompt_tokens = max(1, prompt_chars // 4) + (256 if (request.image_base64 or any(m.image_base64 for m in request.messages)) else 0)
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
                            return
                except Exception as e:
                    last_err = e
                    continue

        raise RuntimeError(f"Gemini API model streaming failed: {last_err}")

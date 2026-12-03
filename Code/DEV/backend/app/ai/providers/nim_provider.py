import time
import logging
from typing import AsyncIterator, List, Dict, Any
from openai import AsyncOpenAI
from app.core.config import settings
from app.ai.providers.base import AIRequest, AIChunk

logger = logging.getLogger(__name__)


def _clean_base64_image(img_b64: str) -> str:
    """Strip data URL prefix and whitespace from a base64-encoded image."""
    return img_b64.split(",")[-1].strip() if "," in img_b64 else img_b64.strip()


class NIMProvider:
    """NVIDIA NIM provider supporting both multimodal vision-language and fast text models."""

    name: str = "nvidia_nim"
    priority: int = 1
    supports_vision: bool = True

    VISION_MODELS = [
        "nvidia/nemotron-3.5-super-vl-120b-a12b",
        "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning",
        "mistralai/mistral-large-4-1t-a52b",
    ]
    TEXT_MODELS = [
        "nvidia/nemotron-3.5-bolt-e4b",
        "nvidia/nemotron-3.5-lightning-30b-a3b",
        "nvidia/nemotron-3.5-super-vl-120b-a12b",
    ]

    def __init__(self):
        self.api_key = settings.NVIDIA_NIM_API_KEY
        self.base_url = settings.NVIDIA_NIM_BASE_URL
        self._client = None
        if self.api_key and self.api_key != "your_nvidia_nim_api_key_here":
            self._client = AsyncOpenAI(api_key=self.api_key, base_url=self.base_url)

    async def health_check(self) -> bool:
        return self._client is not None

    async def generate(self, request: AIRequest) -> AsyncIterator[AIChunk]:
        if not self._client:
            raise RuntimeError("NVIDIA NIM provider not configured with valid API key")

        start_time = time.time()
        has_image = bool(request.image_base64 or any(m.image_base64 for m in request.messages))
        formatted_messages: List[Dict[str, Any]] = []

        if request.system_prompt:
            formatted_messages.append({"role": "system", "content": request.system_prompt})

        for msg in request.messages:
            img_b64 = msg.image_base64 or (request.image_base64 if msg.role == "user" else None)
            if img_b64:
                clean_b64 = _clean_base64_image(img_b64)
                if clean_b64:
                    formatted_messages.append({
                        "role": msg.role,
                        "content": [
                            {"type": "text", "text": msg.content or "Analyze and transcribe this image accurately."},
                            {
                                "type": "image_url",
                                "image_url": {"url": f"data:image/png;base64,{clean_b64}"}
                            }
                        ]
                    })
                    continue
            formatted_messages.append({"role": msg.role, "content": msg.content})

        models_to_try = self.VISION_MODELS if has_image else self.TEXT_MODELS
        # Reasoning VL models consume tokens in reasoning_content before emitting content;
        # guarantee enough budget when thinking is enabled.
        effective_max_tokens = request.max_tokens if request.disable_thinking else max(request.max_tokens, 1024)

        response_stream = None
        last_err = None

        for model_name in models_to_try:
            create_kwargs: Dict[str, Any] = {
                "model": model_name,
                "messages": formatted_messages,
                "temperature": request.temperature,
                "max_tokens": effective_max_tokens,
                "stream": True,
                "stream_options": {"include_usage": True},
            }
            if request.disable_thinking and model_name.startswith("nvidia/"):
                create_kwargs["extra_body"] = {"chat_template_kwargs": {"enable_thinking": False}}

            try:
                response_stream = await self._client.chat.completions.create(**create_kwargs)
                break
            except Exception as e:
                create_kwargs.pop("stream_options", None)
                create_kwargs.pop("extra_body", None)
                try:
                    response_stream = await self._client.chat.completions.create(**create_kwargs)
                    break
                except Exception as inner_err:
                    last_err = inner_err
                    continue

        if not response_stream:
            raise RuntimeError(f"NVIDIA NIM API model streaming failed: {last_err}")

        emitted_content = False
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
                    emitted_content = True
                    output_chars += len(delta)
                    yield AIChunk(text=delta, provider_name=self.name)

        if not emitted_content:
            raise RuntimeError("NVIDIA NIM stream completed without emitting text content")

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

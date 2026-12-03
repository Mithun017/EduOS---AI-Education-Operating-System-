import base64
import os
import time
import logging
from pathlib import Path
from typing import Dict, Any, Optional, List
import httpx

from app.core.config import settings
from app.rag.ingestion import configure_cloudinary

logger = logging.getLogger(__name__)

ENV_FILE_PATH = Path(__file__).resolve().parents[3] / ".env"

SECRET_FIELDS = {
    "NVIDIA_NIM_API_KEY",
    "GOOGLE_GEMINI_API_KEY",
    "GROQ_API_KEY",
    "TAVILY_API_KEY",
    "CLOUDINARY_API_KEY",
    "CLOUDINARY_API_SECRET",
}

NON_SECRET_FIELDS = {
    "NVIDIA_NIM_BASE_URL",
    "CLOUDINARY_CLOUD_NAME",
    "RATE_LIMIT_REQUESTS_PER_MINUTE",
}

ALL_MANAGED_FIELDS = SECRET_FIELDS | NON_SECRET_FIELDS


def mask_secret(value: str) -> str:
    """Return a non-reversible masked preview of a secret string."""
    val = (value or "").strip()
    if not val or val.startswith("your_"):
        return ""
    if len(val) <= 8:
        return "••••••••"
    return f"{val[:4]}••••{val[-4:]}"


def is_configured_secret(value: str) -> bool:
    val = (value or "").strip()
    return bool(val and not val.startswith("your_"))


def get_masked_api_config() -> Dict[str, Any]:
    """Return current API configuration with all secrets masked."""
    return {
        "providers": [
            {
                "id": "nvidia_nim",
                "label": "NVIDIA NIM",
                "env_key": "NVIDIA_NIM_API_KEY",
                "is_set": is_configured_secret(settings.NVIDIA_NIM_API_KEY),
                "masked_key": mask_secret(settings.NVIDIA_NIM_API_KEY),
                "base_url": settings.NVIDIA_NIM_BASE_URL,
            },
            {
                "id": "google_gemini",
                "label": "Google Gemini",
                "env_key": "GOOGLE_GEMINI_API_KEY",
                "is_set": is_configured_secret(settings.GOOGLE_GEMINI_API_KEY),
                "masked_key": mask_secret(settings.GOOGLE_GEMINI_API_KEY),
            },
            {
                "id": "groq",
                "label": "Groq",
                "env_key": "GROQ_API_KEY",
                "is_set": is_configured_secret(settings.GROQ_API_KEY),
                "masked_key": mask_secret(settings.GROQ_API_KEY),
            },
            {
                "id": "tavily",
                "label": "Tavily Web Search",
                "env_key": "TAVILY_API_KEY",
                "is_set": is_configured_secret(settings.TAVILY_API_KEY),
                "masked_key": mask_secret(settings.TAVILY_API_KEY),
            },
        ],
        "cloudinary": {
            "cloud_name": settings.CLOUDINARY_CLOUD_NAME if is_configured_secret(settings.CLOUDINARY_CLOUD_NAME) else "",
            "api_key_set": is_configured_secret(settings.CLOUDINARY_API_KEY),
            "api_key_masked": mask_secret(settings.CLOUDINARY_API_KEY),
            "api_secret_set": is_configured_secret(settings.CLOUDINARY_API_SECRET),
            "api_secret_masked": mask_secret(settings.CLOUDINARY_API_SECRET),
        },
        "rate_limit_requests_per_minute": settings.RATE_LIMIT_REQUESTS_PER_MINUTE,
    }


def _persist_env_updates(updates: Dict[str, str], env_path: Path = ENV_FILE_PATH) -> None:
    """Update or append key=value entries in .env while preserving unrelated lines."""
    lines: List[str] = []
    if env_path.exists():
        lines = env_path.read_text(encoding="utf-8").splitlines()

    remaining = dict(updates)
    new_lines: List[str] = []
    for line in lines:
        stripped = line.strip()
        if stripped and not stripped.startswith("#") and "=" in stripped:
            key = stripped.split("=", 1)[0].strip()
            if key in remaining:
                new_lines.append(f"{key}={remaining.pop(key)}")
                continue
        new_lines.append(line)

    for key, val in remaining.items():
        new_lines.append(f"{key}={val}")

    env_path.parent.mkdir(parents=True, exist_ok=True)
    env_path.write_text("\n".join(new_lines) + "\n", encoding="utf-8")


def apply_api_config_updates(
    updates: Dict[str, Any],
    clear_keys: Optional[List[str]] = None,
    env_path: Optional[Path] = None,
) -> Dict[str, Any]:
    """Apply API updates to live in-memory settings, os.environ, and .env file."""
    target_env_path = env_path or ENV_FILE_PATH
    env_writes: Dict[str, str] = {}

    for key in clear_keys or []:
        if key in ALL_MANAGED_FIELDS:
            default_val = 100 if key == "RATE_LIMIT_REQUESTS_PER_MINUTE" else ""
            setattr(settings, key, default_val)
            os.environ[key] = str(default_val)
            env_writes[key] = str(default_val)

    for key, raw_val in updates.items():
        if key not in ALL_MANAGED_FIELDS or raw_val is None:
            continue
        if key == "RATE_LIMIT_REQUESTS_PER_MINUTE":
            try:
                int_val = max(1, min(10000, int(raw_val)))
            except (TypeError, ValueError):
                continue
            setattr(settings, key, int_val)
            os.environ[key] = str(int_val)
            env_writes[key] = str(int_val)
        else:
            str_val = str(raw_val).strip()
            if not str_val or "••••" in str_val:
                continue
            setattr(settings, key, str_val)
            os.environ[key] = str_val
            env_writes[key] = str_val

    if env_writes:
        try:
            _persist_env_updates(env_writes, env_path=target_env_path)
        except Exception as e:
            logger.warning(f"Could not write .env updates: {e}")
        configure_cloudinary()

    return get_masked_api_config()


async def test_provider_connection(
    provider_id: str,
    override_key: Optional[str] = None,
    override_base_url: Optional[str] = None,
) -> Dict[str, Any]:
    """Verify live API connectivity for a provider without logging or returning secrets."""
    start = time.time()
    try:
        async with httpx.AsyncClient(timeout=10.0) as client:
            if provider_id == "nvidia_nim":
                key = (override_key or settings.NVIDIA_NIM_API_KEY or "").strip()
                base = (override_base_url or settings.NVIDIA_NIM_BASE_URL or "https://integrate.api.nvidia.com/v1").rstrip("/")
                if not is_configured_secret(key):
                    return {"provider": provider_id, "status": "error", "latency_ms": 0, "detail": "API key not set"}
                res = await client.get(f"{base}/models", headers={"Authorization": f"Bearer {key}"})
                lat = int((time.time() - start) * 1000)
                if res.status_code == 200:
                    count = len(res.json().get("data", []))
                    return {"provider": provider_id, "status": "ok", "latency_ms": lat, "detail": f"Connected ({count} models available)"}
                return {"provider": provider_id, "status": "error", "latency_ms": lat, "detail": f"HTTP {res.status_code}"}

            if provider_id == "google_gemini":
                key = (override_key or settings.GOOGLE_GEMINI_API_KEY or "").strip()
                if not is_configured_secret(key):
                    return {"provider": provider_id, "status": "error", "latency_ms": 0, "detail": "API key not set"}
                res = await client.get(f"https://generativelanguage.googleapis.com/v1beta/models?key={key}")
                lat = int((time.time() - start) * 1000)
                if res.status_code == 200:
                    count = len(res.json().get("models", []))
                    return {"provider": provider_id, "status": "ok", "latency_ms": lat, "detail": f"Connected ({count} models available)"}
                return {"provider": provider_id, "status": "error", "latency_ms": lat, "detail": f"HTTP {res.status_code} (Invalid or unsupported key)"}

            if provider_id == "groq":
                key = (override_key or settings.GROQ_API_KEY or "").strip()
                if not is_configured_secret(key):
                    return {"provider": provider_id, "status": "error", "latency_ms": 0, "detail": "API key not set"}
                res = await client.get("https://api.groq.com/openai/v1/models", headers={"Authorization": f"Bearer {key}"})
                lat = int((time.time() - start) * 1000)
                if res.status_code == 200:
                    count = len(res.json().get("data", []))
                    return {"provider": provider_id, "status": "ok", "latency_ms": lat, "detail": f"Connected ({count} models available)"}
                return {"provider": provider_id, "status": "error", "latency_ms": lat, "detail": f"HTTP {res.status_code} (Invalid API key)"}

            if provider_id == "tavily":
                key = (override_key or settings.TAVILY_API_KEY or "").strip()
                if not is_configured_secret(key):
                    return {"provider": provider_id, "status": "error", "latency_ms": 0, "detail": "API key not set"}
                res = await client.post("https://api.tavily.com/search", json={"api_key": key, "query": "EduOS", "max_results": 1})
                lat = int((time.time() - start) * 1000)
                if res.status_code == 200:
                    return {"provider": provider_id, "status": "ok", "latency_ms": lat, "detail": "Tavily search connected"}
                return {"provider": provider_id, "status": "error", "latency_ms": lat, "detail": f"HTTP {res.status_code}"}

            if provider_id == "cloudinary":
                cloud = settings.CLOUDINARY_CLOUD_NAME
                key = settings.CLOUDINARY_API_KEY
                sec = settings.CLOUDINARY_API_SECRET
                if not (is_configured_secret(cloud) and is_configured_secret(key) and is_configured_secret(sec)):
                    return {"provider": provider_id, "status": "error", "latency_ms": 0, "detail": "Cloudinary credentials incomplete"}
                auth_str = base64.b64encode(f"{key}:{sec}".encode()).decode()
                res = await client.get(f"https://api.cloudinary.com/v1_1/{cloud}/ping", headers={"Authorization": f"Basic {auth_str}"})
                lat = int((time.time() - start) * 1000)
                if res.status_code == 200:
                    return {"provider": provider_id, "status": "ok", "latency_ms": lat, "detail": f"Cloudinary '{cloud}' connected"}
                return {"provider": provider_id, "status": "error", "latency_ms": lat, "detail": f"HTTP {res.status_code}"}

            return {"provider": provider_id, "status": "error", "latency_ms": 0, "detail": f"Unknown provider '{provider_id}'"}
    except Exception as e:
        lat = int((time.time() - start) * 1000)
        return {"provider": provider_id, "status": "error", "latency_ms": lat, "detail": str(e)[:150]}

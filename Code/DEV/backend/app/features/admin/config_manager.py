import asyncio
import base64
import os
import time
import logging
import urllib.parse
from pathlib import Path
from typing import Dict, Any, Optional, List
import httpx
import redis.asyncio as aioredis
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.core.key_vault import (
    SUPER_ADMIN_ONLY_WRITE_KEYS,
    inspect_database_telemetry,
    list_vault_records_masked,
    sync_keys_from_db,
    upsert_api_keys_in_db,
)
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
    "REDIS_URL",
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


def mask_redis_url(value: str) -> str:
    """Return a non-reversible masked Redis URL without exposing password."""
    val = (value or "").strip()
    if not val:
        return ""
    try:
        parsed = urllib.parse.urlparse(val)
        host = parsed.hostname or ""
        port = f":{parsed.port}" if parsed.port else ""
        user = f"{parsed.username}:***@" if (parsed.username or parsed.password) else ""
        path = parsed.path or ""
        return f"{parsed.scheme}://{user}{host}{port}{path}"
    except Exception:
        return mask_secret(val)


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
                "label": "Web Search Engine",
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
        "redis": {
            "is_set": is_configured_secret(settings.REDIS_URL),
            "masked_url": mask_redis_url(settings.REDIS_URL),
            "host": urllib.parse.urlparse((settings.REDIS_URL or "").strip()).hostname or "",
            "tls": (settings.REDIS_URL or "").strip().startswith("rediss://"),
            "is_hosted": (
                (urllib.parse.urlparse((settings.REDIS_URL or "").strip()).hostname or "").lower()
                not in {"", "localhost", "127.0.0.1", "::1"}
            ),
        },
        "jwt": {
            "secret_set": is_configured_secret(settings.JWT_SECRET_KEY) and settings.JWT_SECRET_KEY != "replace_with_a_strong_random_secret_minimum_32_chars",
            "secret_masked": mask_secret(settings.JWT_SECRET_KEY),
            "algorithm": settings.JWT_ALGORITHM,
            "access_token_expire_minutes": settings.JWT_ACCESS_TOKEN_EXPIRE_MINUTES,
            "refresh_token_expire_days": settings.JWT_REFRESH_TOKEN_EXPIRE_DAYS,
        },
        "app_settings": {
            "app_env": settings.APP_ENV,
            "app_host": settings.APP_HOST,
            "app_port": settings.APP_PORT,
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


async def get_db_api_config(
    db: AsyncSession,
    user_role: str = "college_admin",
) -> Dict[str, Any]:
    """Sync encrypted keys from DB into settings and return masked payload + vault metadata."""
    await sync_keys_from_db(db)
    vault_keys, policy = await list_vault_records_masked(db)
    cfg = get_masked_api_config()
    cfg["source"] = "database"
    cfg["table_name"] = "api-env"
    cfg["can_reveal_secrets"] = (user_role == "super_admin")
    cfg["can_edit_core_settings"] = (user_role == "super_admin")
    cfg["encryption_policy"] = policy
    cfg["vault_keys"] = vault_keys
    return cfg


async def apply_db_api_config_updates(
    db: AsyncSession,
    updates: Dict[str, Any],
    clear_keys: Optional[List[str]] = None,
    custom_keys: Optional[Dict[str, str]] = None,
    updated_by_email: Optional[str] = None,
    user_role: str = "college_admin",
) -> Dict[str, Any]:
    """Persist config updates encrypted into `"api-env"` (DB-only, no .env writes)."""
    merged_updates = dict(updates or {})
    if custom_keys:
        for ck, cv in custom_keys.items():
            clean_name = (ck or "").strip().upper().replace(" ", "_")
            if clean_name and cv is not None:
                merged_updates[clean_name] = cv

    attempted_protected = (set(merged_updates.keys()) | set(clear_keys or [])) & SUPER_ADMIN_ONLY_WRITE_KEYS
    if attempted_protected and user_role != "super_admin":
        raise PermissionError(
            f"Only Super Admin can modify core JWT/App settings ({', '.join(sorted(attempted_protected))})."
        )

    await upsert_api_keys_in_db(
        db=db,
        updates=merged_updates,
        clear_keys=clear_keys,
        updated_by_email=updated_by_email,
    )
    return await get_db_api_config(db, user_role=user_role)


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
                    return {"provider": provider_id, "status": "ok", "latency_ms": lat, "detail": "Web search connected"}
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
                    usage_metrics: Dict[str, Any] = {}
                    try:
                        usage_res = await client.get(f"https://api.cloudinary.com/v1_1/{cloud}/usage", headers={"Authorization": f"Basic {auth_str}"})
                        if usage_res.status_code == 200:
                            uj = usage_res.json()
                            st_obj = uj.get("storage", {}) or {}
                            cr_obj = uj.get("credits", {}) or {}
                            obj_obj = uj.get("objects", {}) or {}
                            usage_metrics = {
                                "plan": uj.get("plan"),
                                "storage_used_bytes": st_obj.get("usage"),
                                "storage_limit_bytes": st_obj.get("limit"),
                                "credits_used": cr_obj.get("usage"),
                                "credits_limit": cr_obj.get("limit"),
                                "objects_count": obj_obj.get("usage"),
                            }
                    except Exception:
                        pass
                    return {
                        "provider": provider_id,
                        "status": "ok",
                        "latency_ms": lat,
                        "detail": f"Cloudinary '{cloud}' connected",
                        "metrics": usage_metrics,
                    }
                return {"provider": provider_id, "status": "error", "latency_ms": lat, "detail": f"HTTP {res.status_code}"}

            if provider_id == "redis":
                redis_url = (override_key or settings.REDIS_URL or "").strip()
                if not is_configured_secret(redis_url):
                    return {"provider": provider_id, "status": "error", "latency_ms": 0, "detail": "REDIS_URL not set"}
                r_client = None
                try:
                    r_client = aioredis.from_url(
                        redis_url,
                        decode_responses=True,
                        socket_connect_timeout=5,
                        socket_timeout=5,
                    )
                    pong = await r_client.ping()
                    lat = int((time.time() - start) * 1000)
                    info_mem = await r_client.info("memory")
                    db_keys = await r_client.dbsize()
                    used_bytes = int(info_mem.get("used_memory", 0) or 0)
                    max_bytes = int(info_mem.get("maxmemory", 0) or 0)
                    used_human = info_mem.get("used_memory_human") or f"{used_bytes} B"
                    max_human = info_mem.get("maxmemory_human") if max_bytes > 0 else "No limit"
                    host = urllib.parse.urlparse(redis_url).hostname or "redis"
                    is_upstash = "upstash.io" in host.lower()
                    return {
                        "provider": provider_id,
                        "status": "ok" if pong else "error",
                        "latency_ms": lat,
                        "detail": f"{'Upstash Redis' if is_upstash else 'Redis'} online ({host}) • {db_keys} keys • {used_human} / {max_human}",
                        "metrics": {
                            "host": host,
                            "tls": redis_url.startswith("rediss://"),
                            "provider_type": "Upstash Cloud Redis" if is_upstash else "Redis",
                            "keys_count": int(db_keys),
                            "used_memory_bytes": used_bytes,
                            "max_memory_bytes": max_bytes,
                            "used_memory_human": used_human,
                            "max_memory_human": max_human,
                        },
                    }
                except Exception as redis_exc:
                    lat = int((time.time() - start) * 1000)
                    return {"provider": provider_id, "status": "error", "latency_ms": lat, "detail": str(redis_exc)[:150]}
                finally:
                    if r_client is not None:
                        try:
                            await r_client.aclose()
                        except Exception:
                            pass

            return {"provider": provider_id, "status": "error", "latency_ms": 0, "detail": f"Unknown provider '{provider_id}'"}
    except Exception as e:
        lat = int((time.time() - start) * 1000)
        return {"provider": provider_id, "status": "error", "latency_ms": lat, "detail": str(e)[:150]}


async def get_all_providers_live_status(db: Optional[AsyncSession] = None) -> Dict[str, Any]:
    """Check live online connectivity and capacity metrics concurrently for all keys & Supabase DB."""
    provider_ids = ["nvidia_nim", "google_gemini", "groq", "tavily", "cloudinary", "redis"]
    results = await asyncio.gather(
        *(test_provider_connection(pid) for pid in provider_ids),
        return_exceptions=True,
    )
    status_map: Dict[str, Any] = {}
    for pid, res in zip(provider_ids, results):
        if isinstance(res, Exception):
            status_map[pid] = {
                "provider": pid,
                "status": "error",
                "latency_ms": 0,
                "detail": str(res)[:150],
            }
        else:
            status_map[pid] = res

    if db is not None:
        try:
            db_tel = await inspect_database_telemetry(db)
            st_info = db_tel.get("storage", {}) or {}
            status_map["database"] = {
                "provider": "database",
                "status": "ok",
                "latency_ms": db_tel.get("latency_ms", 0),
                "detail": (
                    f"{db_tel.get('provider')} • {st_info.get('used_human', '0 B')} / "
                    f"{st_info.get('quota_mb', '—')} MB ({db_tel.get('tables_count', 0)} tables)"
                ),
                "metrics": db_tel,
            }
        except Exception as db_exc:
            status_map["database"] = {
                "provider": "database",
                "status": "error",
                "latency_ms": 0,
                "detail": str(db_exc)[:150],
            }

    return {"statuses": status_map, "checked_at": time.time()}

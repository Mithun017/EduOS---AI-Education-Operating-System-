"""
Shared async Redis client lifecycle manager (Upstash TLS `rediss://` or local `redis://`).
Fails open safely if Redis is temporarily unreachable so application features remain intact.
"""

from __future__ import annotations

import logging
import time
import urllib.parse
from typing import Any, Dict, Optional

import redis.asyncio as aioredis

from app.core.config import settings

logger = logging.getLogger(__name__)

_redis_client: Optional[aioredis.Redis] = None
_redis_url_bound: str = ""


def _build_async_client(url: str) -> aioredis.Redis:
    return aioredis.from_url(
        url,
        decode_responses=True,
        socket_connect_timeout=5,
        socket_timeout=5,
        health_check_interval=30,
        retry_on_timeout=True,
    )


async def init_redis(force_reload: bool = False) -> Optional[aioredis.Redis]:
    """Initialize and verify the shared async Redis client from `settings.REDIS_URL`."""
    global _redis_client, _redis_url_bound

    target_url = (settings.REDIS_URL or "").strip()
    if not target_url:
        await close_redis()
        return None

    if _redis_client is not None and not force_reload and _redis_url_bound == target_url:
        return _redis_client

    await close_redis()
    client: Optional[aioredis.Redis] = None
    try:
        client = _build_async_client(target_url)
        await client.ping()
        _redis_client = client
        _redis_url_bound = target_url
        host = urllib.parse.urlparse(target_url).hostname or "redis"
        logger.info("Connected to Redis host=%s (TLS=%s)", host, target_url.startswith("rediss://"))
        return _redis_client
    except Exception as exc:
        logger.warning("Redis connection check failed (%s); continuing fail-open without cache.", exc)
        if client is not None:
            try:
                await client.aclose()
            except Exception:
                pass
        _redis_client = None
        _redis_url_bound = ""
        return None


def get_redis_client() -> Optional[aioredis.Redis]:
    """Return the active shared async Redis client if initialized."""
    return _redis_client


async def close_redis() -> None:
    """Close the shared async Redis connection pool cleanly."""
    global _redis_client, _redis_url_bound
    if _redis_client is not None:
        try:
            await _redis_client.aclose()
        except Exception:
            pass
    _redis_client = None
    _redis_url_bound = ""


async def ping_redis() -> Dict[str, Any]:
    """Lightweight async connectivity check for health & admin monitoring endpoints."""
    target_url = (settings.REDIS_URL or "").strip()
    if not target_url:
        return {"configured": False, "connected": False, "latency_ms": 0}

    client = _redis_client
    ephemeral = False
    if client is None or _redis_url_bound != target_url:
        client = _build_async_client(target_url)
        ephemeral = True

    start = time.time()
    try:
        pong = await client.ping()
        return {
            "configured": True,
            "connected": bool(pong),
            "latency_ms": int((time.time() - start) * 1000),
            "tls": target_url.startswith("rediss://"),
        }
    except Exception as exc:
        return {
            "configured": True,
            "connected": False,
            "latency_ms": int((time.time() - start) * 1000),
            "error": str(exc),
        }
    finally:
        if ephemeral:
            try:
                await client.aclose()
            except Exception:
                pass

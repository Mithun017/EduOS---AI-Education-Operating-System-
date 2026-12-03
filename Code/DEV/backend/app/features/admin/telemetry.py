import json
import logging
from typing import Optional, Dict, Any
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.models import TelemetryEvent
from app.db.session import AsyncSessionLocal

logger = logging.getLogger(__name__)


def estimate_tokens(text: Optional[str]) -> int:
    if not text:
        return 0
    return max(1, len(text) // 4)


async def record_telemetry_event(
    institution_id: str,
    category: str,
    action: str,
    *,
    session: Optional[AsyncSession] = None,
    user_id: Optional[str] = None,
    user_name: Optional[str] = None,
    user_role: Optional[str] = None,
    provider_used: Optional[str] = None,
    prompt_tokens: int = 0,
    completion_tokens: int = 0,
    tokens_used: Optional[int] = None,
    latency_ms: Optional[int] = None,
    duration_seconds: int = 0,
    metadata: Optional[Dict[str, Any]] = None,
) -> None:
    """Persist a privacy-safe system telemetry event without failing caller operations."""
    try:
        total_tokens = tokens_used if tokens_used is not None else (int(prompt_tokens) + int(completion_tokens))
        ev = TelemetryEvent(
            institution_id=institution_id or "demo-inst-001",
            user_id=user_id,
            user_name=user_name,
            user_role=user_role,
            category=category,
            action=action,
            provider_used=provider_used,
            prompt_tokens=max(0, int(prompt_tokens)),
            completion_tokens=max(0, int(completion_tokens)),
            tokens_used=max(0, int(total_tokens)),
            latency_ms=int(latency_ms) if latency_ms is not None else None,
            duration_seconds=max(0, int(duration_seconds)),
            metadata_json=json.dumps(metadata) if metadata else None,
        )
        if session is not None:
            session.add(ev)
            await session.commit()
        else:
            async with AsyncSessionLocal() as db:
                db.add(ev)
                await db.commit()
    except Exception as e:
        logger.debug(f"Telemetry recording skipped ({category}/{action}): {e}")

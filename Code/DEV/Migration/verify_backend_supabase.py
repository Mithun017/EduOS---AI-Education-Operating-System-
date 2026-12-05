import asyncio
import sys
from pathlib import Path
from fastapi.testclient import TestClient
from sqlalchemy import text

BACKEND_DIR = Path(__file__).resolve().parents[1] / "backend"
sys.path.insert(0, str(BACKEND_DIR))

from app.core.config import settings  # noqa: E402
from app.db.session import AsyncSessionLocal, engine, init_db  # noqa: E402
from app.main import app  # noqa: E402


async def verify_db() -> None:
    print("Configured dialect:", engine.dialect.name)
    print("Configured host check:", "pooler.supabase.com" in settings.DATABASE_URL)
    assert engine.dialect.name == "postgresql", f"Expected postgresql, got {engine.dialect.name}"

    try:
        await init_db()
        async with AsyncSessionLocal() as db:
            user_cnt = (await db.execute(text("SELECT COUNT(*) FROM users"))).scalar_one()
            sess_cnt = (await db.execute(text("SELECT COUNT(*) FROM canvas_sessions"))).scalar_one()
            obj_cnt = (await db.execute(text("SELECT COUNT(*) FROM canvas_objects"))).scalar_one()
            tel_cnt = (await db.execute(text("SELECT COUNT(*) FROM telemetry_events"))).scalar_one()
            print(
                f"Live Supabase verification -> users={user_cnt}, "
                f"canvas_sessions={sess_cnt}, canvas_objects={obj_cnt}, telemetry_events={tel_cnt}"
            )
    finally:
        await engine.dispose()


def verify_http() -> None:
    with TestClient(app) as client:
        r_health = client.get("/health")
        print("GET /health ->", r_health.status_code, r_health.json())
        assert r_health.status_code == 200

        r_sess = client.get("/api/v1/canvas/session?topic_id=dynamic-ai-scope")
        print("GET /api/v1/canvas/session ->", r_sess.status_code, r_sess.json().get("id"))
        assert r_sess.status_code == 200


if __name__ == "__main__":
    asyncio.run(verify_db())
    verify_http()

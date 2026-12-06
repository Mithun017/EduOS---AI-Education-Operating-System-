import logging
from pathlib import Path
from typing import AsyncGenerator
from sqlalchemy.ext.asyncio import create_async_engine, AsyncSession, async_sessionmaker
from app.core.config import settings
from app.db.models import Base

logger = logging.getLogger(__name__)

# Resolve relative SQLite URLs (sqlite+aiosqlite:///./eduos.db) to backend root so Admin & Main App always share the same DB file
_BACKEND_ROOT = Path(__file__).resolve().parents[2]
_RAW_DB_URL = settings.DATABASE_URL
if _RAW_DB_URL.startswith("sqlite+aiosqlite:///./"):
    _rel_file = _RAW_DB_URL.replace("sqlite+aiosqlite:///./", "", 1)
    _RESOLVED_DB_URL = f"sqlite+aiosqlite:///{(_BACKEND_ROOT / _rel_file).as_posix()}"
else:
    _RESOLVED_DB_URL = _RAW_DB_URL

_engine_kwargs: dict = {
    "echo": False,
    "future": True,
    "pool_pre_ping": True,
}
if not _RESOLVED_DB_URL.startswith("sqlite"):
    # Stay safely under Supabase session-pooler's 15-client ceiling across reloads/tabs.
    _engine_kwargs.update({
        "pool_size": 3,
        "max_overflow": 3,
        "pool_timeout": 20,
        "pool_recycle": 180,
        "pool_use_lifo": True,
    })

engine = create_async_engine(_RESOLVED_DB_URL, **_engine_kwargs)

AsyncSessionLocal = async_sessionmaker(
    bind=engine,
    class_=AsyncSession,
    expire_on_commit=False,
    autoflush=False
)

async def get_db() -> AsyncGenerator[AsyncSession, None]:
    async with AsyncSessionLocal() as session:
        try:
            yield session
        finally:
            await session.close()


async def dispose_db() -> None:
    try:
        await engine.dispose()
    except Exception as exc:
        logger.debug(f"DB engine dispose notice: {exc}")

async def _ensure_user_columns(conn):
    """Idempotently add newer User columns on existing prototype databases."""
    from sqlalchemy import text

    if engine.dialect.name == "sqlite":
        res = await conn.execute(text("PRAGMA table_info(users);"))
        existing_cols = {row[1] for row in res.fetchall()}
        migrations = [
            ("is_active", "ALTER TABLE users ADD COLUMN is_active BOOLEAN NOT NULL DEFAULT 1"),
            ("must_change_password", "ALTER TABLE users ADD COLUMN must_change_password BOOLEAN NOT NULL DEFAULT 0"),
            ("last_login_at", "ALTER TABLE users ADD COLUMN last_login_at DATETIME"),
            ("tag", "ALTER TABLE users ADD COLUMN tag VARCHAR(64)"),
            ("room_number", "ALTER TABLE users ADD COLUMN room_number VARCHAR(120)"),
        ]
        for col_name, ddl in migrations:
            if col_name not in existing_cols:
                await conn.execute(text(ddl))
    elif engine.dialect.name == "postgresql":
        for ddl in [
            "ALTER TABLE users ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT TRUE",
            "ALTER TABLE users ADD COLUMN IF NOT EXISTS must_change_password BOOLEAN NOT NULL DEFAULT FALSE",
            "ALTER TABLE users ADD COLUMN IF NOT EXISTS last_login_at TIMESTAMPTZ",
            "ALTER TABLE users ADD COLUMN IF NOT EXISTS tag VARCHAR(64)",
            "ALTER TABLE users ADD COLUMN IF NOT EXISTS room_number VARCHAR(120)",
        ]:
            await conn.execute(text(ddl))


async def init_db():
    try:
        async with engine.begin() as conn:
            if engine.dialect.name == "postgresql":
                try:
                    from sqlalchemy import text
                    await conn.execute(text("CREATE EXTENSION IF NOT EXISTS vector;"))
                except Exception as e:
                    logger.warning(f"Vector extension notice: {e}")
            await conn.run_sync(Base.metadata.create_all)
            await _ensure_user_columns(conn)
        
        # Seed default institution/users/topics if database is empty
        from app.db.seed import seed_data
        await seed_data()
    except Exception as e:
        logger.error(f"Error during DB initialization: {e}")

import asyncio
import json
import shutil
import sqlite3
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional

from sqlalchemy import text
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine

BACKEND_DIR = Path(__file__).resolve().parents[1] / "backend"
MIGRATION_DIR = Path(__file__).resolve().parent
SQLITE_PATH = BACKEND_DIR / "eduos.db"
BACKUP_PATH = MIGRATION_DIR / "eduos.db.backup"
REPORT_PATH = MIGRATION_DIR / "migration_report.json"

sys.path.insert(0, str(BACKEND_DIR))
from app.core.security import get_password_hash  # noqa: E402
from app.db.models import Base  # noqa: E402

SUPABASE_ASYNC_URL = (
    "postgresql+asyncpg://postgres.fpzfqidqymkhiztoqike:"
    "X8!pW4%23DflKH4mJybZE4uKINK7%40kV2%24yN9rD"
    "@aws-1-ap-southeast-1.pooler.supabase.com:5432/postgres?ssl=require"
)

TABLE_ORDER = [
    "institutions",
    "departments",
    "programs",
    "semesters",
    "subjects",
    "units",
    "topics",
    "resources",
    "users",
    "knowledge_chunks",
    "conversations",
    "messages",
    "student_understanding_state",
    "canvas_sessions",
    "canvas_objects",
    "telemetry_events",
    "live_classrooms",
]

DATETIME_COLS = {"created_at", "updated_at", "last_login_at", "ended_at"}
BOOL_COLS = {"is_active", "must_change_password"}


def parse_dt(val: Any) -> Optional[datetime]:
    if val is None or val == "":
        return None
    if isinstance(val, datetime):
        return val if val.tzinfo else val.replace(tzinfo=timezone.utc)
    dt = datetime.fromisoformat(str(val).replace("Z", "+00:00"))
    return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


def coerce_row(table_name: str, row: Dict[str, Any]) -> Dict[str, Any]:
    out = dict(row)
    for col in DATETIME_COLS:
        if col in out:
            out[col] = parse_dt(out[col])
    for col in BOOL_COLS:
        if col in out and out[col] is not None:
            out[col] = bool(out[col])
    if table_name == "conversations" and out.get("topic_id") == "":
        out["topic_id"] = None
    if table_name == "knowledge_chunks" and isinstance(out.get("embedding"), str):
        raw_emb = out["embedding"].strip()
        if not raw_emb:
            out["embedding"] = None
        else:
            try:
                out["embedding"] = json.loads(raw_emb)
            except Exception:
                out["embedding"] = None
    return out


async def migrate() -> None:
    if not SQLITE_PATH.exists():
        raise FileNotFoundError(f"Local SQLite database not found: {SQLITE_PATH}")

    shutil.copy2(SQLITE_PATH, BACKUP_PATH)
    print(f"Backed up local SQLite DB to {BACKUP_PATH}")

    sqlite_conn = sqlite3.connect(str(SQLITE_PATH))
    sqlite_conn.row_factory = sqlite3.Row
    sqlite_cur = sqlite_conn.cursor()

    pg_engine = create_async_engine(
        SUPABASE_ASYNC_URL,
        echo=False,
        future=True,
        pool_pre_ping=True,
    )

    report: Dict[str, Any] = {
        "source": str(SQLITE_PATH),
        "target_host": "aws-1-ap-southeast-1.pooler.supabase.com",
        "started_at": datetime.now(timezone.utc).isoformat(),
        "tables": {},
        "synthetic_fk_parents_added": [],
    }

    try:
        async with pg_engine.begin() as conn:
            await conn.execute(text("CREATE EXTENSION IF NOT EXISTS vector;"))
            await conn.run_sync(Base.metadata.create_all)
        print("Ensured pgvector extension and created all 17 tables on Supabase.")

        session_factory = async_sessionmaker(bind=pg_engine, class_=AsyncSession, expire_on_commit=False)

        # Read all rows from SQLite first
        source_data: Dict[str, List[Dict[str, Any]]] = {}
        for tbl in TABLE_ORDER:
            raw_rows = sqlite_cur.execute(f'SELECT * FROM "{tbl}"').fetchall()
            source_data[tbl] = [coerce_row(tbl, dict(r)) for r in raw_rows]

        # Ensure PostgreSQL FK parent records exist for fallback IDs stored while SQLite had FKs disabled
        now_utc = datetime.now(timezone.utc)
        existing_inst_ids = {r["id"] for r in source_data["institutions"]}
        for tel in source_data["telemetry_events"]:
            iid = tel.get("institution_id")
            if iid and iid not in existing_inst_ids:
                source_data["institutions"].append({"id": iid, "name": f"Institution ({iid})", "created_at": now_utc})
                existing_inst_ids.add(iid)
                report["synthetic_fk_parents_added"].append({"table": "institutions", "id": iid})

        existing_unit_ids = [r["id"] for r in source_data["units"]]
        default_unit_id = existing_unit_ids[0] if existing_unit_ids else None
        existing_topic_ids = {r["id"] for r in source_data["topics"]}
        for sess in source_data["canvas_sessions"]:
            tid = sess.get("topic_id")
            if tid and tid not in existing_topic_ids and default_unit_id:
                label = "Dynamic AI Whiteboard" if tid == "dynamic-ai-scope" else "Core Curriculum Topic"
                source_data["topics"].append(
                    {
                        "id": tid,
                        "institution_id": sess.get("institution_id") or "demo-inst-001",
                        "unit_id": default_unit_id,
                        "name": label,
                        "description": f"Auto-registered during DB migration for existing session topic '{tid}'.",
                        "created_at": now_utc,
                    }
                )
                existing_topic_ids.add(tid)
                report["synthetic_fk_parents_added"].append({"table": "topics", "id": tid})

        existing_user_ids = {r["id"] for r in source_data["users"]}
        needed_user_ids = {r.get("owner_user_id") for r in source_data["canvas_sessions"]} | {
            r.get("user_id") for r in source_data["conversations"]
        }
        for uid in sorted(x for x in needed_user_ids if x and x not in existing_user_ids):
            source_data["users"].append(
                {
                    "id": uid,
                    "institution_id": "demo-inst-001",
                    "email": f"{uid}@demo.eduos.local",
                    "hashed_password": get_password_hash("password123"),
                    "full_name": "Demo Whiteboard User",
                    "role": "TEACHER",
                    "tag": "migrated-fallback",
                    "room_number": None,
                    "is_active": True,
                    "must_change_password": False,
                    "last_login_at": None,
                    "created_at": now_utc,
                }
            )
            existing_user_ids.add(uid)
            report["synthetic_fk_parents_added"].append({"table": "users", "id": uid})

        async with session_factory() as session:
            for tbl_name in TABLE_ORDER:
                table_obj = Base.metadata.tables[tbl_name]
                rows = source_data[tbl_name]
                sqlite_orig_count = sqlite_cur.execute(f'SELECT COUNT(*) FROM "{tbl_name}"').fetchone()[0]
                if rows:
                    # Insert in batches to stay well within asyncpg parameter limits
                    batch_size = 100
                    for i in range(0, len(rows), batch_size):
                        batch = rows[i : i + batch_size]
                        stmt = pg_insert(table_obj).values(batch).on_conflict_do_nothing(index_elements=["id"])
                        await session.execute(stmt)
                    await session.commit()

                pg_count = (await session.execute(text(f'SELECT COUNT(*) FROM "{tbl_name}"'))).scalar_one()
                report["tables"][tbl_name] = {
                    "sqlite_original_rows": sqlite_orig_count,
                    "migrated_payload_rows": len(rows),
                    "supabase_rows_after": pg_count,
                }
                print(f"{tbl_name:30s} sqlite={sqlite_orig_count:4d} -> supabase={pg_count:4d}")

        report["completed_at"] = datetime.now(timezone.utc).isoformat()
        report["status"] = "success"
        REPORT_PATH.write_text(json.dumps(report, indent=2), encoding="utf-8")
        print(f"\nMigration report saved to {REPORT_PATH}")
    finally:
        sqlite_conn.close()
        await pg_engine.dispose()


if __name__ == "__main__":
    asyncio.run(migrate())

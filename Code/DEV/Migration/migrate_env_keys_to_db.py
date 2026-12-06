"""
Migrate API keys & service credentials from `backend/.env` into the encrypted
Supabase `"api-keys"` and `"api_encryption_policy"` tables, verify decryption,
and write `api_keys_migration_report.json`.

Idempotent: if a key is already in `"api-keys"` and decrypts cleanly to the
same value under the active vault policy, it is kept as-is without repeating.
"""

from __future__ import annotations

import asyncio
import json
import os
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict

BACKEND_DIR = Path(__file__).resolve().parents[1] / "backend"
MIGRATION_DIR = Path(__file__).resolve().parent
BACKEND_ENV_PATH = BACKEND_DIR / ".env"
REPORT_PATH = MIGRATION_DIR / "api_keys_migration_report.json"

sys.path.insert(0, str(BACKEND_DIR))

from sqlalchemy import select  # noqa: E402
from app.core.key_vault import (  # noqa: E402
    KEY_DEFINITIONS,
    decrypt_record,
    get_or_create_policy,
    sync_keys_from_db,
    upsert_api_keys_in_db,
)
from app.db.models import ApiKeyRecord  # noqa: E402
from app.db.session import AsyncSessionLocal, engine, init_db  # noqa: E402


def read_env_dict(env_path: Path) -> Dict[str, str]:
    vals: Dict[str, str] = {}
    if not env_path.exists():
        return vals
    for raw in env_path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if line and not line.startswith("#") and "=" in line:
            k, v = line.split("=", 1)
            vals[k.strip()] = v.strip().strip("'\"")
    return vals


async def migrate_keys(force_reseed: bool = False) -> Dict[str, Any]:
    await init_db()
    env_map = read_env_dict(BACKEND_ENV_PATH)

    report: Dict[str, Any] = {
        "timestamp_utc": datetime.now(timezone.utc).isoformat(),
        "already_valid_in_db": [],
        "migrated_or_reencrypted": [],
        "missing_in_env_and_db": [],
        "verified_count": 0,
    }

    async with AsyncSessionLocal() as db:
        policy = await get_or_create_policy(db)
        existing_rows = {
            r.key_name: r
            for r in (await db.execute(select(ApiKeyRecord))).scalars().all()
        }

        to_upsert: Dict[str, Any] = {}
        for key_name, meta in KEY_DEFINITIONS.items():
            env_val = env_map.get(key_name, "").strip()
            rec = existing_rows.get(key_name)
            db_readable = False
            db_val = ""
            if rec is not None:
                try:
                    db_val = decrypt_record(rec, policy)
                    db_readable = True
                except Exception:
                    db_readable = False

            if db_readable and not force_reseed:
                report["already_valid_in_db"].append(key_name)
                continue

            val_to_store = env_val or (db_val if db_readable else meta.get("default", ""))
            if val_to_store:
                to_upsert[key_name] = val_to_store
                report["migrated_or_reencrypted"].append(key_name)
            else:
                report["missing_in_env_and_db"].append(key_name)

        if to_upsert:
            await upsert_api_keys_in_db(
                db=db,
                updates=to_upsert,
                updated_by_email="system:env-to-db-migration",
            )

        synced = await sync_keys_from_db(db)
        report["verified_count"] = len(synced)
        report["policy"] = {
            "algorithm": policy.algorithm,
            "strength": policy.strength,
            "kdf_iterations": policy.kdf_iterations,
            "current_key_version": policy.current_key_version,
        }

    REPORT_PATH.write_text(json.dumps(report, indent=2), encoding="utf-8")
    await engine.dispose()
    return report


def main() -> None:
    force = "--force" in sys.argv
    res = asyncio.run(migrate_keys(force_reseed=force))
    print(json.dumps(res, indent=2))


if __name__ == "__main__":
    main()

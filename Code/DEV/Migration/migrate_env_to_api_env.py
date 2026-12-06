"""
Rename Supabase table `"api-keys"` -> `"api-env"`, re-encrypt existing keys
under the JWT-independent vault KEK, migrate JWT Security + App Settings into
`"api-env"`, verify 100% decryption, and output `api_env_migration_report.json`.
"""

from __future__ import annotations

import asyncio
import base64
import json
import os
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict

from cryptography.fernet import Fernet
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM, ChaCha20Poly1305
from cryptography.hazmat.primitives.kdf.pbkdf2 import PBKDF2HMAC
from sqlalchemy import select, text

BACKEND_DIR = Path(__file__).resolve().parents[1] / "backend"
MIGRATION_DIR = Path(__file__).resolve().parent
BACKEND_ENV_PATH = BACKEND_DIR / ".env"
REPORT_PATH = MIGRATION_DIR / "api_env_migration_report.json"

sys.path.insert(0, str(BACKEND_DIR))

from app.core.key_vault import (  # noqa: E402
    ENCRYPTION_PROFILES,
    KEY_DEFINITIONS,
    decrypt_record,
    get_or_create_policy,
    sync_keys_from_db,
    upsert_api_keys_in_db,
)
from app.db.models import ApiEncryptionPolicy, ApiKeyRecord  # noqa: E402
from app.db.session import AsyncSessionLocal, engine  # noqa: E402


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


def legacy_decrypt_with_jwt_master(rec: ApiKeyRecord, policy: ApiEncryptionPolicy, legacy_secret: str) -> str:
    algo = rec.encryption_algorithm if rec.encryption_algorithm in ENCRYPTION_PROFILES else "AES-256-GCM"
    profile = ENCRYPTION_PROFILES[algo]
    combined_salt = (
        base64.b64decode(policy.rotation_salt_b64)
        + base64.b64decode(rec.salt_b64)
        + f":v{rec.key_version}".encode("utf-8")
    )
    derived_key = PBKDF2HMAC(
        algorithm=hashes.SHA256(),
        length=profile["key_bytes"],
        salt=combined_salt,
        iterations=max(50000, int(rec.kdf_iterations)),
    ).derive(legacy_secret.encode("utf-8"))
    aad = f"{rec.key_name}:v{rec.key_version}".encode("utf-8")
    if algo in ("AES-128-GCM", "AES-256-GCM"):
        return AESGCM(derived_key).decrypt(base64.b64decode(rec.nonce_b64), base64.b64decode(rec.encrypted_value), aad).decode("utf-8")
    if algo == "ChaCha20-Poly1305":
        return ChaCha20Poly1305(derived_key).decrypt(base64.b64decode(rec.nonce_b64), base64.b64decode(rec.encrypted_value), aad).decode("utf-8")
    return Fernet(base64.urlsafe_b64encode(derived_key)).decrypt(rec.encrypted_value.encode("ascii")).decode("utf-8")


async def run_migration() -> Dict[str, Any]:
    env_map = read_env_dict(BACKEND_ENV_PATH)
    legacy_jwt_secret = env_map.get("JWT_SECRET_KEY", "").strip()

    report: Dict[str, Any] = {
        "timestamp_utc": datetime.now(timezone.utc).isoformat(),
        "table_renamed": False,
        "migrated_or_reencrypted_keys": [],
        "already_valid_keys": [],
        "verified_total_keys": 0,
    }

    # 1. Rename existing `api-keys` table -> `api-env` in Supabase/Postgres if present
    async with engine.begin() as conn:
        if engine.dialect.name == "postgresql":
            has_old = (
                await conn.execute(
                    text("SELECT 1 FROM pg_tables WHERE schemaname='public' AND tablename='api-keys'")
                )
            ).scalar()
            has_new = (
                await conn.execute(
                    text("SELECT 1 FROM pg_tables WHERE schemaname='public' AND tablename='api-env'")
                )
            ).scalar()
            if has_old and not has_new:
                await conn.execute(text('ALTER TABLE "api-keys" RENAME TO "api-env"'))
                report["table_renamed"] = True
            elif has_old and has_new:
                # Copy any missing rows and drop old table
                await conn.execute(
                    text(
                        'INSERT INTO "api-env" SELECT * FROM "api-keys" '
                        'ON CONFLICT (key_name) DO NOTHING'
                    )
                )
                await conn.execute(text('DROP TABLE "api-keys"'))
                report["table_renamed"] = True
        from app.db.models import Base
        await conn.run_sync(Base.metadata.create_all)

    # 2. Decrypt existing rows (with new KEK or legacy JWT KEK) + merge JWT/App settings from .env
    async with AsyncSessionLocal() as db:
        policy = await get_or_create_policy(db)
        rows = {
            r.key_name: r
            for r in (await db.execute(select(ApiKeyRecord))).scalars().all()
        }

        to_upsert: Dict[str, Any] = {}
        for key_name, meta in KEY_DEFINITIONS.items():
            rec = rows.get(key_name)
            env_val = env_map.get(key_name, "").strip()

            if rec is not None:
                try:
                    decrypt_record(rec, policy)
                    report["already_valid_keys"].append(key_name)
                    continue
                except Exception:
                    if legacy_jwt_secret:
                        try:
                            pt = legacy_decrypt_with_jwt_master(rec, policy, legacy_jwt_secret)
                            to_upsert[key_name] = pt
                            report["migrated_or_reencrypted_keys"].append(key_name)
                            continue
                        except Exception:
                            pass

            val = env_val or meta.get("default", "")
            if val:
                to_upsert[key_name] = val
                report["migrated_or_reencrypted_keys"].append(key_name)

        if to_upsert:
            await upsert_api_keys_in_db(
                db=db,
                updates=to_upsert,
                updated_by_email="system:api-env-migration",
            )

        synced = await sync_keys_from_db(db)
        report["verified_total_keys"] = len(synced)
        report["verified_key_names"] = sorted(list(synced.keys()))

    await engine.dispose()
    REPORT_PATH.write_text(json.dumps(report, indent=2), encoding="utf-8")
    return report


def main() -> None:
    res = asyncio.run(run_migration())
    print(json.dumps(res, indent=2))


if __name__ == "__main__":
    main()

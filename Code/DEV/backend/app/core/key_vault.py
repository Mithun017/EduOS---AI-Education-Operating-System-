"""
Encrypted Database Key Vault for EduOS (`"api-env"` & `"api_encryption_policy"`).

Stores all external provider API keys, Cloudinary credentials, Redis URL,
JWT Security settings, App settings, and orchestrator rate-limit configuration
encrypted in PostgreSQL/SQLite so `.env` only retains `DATABASE_URL`. Supports:
  - Configurable encryption algorithm & strength (`AES-128-GCM`, `AES-256-GCM`,
    `ChaCha20-Poly1305`, `Fernet-AES128`) + custom PBKDF2-SHA256 iterations
  - Manual & scheduled time-based key rotation (`auto_rotate_interval_hours`)
  - Super-Admin-only decrypted key inspection and core JWT/App mutation
  - Automatic sync into runtime `settings` on startup and on Admin updates
"""

from __future__ import annotations

import base64
import hashlib
import logging
import os
import re
import time
import urllib.parse
import uuid
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, List, Optional, Tuple

from cryptography.fernet import Fernet
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM, ChaCha20Poly1305
from cryptography.hazmat.primitives.kdf.pbkdf2 import PBKDF2HMAC
from sqlalchemy import select, text
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.db.models import ApiEncryptionPolicy, ApiKeyRecord
from app.rag.ingestion import configure_cloudinary

logger = logging.getLogger(__name__)

# In-memory decryption cache keyed by (key_version, row update timestamps)
# Prevents re-running millions of PBKDF2 rounds on every Admin API poll.
_VAULT_CACHE: Dict[str, Any] = {"signature": None, "values": {}}

# Encryption profile definitions (algorithm -> strength & default parameters)
ENCRYPTION_PROFILES: Dict[str, Dict[str, Any]] = {
    "AES-128-GCM": {
        "strength": "standard",
        "key_bits": 128,
        "key_bytes": 16,
        "default_iterations": 100000,
        "description": "AES-128-GCM AEAD (Fast, 128-bit)",
    },
    "AES-256-GCM": {
        "strength": "high",
        "key_bits": 256,
        "key_bytes": 32,
        "default_iterations": 310000,
        "description": "AES-256-GCM AEAD (Recommended, 256-bit)",
    },
    "ChaCha20-Poly1305": {
        "strength": "ultra",
        "key_bits": 256,
        "key_bytes": 32,
        "default_iterations": 600000,
        "description": "ChaCha20-Poly1305 AEAD (Maximum, 256-bit)",
    },
    "Fernet-AES128": {
        "strength": "fernet",
        "key_bits": 128,
        "key_bytes": 32,
        "default_iterations": 150000,
        "description": "Fernet AES-128-CBC + HMAC-SHA256",
    },
}

STRENGTH_TO_ALGORITHM: Dict[str, str] = {
    "standard": "AES-128-GCM",
    "high": "AES-256-GCM",
    "ultra": "ChaCha20-Poly1305",
    "fernet": "Fernet-AES128",
}

# Canonical metadata for managed application keys stored in `"api-env"`
INT_SETTING_KEYS = {
    "RATE_LIMIT_REQUESTS_PER_MINUTE",
    "JWT_ACCESS_TOKEN_EXPIRE_MINUTES",
    "JWT_REFRESH_TOKEN_EXPIRE_DAYS",
    "APP_PORT",
}

SUPER_ADMIN_ONLY_WRITE_KEYS = {
    "JWT_SECRET_KEY",
    "JWT_ALGORITHM",
    "JWT_ACCESS_TOKEN_EXPIRE_MINUTES",
    "JWT_REFRESH_TOKEN_EXPIRE_DAYS",
    "APP_ENV",
    "APP_HOST",
    "APP_PORT",
}

KEY_DEFINITIONS: Dict[str, Dict[str, Any]] = {
    "NVIDIA_NIM_API_KEY": {"provider_id": "nvidia_nim", "label": "NVIDIA NIM API Key", "is_secret": True, "default": ""},
    "NVIDIA_NIM_BASE_URL": {"provider_id": "nvidia_nim", "label": "NVIDIA NIM Base URL", "is_secret": False, "default": "https://integrate.api.nvidia.com/v1"},
    "GOOGLE_GEMINI_API_KEY": {"provider_id": "google_gemini", "label": "Google Gemini API Key", "is_secret": True, "default": ""},
    "GROQ_API_KEY": {"provider_id": "groq", "label": "Groq API Key", "is_secret": True, "default": ""},
    "TAVILY_API_KEY": {"provider_id": "tavily", "label": "Tavily Web Search API Key", "is_secret": True, "default": ""},
    "CLOUDINARY_CLOUD_NAME": {"provider_id": "cloudinary", "label": "Cloudinary Cloud Name", "is_secret": False, "default": ""},
    "CLOUDINARY_API_KEY": {"provider_id": "cloudinary", "label": "Cloudinary API Key", "is_secret": True, "default": ""},
    "CLOUDINARY_API_SECRET": {"provider_id": "cloudinary", "label": "Cloudinary API Secret", "is_secret": True, "default": ""},
    "REDIS_URL": {"provider_id": "redis", "label": "Hosted Redis TCP URL", "is_secret": True, "default": ""},
    "RATE_LIMIT_REQUESTS_PER_MINUTE": {"provider_id": "rate_limit", "label": "AI Orchestrator Rate Limit (req/min)", "is_secret": False, "default": "100"},
    "JWT_SECRET_KEY": {"provider_id": "jwt", "label": "JWT Signing Secret Key", "is_secret": True, "default": ""},
    "JWT_ALGORITHM": {"provider_id": "jwt", "label": "JWT Signing Algorithm", "is_secret": False, "default": "HS256"},
    "JWT_ACCESS_TOKEN_EXPIRE_MINUTES": {"provider_id": "jwt", "label": "JWT Access Token Expiry (min)", "is_secret": False, "default": "525600"},
    "JWT_REFRESH_TOKEN_EXPIRE_DAYS": {"provider_id": "jwt", "label": "JWT Refresh Token Expiry (days)", "is_secret": False, "default": "365"},
    "APP_ENV": {"provider_id": "app", "label": "Application Environment", "is_secret": False, "default": "development"},
    "APP_HOST": {"provider_id": "app", "label": "Application Bind Host", "is_secret": False, "default": "0.0.0.0"},
    "APP_PORT": {"provider_id": "app", "label": "Application Bind Port", "is_secret": False, "default": "8000"},
}


def mask_key_preview(key_name: str, value: str, is_secret: bool = True) -> str:
    """Return a non-reversible masked preview of any credential or URL."""
    val = (value or "").strip()
    if not val or val.startswith("your_"):
        return ""
    if key_name == "REDIS_URL" or val.startswith(("redis://", "rediss://")):
        try:
            parsed = urllib.parse.urlparse(val)
            host = parsed.hostname or ""
            port = f":{parsed.port}" if parsed.port else ""
            user = f"{parsed.username}:***@" if (parsed.username or parsed.password) else ""
            path = parsed.path or ""
            return f"{parsed.scheme}://{user}{host}{port}{path}"
        except Exception:
            pass
    if not is_secret:
        return val
    if len(val) <= 8:
        return "••••••••"
    return f"{val[:4]}••••{val[-4:]}"


def _master_secret_bytes() -> bytes:
    """
    Vault wrapping secret independent of JWT_SECRET_KEY so JWT_SECRET_KEY itself
    can live encrypted inside `"api-env"` and be rotated freely without locking out the vault.
    """
    raw = (os.getenv("API_ENCRYPTION_MASTER_KEY") or "eduos-db-vault-master-kek-v2").strip()
    return raw.encode("utf-8")


def _derive_data_key(
    rotation_salt_b64: str,
    row_salt_b64: str,
    iterations: int,
    key_bytes: int,
    key_version: int,
) -> bytes:
    combined_salt = (
        base64.b64decode(rotation_salt_b64)
        + base64.b64decode(row_salt_b64)
        + f":v{key_version}".encode("utf-8")
    )
    kdf = PBKDF2HMAC(
        algorithm=hashes.SHA256(),
        length=key_bytes,
        salt=combined_salt,
        iterations=max(50000, int(iterations)),
    )
    return kdf.derive(_master_secret_bytes())


def resolve_algorithm_and_strength(
    algorithm: Optional[str] = None,
    strength: Optional[str] = None,
    kdf_iterations: Optional[int] = None,
) -> Tuple[str, str, int]:
    """Normalize algorithm, strength tier, and bounded KDF iteration count."""
    chosen_algo = (algorithm or "").strip()
    if not chosen_algo and strength:
        chosen_algo = STRENGTH_TO_ALGORITHM.get(strength.strip().lower(), "AES-256-GCM")
    if chosen_algo not in ENCRYPTION_PROFILES:
        chosen_algo = "AES-256-GCM"

    profile = ENCRYPTION_PROFILES[chosen_algo]
    chosen_strength = profile["strength"]
    chosen_iters = (
        max(50000, min(1200000, int(kdf_iterations)))
        if kdf_iterations is not None
        else int(profile["default_iterations"])
    )
    return chosen_algo, chosen_strength, chosen_iters


def encrypt_value(
    plaintext: str,
    key_name: str,
    policy: ApiEncryptionPolicy,
) -> Tuple[str, str, str]:
    """Encrypt plaintext using the active policy. Returns (encrypted_b64, salt_b64, nonce_b64)."""
    algo = policy.algorithm if policy.algorithm in ENCRYPTION_PROFILES else "AES-256-GCM"
    profile = ENCRYPTION_PROFILES[algo]
    row_salt = os.urandom(16)
    row_salt_b64 = base64.b64encode(row_salt).decode("ascii")
    derived_key = _derive_data_key(
        rotation_salt_b64=policy.rotation_salt_b64,
        row_salt_b64=row_salt_b64,
        iterations=policy.kdf_iterations,
        key_bytes=profile["key_bytes"],
        key_version=policy.current_key_version,
    )
    aad = f"{key_name}:v{policy.current_key_version}".encode("utf-8")
    raw_bytes = (plaintext or "").encode("utf-8")

    if algo == "AES-128-GCM" or algo == "AES-256-GCM":
        nonce = os.urandom(12)
        ct = AESGCM(derived_key).encrypt(nonce, raw_bytes, aad)
        return base64.b64encode(ct).decode("ascii"), row_salt_b64, base64.b64encode(nonce).decode("ascii")

    if algo == "ChaCha20-Poly1305":
        nonce = os.urandom(12)
        ct = ChaCha20Poly1305(derived_key).encrypt(nonce, raw_bytes, aad)
        return base64.b64encode(ct).decode("ascii"), row_salt_b64, base64.b64encode(nonce).decode("ascii")

    # Fernet-AES128
    fernet_key = base64.urlsafe_b64encode(derived_key)
    token = Fernet(fernet_key).encrypt(raw_bytes)
    return token.decode("ascii"), row_salt_b64, base64.b64encode(b"fernet").decode("ascii")


def decrypt_record(record: ApiKeyRecord, policy: ApiEncryptionPolicy) -> str:
    """Decrypt a stored `ApiKeyRecord` using its recorded algorithm/iterations and policy salt."""
    algo = record.encryption_algorithm if record.encryption_algorithm in ENCRYPTION_PROFILES else "AES-256-GCM"
    profile = ENCRYPTION_PROFILES[algo]
    derived_key = _derive_data_key(
        rotation_salt_b64=policy.rotation_salt_b64,
        row_salt_b64=record.salt_b64,
        iterations=record.kdf_iterations,
        key_bytes=profile["key_bytes"],
        key_version=record.key_version,
    )
    aad = f"{record.key_name}:v{record.key_version}".encode("utf-8")

    if algo == "AES-128-GCM" or algo == "AES-256-GCM":
        nonce = base64.b64decode(record.nonce_b64)
        ct = base64.b64decode(record.encrypted_value)
        return AESGCM(derived_key).decrypt(nonce, ct, aad).decode("utf-8")

    if algo == "ChaCha20-Poly1305":
        nonce = base64.b64decode(record.nonce_b64)
        ct = base64.b64decode(record.encrypted_value)
        return ChaCha20Poly1305(derived_key).decrypt(nonce, ct, aad).decode("utf-8")

    fernet_key = base64.urlsafe_b64encode(derived_key)
    return Fernet(fernet_key).decrypt(record.encrypted_value.encode("ascii")).decode("utf-8")


async def get_or_create_policy(db: AsyncSession) -> ApiEncryptionPolicy:
    """Load the singleton `api_encryption_policy` row or create default AES-256-GCM policy."""
    policy = (
        await db.execute(select(ApiEncryptionPolicy).where(ApiEncryptionPolicy.id == "default"))
    ).scalar_one_or_none()
    if policy is not None:
        return policy

    now = datetime.now(timezone.utc)
    policy = ApiEncryptionPolicy(
        id="default",
        algorithm="AES-256-GCM",
        strength="high",
        kdf_iterations=310000,
        current_key_version=1,
        rotation_salt_b64=base64.b64encode(os.urandom(16)).decode("ascii"),
        auto_rotate_interval_hours=0,
        last_rotated_at=now,
        next_rotation_at=None,
        updated_at=now,
    )
    db.add(policy)
    await db.commit()
    await db.refresh(policy)
    return policy


def _compute_next_rotation(now: datetime, interval_hours: int) -> Optional[datetime]:
    if interval_hours <= 0:
        return None
    return now + timedelta(hours=interval_hours)


def _as_utc(dt: Optional[datetime]) -> Optional[datetime]:
    if dt is None:
        return None
    return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


async def rotate_all_keys(
    db: AsyncSession,
    algorithm: Optional[str] = None,
    strength: Optional[str] = None,
    kdf_iterations: Optional[int] = None,
    auto_rotate_interval_hours: Optional[int] = None,
    custom_seed: Optional[str] = None,
    updated_by_email: Optional[str] = None,
    rotate_material: bool = True,
) -> Dict[str, Any]:
    """
    Re-encrypt all rows in `"api-keys"` with a new key version, salt/nonces,
    and optionally updated encryption algorithm, strength, or rotation timeframe.
    """
    policy = await get_or_create_policy(db)
    records = (await db.execute(select(ApiKeyRecord))).scalars().all()

    # 1. Decrypt all currently decryptable values before changing policy salt/version
    decrypted_items: List[Tuple[ApiKeyRecord, str]] = []
    skipped_unreadable: List[str] = []
    for rec in records:
        try:
            pt = decrypt_record(rec, policy)
            decrypted_items.append((rec, pt))
        except Exception as exc:
            logger.warning("Skipping unreadable key row %s during rotation: %s", rec.key_name, exc)
            skipped_unreadable.append(rec.key_name)

    # 2. Update encryption policy parameters
    now = datetime.now(timezone.utc)
    if algorithm or strength or kdf_iterations is not None:
        new_algo, new_strength, new_iters = resolve_algorithm_and_strength(
            algorithm=algorithm or policy.algorithm,
            strength=strength,
            kdf_iterations=kdf_iterations,
        )
        policy.algorithm = new_algo
        policy.strength = new_strength
        policy.kdf_iterations = new_iters
        rotate_material = True

    if auto_rotate_interval_hours is not None:
        policy.auto_rotate_interval_hours = max(0, min(8760, int(auto_rotate_interval_hours)))

    if rotate_material:
        raw_salt = os.urandom(16)
        if custom_seed and custom_seed.strip():
            raw_salt = hashlib.sha256(raw_salt + custom_seed.strip().encode("utf-8")).digest()[:16]
        policy.rotation_salt_b64 = base64.b64encode(raw_salt).decode("ascii")
        policy.current_key_version = int(policy.current_key_version) + 1
        policy.last_rotated_at = now

    policy.next_rotation_at = _compute_next_rotation(
        _as_utc(policy.last_rotated_at) or now,
        int(policy.auto_rotate_interval_hours),
    )
    if updated_by_email:
        policy.updated_by_email = updated_by_email
    policy.updated_at = now

    # 3. Re-encrypt every key record under the updated policy
    rotated_count = 0
    if rotate_material:
        for rec, pt in decrypted_items:
            enc_val, salt_b64, nonce_b64 = encrypt_value(pt, rec.key_name, policy)
            rec.encrypted_value = enc_val
            rec.salt_b64 = salt_b64
            rec.nonce_b64 = nonce_b64
            rec.encryption_algorithm = policy.algorithm
            rec.encryption_strength = policy.strength
            rec.kdf_iterations = policy.kdf_iterations
            rec.key_version = policy.current_key_version
            rec.last_rotated_at = now
            rec.updated_at = now
            if updated_by_email:
                rec.updated_by_email = updated_by_email
            rotated_count += 1

    await db.commit()
    await db.refresh(policy)
    return {
        "policy": serialize_policy(policy),
        "rotated_keys_count": rotated_count,
        "skipped_unreadable": skipped_unreadable,
    }


async def ensure_rotation_if_due(db: AsyncSession) -> ApiEncryptionPolicy:
    """Automatically rotate key encryption if a time-based rotation interval has elapsed."""
    policy = await get_or_create_policy(db)
    next_due = _as_utc(policy.next_rotation_at)
    if policy.auto_rotate_interval_hours > 0 and next_due is not None:
        if datetime.now(timezone.utc) >= next_due:
            logger.info(
                "Scheduled API key encryption rotation triggered (interval=%sh, v%s -> v%s)",
                policy.auto_rotate_interval_hours,
                policy.current_key_version,
                policy.current_key_version + 1,
            )
            await rotate_all_keys(db, updated_by_email="system:auto-rotation", rotate_material=True)
            policy = await get_or_create_policy(db)
    return policy


def serialize_policy(policy: ApiEncryptionPolicy) -> Dict[str, Any]:
    return {
        "algorithm": policy.algorithm,
        "strength": policy.strength,
        "kdf_iterations": policy.kdf_iterations,
        "current_key_version": policy.current_key_version,
        "auto_rotate_interval_hours": policy.auto_rotate_interval_hours,
        "last_rotated_at": policy.last_rotated_at.isoformat() if policy.last_rotated_at else None,
        "next_rotation_at": policy.next_rotation_at.isoformat() if policy.next_rotation_at else None,
        "updated_by_email": policy.updated_by_email,
        "available_algorithms": [
            {
                "algorithm": algo,
                "strength": meta["strength"],
                "key_bits": meta["key_bits"],
                "default_iterations": meta["default_iterations"],
                "description": meta["description"],
            }
            for algo, meta in ENCRYPTION_PROFILES.items()
        ],
    }


async def upsert_api_keys_in_db(
    db: AsyncSession,
    updates: Dict[str, Any],
    clear_keys: Optional[List[str]] = None,
    updated_by_email: Optional[str] = None,
) -> Dict[str, str]:
    """Encrypt and store/update/clear managed or custom API keys in `"api-keys"`."""
    policy = await ensure_rotation_if_due(db)
    now = datetime.now(timezone.utc)

    for key_name in clear_keys or []:
        rec = (
            await db.execute(select(ApiKeyRecord).where(ApiKeyRecord.key_name == key_name))
        ).scalar_one_or_none()
        default_val = KEY_DEFINITIONS.get(key_name, {}).get("default", "")
        if default_val:
            is_secret = bool(KEY_DEFINITIONS.get(key_name, {}).get("is_secret", True))
            enc_val, salt_b64, nonce_b64 = encrypt_value(str(default_val), key_name, policy)
            if rec is None:
                rec = ApiKeyRecord(
                    id=str(uuid.uuid4()),
                    key_name=key_name,
                    provider_id=KEY_DEFINITIONS[key_name]["provider_id"],
                    label=KEY_DEFINITIONS[key_name]["label"],
                    is_secret=is_secret,
                    encrypted_value=enc_val,
                    masked_preview=mask_key_preview(key_name, str(default_val), is_secret),
                    encryption_algorithm=policy.algorithm,
                    encryption_strength=policy.strength,
                    kdf_iterations=policy.kdf_iterations,
                    key_version=policy.current_key_version,
                    salt_b64=salt_b64,
                    nonce_b64=nonce_b64,
                    last_rotated_at=policy.last_rotated_at,
                    updated_by_email=updated_by_email,
                    created_at=now,
                    updated_at=now,
                )
                db.add(rec)
            else:
                rec.encrypted_value = enc_val
                rec.masked_preview = mask_key_preview(key_name, str(default_val), is_secret)
                rec.encryption_algorithm = policy.algorithm
                rec.encryption_strength = policy.strength
                rec.kdf_iterations = policy.kdf_iterations
                rec.key_version = policy.current_key_version
                rec.salt_b64 = salt_b64
                rec.nonce_b64 = nonce_b64
                rec.updated_by_email = updated_by_email
                rec.updated_at = now
        elif rec is not None:
            await db.delete(rec)

        if hasattr(settings, key_name):
            typed_default: Any = int(default_val) if (key_name in INT_SETTING_KEYS and str(default_val).isdigit()) else default_val
            setattr(settings, key_name, typed_default)

    for key_name, raw_val in updates.items():
        if raw_val is None:
            continue
        if key_name in INT_SETTING_KEYS:
            try:
                int_v = int(raw_val)
                if key_name == "RATE_LIMIT_REQUESTS_PER_MINUTE":
                    int_v = max(1, min(10000, int_v))
                elif key_name == "APP_PORT":
                    int_v = max(1, min(65535, int_v))
                else:
                    int_v = max(1, int_v)
                str_val = str(int_v)
            except (TypeError, ValueError):
                continue
        else:
            str_val = str(raw_val).strip()
            if not str_val or "••••" in str_val or ":***" in str_val:
                continue

        meta = KEY_DEFINITIONS.get(
            key_name,
            {"provider_id": "custom", "label": key_name, "is_secret": True},
        )
        is_secret = bool(meta.get("is_secret", True))
        enc_val, salt_b64, nonce_b64 = encrypt_value(str_val, key_name, policy)
        preview = mask_key_preview(key_name, str_val, is_secret=is_secret)

        rec = (
            await db.execute(select(ApiKeyRecord).where(ApiKeyRecord.key_name == key_name))
        ).scalar_one_or_none()
        if rec is None:
            rec = ApiKeyRecord(
                id=str(uuid.uuid4()),
                key_name=key_name,
                provider_id=meta["provider_id"],
                label=meta["label"],
                is_secret=is_secret,
                encrypted_value=enc_val,
                masked_preview=preview,
                encryption_algorithm=policy.algorithm,
                encryption_strength=policy.strength,
                kdf_iterations=policy.kdf_iterations,
                key_version=policy.current_key_version,
                salt_b64=salt_b64,
                nonce_b64=nonce_b64,
                last_rotated_at=policy.last_rotated_at,
                updated_by_email=updated_by_email,
                created_at=now,
                updated_at=now,
            )
            db.add(rec)
        else:
            rec.encrypted_value = enc_val
            rec.masked_preview = preview
            rec.encryption_algorithm = policy.algorithm
            rec.encryption_strength = policy.strength
            rec.kdf_iterations = policy.kdf_iterations
            rec.key_version = policy.current_key_version
            rec.salt_b64 = salt_b64
            rec.nonce_b64 = nonce_b64
            rec.updated_by_email = updated_by_email
            rec.updated_at = now

        if hasattr(settings, key_name):
            typed_val: Any = int(str_val) if key_name in INT_SETTING_KEYS else str_val
            setattr(settings, key_name, typed_val)

    await db.commit()
    configure_cloudinary()
    return await sync_keys_from_db(db)


async def sync_keys_from_db(db: AsyncSession) -> Dict[str, str]:
    """
    Decrypt all keys from `"api-env"` and synchronize runtime `settings`
    so the main application & Admin Console run directly from the database.
    Uses in-memory cache keyed by (key_version, row timestamps) so polling never stalls.
    """
    policy = await ensure_rotation_if_due(db)
    rows = (await db.execute(select(ApiKeyRecord).order_by(ApiKeyRecord.key_name))).scalars().all()

    sig = (
        int(policy.current_key_version),
        policy.algorithm,
        int(policy.kdf_iterations),
        policy.rotation_salt_b64,
        tuple(
            (r.key_name, int(r.key_version), r.updated_at.isoformat() if r.updated_at else "")
            for r in rows
        ),
    )

    if _VAULT_CACHE["signature"] == sig and _VAULT_CACHE["values"]:
        loaded = dict(_VAULT_CACHE["values"])
    else:
        loaded = {}
        for rec in rows:
            try:
                loaded[rec.key_name] = decrypt_record(rec, policy)
            except Exception as exc:
                logger.warning("Could not decrypt key '%s' from api-env: %s", rec.key_name, exc)
        _VAULT_CACHE["signature"] = sig
        _VAULT_CACHE["values"] = dict(loaded)

    for kname, plaintext in loaded.items():
        if hasattr(settings, kname):
            if kname in INT_SETTING_KEYS:
                try:
                    int_v = int(plaintext)
                    if kname == "RATE_LIMIT_REQUESTS_PER_MINUTE":
                        int_v = max(1, min(10000, int_v))
                    setattr(settings, kname, int_v)
                except (TypeError, ValueError):
                    pass
            else:
                setattr(settings, kname, plaintext)

    configure_cloudinary()
    return loaded


async def reveal_single_key(db: AsyncSession, key_name: str) -> Dict[str, Any]:
    """Decrypt a single key by `key_name` (caller must enforce `super_admin` permission)."""
    policy = await ensure_rotation_if_due(db)
    rec = (
        await db.execute(select(ApiKeyRecord).where(ApiKeyRecord.key_name == key_name))
    ).scalar_one_or_none()
    if rec is None:
        raise ValueError(f"Key '{key_name}' is not stored in the database.")
    plaintext = decrypt_record(rec, policy)
    return {
        "key_name": rec.key_name,
        "provider_id": rec.provider_id,
        "label": rec.label,
        "plaintext_value": plaintext,
        "encryption_algorithm": rec.encryption_algorithm,
        "encryption_strength": rec.encryption_strength,
        "key_version": rec.key_version,
    }


async def list_vault_records_masked(db: AsyncSession) -> Tuple[List[Dict[str, Any]], Dict[str, Any]]:
    """Return masked metadata for all rows in `"api-keys"` plus active encryption policy."""
    policy = await ensure_rotation_if_due(db)
    rows = (await db.execute(select(ApiKeyRecord).order_by(ApiKeyRecord.provider_id, ApiKeyRecord.key_name))).scalars().all()
    items = [
        {
            "id": r.id,
            "key_name": r.key_name,
            "provider_id": r.provider_id,
            "label": r.label,
            "is_secret": r.is_secret,
            "masked_preview": r.masked_preview,
            "encryption_algorithm": r.encryption_algorithm,
            "encryption_strength": r.encryption_strength,
            "kdf_iterations": r.kdf_iterations,
            "key_version": r.key_version,
            "last_rotated_at": r.last_rotated_at.isoformat() if r.last_rotated_at else None,
            "updated_by_email": r.updated_by_email,
            "updated_at": r.updated_at.isoformat() if r.updated_at else None,
        }
        for r in rows
    ]
    return items, serialize_policy(policy)


def _format_bytes_human(num_bytes: Optional[float]) -> str:
    if num_bytes is None:
        return "0 B"
    val = float(num_bytes)
    for unit in ("B", "KB", "MB", "GB", "TB"):
        if abs(val) < 1024.0 or unit == "TB":
            return f"{int(val)} B" if unit == "B" else f"{val:.2f} {unit}"
        val /= 1024.0
    return f"{val:.2f} TB"


async def inspect_database_telemetry(db: AsyncSession) -> Dict[str, Any]:
    """
    Collect live database storage usage, remaining quota, table sizes/rows,
    and `pgvector` extension/embeddings status for the Admin Console.
    """
    start = time.time()
    bind = db.get_bind()
    dialect_name = getattr(getattr(bind, "dialect", None), "name", "unknown")
    parsed = urllib.parse.urlparse(settings.DATABASE_URL or "")
    host = parsed.hostname or "localhost"
    is_supabase = "supabase.com" in host.lower() or "supabase.co" in host.lower()

    if dialect_name == "postgresql":
        ver_row = (await db.execute(text("SELECT version(), current_database(), pg_database_size(current_database())"))).fetchone()
        pg_version = (ver_row[0] or "").split(",")[0]
        db_name = ver_row[1]
        used_bytes = int(ver_row[2] or 0)
        latency_ms = int((time.time() - start) * 1000)

        conns = int((await db.execute(text("SELECT count(*) FROM pg_stat_activity WHERE datname = current_database()"))).scalar() or 0)

        # Quota MB from env or Supabase free tier default (500 MB)
        quota_mb: Optional[float] = None
        quota_env = (os.getenv("DB_STORAGE_QUOTA_MB") or "").strip()
        if quota_env:
            try:
                quota_mb = float(quota_env)
            except ValueError:
                quota_mb = None
        if quota_mb is None and is_supabase:
            quota_mb = 500.0

        used_mb = used_bytes / (1024.0 * 1024.0)
        remaining_mb = max(0.0, quota_mb - used_mb) if quota_mb else None
        used_pct = min(100.0, (used_mb / quota_mb) * 100.0) if quota_mb and quota_mb > 0 else None

        table_rows = (
            await db.execute(
                text(
                    """
                    SELECT
                        s.schemaname,
                        s.relname,
                        COALESCE(s.n_live_tup, 0) AS est_rows,
                        pg_total_relation_size(s.relid) AS total_bytes,
                        pg_relation_size(s.relid) AS table_bytes,
                        pg_indexes_size(s.relid) AS index_bytes
                    FROM pg_stat_user_tables s
                    WHERE s.schemaname = 'public'
                    ORDER BY pg_total_relation_size(s.relid) DESC, s.relname ASC
                    """
                )
            )
        ).fetchall()

        tables = [
            {
                "schema": sname,
                "table": rname,
                "rows": int(rows_est),
                "total_bytes": int(tb),
                "total_human": _format_bytes_human(tb),
                "table_bytes": int(data_b),
                "index_bytes": int(idx_b),
            }
            for sname, rname, rows_est, tb, data_b, idx_b in table_rows
        ]

        ext_row = (await db.execute(text("SELECT extversion FROM pg_extension WHERE extname = 'vector'"))).fetchone()
        vec_cols_raw = (
            await db.execute(
                text(
                    """
                    SELECT c.relname, a.attname, format_type(a.atttypid, a.atttypmod)
                    FROM pg_attribute a
                    JOIN pg_class c ON a.attrelid = c.oid
                    JOIN pg_namespace n ON c.relnamespace = n.oid
                    WHERE n.nspname = 'public'
                      AND c.relkind IN ('r', 'p')
                      AND a.attnum > 0
                      AND NOT a.attisdropped
                      AND format_type(a.atttypid, a.atttypmod) LIKE 'vector%'
                    ORDER BY c.relname, a.attname
                    """
                )
            )
        ).fetchall()

        vec_columns: List[Dict[str, Any]] = []
        for tbl_name, col_name, dtype in vec_cols_raw:
            dim_m = re.search(r"vector\((\d+)\)", dtype or "")
            dims = int(dim_m.group(1)) if dim_m else None
            if re.match(r"^[A-Za-z0-9_-]+$", tbl_name) and re.match(r"^[A-Za-z0-9_-]+$", col_name):
                cnt_row = (await db.execute(text(f'SELECT COUNT(*), COUNT("{col_name}") FROM "{tbl_name}"'))).fetchone()
                total_r = int(cnt_row[0] or 0)
                pop_r = int(cnt_row[1] or 0)
            else:
                total_r, pop_r = 0, 0
            vec_columns.append(
                {
                    "table": tbl_name,
                    "column": col_name,
                    "type": dtype,
                    "dimensions": dims,
                    "total_rows": total_r,
                    "populated_vectors": pop_r,
                    "missing_vectors": max(0, total_r - pop_r),
                }
            )

        return {
            "status": "ok",
            "provider": "Supabase Cloud PostgreSQL" if is_supabase else "PostgreSQL",
            "host": host,
            "database": db_name,
            "version": pg_version,
            "latency_ms": latency_ms,
            "active_connections": conns,
            "storage": {
                "used_bytes": used_bytes,
                "used_mb": round(used_mb, 3),
                "used_human": _format_bytes_human(used_bytes),
                "quota_mb": quota_mb,
                "remaining_mb": round(remaining_mb, 3) if remaining_mb is not None else None,
                "remaining_human": _format_bytes_human(remaining_mb * 1024 * 1024) if remaining_mb is not None else None,
                "used_percent": round(used_pct, 2) if used_pct is not None else None,
            },
            "tables_count": len(tables),
            "tables": tables,
            "vectors": {
                "extension_installed": ext_row is not None,
                "extension_version": ext_row[0] if ext_row else None,
                "columns": vec_columns,
            },
        }

    # SQLite fallback telemetry (e.g. unit tests / offline dev)
    tbl_rows = (
        await db.execute(
            text("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
        )
    ).fetchall()
    tables = []
    for (tname,) in tbl_rows:
        cnt = int((await db.execute(text(f'SELECT COUNT(*) FROM "{tname}"'))).scalar() or 0)
        tables.append(
            {
                "schema": "main",
                "table": tname,
                "rows": cnt,
                "total_bytes": 0,
                "total_human": "-",
                "table_bytes": 0,
                "index_bytes": 0,
            }
        )
    return {
        "status": "ok",
        "provider": "SQLite",
        "host": "local",
        "database": "eduos.db",
        "version": "SQLite",
        "latency_ms": int((time.time() - start) * 1000),
        "active_connections": 1,
        "storage": {
            "used_bytes": 0,
            "used_mb": 0.0,
            "used_human": "Local SQLite",
            "quota_mb": None,
            "remaining_mb": None,
            "remaining_human": None,
            "used_percent": None,
        },
        "tables_count": len(tables),
        "tables": tables,
        "vectors": {"extension_installed": False, "extension_version": None, "columns": []},
    }

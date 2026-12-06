"""
Shared database, storage-quota, vector (pgvector), Redis, and Cloudinary
diagnostic helpers used by both `test_all_apis.py` (CLI) and `app.py` (Streamlit UI).
"""

from __future__ import annotations

import base64
import os
import re
import shutil
import time
import urllib.parse
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import requests


DEFAULT_SUPABASE_FREE_QUOTA_MB = 500.0


def _decrypt_vault_value(
    key_name: str,
    enc_val: str,
    algo: str,
    iters: int,
    kver: int,
    rot_salt_b64: str,
    row_salt_b64: str,
    nonce_b64: str,
) -> str:
    from cryptography.fernet import Fernet
    from cryptography.hazmat.primitives import hashes
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM, ChaCha20Poly1305
    from cryptography.hazmat.primitives.kdf.pbkdf2 import PBKDF2HMAC

    key_len_map = {
        "AES-128-GCM": 16,
        "AES-256-GCM": 32,
        "ChaCha20-Poly1305": 32,
        "Fernet-AES128": 32,
    }
    key_bytes = key_len_map.get(algo, 32)
    master = (os.getenv("API_ENCRYPTION_MASTER_KEY") or "eduos-db-vault-master-kek-v2").strip().encode("utf-8")
    combined_salt = base64.b64decode(rot_salt_b64) + base64.b64decode(row_salt_b64) + f":v{kver}".encode("utf-8")
    derived_key = PBKDF2HMAC(algorithm=hashes.SHA256(), length=key_bytes, salt=combined_salt, iterations=max(50000, int(iters))).derive(master)
    aad = f"{key_name}:v{kver}".encode("utf-8")

    if algo in ("AES-128-GCM", "AES-256-GCM"):
        return AESGCM(derived_key).decrypt(base64.b64decode(nonce_b64), base64.b64decode(enc_val), aad).decode("utf-8")
    if algo == "ChaCha20-Poly1305":
        return ChaCha20Poly1305(derived_key).decrypt(base64.b64decode(nonce_b64), base64.b64decode(enc_val), aad).decode("utf-8")
    return Fernet(base64.urlsafe_b64encode(derived_key)).decrypt(enc_val.encode("ascii")).decode("utf-8")


def _load_db_vault_keys_into_env() -> None:
    """Populate runtime API keys synchronously from Supabase `"api-keys"` vault."""
    raw_db_url = os.getenv("DATABASE_URL", "").strip()
    if not raw_db_url or raw_db_url.startswith("sqlite"):
        return
    conn = None
    try:
        import psycopg2

        dsn = normalize_pg_dsn(raw_db_url)
        conn_kwargs: Dict[str, Any] = {"connect_timeout": 8}
        if "sslmode=" not in dsn and "localhost" not in dsn and "127.0.0.1" not in dsn:
            conn_kwargs["sslmode"] = "require"
        conn = psycopg2.connect(dsn, **conn_kwargs)
        cur = conn.cursor()
        cur.execute(
            "SELECT rotation_salt_b64 FROM api_encryption_policy WHERE id = 'default' LIMIT 1"
        )
        prow = cur.fetchone()
        if not prow:
            return
        rot_salt_b64 = prow[0]
        cur.execute(
            'SELECT key_name, encrypted_value, encryption_algorithm, kdf_iterations, key_version, salt_b64, nonce_b64 '
            'FROM "api-env"'
        )
        for kname, enc_val, alg, iters, kver, salt_b64, nonce_b64 in cur.fetchall():
            try:
                pt = _decrypt_vault_value(kname, enc_val, alg, iters, kver, rot_salt_b64, salt_b64, nonce_b64)
                if pt and not os.getenv(kname):
                    os.environ[kname] = pt
            except Exception:
                continue
    except Exception:
        pass
    finally:
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass


def load_env_vars() -> Optional[str]:
    """Locate `.env` for DB/JWT config and hydrate API keys from DB `"api-keys"` vault."""
    possible_paths = [
        Path(__file__).parent / ".env",
        Path(__file__).parent.parent / "backend" / ".env",
        Path(__file__).parent.parent.parent / ".env",
    ]
    loaded_path: Optional[str] = None
    for path in possible_paths:
        if path.exists():
            with open(path, "r", encoding="utf-8") as f:
                for line in f:
                    raw = line.strip()
                    if raw and not raw.startswith("#") and "=" in raw:
                        k, v = raw.split("=", 1)
                        os.environ[k.strip()] = v.strip().strip("'\"")
            loaded_path = str(path)
            break
    _load_db_vault_keys_into_env()
    return loaded_path


def mask_dsn(dsn: str) -> str:
    """Return DSN with credentials redacted for safe UI/CLI display."""
    if not dsn:
        return ""
    if dsn.startswith("sqlite"):
        return dsn
    try:
        parsed = urllib.parse.urlparse(dsn)
        host = parsed.hostname or ""
        port = f":{parsed.port}" if parsed.port else ""
        user = f"{parsed.username}:***@" if parsed.username else ""
        path = parsed.path or ""
        return f"{parsed.scheme}://{user}{host}{port}{path}"
    except Exception:
        return "<configured-url>"


def normalize_pg_dsn(dsn: str) -> str:
    """Normalize SQLAlchemy/asyncpg PostgreSQL DSNs for psycopg2/libpq."""
    cleaned = dsn.strip()
    if cleaned.startswith("postgresql+asyncpg://"):
        cleaned = "postgresql://" + cleaned[len("postgresql+asyncpg://"):]
    elif cleaned.startswith("postgresql+psycopg2://"):
        cleaned = "postgresql://" + cleaned[len("postgresql+psycopg2://"):]
    elif cleaned.startswith("postgres://"):
        cleaned = "postgresql://" + cleaned[len("postgres://"):]

    parsed = urllib.parse.urlparse(cleaned)
    if parsed.query:
        params = urllib.parse.parse_qsl(parsed.query, keep_blank_values=True)
        param_keys = {k.lower() for k, _ in params}
        new_params = []
        for k, v in params:
            kl = k.lower()
            if kl == "ssl":
                if "sslmode" not in param_keys:
                    mapped = {
                        "true": "require",
                        "1": "require",
                        "require": "require",
                        "false": "disable",
                        "0": "disable",
                        "disable": "disable",
                    }.get(v.strip().lower(), v.strip())
                    new_params.append(("sslmode", mapped))
                continue
            new_params.append((k, v))
        cleaned = urllib.parse.urlunparse(
            parsed._replace(query=urllib.parse.urlencode(new_params))
        )
    return cleaned


def _detect_host_kind(host: str) -> Tuple[str, bool]:
    """Identify database host provider and whether it is remote/online."""
    lower = (host or "").lower()
    if not lower or lower in {"localhost", "127.0.0.1", "::1"}:
        return "Local PostgreSQL", False
    if "supabase.com" in lower or "supabase.co" in lower:
        return "Supabase Cloud PostgreSQL", True
    if "neon.tech" in lower:
        return "Neon Serverless PostgreSQL", True
    if "rds.amazonaws.com" in lower:
        return "AWS RDS PostgreSQL", True
    if "render.com" in lower:
        return "Render Managed PostgreSQL", True
    if "railway" in lower:
        return "Railway Managed PostgreSQL", True
    return f"Remote PostgreSQL ({host})", True


def _format_bytes(num_bytes: Optional[float]) -> str:
    if num_bytes is None:
        return "N/A"
    val = float(num_bytes)
    for unit in ("B", "KB", "MB", "GB", "TB"):
        if abs(val) < 1024.0 or unit == "TB":
            return f"{val:.2f} {unit}" if unit != "B" else f"{int(val)} B"
        val /= 1024.0
    return f"{val:.2f} TB"


def _resolve_quota_mb(host: str, override_quota_mb: Optional[float]) -> Tuple[Optional[float], str]:
    """Resolve storage quota in MB and explain where the limit came from."""
    if override_quota_mb is not None and override_quota_mb > 0:
        return float(override_quota_mb), "Custom UI/parameter quota"

    env_val = os.getenv("DB_STORAGE_QUOTA_MB", "").strip()
    if env_val:
        try:
            parsed = float(env_val)
            if parsed > 0:
                return parsed, "Configured DB_STORAGE_QUOTA_MB (.env)"
        except ValueError:
            pass

    lower = (host or "").lower()
    if "supabase.com" in lower or "supabase.co" in lower:
        return DEFAULT_SUPABASE_FREE_QUOTA_MB, "Supabase Free Tier default (500 MB; set DB_STORAGE_QUOTA_MB for Pro/Team)"

    return None, "Managed Postgres SQL does not expose cloud billing quota; set DB_STORAGE_QUOTA_MB to track remaining space"


def inspect_database(
    database_url: Optional[str] = None,
    quota_mb: Optional[float] = None,
) -> Dict[str, Any]:
    """
    Connect to the configured database, measure online connectivity latency,
    database storage usage/remaining quota, per-table breakdown, and pgvector status.
    """
    raw_url = (database_url or os.getenv("DATABASE_URL", "")).strip()
    if not raw_url:
        return {
            "status": "SKIPPED",
            "message": "DATABASE_URL is not configured in .env",
            "latency_ms": 0,
            "is_online": False,
            "provider": "Not configured",
            "masked_url": "",
            "storage": {},
            "tables": [],
            "vectors": {"extension_installed": False, "columns": [], "indexes": []},
        }

    masked = mask_dsn(raw_url)
    if raw_url.startswith("sqlite"):
        return _inspect_sqlite(raw_url, masked)

    try:
        import psycopg2
        from psycopg2 import sql
    except ImportError as exc:
        return {
            "status": "FAIL",
            "message": f"psycopg2 is required for PostgreSQL diagnostics: {exc}",
            "latency_ms": 0,
            "is_online": False,
            "provider": "PostgreSQL",
            "masked_url": masked,
            "storage": {},
            "tables": [],
            "vectors": {"extension_installed": False, "columns": [], "indexes": []},
        }

    pg_dsn = normalize_pg_dsn(raw_url)
    parsed = urllib.parse.urlparse(pg_dsn)
    host = parsed.hostname or ""
    provider_label, is_online = _detect_host_kind(host)
    resolved_quota_mb, quota_source = _resolve_quota_mb(host, quota_mb)

    connect_kwargs: Dict[str, Any] = {"connect_timeout": 10}
    if is_online and "sslmode=" not in pg_dsn:
        connect_kwargs["sslmode"] = "require"

    start = time.time()
    conn = None
    try:
        conn = psycopg2.connect(pg_dsn, **connect_kwargs)
        conn.autocommit = True
        cur = conn.cursor()

        # 1. Ping + basic server metadata
        cur.execute("SELECT 1, version(), current_database(), current_user")
        _, pg_version, db_name, db_user = cur.fetchone()
        latency_ms = int((time.time() - start) * 1000)

        # Active connections for this database
        cur.execute(
            "SELECT count(*) FROM pg_stat_activity WHERE datname = current_database()"
        )
        active_connections = int(cur.fetchone()[0])

        # 2. Storage usage & remaining quota
        cur.execute("SELECT pg_database_size(current_database())")
        db_size_bytes = int(cur.fetchone()[0])
        db_size_mb = db_size_bytes / (1024.0 * 1024.0)

        remaining_mb: Optional[float] = None
        used_pct: Optional[float] = None
        if resolved_quota_mb and resolved_quota_mb > 0:
            remaining_mb = max(0.0, resolved_quota_mb - db_size_mb)
            used_pct = min(100.0, (db_size_mb / resolved_quota_mb) * 100.0)

        # Per-table storage breakdown (app tables in public first, plus per-schema summary)
        cur.execute(
            """
            SELECT
                s.schemaname,
                s.relname,
                COALESCE(s.n_live_tup, 0) AS est_rows,
                pg_total_relation_size(s.relid) AS total_bytes,
                pg_relation_size(s.relid) AS table_bytes,
                pg_indexes_size(s.relid) AS index_bytes
            FROM pg_stat_user_tables s
            ORDER BY
                (s.schemaname = 'public') DESC,
                pg_total_relation_size(s.relid) DESC,
                s.relname ASC
            """
        )
        tables: List[Dict[str, Any]] = []
        schema_totals: Dict[str, int] = {}
        for schema_name, relname, est_rows, total_b, table_b, idx_b in cur.fetchall():
            total_b_int = int(total_b)
            schema_totals[schema_name] = schema_totals.get(schema_name, 0) + total_b_int
            tables.append(
                {
                    "schema": schema_name,
                    "table": relname,
                    "est_rows": int(est_rows),
                    "total_bytes": total_b_int,
                    "total_human": _format_bytes(total_b_int),
                    "table_bytes": int(table_b),
                    "index_bytes": int(idx_b),
                }
            )
        public_tables = [t for t in tables if t["schema"] == "public"]
        schema_breakdown = [
            {
                "schema": sname,
                "total_bytes": sbytes,
                "total_human": _format_bytes(sbytes),
            }
            for sname, sbytes in sorted(schema_totals.items(), key=lambda x: x[1], reverse=True)
        ]

        # 3. pgvector extension & vector columns
        cur.execute(
            "SELECT extname, extversion FROM pg_extension WHERE extname = 'vector'"
        )
        ext_row = cur.fetchone()
        ext_installed = ext_row is not None
        ext_version = ext_row[1] if ext_row else None

        available_version = None
        if not ext_installed:
            cur.execute(
                "SELECT default_version FROM pg_available_extensions WHERE name = 'vector'"
            )
            avail_row = cur.fetchone()
            available_version = avail_row[0] if avail_row else None

        cur.execute(
            """
            SELECT
                n.nspname AS schema_name,
                c.relname AS table_name,
                a.attname AS column_name,
                format_type(a.atttypid, a.atttypmod) AS data_type
            FROM pg_attribute a
            JOIN pg_class c ON a.attrelid = c.oid
            JOIN pg_namespace n ON c.relnamespace = n.oid
            WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
              AND c.relkind IN ('r', 'p')
              AND a.attnum > 0
              AND NOT a.attisdropped
              AND format_type(a.atttypid, a.atttypmod) LIKE 'vector%'
            ORDER BY n.nspname, c.relname, a.attname
            """
        )
        raw_vec_cols = cur.fetchall()
        vec_columns: List[Dict[str, Any]] = []
        total_populated_vectors = 0
        total_vector_rows = 0
        total_vector_payload_bytes = 0

        for schema_name, table_name, col_name, data_type in raw_vec_cols:
            dim_match = re.search(r"vector\((\d+)\)", data_type or "")
            dimensions = int(dim_match.group(1)) if dim_match else None

            count_q = sql.SQL("SELECT COUNT(*), COUNT({col}) FROM {schema}.{tbl}").format(
                col=sql.Identifier(col_name),
                schema=sql.Identifier(schema_name),
                tbl=sql.Identifier(table_name),
            )
            cur.execute(count_q)
            row_count, non_null_count = cur.fetchone()
            row_count = int(row_count)
            non_null_count = int(non_null_count)
            null_count = max(0, row_count - non_null_count)

            est_payload_bytes = (
                non_null_count * dimensions * 4 if dimensions is not None else None
            )
            total_vector_rows += row_count
            total_populated_vectors += non_null_count
            if est_payload_bytes:
                total_vector_payload_bytes += est_payload_bytes

            vec_columns.append(
                {
                    "schema": schema_name,
                    "table": table_name,
                    "column": col_name,
                    "type": data_type,
                    "dimensions": dimensions,
                    "total_rows": row_count,
                    "populated_vectors": non_null_count,
                    "missing_vectors": null_count,
                    "est_vector_payload_bytes": est_payload_bytes,
                    "est_vector_payload_human": _format_bytes(est_payload_bytes),
                }
            )

        # Check vector indexes (ivfflat / hnsw / vector ops)
        cur.execute(
            """
            SELECT schemaname, tablename, indexname, indexdef
            FROM pg_indexes
            WHERE schemaname NOT IN ('pg_catalog', 'information_schema')
              AND (
                indexdef ILIKE '%ivfflat%'
                OR indexdef ILIKE '%hnsw%'
                OR indexdef ILIKE '%vector_%_ops%'
              )
            ORDER BY tablename, indexname
            """
        )
        vec_indexes = [
            {
                "schema": s,
                "table": t,
                "index": idx,
                "definition": defn,
            }
            for s, t, idx, defn in cur.fetchall()
        ]

        # Read-only pgvector similarity smoke test
        vector_query_ok = False
        vector_query_detail = "pgvector extension not installed"
        if ext_installed:
            try:
                cur.execute("SELECT '[1,0,0]'::vector(3) <=> '[0,1,0]'::vector(3)")
                dist = float(cur.fetchone()[0])
                vector_query_ok = True
                vector_query_detail = f"Cosine distance operator (<=>) verified (sample dist={dist:.4f})"

                # If at least one populated vector exists, also test cosine self-distance
                for vc in vec_columns:
                    if vc["populated_vectors"] > 0:
                        self_dist_q = sql.SQL(
                            "SELECT ({col} <=> {col}) FROM {schema}.{tbl} WHERE {col} IS NOT NULL LIMIT 1"
                        ).format(
                            col=sql.Identifier(vc["column"]),
                            schema=sql.Identifier(vc["schema"]),
                            tbl=sql.Identifier(vc["table"]),
                        )
                        cur.execute(self_dist_q)
                        live_dist = float(cur.fetchone()[0])
                        vector_query_detail += (
                            f"; live row check on {vc['table']}.{vc['column']} passed (self-dist={live_dist:.4f})"
                        )
                        break
            except Exception as vec_exc:
                vector_query_ok = False
                vector_query_detail = f"Vector similarity query error: {vec_exc}"

        return {
            "status": "PASS",
            "message": f"Connected to {provider_label} '{db_name}' in {latency_ms}ms",
            "latency_ms": latency_ms,
            "is_online": is_online,
            "provider": provider_label,
            "host": host,
            "database": db_name,
            "user": db_user,
            "version": (pg_version or "").split(",")[0],
            "active_connections": active_connections,
            "masked_url": masked,
            "storage": {
                "used_bytes": db_size_bytes,
                "used_mb": round(db_size_mb, 3),
                "used_human": _format_bytes(db_size_bytes),
                "quota_mb": resolved_quota_mb,
                "remaining_mb": round(remaining_mb, 3) if remaining_mb is not None else None,
                "remaining_human": _format_bytes(remaining_mb * 1024 * 1024) if remaining_mb is not None else None,
                "used_percent": round(used_pct, 2) if used_pct is not None else None,
                "quota_source": quota_source,
            },
            "tables": public_tables,
            "all_tables": tables,
            "schema_breakdown": schema_breakdown,
            "vectors": {
                "extension_installed": ext_installed,
                "extension_version": ext_version,
                "available_version": available_version,
                "columns": vec_columns,
                "indexes": vec_indexes,
                "total_columns": len(vec_columns),
                "total_rows": total_vector_rows,
                "total_populated_vectors": total_populated_vectors,
                "total_payload_human": _format_bytes(total_vector_payload_bytes),
                "query_smoke_ok": vector_query_ok,
                "query_smoke_detail": vector_query_detail,
            },
        }
    except Exception as exc:
        latency_ms = int((time.time() - start) * 1000)
        return {
            "status": "FAIL",
            "message": str(exc),
            "latency_ms": latency_ms,
            "is_online": is_online,
            "provider": provider_label,
            "host": host,
            "masked_url": masked,
            "storage": {},
            "tables": [],
            "vectors": {"extension_installed": False, "columns": [], "indexes": []},
        }
    finally:
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass


def _inspect_sqlite(raw_url: str, masked: str) -> Dict[str, Any]:
    """Handle local SQLite dev fallback DB gracefully."""
    import sqlite3

    db_part = raw_url.split(":///", 1)[-1]
    db_path = Path(db_part)
    if not db_path.is_absolute():
        db_path = (Path(__file__).resolve().parent.parent / "backend" / db_part).resolve()

    if not db_path.exists():
        return {
            "status": "FAIL",
            "message": f"SQLite database file not found at {db_path}",
            "latency_ms": 0,
            "is_online": False,
            "provider": "Local SQLite",
            "masked_url": masked,
            "storage": {},
            "tables": [],
            "vectors": {"extension_installed": False, "columns": [], "indexes": []},
        }

    start = time.time()
    conn = sqlite3.connect(str(db_path), timeout=5)
    try:
        cur = conn.cursor()
        cur.execute("SELECT sqlite_version()")
        sqlite_ver = cur.fetchone()[0]
        cur.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
        table_names = [r[0] for r in cur.fetchall()]
        tables: List[Dict[str, Any]] = []
        for tbl in table_names:
            cur.execute(f'SELECT COUNT(*) FROM "{tbl}"')
            cnt = int(cur.fetchone()[0])
            tables.append(
                {
                    "schema": "main",
                    "table": tbl,
                    "est_rows": cnt,
                    "total_bytes": 0,
                    "total_human": "-",
                    "table_bytes": 0,
                    "index_bytes": 0,
                }
            )
        latency_ms = int((time.time() - start) * 1000)
        file_bytes = db_path.stat().st_size
        disk = shutil.disk_usage(db_path.parent)
        used_mb = file_bytes / (1024.0 * 1024.0)
        free_mb = disk.free / (1024.0 * 1024.0)
        return {
            "status": "PASS",
            "message": f"Connected to Local SQLite {sqlite_ver} ({latency_ms}ms)",
            "latency_ms": latency_ms,
            "is_online": False,
            "provider": "Local SQLite",
            "host": "localhost",
            "database": db_path.name,
            "version": f"SQLite {sqlite_ver}",
            "active_connections": 1,
            "masked_url": masked,
            "storage": {
                "used_bytes": file_bytes,
                "used_mb": round(used_mb, 3),
                "used_human": _format_bytes(file_bytes),
                "quota_mb": round((disk.total) / (1024.0 * 1024.0), 2),
                "remaining_mb": round(free_mb, 2),
                "remaining_human": _format_bytes(disk.free),
                "used_percent": round((disk.used / disk.total) * 100.0, 2) if disk.total else None,
                "quota_source": f"Local volume free disk space ({db_path.drive or '/'})",
            },
            "tables": public_tables,
            "all_tables": tables,
            "schema_breakdown": schema_breakdown,
            "vectors": {
                "extension_installed": False,
                "extension_version": None,
                "available_version": None,
                "columns": [],
                "indexes": [],
                "total_columns": 0,
                "total_rows": 0,
                "total_populated_vectors": 0,
                "total_payload_human": "0 B",
                "query_smoke_ok": False,
                "query_smoke_detail": "SQLite fallback mode stores JSON text instead of pgvector Vector(1536)",
            },
        }
    finally:
        conn.close()


def inspect_redis(redis_url: Optional[str] = None) -> Dict[str, Any]:
    """Check Redis connectivity, latency, and memory usage/limit."""
    raw_url = (redis_url or os.getenv("REDIS_URL", "")).strip()
    if not raw_url:
        return {
            "status": "SKIPPED",
            "message": "REDIS_URL is not configured in .env",
            "latency_ms": 0,
            "is_online": False,
            "masked_url": "",
        }

    masked = mask_dsn(raw_url)
    parsed = urllib.parse.urlparse(raw_url)
    host = (parsed.hostname or "").lower()
    is_online = host not in {"", "localhost", "127.0.0.1", "::1"}

    try:
        import redis
    except ImportError as exc:
        return {
            "status": "FAIL",
            "message": f"redis package missing: {exc}",
            "latency_ms": 0,
            "is_online": is_online,
            "masked_url": masked,
        }

    start = time.time()
    client = None
    timeout_s = 1.5 if not is_online else 4.0
    provider = "Upstash Cloud Redis" if "upstash.io" in host else ("Online Redis" if is_online else "Local Redis")
    try:
        client = redis.from_url(raw_url, socket_connect_timeout=timeout_s, socket_timeout=timeout_s)
        pong = client.ping()
        latency_ms = int((time.time() - start) * 1000)
        info_mem = client.info("memory")
        key_count = client.dbsize()
        used_human = info_mem.get("used_memory_human", "N/A")
        max_mem = int(info_mem.get("maxmemory", 0) or 0)
        used_mem = int(info_mem.get("used_memory", 0) or 0)
        max_human = info_mem.get("maxmemory_human") if max_mem > 0 else "No explicit maxmemory limit"
        remaining_human = _format_bytes(max(0, max_mem - used_mem)) if max_mem > 0 else "Unlimited / OS RAM"
        return {
            "status": "PASS" if pong else "FAIL",
            "message": f"{provider} PING OK ({latency_ms}ms) • Keys: {key_count} • Used: {used_human} • Remaining: {remaining_human}",
            "latency_ms": latency_ms,
            "is_online": is_online,
            "provider": provider,
            "masked_url": masked,
            "key_count": key_count,
            "used_human": used_human,
            "max_human": max_human,
            "remaining_human": remaining_human,
        }
    except Exception as exc:
        latency_ms = int((time.time() - start) * 1000)
        return {
            "status": "FAIL",
            "message": f"Redis unreachable ({'online' if is_online else 'local'}): {exc}",
            "latency_ms": latency_ms,
            "is_online": is_online,
            "masked_url": masked,
        }
    finally:
        if client is not None:
            try:
                client.close()
            except Exception:
                pass


def inspect_cloudinary_storage(
    cloud_name: Optional[str] = None,
    api_key: Optional[str] = None,
    api_secret: Optional[str] = None,
) -> Dict[str, Any]:
    """Ping Cloudinary and query `/usage` for cloud media storage used vs limit."""
    cname = (cloud_name or os.getenv("CLOUDINARY_CLOUD_NAME", "")).strip()
    akey = (api_key or os.getenv("CLOUDINARY_API_KEY", "")).strip()
    asecret = (api_secret or os.getenv("CLOUDINARY_API_SECRET", "")).strip()

    if not cname or not akey or not asecret:
        return {
            "status": "SKIPPED",
            "message": "Cloudinary credentials missing in .env",
            "latency_ms": 0,
        }

    auth_str = base64.b64encode(f"{akey}:{asecret}".encode()).decode()
    headers = {"Authorization": f"Basic {auth_str}", "User-Agent": "EduOS-Diagnostic/1.0"}

    start = time.time()
    try:
        ping_res = requests.get(
            f"https://api.cloudinary.com/v1_1/{cname}/ping",
            headers=headers,
            timeout=10,
        )
        latency_ms = int((time.time() - start) * 1000)
        if ping_res.status_code != 200:
            return {
                "status": "FAIL",
                "message": f"Cloudinary ping HTTP {ping_res.status_code}",
                "latency_ms": latency_ms,
            }

        usage_res = requests.get(
            f"https://api.cloudinary.com/v1_1/{cname}/usage",
            headers=headers,
            timeout=10,
        )
        if usage_res.status_code != 200:
            return {
                "status": "PASS",
                "message": f"Cloudinary ping OK ({cname}) ({latency_ms}ms); usage endpoint HTTP {usage_res.status_code}",
                "latency_ms": latency_ms,
                "cloud_name": cname,
            }

        usage = usage_res.json()
        storage = usage.get("storage", {}) or {}
        credits = usage.get("credits", {}) or {}
        bandwidth = usage.get("bandwidth", {}) or {}
        objects = usage.get("objects", {}) or {}

        used_bytes = storage.get("usage")
        limit_bytes = storage.get("limit")
        remaining_bytes = (
            max(0, limit_bytes - used_bytes)
            if isinstance(used_bytes, (int, float)) and isinstance(limit_bytes, (int, float)) and limit_bytes > 0
            else None
        )

        credits_used = credits.get("usage")
        credits_limit = credits.get("limit")
        credits_remaining = (
            max(0.0, float(credits_limit) - float(credits_used))
            if isinstance(credits_used, (int, float)) and isinstance(credits_limit, (int, float))
            else None
        )

        msg = (
            f"Cloudinary ({cname}) OK ({latency_ms}ms) • Storage Used: {_format_bytes(used_bytes)}"
        )
        if remaining_bytes is not None:
            msg += f" / {_format_bytes(limit_bytes)} (Left: {_format_bytes(remaining_bytes)})"
        elif credits_remaining is not None:
            msg += f" • Credits Left: {credits_remaining:.2f} / {credits_limit}"

        return {
            "status": "PASS",
            "message": msg,
            "latency_ms": latency_ms,
            "cloud_name": cname,
            "plan": usage.get("plan", "Unknown"),
            "storage_used_bytes": used_bytes,
            "storage_used_human": _format_bytes(used_bytes),
            "storage_limit_bytes": limit_bytes,
            "storage_limit_human": _format_bytes(limit_bytes) if limit_bytes else "Credit-pooled",
            "storage_remaining_human": _format_bytes(remaining_bytes) if remaining_bytes is not None else "Shared under plan credits",
            "credits_used": credits_used,
            "credits_limit": credits_limit,
            "credits_remaining": round(credits_remaining, 2) if credits_remaining is not None else None,
            "objects_count": objects.get("usage"),
            "bandwidth_used_human": _format_bytes(bandwidth.get("usage")),
            "raw_usage": usage,
        }
    except Exception as exc:
        latency_ms = int((time.time() - start) * 1000)
        return {
            "status": "FAIL",
            "message": str(exc),
            "latency_ms": latency_ms,
        }

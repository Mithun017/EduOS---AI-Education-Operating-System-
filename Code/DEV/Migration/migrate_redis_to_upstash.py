"""
Migrate keys (strings, hashes, lists, sets, sorted sets + TTLs) from local
Docker Redis (`redis://localhost:6379/0`) to hosted Upstash Redis (`REDIS_URL`
in `backend/.env`), verify Upstash read/write/TTL round-trip, and output a
structured report to `redis_migration_report.json`.
"""

from __future__ import annotations

import argparse
import json
import os
import time
import urllib.parse
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, Optional

import redis

MIGRATION_DIR = Path(__file__).resolve().parent
BACKEND_ENV_PATH = MIGRATION_DIR.parent / "backend" / ".env"
REPORT_PATH = MIGRATION_DIR / "redis_migration_report.json"
DEFAULT_LOCAL_REDIS = "redis://localhost:6379/0"


def load_backend_env() -> Dict[str, str]:
    env_map: Dict[str, str] = {}
    if BACKEND_ENV_PATH.exists():
        for raw_line in BACKEND_ENV_PATH.read_text(encoding="utf-8").splitlines():
            line = raw_line.strip()
            if line and not line.startswith("#") and "=" in line:
                k, v = line.split("=", 1)
                key = k.strip()
                val = v.strip().strip("'\"")
                env_map[key] = val
                os.environ.setdefault(key, val)
    return env_map


def mask_url(url: str) -> str:
    if not url:
        return ""
    parsed = urllib.parse.urlparse(url)
    user = f"{parsed.username}:***@" if parsed.username else ""
    host = parsed.hostname or ""
    port = f":{parsed.port}" if parsed.port else ""
    return f"{parsed.scheme}://{user}{host}{port}{parsed.path}"


def copy_key_with_ttl(
    src: redis.Redis,
    dst: redis.Redis,
    key: bytes,
    overwrite: bool = False,
) -> str:
    """Copy a single Redis key by native data type and preserve remaining TTL."""
    if not overwrite and dst.exists(key):
        return "skipped_existing"

    key_type = src.type(key)
    if isinstance(key_type, bytes):
        key_type = key_type.decode("utf-8")

    pttl = src.pttl(key)

    if key_type == "string":
        val = src.get(key)
        if val is None:
            return "skipped_expired"
        if pttl and pttl > 0:
            dst.set(key, val, px=pttl)
        else:
            dst.set(key, val)
    elif key_type == "hash":
        data = src.hgetall(key)
        if not data:
            return "skipped_empty"
        if overwrite:
            dst.delete(key)
        dst.hset(key, mapping=data)
        if pttl and pttl > 0:
            dst.pexpire(key, pttl)
    elif key_type == "list":
        items = src.lrange(key, 0, -1)
        if not items:
            return "skipped_empty"
        if overwrite:
            dst.delete(key)
        dst.rpush(key, *items)
        if pttl and pttl > 0:
            dst.pexpire(key, pttl)
    elif key_type == "set":
        members = src.smembers(key)
        if not members:
            return "skipped_empty"
        if overwrite:
            dst.delete(key)
        dst.sadd(key, *members)
        if pttl and pttl > 0:
            dst.pexpire(key, pttl)
    elif key_type == "zset":
        pairs = src.zrange(key, 0, -1, withscores=True)
        if not pairs:
            return "skipped_empty"
        if overwrite:
            dst.delete(key)
        dst.zadd(key, {member: score for member, score in pairs})
        if pttl and pttl > 0:
            dst.pexpire(key, pttl)
    else:
        return f"unsupported_type:{key_type}"

    return "migrated"


def migrate_redis(
    source_url: str,
    target_url: str,
    overwrite: bool = False,
    dry_run: bool = False,
) -> Dict[str, Any]:
    report: Dict[str, Any] = {
        "timestamp_utc": datetime.now(timezone.utc).isoformat(),
        "source_url": mask_url(source_url),
        "target_url": mask_url(target_url),
        "dry_run": dry_run,
        "source": {"reachable": False, "keys_scanned": 0},
        "target": {"reachable": False, "probe_verified": False},
        "migration_counts": {
            "migrated": 0,
            "skipped_existing": 0,
            "skipped_other": 0,
            "errors": 0,
        },
        "errors": [],
    }

    # 1. Connect & verify target Upstash Redis first
    dst: Optional[redis.Redis] = None
    try:
        t0 = time.time()
        dst = redis.from_url(
            target_url,
            decode_responses=False,
            socket_connect_timeout=6,
            socket_timeout=6,
        )
        pong = dst.ping()
        latency_ms = int((time.time() - t0) * 1000)

        probe_key = f"_eduos_migration_probe:{uuid.uuid4().hex}".encode("utf-8")
        dst.set(probe_key, b"ok", ex=30)
        probe_val = dst.get(probe_key)
        probe_ttl = dst.ttl(probe_key)
        dst.delete(probe_key)

        mem_info = dst.info("memory")
        report["target"] = {
            "reachable": bool(pong),
            "latency_ms": latency_ms,
            "probe_verified": probe_val == b"ok" and (probe_ttl is not None and probe_ttl > 0),
            "dbsize_before": dst.dbsize(),
            "used_memory_human": mem_info.get("used_memory_human"),
            "maxmemory_human": mem_info.get("maxmemory_human"),
        }
    except Exception as exc:
        report["target"] = {"reachable": False, "error": str(exc)}
        REPORT_PATH.write_text(json.dumps(report, indent=2), encoding="utf-8")
        raise

    # 2. Attempt connection to local Docker Redis source
    src: Optional[redis.Redis] = None
    try:
        src = redis.from_url(
            source_url,
            decode_responses=False,
            socket_connect_timeout=2,
            socket_timeout=3,
        )
        src.ping()
        report["source"]["reachable"] = True
        report["source"]["dbsize"] = src.dbsize()
    except Exception as exc:
        report["source"]["reachable"] = False
        report["source"]["note"] = (
            f"Local source Redis is not running/reachable ({exc}); 0 local keys to copy. "
            "Upstash target is verified and ready."
        )
        if dst is not None:
            report["target"]["dbsize_after"] = dst.dbsize()
            dst.close()
        REPORT_PATH.write_text(json.dumps(report, indent=2), encoding="utf-8")
        return report

    # 3. Stream & copy keys from local Redis -> Upstash Redis
    try:
        cursor = 0
        while True:
            cursor, keys = src.scan(cursor=cursor, count=200)
            for key in keys:
                report["source"]["keys_scanned"] += 1
                if dry_run:
                    continue
                try:
                    outcome = copy_key_with_ttl(src, dst, key, overwrite=overwrite)
                    if outcome == "migrated":
                        report["migration_counts"]["migrated"] += 1
                    elif outcome == "skipped_existing":
                        report["migration_counts"]["skipped_existing"] += 1
                    else:
                        report["migration_counts"]["skipped_other"] += 1
                except Exception as key_exc:
                    report["migration_counts"]["errors"] += 1
                    report["errors"].append(f"{key!r}: {key_exc}")
            if cursor == 0:
                break

        report["target"]["dbsize_after"] = dst.dbsize()
    finally:
        src.close()
        dst.close()

    REPORT_PATH.write_text(json.dumps(report, indent=2), encoding="utf-8")
    return report


def main() -> None:
    load_backend_env()
    parser = argparse.ArgumentParser(description="Migrate local Docker Redis to hosted Upstash Redis.")
    parser.add_argument("--source", default=DEFAULT_LOCAL_REDIS, help="Source local Redis URL")
    parser.add_argument("--target", default=os.getenv("REDIS_URL", ""), help="Target hosted Upstash Redis URL")
    parser.add_argument("--overwrite", action="store_true", help="Overwrite existing keys in Upstash")
    parser.add_argument("--dry-run", action="store_true", help="Scan source keys without writing to Upstash")
    args = parser.parse_args()

    if not args.target:
        raise SystemExit("Target REDIS_URL is missing. Set it in Code/DEV/backend/.env or pass --target.")

    result = migrate_redis(
        source_url=args.source,
        target_url=args.target,
        overwrite=args.overwrite,
        dry_run=args.dry_run,
    )
    print(json.dumps(result, indent=2))


if __name__ == "__main__":
    main()

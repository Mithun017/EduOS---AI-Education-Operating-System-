import os
import sys
import time
import json
import urllib.request
import urllib.parse
import urllib.error
from pathlib import Path

if str(Path(__file__).parent) not in sys.path:
    sys.path.insert(0, str(Path(__file__).parent))

from db_diagnostics import (
    inspect_cloudinary_storage,
    inspect_database,
    inspect_redis,
    load_env_vars,
)

# Color terminal output formatting
GREEN = "\033[92m"
RED = "\033[91m"
YELLOW = "\033[93m"
CYAN = "\033[96m"
BOLD = "\033[1m"
RESET = "\033[0m"

def load_env():
    """Locate and load .env file from local or backend directory."""
    env_path = load_env_vars()
    if env_path:
        print(f"{CYAN}Loading environment variables from: {env_path}{RESET}")
    else:
        print(f"{YELLOW}Warning: No .env file found in search paths. Reading system environment variables.{RESET}")

def test_nvidia_nim():
    """Test Priority 1: NVIDIA NIM API Key."""
    key = os.getenv("NVIDIA_NIM_API_KEY")
    base_url = os.getenv("NVIDIA_NIM_BASE_URL", "https://integrate.api.nvidia.com/v1")
    if not key:
        return "SKIPPED", "NVIDIA_NIM_API_KEY is not set in .env", 0

    url = f"{base_url.rstrip('/')}/models"
    headers = {
        "Authorization": f"Bearer {key}",
        "User-Agent": "EduOS-Diagnostic/1.0"
    }

    start = time.time()
    try:
        req = urllib.request.Request(url, headers=headers, method="GET")
        with urllib.request.urlopen(req, timeout=12) as resp:
            latency = int((time.time() - start) * 1000)
            if resp.status == 200:
                return "PASS", f"NVIDIA NIM responding OK ({latency}ms)", latency
            return "FAIL", f"HTTP Status {resp.status}", latency
    except urllib.error.HTTPError as e:
        latency = int((time.time() - start) * 1000)
        return "FAIL", f"HTTP Error {e.code}: {e.reason}", latency
    except Exception as e:
        latency = int((time.time() - start) * 1000)
        return "FAIL", str(e), latency

def test_groq():
    """Test Priority 2: Groq API Key."""
    key = os.getenv("GROQ_API_KEY")
    if not key:
        return "SKIPPED", "GROQ_API_KEY is not set in .env", 0

    url = "https://api.groq.com/openai/v1/models"
    headers = {
        "Authorization": f"Bearer {key}",
        "User-Agent": "EduOS-Diagnostic/1.0"
    }

    start = time.time()
    try:
        req = urllib.request.Request(url, headers=headers, method="GET")
        with urllib.request.urlopen(req, timeout=10) as resp:
            latency = int((time.time() - start) * 1000)
            if resp.status == 200:
                return "PASS", f"Groq LLM responding OK ({latency}ms)", latency
            return "FAIL", f"HTTP Status {resp.status}", latency
    except urllib.error.HTTPError as e:
        latency = int((time.time() - start) * 1000)
        return "FAIL", f"HTTP Error {e.code}: {e.reason}", latency
    except Exception as e:
        latency = int((time.time() - start) * 1000)
        return "FAIL", str(e), latency

def test_gemini():
    """Test Priority 3: Google Gemini API Key."""
    key = os.getenv("GOOGLE_GEMINI_API_KEY")
    if not key:
        return "SKIPPED", "GOOGLE_GEMINI_API_KEY is not set in .env", 0

    url = f"https://generativelanguage.googleapis.com/v1beta/models?key={key}"
    start = time.time()
    try:
        req = urllib.request.Request(url, method="GET")
        with urllib.request.urlopen(req, timeout=10) as resp:
            latency = int((time.time() - start) * 1000)
            if resp.status == 200:
                return "PASS", f"Gemini API responding OK ({latency}ms)", latency
            return "FAIL", f"HTTP Status {resp.status}", latency
    except urllib.error.HTTPError as e:
        latency = int((time.time() - start) * 1000)
        return "FAIL", f"HTTP Error {e.code}: {e.reason}", latency
    except Exception as e:
        latency = int((time.time() - start) * 1000)
        return "FAIL", str(e), latency

def test_tavily():
    """Test Tavily Web Search Intelligence Key."""
    key = os.getenv("TAVILY_API_KEY")
    if not key:
        return "SKIPPED", "TAVILY_API_KEY is not set in .env", 0

    url = "https://api.tavily.com/search"
    headers = {"Content-Type": "application/json"}
    payload = json.dumps({
        "api_key": key,
        "query": "EduOS AI Education",
        "max_results": 1
    }).encode("utf-8")

    start = time.time()
    try:
        req = urllib.request.Request(url, data=payload, headers=headers, method="POST")
        with urllib.request.urlopen(req, timeout=10) as resp:
            latency = int((time.time() - start) * 1000)
            if resp.status == 200:
                return "PASS", f"Tavily Search API responding OK ({latency}ms)", latency
            return "FAIL", f"HTTP Status {resp.status}", latency
    except urllib.error.HTTPError as e:
        latency = int((time.time() - start) * 1000)
        return "FAIL", f"HTTP Error {e.code}: {e.reason}", latency
    except Exception as e:
        latency = int((time.time() - start) * 1000)
        return "FAIL", str(e), latency

def test_cloudinary():
    """Test Cloudinary Storage Credentials and remaining quota."""
    res = inspect_cloudinary_storage()
    return res["status"], res["message"], res.get("latency_ms", 0)


def test_online_database():
    """Test online database connectivity, used/remaining storage, and pgvector readiness."""
    db = inspect_database()
    if db["status"] != "PASS":
        return db["status"], db["message"], db.get("latency_ms", 0), db

    storage = db.get("storage", {})
    used_human = storage.get("used_human", "N/A")
    rem_human = storage.get("remaining_human")
    quota_mb = storage.get("quota_mb")
    used_pct = storage.get("used_percent")

    storage_summary = f"Used: {used_human}"
    if rem_human and quota_mb:
        storage_summary += f" / {quota_mb:.0f} MB (Left: {rem_human}, {used_pct}%)"

    vec = db.get("vectors", {})
    vec_summary = (
        f"pgvector v{vec['extension_version']} ({vec.get('total_populated_vectors', 0)}/{vec.get('total_rows', 0)} populated)"
        if vec.get("extension_installed")
        else "pgvector NOT installed"
    )
    msg = f"{db['message']} | {storage_summary} | {vec_summary}"
    return "PASS", msg, db.get("latency_ms", 0), db


def test_redis_cache():
    """Test Redis cache connectivity and memory usage."""
    res = inspect_redis()
    return res["status"], res["message"], res.get("latency_ms", 0)


def print_database_and_vector_report(db: dict):
    """Print detailed database storage breakdown and pgvector inspection."""
    print(f"\n{BOLD}{CYAN}--- Database Storage & Vector (pgvector) Report ---{RESET}")
    print(f"  Provider      : {db.get('provider')} ({'Online' if db.get('is_online') else 'Local'})")
    print(f"  Target        : {db.get('masked_url')}")
    print(f"  Version       : {db.get('version', 'N/A')} | Active Conns: {db.get('active_connections', 'N/A')}")

    storage = db.get("storage", {})
    print(f"  Storage Used  : {storage.get('used_human', 'N/A')} ({storage.get('used_mb', 'N/A')} MB)")
    if storage.get("quota_mb"):
        print(
            f"  Storage Left  : {GREEN}{storage.get('remaining_human')}{RESET} "
            f"({storage.get('remaining_mb')} MB of {storage.get('quota_mb')} MB quota — {storage.get('used_percent')}% used)"
        )
    print(f"  Quota Source  : {storage.get('quota_source', 'N/A')}")

    tables = db.get("tables", [])[:8]
    if tables:
        print(f"\n  Top Public Tables (by total size):")
        for tbl in tables:
            print(f"    - {tbl['table']:<24} rows={tbl['est_rows']:<6} size={tbl['total_human']}")

    vec = db.get("vectors", {})
    print(f"\n  Vector Engine : {'pgvector v' + str(vec.get('extension_version')) if vec.get('extension_installed') else 'Not Installed'}")
    print(f"  Query Check   : {vec.get('query_smoke_detail', 'N/A')}")
    cols = vec.get("columns", [])
    if cols:
        print(f"  Vector Columns ({len(cols)}):")
        for c in cols:
            print(
                f"    - {c['schema']}.{c['table']}.{c['column']} ({c['type']}): "
                f"populated={c['populated_vectors']}/{c['total_rows']} "
                f"(missing={c['missing_vectors']}, payload={c['est_vector_payload_human']})"
            )
    else:
        print("  Vector Columns: None discovered")
    idxs = vec.get("indexes", [])
    print(f"  Vector Indexes: {len(idxs)} ({', '.join(i['index'] for i in idxs) if idxs else 'None — exact sequential scan'})")

def main():
    print(f"\n{BOLD}{CYAN}============================================================{RESET}")
    print(f"{BOLD}{CYAN}      EduOS AI & Storage Provider Health Diagnostic       {RESET}")
    print(f"{BOLD}{CYAN}============================================================{RESET}\n")

    load_env()

    tests = [
        ("NVIDIA NIM LLM (Priority 1)", test_nvidia_nim),
        ("Groq LLM (Priority 2)", test_groq),
        ("Google Gemini (Priority 3)", test_gemini),
        ("Tavily Web Search Intelligence", test_tavily),
        ("Cloudinary Object Storage", test_cloudinary),
        ("Redis Cache / Rate-Limiter", test_redis_cache),
    ]

    results = []
    total_pass = 0
    total_checks = len(tests) + 1

    for name, test_func in tests:
        print(f"Testing {BOLD}{name}{RESET}...", end=" ", flush=True)
        status, details, latency = test_func()
        results.append((name, status, details, latency))

        if status == "PASS":
            print(f"[{GREEN}{BOLD}PASS{RESET}] - {details}")
            total_pass += 1
        elif status == "FAIL":
            print(f"[{RED}{BOLD}FAIL{RESET}] - {details}")
        else:
            print(f"[{YELLOW}{BOLD}SKIP{RESET}] - {details}")

    print(f"Testing {BOLD}Online Database, Storage & Vectors{RESET}...", end=" ", flush=True)
    db_status, db_details, db_latency, db_report = test_online_database()
    if db_status == "PASS":
        print(f"[{GREEN}{BOLD}PASS{RESET}] - {db_details}")
        total_pass += 1
        print_database_and_vector_report(db_report)
    elif db_status == "FAIL":
        print(f"[{RED}{BOLD}FAIL{RESET}] - {db_details}")
    else:
        print(f"[{YELLOW}{BOLD}SKIP{RESET}] - {db_details}")

    print(f"\n{BOLD}{CYAN}============================================================{RESET}")
    print(f"{BOLD}Diagnostic Summary: {GREEN}{total_pass}/{total_checks} Checks Passed{RESET}")
    print(f"{BOLD}{CYAN}============================================================{RESET}\n")

if __name__ == "__main__":
    main()

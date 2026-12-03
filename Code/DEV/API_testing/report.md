# EduOS API & Module Diagnostic Report

**Generated:** 2026-12-04 02:17 IST  
**Scope:** Backend (`Code/DEV/backend`), Frontend (`Code/DEV/frontend`), External AI/Storage Integrations (`Code/DEV/API_testing/test_all_apis.py`), Database & Cache Services, and Test/Build Suites.

---

## Executive Summary

| Area | Status | Notes |
| :--- | :--- | :--- |
| **Backend Test Suite (`venv` pytest)** | **PASS (44/44)** | All 44 automated tests pass with 4 non-fatal warnings. |
| **Frontend Type-Check & Build** | **PASS** | `npx tsc -b` and `vite build` succeed with exit code `0` (chunk-size warning > 500 kB). |
| **Live FastAPI Server (`localhost:8000`)** | **HEALTHY** | `/health` returns `{"status":"healthy","version":"1.0.0"}`; 36 HTTP OpenAPI paths + 1 WS route mounted. |
| **SQLite Database (`eduos.db`)** | **PASS** | `SELECT 1` succeeds via `sqlite+aiosqlite:///./eduos.db`. |
| **External APIs (`test_all_apis.py`)** | **PARTIAL (3/5)** | **NVIDIA NIM, Tavily, Cloudinary PASS**; **Groq & Google Gemini FAIL with HTTP 401 Unauthorized**. |
| **Redis (`localhost:6379/0`)** | **OFFLINE** | `TimeoutError` connecting to Redis; app falls back gracefully without Redis. |

---

## 1. Critical & High-Priority Issues

### 1.1 Groq & Google Gemini API Keys Failing (`HTTP 401 Unauthorized`)
Running `Code/DEV/API_testing/test_all_apis.py` against the live external endpoints using `Code/DEV/backend/.env`:
- **NVIDIA NIM (Priority 1):** **PASS** (`140 ms`)
- **Groq LLM (Priority 2):** **FAIL — `HTTP Error 401: Unauthorized`**
- **Google Gemini (Priority 3):** **FAIL — `HTTP Error 401: Unauthorized`** (`.env` currently has a key starting with `AQ.Ab8RN6...` rather than a valid Gemini API key)
- **Tavily Web Search:** **PASS** (`1828 ms`)
- **Cloudinary Storage (`nq0t4t8k`):** **PASS** (`898 ms`)

**Impact:** Primary AI inference works via NVIDIA NIM (Priority 1), and web search/file storage work, **but automatic LLM fallback to Groq (Priority 2) and Google Gemini (Priority 3) fails with 401** if NVIDIA NIM is rate-limited or times out (leaving only heuristic fallback responses).  
**Action:** Update `GROQ_API_KEY` and `GOOGLE_GEMINI_API_KEY` in `Code/DEV/backend/.env` (or via `/admin` → **API & Keys** → **Test**).

### 1.2 Redis Not Running Locally (`TimeoutError`)
- Checking `settings.REDIS_URL` (`redis://localhost:6379/0`) raises `TimeoutError: Timeout connecting to server`.
- **Impact:** `AIOrchestrator` handles `redis_client=None` gracefully, so core flows still run, **but distributed per-institution rate limiting, circuit-breaker cooldown state, and Redis-backed refresh token revocation are inactive**.  
- **Action:** Start Redis locally (or configure a hosted `REDIS_URL`) if rate limiting or refresh-token revocation is required.

---

## 2. API Route & Frontend-Backend Alignment Issues

### 2.1 Canvas Plot Endpoint (`POST /api/v1/canvas/{session_id}/plot`) — **RESOLVED**
- Implemented `POST /api/v1/canvas/{session_id}/plot` in `Code/DEV/backend/app/features/canvas/router.py` using a safe AST-based math evaluator (`PlotRequest` → `PlotResponse` with `chart_type`, `labels`, `series`) and aligned `plotFormula()` in `Code/DEV/frontend/src/lib/api.ts` (`sessionId || "local-board"`, optional `Authorization` header).
- Verified with unit tests covering valid curves (`y = x^2 + 2x`), invalid equations (`A = B`), and unsafe expression rejection (`400`).

### 2.2 All Frontend & Backend Endpoints Verified Present
All HTTP and WebSocket endpoints referenced by `Code/DEV/frontend/src/` match the 36 OpenAPI paths and `/ws/classroom/{room_id}` route on the backend:
- **Auth:** `/api/v1/auth/login`, `/room-teacher`, `/refresh-session`, `/change-password`, `/admin-bootstrap-status`, `/admin-bootstrap`
- **Academic:** `/api/v1/academic/context`
- **Admin:** `/api/v1/admin/users`, `/bulk-students`, `/bulk-parse-file`, `/bulk-template`, `/users/{user_id}`, `/users/{user_id}/reset-password`, `/monitoring`, `/classrooms/{room_id}/close`, `/api-config`, `/api-config/test`
- **Canvas:** `/api/v1/canvas/session`, `/{session_id}`, `/{session_id}/objects`, `/{session_id}/recognize-formula`, `/{session_id}/plot`, `/web-search`, `/visualize`, `/knowledge-graph`, `/ask-about-canvas`, `/telemetry-heartbeat`
- **Classroom & Assistants:** `/api/v1/classroom/create`, `/lookup`, `/lookup-student`, `/verify-student`, `/upload-document`, `/ws/classroom/{room_id}`, `/api/v1/teacher-assistant/ask`, `/api/v1/student-assistant/ask` (plus WS `/api/v1/{mode}-assistant/ws/{conversation_id}`)

---

## 3. Python Module, Dependency & Environment Issues

### 3.1 Missing `openpyxl` in `requirements.txt` & Missing `xlrd`
- `openpyxl` (`3.1.5`) is installed inside `Code/DEV/backend/venv` and required by `/api/v1/admin/users/bulk-parse-file` and `/bulk-template` (`.xlsx` / `.xlsm`), **but it is not listed in `Code/DEV/backend/requirements.txt`**. Recreating the environment from `requirements.txt` alone would break `.xlsx` import/export.
- `xlrd` is not installed (`No module named 'xlrd'`). Legacy binary `.xls` uploads will fail unless converted to `.xlsx`/`.csv` (the Admin UI already specifies `.xlsx, .xlsm, .csv, .tsv, .json, .txt`).

### 3.2 Global Python vs `backend\venv` Compatibility Mismatch
- Running `pytest` using the global Python 3.10 environment fails during test collection on `tests/test_canvas_ocr.py` and `tests/test_ws_auth.py` with:
  `TypeError: Client.__init__() got an unexpected keyword argument 'app'` (caused by a newer global `httpx` version incompatible with Starlette's `TestClient` in global site-packages).
- Running via `Code\DEV\backend\venv\Scripts\pytest.exe` works cleanly (**43 passed**). Always invoke Python/Uvicorn/Pytest via `backend\venv`.

### 3.3 Deprecated Packages & Runtime Warnings
1. **`google.generativeai` (`0.8.6`) End-of-Life `FutureWarning`:** Google deprecated `google-generativeai` in favor of `google-genai`.
2. **`google.api_core` Python `3.10.11` `FutureWarning`:** Google API Core notes Python 3.10 is nearing end of support (recommends Python 3.11+).
3. **`StarletteDeprecationWarning` in `tests/test_rag_pipeline.py:31`:** `HTTP_413_REQUEST_ENTITY_TOO_LARGE` is deprecated in favor of `HTTP_413_CONTENT_TOO_LARGE`.
4. **Test DB Side-Effects (`SAWarning` & Stray Test Rows in `eduos.db`):** WebSocket tests (`test_classroom_collaboration.py`) use `AsyncSessionLocal()` directly inside `main.py` rather than the overridden `get_db` dependency, which leaves non-checked-in `aiosqlite` connection GC warnings and inserts test `LiveClassroom` rows (e.g., `ROOM-5539`, `ROOM-CHAT`) into `Code/DEV/backend/eduos.db`.

---

## 4. Security, Configuration & Build Observations

### 4.1 Security & Middleware Notes (Dev vs Production)
- **CORS (`Code/DEV/backend/app/main.py:30-36`):** Configured with `allow_origins=["*"]` and `allow_credentials=True`. Acceptable for local/LAN prototyping (`Deploy.bat`), but should be restricted to explicit frontend domains before production deployment.
- **Demo Token Fallback (`Code/DEV/backend/app/core/security.py:93-106`):** `require_strict_token_payload` and `require_admin` strictly enforce valid JWTs, while `get_current_token_payload` still falls back to `user-demo-001` / `demo-inst-001` when no token or a mock token (`jwt-token-*`, `mock*`) is passed. That preserves `/teacher` instant demo mode, but should be disabled in strict multi-tenant production.
- **Database Engine:** Currently runs on local SQLite (`sqlite+aiosqlite:///./eduos.db`), which works for single-instance deployment (`DB_CHECK: 1`), whereas `config.py` defaults to PostgreSQL + `pgvector` for production scale.

### 4.2 Frontend Build Bundle Size (`vite build`)
- `npx tsc -b` passes with zero errors and `vite build` completes cleanly in `1.54 s`.
- Vite emits a chunk-size warning:
  - `dist/assets/index-*.js`: **2,159.58 kB** (`588.91 kB` gzipped) — exceeds the 500 kB threshold because large libraries (`echarts`, `three`, `pdfjs-dist`, etc.) are bundled into the entry chunk.
  - `dist/assets/pdf.worker.min-*.mjs`: **1,265.41 kB**.
- **Recommendation:** Add `build.rollupOptions.output.manualChunks` (or lazy `React.lazy()` route/feature splitting for `/admin`, 3D Knowledge Graph, and PDF viewer) to reduce initial load size.

---

## 5. Recommended Action Checklist

1. **Replace invalid `GROQ_API_KEY` and `GOOGLE_GEMINI_API_KEY`** in `Code/DEV/backend/.env` so LLM Priority 2 & 3 fallbacks succeed (`HTTP 200` instead of `401`).
2. **Add `openpyxl>=3.1.0`** (and `xlrd>=2.0.1` if `.xls` support is desired) to `Code/DEV/backend/requirements.txt`.
3. ~~Clean up or implement `/api/v1/canvas/{session_id}/plot`~~ — **Done** (implemented safely in `canvas/router.py` and aligned in `api.ts`).
4. **Always run backend & tests with `Code\DEV\backend\venv\Scripts\python.exe`** (and clean test rows from `eduos.db` before demos).
5. **Before production release:** Enable Redis, switch `DATABASE_URL` to PostgreSQL + `pgvector`, restrict CORS `allow_origins`, remove the prototype mock token fallback in `get_current_token_payload`, and split large frontend vendor chunks in `vite.config.ts`.

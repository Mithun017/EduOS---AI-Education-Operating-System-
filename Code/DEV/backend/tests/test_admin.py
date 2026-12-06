from unittest.mock import AsyncMock
import pytest
import pytest_asyncio
from fastapi.testclient import TestClient
from sqlalchemy.ext.asyncio import create_async_engine, AsyncSession, async_sessionmaker

from app.main import app
from app.db.session import get_db
from app.db.models import Base, Institution, User, UserRole, Conversation, Message, ResponseMode
from app.core.security import get_password_hash, create_access_token

TEST_DATABASE_URL = "sqlite+aiosqlite:///:memory:"


@pytest_asyncio.fixture
async def admin_db_session():
    engine = create_async_engine(TEST_DATABASE_URL, echo=False)
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    session_factory = async_sessionmaker(bind=engine, class_=AsyncSession, expire_on_commit=False)

    async with session_factory() as session:
        inst_a = Institution(id="inst_a", name="College A")
        inst_b = Institution(id="inst_b", name="College B")
        pw_hash = get_password_hash("adminpass123")

        admin_a = User(
            id="admin_a",
            institution_id="inst_a",
            email="admin@a.edu",
            hashed_password=pw_hash,
            full_name="Admin A",
            role=UserRole.SUPER_ADMIN,
        )
        teacher_a = User(
            id="teacher_a",
            institution_id="inst_a",
            email="teacher@a.edu",
            hashed_password=pw_hash,
            full_name="Teacher A",
            role=UserRole.TEACHER,
        )
        student_b = User(
            id="student_b",
            institution_id="inst_b",
            email="student@b.edu",
            hashed_password=pw_hash,
            full_name="Student B",
            role=UserRole.STUDENT,
        )
        conv_a = Conversation(
            id="conv_a",
            institution_id="inst_a",
            user_id="teacher_a",
            role=UserRole.TEACHER,
            mode="teacher",
        )
        msg_a = Message(
            id="msg_a",
            conversation_id="conv_a",
            institution_id="inst_a",
            sender="assistant",
            content="SECRET_PRIVATE_CONTENT",
            response_mode=ResponseMode.HYBRID,
            provider_used="nvidia_nim",
            tokens_used=42,
            latency_ms=320,
        )
        session.add_all([inst_a, inst_b, admin_a, teacher_a, student_b, conv_a, msg_a])
        await session.commit()

    async def override_get_db():
        async with session_factory() as db:
            yield db

    app.dependency_overrides[get_db] = override_get_db
    yield
    app.dependency_overrides.clear()
    await engine.dispose()


def _token_for(user_id: str, inst_id: str, role: str, email: str) -> str:
    return create_access_token({
        "sub": user_id,
        "institution_id": inst_id,
        "role": role,
        "email": email,
    })


def test_admin_endpoints_reject_unauthenticated_and_non_admin(admin_db_session):
    client = TestClient(app)

    # Unauthenticated
    assert client.get("/api/v1/admin/users").status_code == 401
    # Mock/demo token must be rejected by strict admin guard
    assert client.get(
        "/api/v1/admin/users",
        headers={"Authorization": "Bearer jwt-token-val-12345"},
    ).status_code == 401

    # Teacher JWT rejected with 403
    teacher_token = _token_for("teacher_a", "inst_a", "teacher", "teacher@a.edu")
    assert client.get(
        "/api/v1/admin/users",
        headers={"Authorization": f"Bearer {teacher_token}"},
    ).status_code == 403


def test_admin_create_user_temp_password_and_student_login_flow(admin_db_session):
    client = TestClient(app)
    admin_token = _token_for("admin_a", "inst_a", "super_admin", "admin@a.edu")
    headers = {"Authorization": f"Bearer {admin_token}"}

    # 1. Create student with auto-generated temp password
    res = client.post(
        "/api/v1/admin/users",
        headers=headers,
        json={"full_name": "Priya Patel", "email": "priya@a.edu", "role": "student"},
    )
    assert res.status_code == 201
    data = res.json()
    temp_pw = data["temp_password"]
    student_id = data["user"]["id"]
    assert data["user"]["must_change_password"] is True
    assert len(temp_pw) >= 8

    # 2. Student logs in with email & temp password
    login_res = client.post(
        "/api/v1/auth/login",
        json={"email": "priya@a.edu", "password": temp_pw},
    )
    assert login_res.status_code == 200
    login_body = login_res.json()
    assert login_body["role"] == "student"
    assert login_body["must_change_password"] is True
    student_jwt = login_body["access_token"]

    # 3. Student changes temporary password
    cp_res = client.post(
        "/api/v1/auth/change-password",
        headers={"Authorization": f"Bearer {student_jwt}"},
        json={"current_password": temp_pw, "new_password": "MyNewPassword99!"},
    )
    assert cp_res.status_code == 200

    # 4. Login with new password -> must_change_password is False
    login_res2 = client.post(
        "/api/v1/auth/login",
        json={"email": "priya@a.edu", "password": "MyNewPassword99!"},
    )
    assert login_res2.status_code == 200
    assert login_res2.json()["must_change_password"] is False

    # 5. Revoke access -> login blocked with 403
    revoke_res = client.patch(
        f"/api/v1/admin/users/{student_id}",
        headers=headers,
        json={"is_active": False},
    )
    assert revoke_res.status_code == 200
    assert revoke_res.json()["is_active"] is False

    blocked_res = client.post(
        "/api/v1/auth/login",
        json={"email": "priya@a.edu", "password": "MyNewPassword99!"},
    )
    assert blocked_res.status_code == 403

    # 6. Re-grant access & reset password
    client.patch(f"/api/v1/admin/users/{student_id}", headers=headers, json={"is_active": True})
    reset_res = client.post(f"/api/v1/admin/users/{student_id}/reset-password", headers=headers)
    assert reset_res.status_code == 200
    new_temp = reset_res.json()["temp_password"]
    assert client.post("/api/v1/auth/login", json={"email": "priya@a.edu", "password": new_temp}).status_code == 200


def test_admin_bulk_students_and_tenant_isolation(admin_db_session):
    client = TestClient(app)
    admin_token = _token_for("admin_a", "inst_a", "super_admin", "admin@a.edu")
    headers = {"Authorization": f"Bearer {admin_token}"}

    bulk_res = client.post(
        "/api/v1/admin/users/bulk-students",
        headers=headers,
        json={
            "students": [
                {"full_name": "Alex One", "email": "alex1@a.edu"},
                {"full_name": "Teacher Dup", "email": "teacher@a.edu"},
            ]
        },
    )
    assert bulk_res.status_code == 201
    b = bulk_res.json()
    assert b["created_count"] == 1
    assert b["skipped_count"] == 1

    # Tenant isolation: inst_a admin must not see or modify inst_b student
    users = client.get("/api/v1/admin/users", headers=headers).json()
    assert all(u["email"] != "student@b.edu" for u in users)
    assert client.delete("/api/v1/admin/users/student_b", headers=headers).status_code == 404


def test_admin_monitoring_preserves_privacy(admin_db_session):
    client = TestClient(app)
    admin_token = _token_for("admin_a", "inst_a", "super_admin", "admin@a.edu")
    res = client.get("/api/v1/admin/monitoring", headers={"Authorization": f"Bearer {admin_token}"})
    assert res.status_code == 200
    body = res.json()
    assert body["institution_id"] == "inst_a"
    assert body["summary"]["total_ai_messages"] == 1
    assert body["summary"]["total_tokens_used"] == 42
    # Must never leak message text content in monitoring response
    assert "SECRET_PRIVATE_CONTENT" not in res.text


@pytest.mark.asyncio
async def test_admin_bootstrap_only_when_no_admin_exists():
    engine = create_async_engine(TEST_DATABASE_URL, echo=False)
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    session_factory = async_sessionmaker(bind=engine, class_=AsyncSession, expire_on_commit=False)

    async def override_get_db():
        async with session_factory() as db:
            yield db

    app.dependency_overrides[get_db] = override_get_db
    try:
        client = TestClient(app)
        assert client.get("/api/v1/auth/admin-bootstrap-status").json()["needs_setup"] is True

        created = client.post(
            "/api/v1/auth/admin-bootstrap",
            json={"full_name": "Founder Admin", "email": "founder@college.edu", "password": "StrongPassword1!"},
        )
        assert created.status_code == 201
        assert created.json()["role"] == "super_admin"

        # Once an admin exists, status is False and bootstrap is locked (403)
        assert client.get("/api/v1/auth/admin-bootstrap-status").json()["needs_setup"] is False
        locked = client.post(
            "/api/v1/auth/admin-bootstrap",
            json={"full_name": "Hacker", "email": "hacker@college.edu", "password": "StrongPassword1!"},
        )
        assert locked.status_code == 403
    finally:
        app.dependency_overrides.clear()
        await engine.dispose()


def test_admin_api_config_masks_secrets_and_updates_safely(tmp_path, monkeypatch, admin_db_session):
    from app.features.admin import config_manager, router as admin_router
    from app.core.config import settings

    temp_env = tmp_path / ".env"
    temp_env.write_text("# test env\nGROQ_API_KEY=old_key_123456\n", encoding="utf-8")
    monkeypatch.setattr(config_manager, "ENV_FILE_PATH", temp_env)
    monkeypatch.setattr(admin_router, "init_redis", AsyncMock(return_value=None))

    orig_groq = settings.GROQ_API_KEY
    orig_redis = settings.REDIS_URL
    orig_rl = settings.RATE_LIMIT_REQUESTS_PER_MINUTE
    orig_app_env = settings.APP_ENV
    orig_app_port = settings.APP_PORT
    try:
        client = TestClient(app)
        # Unauthenticated must fail
        assert client.get("/api/v1/admin/api-config").status_code == 401

        admin_token = _token_for("admin_a", "inst_a", "super_admin", "admin@a.edu")
        headers = {"Authorization": f"Bearer {admin_token}"}

        # Update Groq key, Redis URL, and rate limit (persisted encrypted to DB `api-keys`, NOT .env)
        put_res = client.put(
            "/api/v1/admin/api-config",
            headers=headers,
            json={
                "GROQ_API_KEY": "gsk_super_secret_key_9999",
                "REDIS_URL": "rediss://default:secret_redis_tok@example.upstash.io:6379",
                "RATE_LIMIT_REQUESTS_PER_MINUTE": 250,
            },
        )
        assert put_res.status_code == 200
        assert "gsk_super_secret_key_9999" not in put_res.text
        assert "secret_redis_tok" not in put_res.text
        assert put_res.json()["source"] == "database"
        assert put_res.json()["table_name"] == "api-env"
        assert put_res.json()["can_reveal_secrets"] is True
        assert put_res.json()["can_edit_core_settings"] is True
        assert settings.GROQ_API_KEY == "gsk_super_secret_key_9999"
        assert settings.REDIS_URL == "rediss://default:secret_redis_tok@example.upstash.io:6379"
        assert settings.RATE_LIMIT_REQUESTS_PER_MINUTE == 250
        env_contents = temp_env.read_text(encoding="utf-8")
        assert "gsk_super_secret_key_9999" not in env_contents
        assert "secret_redis_tok" not in env_contents

        get_res = client.get("/api/v1/admin/api-config", headers=headers)
        assert get_res.status_code == 200
        assert "gsk_super_secret_key_9999" not in get_res.text
        assert "secret_redis_tok" not in get_res.text
        groq_entry = [p for p in get_res.json()["providers"] if p["id"] == "groq"][0]
        assert groq_entry["is_set"] is True
        assert groq_entry["masked_key"] == "gsk_••••9999"
        redis_entry = get_res.json()["redis"]
        assert redis_entry["is_set"] is True
        assert redis_entry["tls"] is True
        assert redis_entry["is_hosted"] is True
        assert "example.upstash.io" in redis_entry["masked_url"]
        assert "secret_redis_tok" not in redis_entry["masked_url"]

        # Super Admin can decrypt & view key; college_admin is forbidden (403)
        college_token = _token_for("admin_c", "inst_a", "college_admin", "cadmin@a.edu")
        c_headers = {"Authorization": f"Bearer {college_token}"}
        assert client.post("/api/v1/admin/api-config/reveal", headers=c_headers, json={"key_name": "GROQ_API_KEY"}).status_code == 403
        assert client.put("/api/v1/admin/api-config", headers=c_headers, json={"APP_PORT": 9000}).status_code == 403
        core_put = client.put("/api/v1/admin/api-config", headers=headers, json={"APP_ENV": "production", "APP_PORT": 8080})
        assert core_put.status_code == 200
        assert settings.APP_ENV == "production"
        assert settings.APP_PORT == 8080
        rev_res = client.post("/api/v1/admin/api-config/reveal", headers=headers, json={"key_name": "GROQ_API_KEY"})
        assert rev_res.status_code == 200
        assert rev_res.json()["plaintext_value"] == "gsk_super_secret_key_9999"

        # Change encryption algorithm/strength & time frame + rotate keys
        enc_res = client.put(
            "/api/v1/admin/api-config/encryption",
            headers=headers,
            json={
                "algorithm": "ChaCha20-Poly1305",
                "kdf_iterations": 100000,
                "auto_rotate_interval_hours": 24,
                "reencrypt_now": True,
            },
        )
        assert enc_res.status_code == 200
        assert enc_res.json()["policy"]["algorithm"] == "ChaCha20-Poly1305"
        assert enc_res.json()["policy"]["strength"] == "ultra"
        assert enc_res.json()["policy"]["auto_rotate_interval_hours"] == 24
        assert enc_res.json()["policy"]["current_key_version"] == 2
        assert enc_res.json()["rotated_keys_count"] >= 3

        rot_res = client.post("/api/v1/admin/api-config/rotate", headers=headers, json={})
        assert rot_res.status_code == 200
        assert rot_res.json()["policy"]["current_key_version"] == 3

        # Decryption still returns exact plaintext after algorithm upgrade & rotation
        rev_after = client.post("/api/v1/admin/api-config/reveal", headers=headers, json={"key_name": "REDIS_URL"})
        assert rev_after.status_code == 200
        assert rev_after.json()["plaintext_value"] == "rediss://default:secret_redis_tok@example.upstash.io:6379"
        assert rev_after.json()["encryption_algorithm"] == "ChaCha20-Poly1305"
        assert rev_after.json()["key_version"] == 3

        # Unauthenticated status check must fail; authenticated returns statuses map
        assert client.get("/api/v1/admin/api-config/status").status_code == 401
        monkeypatch.setattr(
            config_manager,
            "test_provider_connection",
            AsyncMock(return_value={"provider": "mock", "status": "ok", "latency_ms": 12, "detail": "OK"}),
        )
        status_res = client.get("/api/v1/admin/api-config/status", headers=headers)
        assert status_res.status_code == 200
        assert "redis" in status_res.json()["statuses"]
        assert "database" in status_res.json()["statuses"]
        assert "tables" in status_res.json()["statuses"]["database"]["metrics"]
    finally:
        settings.GROQ_API_KEY = orig_groq
        settings.REDIS_URL = orig_redis
        settings.RATE_LIMIT_REQUESTS_PER_MINUTE = orig_rl
        settings.APP_ENV = orig_app_env
        settings.APP_PORT = orig_app_port


def test_admin_bulk_parse_file_excel_csv_json_and_templates(admin_db_session):
    import io
    import json
    import openpyxl

    client = TestClient(app)
    admin_token = _token_for("admin_a", "inst_a", "super_admin", "admin@a.edu")
    headers = {"Authorization": f"Bearer {admin_token}"}

    # 1. Download .xlsx and .csv templates
    tpl_xlsx = client.get("/api/v1/admin/users/bulk-template?format=xlsx", headers=headers)
    assert tpl_xlsx.status_code == 200
    assert "spreadsheetml" in tpl_xlsx.headers.get("content-type", "")
    wb_tpl = openpyxl.load_workbook(io.BytesIO(tpl_xlsx.content))
    ws_tpl = wb_tpl.active
    assert [cell.value for cell in ws_tpl[1]] == ["Full Name", "Email", "Role", "Temporary Password (Optional)"]

    tpl_csv = client.get("/api/v1/admin/users/bulk-template?format=csv", headers=headers)
    assert tpl_csv.status_code == 200
    assert "Full Name,Email,Role,Temporary Password (Optional)" in tpl_csv.text

    # 2. Parse an uploaded .xlsx workbook
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.append(["Full Name", "Email", "Role", "Temp Password"])
    ws.append(["Ananya Rao", "ananya.rao@a.edu", "student", "Cohort2026!"])
    ws.append(["Prof. Vikram", "vikram@a.edu", "teacher", ""])
    ws.append(["Bad Row", "not-an-email", "student", ""])
    buf = io.BytesIO()
    wb.save(buf)
    buf.seek(0)

    res_xlsx = client.post(
        "/api/v1/admin/users/bulk-parse-file",
        headers=headers,
        files={"file": ("students.xlsx", buf.getvalue(), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")},
    )
    assert res_xlsx.status_code == 200
    data_xlsx = res_xlsx.json()
    assert data_xlsx["detected_format"] == "excel"
    assert len(data_xlsx["rows"]) == 2
    assert data_xlsx["rows"][0]["email"] == "ananya.rao@a.edu"
    assert data_xlsx["rows"][0]["temp_password"] == "Cohort2026!"
    assert data_xlsx["rows"][1]["role"] == "teacher"
    assert data_xlsx["rows"][1]["temp_password"] is None
    assert len(data_xlsx["warnings"]) >= 1

    # 3. Parse CSV upload
    csv_bytes = b"Name,Email,Role\nKiran Roy,kiran@a.edu,hod\nKiran Roy,kiran@a.edu,student\n"
    res_csv = client.post(
        "/api/v1/admin/users/bulk-parse-file",
        headers=headers,
        files={"file": ("roster.csv", csv_bytes, "text/csv")},
    )
    assert res_csv.status_code == 200
    data_csv = res_csv.json()
    assert data_csv["detected_format"] == "csv"
    assert len(data_csv["rows"]) == 1
    assert data_csv["rows"][0]["role"] == "hod"

    # 4. Parse JSON upload
    json_bytes = json.dumps([
        {"full_name": "Neha Kapoor", "email": "neha@a.edu", "role": "student"},
        {"full_name": "Should Clamp", "email": "clamp@a.edu", "role": "super_admin"},
    ]).encode("utf-8")
    res_json = client.post(
        "/api/v1/admin/users/bulk-parse-file",
        headers=headers,
        files={"file": ("roster.json", json_bytes, "application/json")},
    )
    assert res_json.status_code == 200
    data_json = res_json.json()
    assert data_json["detected_format"] == "json"
    assert len(data_json["rows"]) == 2
    assert data_json["rows"][1]["role"] == "student"  # non-allowed role safely clamped

    # 5. Provision bulk students with default_temp_password & role
    bulk_res = client.post(
        "/api/v1/admin/users/bulk-students",
        headers=headers,
        json={
            "default_temp_password": "SharedBatch#99",
            "students": [
                {"full_name": "Ananya Rao", "email": "ananya.rao@a.edu", "role": "student", "temp_password": "Cohort2026!"},
                {"full_name": "Prof. Vikram", "email": "vikram@a.edu", "role": "teacher"},
                {"full_name": "Student B", "email": "student@b.edu", "role": "student"},  # cross-tenant new or existing? student@b.edu already exists globally
            ],
        },
    )
    assert bulk_res.status_code == 201
    body = bulk_res.json()
    assert body["created_count"] == 2
    assert body["skipped_count"] == 1
    by_email = {item["email"]: item for item in body["results"]}
    assert by_email["ananya.rao@a.edu"]["temp_password"] == "Cohort2026!"
    assert by_email["vikram@a.edu"]["temp_password"] == "SharedBatch#99"
    assert by_email["vikram@a.edu"]["role"] == "teacher"


def test_admin_can_create_college_admin_and_monitoring_breaks_down_roles(admin_db_session):
    client = TestClient(app)
    admin_token = _token_for("admin_a", "inst_a", "super_admin", "admin@a.edu")
    headers = {"Authorization": f"Bearer {admin_token}"}

    # Create a college_admin ("Create Admin" flow)
    ca_res = client.post(
        "/api/v1/admin/users",
        headers=headers,
        json={
            "full_name": "Campus Operations Admin",
            "email": "ops.admin@a.edu",
            "role": "college_admin",
            "temp_password": "AdminPass#2026",
            "is_active": True,
            "must_change_password": True,
        },
    )
    assert ca_res.status_code == 201
    assert ca_res.json()["user"]["role"] == "college_admin"

    # Monitoring summary includes separate college_admins_count, super_admins_count, teachers_count, students_count
    mon_res = client.get("/api/v1/admin/monitoring", headers=headers)
    assert mon_res.status_code == 200
    summary = mon_res.json()["summary"]
    assert summary["super_admins_count"] == 1
    assert summary["college_admins_count"] == 1
    assert summary["teachers_count"] >= 1
    assert summary["admins_count"] == 2

    # Filtering users by college_admin returns the newly created admin
    filtered = client.get("/api/v1/admin/users?role=college_admin", headers=headers)
    assert filtered.status_code == 200
    assert [u["email"] for u in filtered.json()] == ["ops.admin@a.edu"]


def test_admin_optional_user_tags_on_create_bulk_update_and_filter(admin_db_session):
    client = TestClient(app)
    admin_token = _token_for("admin_a", "inst_a", "super_admin", "admin@a.edu")
    headers = {"Authorization": f"Bearer {admin_token}"}

    # Create user with tag="imp"
    res = client.post(
        "/api/v1/admin/users",
        headers=headers,
        json={"full_name": "Lead Faculty", "email": "lead@a.edu", "role": "teacher", "tag": "imp"},
    )
    assert res.status_code == 201
    uid = res.json()["user"]["id"]
    assert res.json()["user"]["tag"] == "imp"

    # Bulk create with default_tag="testing" and per-row override tag="demo"
    bulk = client.post(
        "/api/v1/admin/users/bulk-students",
        headers=headers,
        json={
            "default_tag": "testing",
            "students": [
                {"full_name": "Tester One", "email": "t1@a.edu", "role": "student"},
                {"full_name": "Demo Faculty", "email": "df@a.edu", "role": "teacher", "tag": "demo"},
            ],
        },
    )
    assert bulk.status_code == 201
    by_email = {item["email"]: item for item in bulk.json()["results"]}
    assert by_email["t1@a.edu"]["tag"] == "testing"
    assert by_email["df@a.edu"]["tag"] == "demo"
    assert by_email["df@a.edu"]["role"] == "teacher"

    # Filter by tag=imp
    imp_list = client.get("/api/v1/admin/users?tag=imp", headers=headers)
    assert imp_list.status_code == 200
    assert [u["email"] for u in imp_list.json()] == ["lead@a.edu"]

    # Update tag to empty string -> clears to None
    upd = client.patch(f"/api/v1/admin/users/{uid}", headers=headers, json={"tag": ""})
    assert upd.status_code == 200
    assert upd.json()["tag"] is None


def test_admin_monitoring_tracks_canvas_time_ai_tokens_and_events(admin_db_session):
    client = TestClient(app)
    admin_token = _token_for("admin_a", "inst_a", "super_admin", "admin@a.edu")
    teacher_token = _token_for("teacher_a", "inst_a", "teacher", "teacher@a.edu")
    headers = {"Authorization": f"Bearer {admin_token}"}

    # 1. Teacher sends canvas time-spent heartbeat
    hb = client.post(
        "/api/v1/canvas/telemetry-heartbeat",
        headers={"Authorization": f"Bearer {teacher_token}"},
        json={"topic_id": "dynamic-ai-scope", "duration_seconds": 45, "object_count": 3, "strokes_added": 2, "role": "teacher"},
    )
    assert hb.status_code == 200

    # 2. Fetch monitoring snapshot and verify aggregated telemetry
    mon = client.get("/api/v1/admin/monitoring", headers=headers)
    assert mon.status_code == 200
    data = mon.json()
    assert data["summary"]["canvas_time_seconds"] >= 45
    assert data["summary"]["total_tokens_used"] >= 42  # includes seeded Message(tokens_used=42)
    assert data["summary"]["total_system_events"] >= 2
    assert any(ut["user_id"] == "teacher_a" and ut["canvas_time_seconds"] >= 45 for ut in data["user_telemetry"])
    assert any(ev["category"] == "canvas_activity" and ev["duration_seconds"] == 45 for ev in data["system_activity_log"])


def test_admin_room_creation_login_optional_teacher_and_telemetry(admin_db_session):
    client = TestClient(app)
    admin_token = _token_for("admin_a", "inst_a", "super_admin", "admin@a.edu")
    headers = {"Authorization": f"Bearer {admin_token}"}

    # 1. Admin creates a Classroom (Room) with only room_number + password (no email needed)
    create_res = client.post(
        "/api/v1/admin/users",
        headers=headers,
        json={
            "room_number": "Room 305",
            "role": "room",
            "tag": "imp",
            "temp_password": "RoomPass@305",
            "must_change_password": False,
        },
    )
    assert create_res.status_code == 201
    created = create_res.json()
    assert created["user"]["role"] == "room"
    assert created["user"]["room_number"] == "Room 305"
    assert created["user"]["full_name"] == "Room 305"
    assert created["user"]["tag"] == "imp"

    # Duplicate room_number is rejected
    dup_res = client.post(
        "/api/v1/admin/users",
        headers=headers,
        json={"room_number": "room 305", "role": "room", "temp_password": "RoomPass@305"},
    )
    assert dup_res.status_code == 409

    # 2. Room can sign in without teacher email
    login_plain = client.post(
        "/api/v1/auth/login",
        json={"room_number": "Room 305", "password": "RoomPass@305"},
    )
    assert login_plain.status_code == 200
    body_plain = login_plain.json()
    assert body_plain["role"] == "room"
    assert body_plain["room_number"] == "Room 305"
    assert body_plain["active_teacher_email"] is None

    # Verify Room token stays valid long-term (>= 300 days until logout)
    from jose import jwt
    from app.core.config import settings
    decoded_room_jwt = jwt.decode(body_plain["access_token"], settings.JWT_SECRET_KEY, algorithms=[settings.JWT_ALGORITHM])
    assert (decoded_room_jwt["exp"] - decoded_room_jwt["iat"] if "iat" in decoded_room_jwt else decoded_room_jwt["exp"]) > 0
    import time as _t
    assert decoded_room_jwt["exp"] - _t.time() > 60 * 60 * 24 * 300

    # 3. Room can also sign in with optional teacher email, or check in a teacher later
    login_with_teacher = client.post(
        "/api/v1/auth/login",
        json={"email": "Room 305", "password": "RoomPass@305", "teacher_email": "teacher@a.edu"},
    )
    assert login_with_teacher.status_code == 200
    body_t = login_with_teacher.json()
    assert body_t["active_teacher_email"] == "teacher@a.edu"
    assert body_t["active_teacher_name"] == "Teacher A"
    room_token = body_t["access_token"]

    # Switch / check in another teacher optionally
    checkin_res = client.post(
        "/api/v1/auth/room-teacher",
        headers={"Authorization": f"Bearer {room_token}"},
        json={"teacher_email": "guest.lecturer@a.edu"},
    )
    assert checkin_res.status_code == 200
    assert checkin_res.json()["active_teacher_email"] == "guest.lecturer@a.edu"
    room_token_2 = checkin_res.json()["access_token"]

    # 4. Record canvas activity from that Room and inspect Admin monitoring
    hb = client.post(
        "/api/v1/canvas/telemetry-heartbeat",
        headers={"Authorization": f"Bearer {room_token_2}"},
        json={"topic_id": "dynamic-ai-scope", "duration_seconds": 60, "object_count": 5, "strokes_added": 4},
    )
    assert hb.status_code == 200

    mon = client.get("/api/v1/admin/monitoring", headers=headers)
    assert mon.status_code == 200
    mon_data = mon.json()
    assert mon_data["summary"]["rooms_count"] >= 1
    assert any(
        rm["room_number"] == "Room 305"
        and rm["canvas_time_seconds"] >= 60
        and "guest.lecturer@a.edu" in rm["teachers_seen"]
        for rm in mon_data["room_telemetry"]
    )

    # 5. Live room creation with Room Number allows lookup by Room Number
    from app.ws.stream import classroom_manager
    classroom_manager.rooms.clear()
    room_created = classroom_manager.create_room(room_code="Room 305", teacher_email="guest.lecturer@a.edu")
    classroom_manager.rooms[room_created["room_id"]]["connections"]["c1"] = type(
        "C", (), {"role": "teacher", "display_name": "Room 305"}
    )()
    lookup_res = client.get("/api/v1/classroom/lookup", params={"room_number": "room 305"})
    assert lookup_res.status_code == 200
    assert lookup_res.json()["room_code"] == "Room 305"
    assert lookup_res.json()["secret_token"] == room_created["secret_token"]
    classroom_manager.rooms.clear()


def test_long_lived_sessions_and_refresh_for_admin_teacher_and_student(admin_db_session):
    import time as _t
    from jose import jwt
    from app.core.config import settings
    from app.ws.stream import classroom_manager

    client = TestClient(app)
    min_ttl_seconds = 60 * 60 * 24 * 300

    # 1. Admin & Teacher login tokens stay valid >= 300 days
    for email in ("admin@a.edu", "teacher@a.edu"):
        res = client.post(
            "/api/v1/auth/login",
            json={"email": email, "password": "adminpass123"},
        )
        assert res.status_code == 200
        tok = res.json()["access_token"]
        decoded = jwt.decode(tok, settings.JWT_SECRET_KEY, algorithms=[settings.JWT_ALGORITHM])
        assert decoded["exp"] - _t.time() > min_ttl_seconds

        # Refresh session extends and succeeds
        refreshed = client.post(
            "/api/v1/auth/refresh-session",
            headers={"Authorization": f"Bearer {tok}"},
        )
        assert refreshed.status_code == 200
        refreshed_decoded = jwt.decode(
            refreshed.json()["access_token"],
            settings.JWT_SECRET_KEY,
            algorithms=[settings.JWT_ALGORITHM],
        )
        assert refreshed_decoded["exp"] - _t.time() > min_ttl_seconds

    # 2. Student classroom verification token also stays valid >= 300 days
    classroom_manager.rooms.clear()
    room = classroom_manager.create_room(room_code="Room-Long")
    verify_res = client.post(
        "/api/v1/classroom/verify-student",
        json={
            "room_id": room["room_id"],
            "secret_token": room["secret_token"],
            "email": "student@b.edu",
        },
    )
    assert verify_res.status_code == 200
    student_tok = verify_res.json()["access_token"]
    decoded_student = jwt.decode(student_tok, settings.JWT_SECRET_KEY, algorithms=[settings.JWT_ALGORITHM])
    assert decoded_student["exp"] - _t.time() > min_ttl_seconds
    assert client.post(
        "/api/v1/auth/refresh-session",
        headers={"Authorization": f"Bearer {student_tok}"},
    ).status_code == 200
    classroom_manager.rooms.clear()

    # 3. Mock or missing tokens rejected on refresh-session
    assert client.post("/api/v1/auth/refresh-session").status_code == 401
    assert client.post(
        "/api/v1/auth/refresh-session",
        headers={"Authorization": "Bearer jwt-token-val-12345"},
    ).status_code == 401


def test_room_teacher_mail_one_hour_expiry_and_activity_attribution(admin_db_session):
    import time as _t
    from jose import jwt
    from app.core.config import settings

    client = TestClient(app)
    admin_token = _token_for("admin_a", "inst_a", "super_admin", "admin@a.edu")
    headers = {"Authorization": f"Bearer {admin_token}"}

    # Create a Room user
    res_create = client.post(
        "/api/v1/admin/users",
        headers=headers,
        json={"room_number": "Room 404", "role": "room", "temp_password": "RoomPass@404"},
    )
    assert res_create.status_code == 201
    room_id = res_create.json()["user"]["id"]

    room_login = client.post("/api/v1/auth/login", json={"room_number": "Room 404", "password": "RoomPass@404"})
    assert room_login.status_code == 200
    room_token = room_login.json()["access_token"]

    # Check in registered teacher@a.edu (sets 1h expiry)
    checkin = client.post(
        "/api/v1/auth/room-teacher",
        headers={"Authorization": f"Bearer {room_token}"},
        json={"teacher_email": "teacher@a.edu"},
    )
    assert checkin.status_code == 200
    body = checkin.json()
    assert body["active_teacher_email"] == "teacher@a.edu"
    assert body["active_teacher_name"] == "Teacher A"
    assert body["active_teacher_expires_at"]
    decoded = jwt.decode(body["access_token"], settings.JWT_SECRET_KEY, algorithms=[settings.JWT_ALGORITHM])
    ttl = decoded["active_teacher_exp"] - _t.time()
    assert 3500 <= ttl <= 3660

    # Record canvas heartbeat -> attributed to BOTH Room 404 and Teacher A
    hb = client.post(
        "/api/v1/canvas/telemetry-heartbeat",
        headers={"Authorization": f"Bearer {body['access_token']}"},
        json={"topic_id": "dynamic-ai-scope", "duration_seconds": 90, "object_count": 3, "strokes_added": 2},
    )
    assert hb.status_code == 200

    mon = client.get("/api/v1/admin/monitoring", headers=headers)
    assert mon.status_code == 200
    teacher_entry = next(u for u in mon.json()["user_telemetry"] if u["email"] == "teacher@a.edu")
    assert teacher_entry["canvas_time_seconds"] >= 90

    # Simulate expired 1h teacher claim on room token -> refresh-session drops teacher email
    expired_room_token = create_access_token({
        "sub": room_id,
        "email": "room-404@room.eduos.local",
        "role": "room",
        "institution_id": "inst_a",
        "full_name": "Room 404",
        "room_number": "Room 404",
        "active_teacher_email": "teacher@a.edu",
        "active_teacher_name": "Teacher A",
        "active_teacher_exp": int(_t.time()) - 10,
    })
    refreshed = client.post(
        "/api/v1/auth/refresh-session",
        headers={"Authorization": f"Bearer {expired_room_token}"},
    )
    assert refreshed.status_code == 200
    assert refreshed.json()["active_teacher_email"] is None
    assert refreshed.json()["active_teacher_name"] is None
    assert refreshed.json()["active_teacher_expires_at"] is None

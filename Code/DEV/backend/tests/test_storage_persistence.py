from unittest.mock import MagicMock
import pytest
import pytest_asyncio
from fastapi.testclient import TestClient
from sqlalchemy.ext.asyncio import create_async_engine, AsyncSession, async_sessionmaker

from app.main import app
from app.db.session import get_db
from app.db.models import Base, Institution, User, UserRole
from app.core.security import get_password_hash, create_access_token
from app.core import security as security_mod
from app.core.config import settings
from app.core import redis_client as redis_mod

TEST_DATABASE_URL = "sqlite+aiosqlite:///:memory:"


@pytest_asyncio.fixture
async def storage_db_session():
    engine = create_async_engine(TEST_DATABASE_URL, echo=False)
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    session_factory = async_sessionmaker(bind=engine, class_=AsyncSession, expire_on_commit=False)

    async with session_factory() as session:
        inst = Institution(id="inst_persist", name="Persist College")
        pw_hash = get_password_hash("persistpass123")
        teacher_1 = User(
            id="teacher_1",
            institution_id="inst_persist",
            email="teacher1@persist.edu",
            hashed_password=pw_hash,
            full_name="Teacher One",
            role=UserRole.TEACHER,
        )
        teacher_2 = User(
            id="teacher_2",
            institution_id="inst_persist",
            email="teacher2@persist.edu",
            hashed_password=pw_hash,
            full_name="Teacher Two",
            role=UserRole.TEACHER,
        )
        session.add_all([inst, teacher_1, teacher_2])
        await session.commit()

    async def override_get_db():
        async with session_factory() as db:
            yield db

    app.dependency_overrides[get_db] = override_get_db
    yield session_factory
    app.dependency_overrides.clear()
    await engine.dispose()


def _teacher_token(user_id: str, email: str) -> str:
    return create_access_token(
        {
            "sub": user_id,
            "role": "teacher",
            "institution_id": "inst_persist",
            "email": email,
        }
    )


def test_canvas_history_crud_and_user_isolation(storage_db_session):
    client = TestClient(app)
    token_1 = _teacher_token("teacher_1", "teacher1@persist.edu")
    token_2 = _teacher_token("teacher_2", "teacher2@persist.edu")
    headers_1 = {"Authorization": f"Bearer {token_1}"}
    headers_2 = {"Authorization": f"Bearer {token_2}"}

    sample_objects = [
        {
            "id": "stroke-1",
            "type": "stroke",
            "geometry_json": '[{"x":10,"y":20},{"x":40,"y":50}]',
            "style_json": '{"color":"#38bdf8","strokeWidth":3}',
            "order_index": 0,
        }
    ]

    create_resp = client.post(
        "/api/v1/canvas/history",
        headers=headers_1,
        json={
            "id": "canvas-note-001",
            "title": "Quadratic Lecture Notes",
            "topic_id": "math-101",
            "objects": sample_objects,
        },
    )
    assert create_resp.status_code == 201
    created = create_resp.json()
    assert created["id"] == "canvas-note-001"
    assert created["title"] == "Quadratic Lecture Notes"
    assert created["objectCount"] == 1
    assert len(created["objects"]) == 1

    list_resp_1 = client.get("/api/v1/canvas/history", headers=headers_1)
    assert list_resp_1.status_code == 200
    notes_1 = list_resp_1.json()
    assert len(notes_1) == 1
    assert notes_1[0]["id"] == "canvas-note-001"

    # Teacher 2 in the same institution must not see Teacher 1's personal saved notes
    list_resp_2 = client.get("/api/v1/canvas/history", headers=headers_2)
    assert list_resp_2.status_code == 200
    assert list_resp_2.json() == []

    # Teacher 2 cannot delete Teacher 1's note (Teacher 1's note must remain intact)
    del_forbidden = client.delete("/api/v1/canvas/history/canvas-note-001", headers=headers_2)
    assert del_forbidden.status_code == 200
    still_there = client.get("/api/v1/canvas/history", headers=headers_1)
    assert still_there.status_code == 200
    assert len(still_there.json()) == 1

    del_resp = client.delete("/api/v1/canvas/history/canvas-note-001", headers=headers_1)
    assert del_resp.status_code == 200
    assert del_resp.json()["status"] == "deleted"

    after_del = client.get("/api/v1/canvas/history", headers=headers_1)
    assert after_del.status_code == 200
    assert after_del.json() == []


def test_active_canvas_session_persistence_roundtrip(storage_db_session):
    client = TestClient(app)
    token = _teacher_token("teacher_1", "teacher1@persist.edu")
    headers = {"Authorization": f"Bearer {token}"}

    sess_resp = client.get("/api/v1/canvas/session?topic_id=physics-101", headers=headers)
    assert sess_resp.status_code == 200
    session_id = sess_resp.json()["id"]

    save_resp = client.post(
        f"/api/v1/canvas/{session_id}/objects",
        headers=headers,
        json={
            "objects": [
                {
                    "id": "obj-save-1",
                    "type": "stroke",
                    "geometry_json": '[{"x":5,"y":5},{"x":25,"y":25}]',
                    "style_json": '{"color":"#ffffff","strokeWidth":2}',
                    "order_index": 0,
                }
            ]
        },
    )
    assert save_resp.status_code == 200
    assert save_resp.json()["saved_count"] == 1

    reload_resp = client.get("/api/v1/canvas/session?topic_id=physics-101", headers=headers)
    assert reload_resp.status_code == 200
    assert len(reload_resp.json()["objects"]) == 1
    assert reload_resp.json()["objects"][0]["type"] == "stroke"

    # Clearing active canvas persists empty array cleanly
    clear_resp = client.post(
        f"/api/v1/canvas/{session_id}/objects",
        headers=headers,
        json={"objects": []},
    )
    assert clear_resp.status_code == 200
    assert clear_resp.json()["saved_count"] == 0

    reload_cleared = client.get("/api/v1/canvas/session?topic_id=physics-101", headers=headers)
    assert reload_cleared.status_code == 200
    assert reload_cleared.json()["objects"] == []


def test_classroom_upload_document_uses_cloudinary(monkeypatch):
    client = TestClient(app)
    monkeypatch.setattr(settings, "CLOUDINARY_CLOUD_NAME", "demo-cloud", raising=False)
    monkeypatch.setattr(settings, "CLOUDINARY_API_KEY", "demo-key", raising=False)
    monkeypatch.setattr(settings, "CLOUDINARY_API_SECRET", "demo-secret", raising=False)

    upload_mock = MagicMock(
        return_value={
            "secure_url": "https://res.cloudinary.com/demo-cloud/image/upload/v1/eduos/classroom_uploads/board.png",
            "public_id": "eduos/classroom_uploads/board",
            "bytes": 67,
        }
    )
    monkeypatch.setattr("cloudinary.uploader.upload", upload_mock)

    png_bytes = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01\x08\x02\x00\x00\x00\x90wS\xde"
    resp = client.post(
        "/api/v1/classroom/upload-document",
        files={"file": ("board.png", png_bytes, "image/png")},
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["storage_provider"] == "cloudinary"
    assert body["file_url"].startswith("https://res.cloudinary.com/demo-cloud/")
    assert body["public_id"] == "eduos/classroom_uploads/board"
    assert upload_mock.called


def test_classroom_upload_pdf_uses_cloudinary_signed_proxy(monkeypatch):
    client = TestClient(app)
    monkeypatch.setattr(settings, "CLOUDINARY_CLOUD_NAME", "demo-cloud", raising=False)
    monkeypatch.setattr(settings, "CLOUDINARY_API_KEY", "demo-key", raising=False)
    monkeypatch.setattr(settings, "CLOUDINARY_API_SECRET", "demo-secret", raising=False)

    upload_mock = MagicMock(
        return_value={
            "secure_url": "https://res.cloudinary.com/demo-cloud/raw/upload/v1/eduos/classroom_uploads/notes.pdf",
            "public_id": "eduos/classroom_uploads/notes.pdf",
            "bytes": 18,
        }
    )
    monkeypatch.setattr("cloudinary.uploader.upload", upload_mock)

    pdf_bytes = b"%PDF-1.4\n%%EOF\n"
    resp = client.post(
        "/api/v1/classroom/upload-document",
        files={"file": ("notes.pdf", pdf_bytes, "application/pdf")},
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["storage_provider"] == "cloudinary"
    assert body["file_url"].startswith("/api/v1/classroom/cloudinary-file?")
    assert body["public_id"] == "eduos/classroom_uploads/notes.pdf"

    # Reject invalid prefix cleanly
    bad_proxy = client.get("/api/v1/classroom/cloudinary-file?public_id=other/secret.pdf")
    assert bad_proxy.status_code == 400


def test_auth_logout_revokes_token_in_redis(storage_db_session, monkeypatch):
    class FakeAsyncRedis:
        def __init__(self):
            self.store = {}

        async def setex(self, key, ttl, value):
            self.store[key] = value
            return True

        async def exists(self, key):
            return 1 if key in self.store else 0

    fake_redis = FakeAsyncRedis()
    monkeypatch.setattr(redis_mod, "get_redis_client", lambda: fake_redis)
    monkeypatch.setattr(security_mod, "get_redis_client", lambda: fake_redis)

    client = TestClient(app)
    token = _teacher_token("teacher_1", "teacher1@persist.edu")
    headers = {"Authorization": f"Bearer {token}"}

    # Verify strict admin/session endpoint works before logout (refresh-session uses require_strict_token_payload)
    before_logout = client.post("/api/v1/auth/refresh-session", headers=headers)
    assert before_logout.status_code == 200

    logout_resp = client.post("/api/v1/auth/logout", headers=headers)
    assert logout_resp.status_code == 200
    assert logout_resp.json()["status"] == "logged_out"
    assert logout_resp.json()["redis_revoked"] is True
    assert any(k.startswith("revoked:access:") for k in fake_redis.store)

    # After logout, strict token endpoint must reject the revoked token with 401
    after_logout = client.post("/api/v1/auth/refresh-session", headers=headers)
    assert after_logout.status_code == 401

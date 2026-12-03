import pytest
from app.ws.stream import classroom_manager

def test_create_room():
    room_info = classroom_manager.create_room("ROOM-TEST")
    assert "room_id" in room_info
    assert room_info["room_code"] == "ROOM-TEST"
    assert "secret_token" in room_info
    assert room_info["room_id"] in classroom_manager.rooms

def test_resolve_duplicate_display_names():
    room_info = classroom_manager.create_room("ROOM-NAMES")
    room_id = room_info["room_id"]
    
    # First student "Alex"
    name1 = classroom_manager.resolve_display_name(room_id, "Alex")
    assert name1 == "Alex"
    
    # Simulate connection
    room = classroom_manager.rooms[room_id]
    class MockConn:
        def __init__(self, name):
            self.display_name = name
            self.role = "student"
    
    room["connections"]["conn-1"] = MockConn("Alex")
    
    # Second student "Alex" -> should become "Alex (2)"
    name2 = classroom_manager.resolve_display_name(room_id, "Alex")
    assert name2 == "Alex (2)"
    
    room["connections"]["conn-2"] = MockConn("Alex (2)")
    
    # Third student "Alex" -> should become "Alex (3)"
    name3 = classroom_manager.resolve_display_name(room_id, "Alex")
    assert name3 == "Alex (3)"

@pytest.mark.asyncio
async def test_upload_classroom_document():
    from io import BytesIO
    from fastapi import UploadFile
    from app.main import upload_classroom_document
    
    # Test uploading PDF document
    pdf_content = b"%PDF-1.4 Mock PDF Content For Class Document Sharing"
    file = UploadFile(filename="LectureNotes.pdf", file=BytesIO(pdf_content))
    
    res = await upload_classroom_document(file)
    assert res["status"] == "success"
    assert res["filename"] == "LectureNotes.pdf"
    assert res["extension"] == "pdf"
    assert res["file_size"] == len(pdf_content)
    assert res["file_url"].startswith("/uploads/")


def test_live_room_no_duplicates_and_closes_cleanly():
    import json
    from fastapi.testclient import TestClient
    from app.main import app
    from app.core.security import create_access_token

    classroom_manager.rooms.clear()
    classroom_manager.closed_room_ids.clear()

    client = TestClient(app)
    teacher_token = create_access_token({
        "sub": "teacher-test-1",
        "institution_id": "demo-inst-001",
        "role": "teacher",
        "full_name": "Prof. Live",
    })

    # Reconnect to a room_id not yet in manager (simulating post-restart reconnect)
    target_room_id = "room-unique123"
    with client.websocket_connect(f"/ws/classroom/{target_room_id}") as ws:
        ws.send_text(json.dumps({"type": "auth", "token": teacher_token, "display_name": "Prof. Live"}))
        auth_msg = json.loads(ws.receive_text())
        assert auth_msg["type"] == "auth_success"
        # receive initial canvas_sync and presence_update
        ws.receive_text()
        ws.receive_text()

        # MUST only have ONE room in rooms & get_live_rooms() (never duplicated alias)
        live = classroom_manager.get_live_rooms()
        assert len(live) == 1
        assert live[0]["room_id"] == target_room_id
        assert len(classroom_manager.rooms) == 1

    # After disconnect, zero active connections -> live list is empty immediately
    assert len(classroom_manager.get_live_rooms()) == 0

    # Explicitly closing room blocks resurrection attempts with code 4000
    classroom_manager.close_room(target_room_id)
    with client.websocket_connect(f"/ws/classroom/{target_room_id}") as ws:
        frame = ws.receive()
        assert frame["type"] == "websocket.close"
        assert frame["code"] == 4000


def test_live_chat_question_and_history_sync():
    import json
    from fastapi.testclient import TestClient
    from app.main import app
    from app.core.security import create_access_token

    classroom_manager.rooms.clear()
    classroom_manager.closed_room_ids.clear()

    client = TestClient(app)
    room = classroom_manager.create_room("ROOM-CHAT")
    room_id = room["room_id"]
    secret = room["secret_token"]
    teacher_token = create_access_token({
        "sub": "teacher-chat-1",
        "institution_id": "demo-inst-001",
        "role": "teacher",
        "full_name": "Demo Teacher",
    })

    student_token = create_access_token({
        "sub": "student-chat-1",
        "institution_id": "demo-inst-001",
        "role": "student",
        "full_name": "Maya",
    })

    # Unregistered guest join without student JWT MUST be rejected (4001)
    with client.websocket_connect(f"/ws/classroom/{room_id}") as ws_guest:
        ws_guest.send_text(json.dumps({"type": "join", "secret": secret, "display_name": "Guest"}))
        close_frame = ws_guest.receive()
        assert close_frame["type"] == "websocket.close"
        assert close_frame["code"] == 4001

    # Registered student joins and posts a question to teacher
    with client.websocket_connect(f"/ws/classroom/{room_id}") as ws_student:
        ws_student.send_text(json.dumps({"type": "join", "secret": secret, "token": student_token, "display_name": "Maya"}))
        assert json.loads(ws_student.receive_text())["type"] == "join_success"
        ws_student.receive_text()  # canvas_sync
        ws_student.receive_text()  # presence_update

        ws_student.send_text(json.dumps({
            "type": "chat_message",
            "text": "Why do we normalize here?",
            "message_kind": "question",
        }))
        broadcast = json.loads(ws_student.receive_text())
        assert broadcast["type"] == "chat_message"
        assert broadcast["message_kind"] == "question"
        assert broadcast["text"] == "Why do we normalize here?"

    # Teacher joins afterwards and receives persisted chat_history in auth_success
    with client.websocket_connect(f"/ws/classroom/{room_id}") as ws_teacher:
        ws_teacher.send_text(json.dumps({"type": "auth", "token": teacher_token, "display_name": "Demo Teacher"}))
        auth_payload = json.loads(ws_teacher.receive_text())
        assert auth_payload["type"] == "auth_success"
        assert len(auth_payload["chat_history"]) == 1
        assert auth_payload["chat_history"][0]["text"] == "Why do we normalize here?"
        assert auth_payload["chat_history"][0]["message_kind"] == "question"


@pytest.mark.asyncio
async def test_verify_registered_classroom_student_name_and_email():
    from sqlalchemy.ext.asyncio import create_async_engine, AsyncSession, async_sessionmaker
    from fastapi.testclient import TestClient
    from app.main import app
    from app.db.models import Base, Institution, User, UserRole
    from app.db.session import get_db
    from app.core.security import get_password_hash

    engine = create_async_engine("sqlite+aiosqlite:///:memory:", echo=False)
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    session_factory = async_sessionmaker(bind=engine, class_=AsyncSession, expire_on_commit=False)

    async with session_factory() as db:
        db.add(Institution(id="inst-v", name="Verify College"))
        db.add(User(
            id="stud-v1",
            institution_id="inst-v",
            email="aarav@college.edu",
            hashed_password=get_password_hash("temp1234"),
            full_name="Aarav Kumar",
            role=UserRole.STUDENT,
            is_active=True,
        ))
        await db.commit()

    async def override_get_db():
        async with session_factory() as db:
            yield db

    app.dependency_overrides[get_db] = override_get_db
    classroom_manager.rooms.clear()
    room = classroom_manager.create_room("301")

    try:
        client = TestClient(app)
        # Create room via HTTP endpoint (persisted to live_classrooms table)
        created = client.post("/api/v1/classroom/create", json={"room_number": "301", "institution_id": "inst-v"})
        assert created.status_code == 200
        room_data = created.json()

        # Simulate server reload clearing in-memory cache; DB restores exact room & secret!
        classroom_manager.rooms.clear()

        # Unregistered student rejected (403)
        unreg = client.post(
            "/api/v1/classroom/verify-student",
            json={"room_id": room_data["room_id"], "secret_token": room_data["secret_token"], "email": "unknown@college.edu"},
        )
        assert unreg.status_code == 403

        # Wrong secret rejected (403)
        bad_sec = client.post(
            "/api/v1/classroom/verify-student",
            json={"room_id": room_data["room_id"], "secret_token": "sec-wrong", "email": "aarav@college.edu"},
        )
        assert bad_sec.status_code == 403

        # Lookup student auto-fetches full_name from registered email
        lk = client.get(
            "/api/v1/classroom/lookup-student",
            params={"room_id": room_data["room_id"], "secret_token": room_data["secret_token"], "email": "Aarav@College.edu"},
        )
        assert lk.status_code == 200
        assert lk.json()["registered"] is True
        assert lk.json()["full_name"] == "Aarav Kumar"

        # Email-only verification auto-fetches full_name & issues student JWT
        ok = client.post(
            "/api/v1/classroom/verify-student",
            json={"room_id": room_data["room_id"], "secret_token": room_data["secret_token"], "email": "Aarav@College.edu"},
        )
        assert ok.status_code == 200
        body = ok.json()
        assert body["role"] == "student"
        assert body["full_name"] == "Aarav Kumar"
        assert body["access_token"]
    finally:
        classroom_manager.rooms.clear()
        app.dependency_overrides.clear()
        await engine.dispose()


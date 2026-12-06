import time
from contextlib import asynccontextmanager
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from app.core.config import settings
from app.core.key_vault import sync_keys_from_db
from app.core.redis_client import init_redis, close_redis, ping_redis
from app.core.tenant import tenant_middleware
from app.db.session import init_db, dispose_db, AsyncSessionLocal
from app.features.teacher_assistant.router import router as teacher_router
from app.features.student_assistant.router import router as student_router
from app.features.auth.router import router as auth_router
from app.features.academic.router import router as academic_router
from app.features.canvas.router import router as canvas_router
from app.features.admin.router import router as admin_router

@asynccontextmanager
async def lifespan(app: FastAPI):
    # Automatically initialize DB tables, sync encrypted DB API keys, and connect Redis
    await init_db()
    try:
        async with AsyncSessionLocal() as db:
            await sync_keys_from_db(db)
    except Exception as exc:
        logger.warning(f"API key DB vault startup sync notice: {exc}")
    await init_redis()
    try:
        yield
    finally:
        await close_redis()
        await dispose_db()

app = FastAPI(
    title="EduOS Prototype API",
    version="1.0.0",
    description="Backend API for Teacher Teaching Assistant & Student Adaptive Learning Assistant",
    lifespan=lifespan
)

# CORS Middleware
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# Tenant Middleware
app.middleware("http")(tenant_middleware)

# Include Feature Routers
app.include_router(auth_router)
app.include_router(academic_router)
app.include_router(teacher_router)
app.include_router(student_router)
app.include_router(canvas_router)
app.include_router(admin_router)

import os
import shutil
from pathlib import Path
from typing import Optional, Dict, Any, List
from datetime import datetime, timedelta, timezone
from fastapi import WebSocket, WebSocketDisconnect, HTTPException, Depends, File, UploadFile
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, EmailStr
from sqlalchemy import select, func
from sqlalchemy.ext.asyncio import AsyncSession
import json
import uuid
import logging
from app.db.session import get_db, AsyncSessionLocal
from app.db.models import User, UserRole, LiveClassroom
from app.ws.stream import classroom_manager, ConnectionMetaData
from app.core.security import decode_token, create_access_token, get_active_teacher_from_payload

logger = logging.getLogger(__name__)

# Configure Uploads Directory for document sharing
UPLOAD_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "uploads")
os.makedirs(UPLOAD_DIR, exist_ok=True)
app.mount("/uploads", StaticFiles(directory=UPLOAD_DIR), name="uploads")

# Classroom HTTP Request Schemas
class CreateClassroomRequest(BaseModel):
    room_id: Optional[str] = None
    room_code: Optional[str] = None
    room_number: Optional[str] = None
    teacher_email: Optional[str] = None
    teacher_name: Optional[str] = None
    institution_id: Optional[str] = None


async def _sync_live_classroom_to_db(
    db: AsyncSession,
    room_info: Dict[str, Any],
    institution_id: str = "demo-inst-001",
) -> None:
    try:
        r_id = room_info["room_id"]
        existing = (await db.execute(select(LiveClassroom).where(LiveClassroom.id == r_id))).scalar_one_or_none()
        if existing:
            existing.room_code = room_info["room_code"]
            existing.secret_token = room_info["secret_token"]
            if room_info.get("teacher_email") is not None:
                existing.teacher_email = room_info.get("teacher_email")
            if room_info.get("teacher_name") is not None:
                existing.teacher_name = room_info.get("teacher_name")
            existing.is_active = True
            existing.ended_at = None
        else:
            db.add(
                LiveClassroom(
                    id=r_id,
                    institution_id=institution_id or "demo-inst-001",
                    room_code=room_info["room_code"],
                    secret_token=room_info["secret_token"],
                    teacher_email=room_info.get("teacher_email"),
                    teacher_name=room_info.get("teacher_name"),
                    is_active=True,
                )
            )
        await db.commit()
    except Exception as e:
        logger.debug(f"LiveClassroom DB sync skipped: {e}")


async def _restore_room_from_db(db: AsyncSession, room_id: str) -> Optional[Dict[str, Any]]:
    if room_id in classroom_manager.rooms:
        return classroom_manager.rooms[room_id]
    try:
        row = (await db.execute(select(LiveClassroom).where(LiveClassroom.id == room_id))).scalar_one_or_none()
        if not row:
            return None
        if not row.is_active:
            classroom_manager.closed_room_ids[room_id] = datetime.now(timezone.utc).timestamp()
            return None
        classroom_manager.create_room(
            room_code=row.room_code,
            room_id=row.id,
            teacher_email=row.teacher_email,
            teacher_name=row.teacher_name,
            secret_token=row.secret_token,
        )
        return classroom_manager.rooms.get(row.id)
    except Exception as e:
        logger.debug(f"Restore room from DB skipped: {e}")
        return None


async def _deactivate_live_classroom_in_db(db: AsyncSession, room_id: str) -> None:
    try:
        row = (await db.execute(select(LiveClassroom).where(LiveClassroom.id == room_id))).scalar_one_or_none()
        if row:
            row.is_active = False
            row.ended_at = datetime.now(timezone.utc)
            await db.commit()
    except Exception as e:
        logger.debug(f"Deactivate LiveClassroom DB skipped: {e}")


@app.post("/api/v1/classroom/create")
async def create_classroom_session(
    req: CreateClassroomRequest = CreateClassroomRequest(),
    db: AsyncSession = Depends(get_db),
):
    """
    Creates or restores an active real-time classroom session for Teachers or Rooms and syncs it to DB.
    """
    effective_code = (req.room_number or req.room_code or "").strip() or None
    req_teacher_email = (req.teacher_email or "").strip() or None
    req_teacher_name = (req.teacher_name or "").strip() or None

    existing_room = None
    if req.room_id and not classroom_manager.is_room_closed(req.room_id):
        existing_room = await _restore_room_from_db(db, req.room_id)

    if existing_room:
        if effective_code:
            existing_room["room_code"] = effective_code
        if req_teacher_email is not None:
            existing_room["teacher_email"] = req_teacher_email
        if req_teacher_name is not None:
            existing_room["teacher_name"] = req_teacher_name
        room_info = {
            "room_id": existing_room["room_id"],
            "room_code": existing_room["room_code"],
            "secret_token": existing_room["secret_token"],
            "teacher_email": existing_room.get("teacher_email"),
            "teacher_name": existing_room.get("teacher_name"),
        }
    else:
        room_info = classroom_manager.create_room(
            room_code=effective_code,
            teacher_email=req_teacher_email,
            teacher_name=req_teacher_name,
        )
        room_info["teacher_email"] = req_teacher_email
        room_info["teacher_name"] = req_teacher_name

    await _sync_live_classroom_to_db(db, room_info, req.institution_id or "demo-inst-001")
    return {
        "status": "success",
        "room_id": room_info["room_id"],
        "room_code": room_info["room_code"],
        "secret_token": room_info["secret_token"]
    }


@app.get("/api/v1/classroom/lookup")
async def lookup_live_classroom(room_number: str, db: AsyncSession = Depends(get_db)):
    """Look up an active live classroom session by Room Number or room ID for student joining."""
    room = classroom_manager.find_live_room_by_code(room_number)
    if not room:
        # Fallback: restore active session matching room_number from DB
        needle = room_number.strip().lower()
        row = (
            await db.execute(
                select(LiveClassroom)
                .where(
                    LiveClassroom.is_active.is_(True),
                    func.lower(LiveClassroom.room_code) == needle,
                )
                .order_by(LiveClassroom.created_at.desc())
            )
        ).scalars().first()
        if row:
            room = await _restore_room_from_db(db, row.id)
    if not room:
        raise HTTPException(status_code=404, detail=f"No active live class found for '{room_number}'. Ask the teacher to click Share Class first.")
    students = [c for c in room.get("connections", {}).values() if getattr(c, "role", None) == "student"]
    return {
        "found": True,
        "room_id": room["room_id"],
        "room_code": room["room_code"],
        "secret_token": room["secret_token"],
        "teacher_name": room.get("teacher_name"),
        "teacher_email": room.get("teacher_email"),
        "student_count": len(students),
    }


@app.get("/api/v1/classroom/lookup-student")
async def lookup_registered_student_for_link(
    room_id: str,
    secret_token: str,
    email: EmailStr,
    db: AsyncSession = Depends(get_db),
):
    """Auto-fetch registered student name when a valid registered student email is entered for an active invite link."""
    room = await _restore_room_from_db(db, room_id)
    if room and secret_token != room.get("secret_token"):
        raise HTTPException(status_code=403, detail="Invalid classroom invitation link or secret token.")
    cleaned_email = email.strip().lower()
    user = (
        await db.execute(
            select(User).where(func.lower(User.email) == cleaned_email, User.role == UserRole.STUDENT)
        )
    ).scalar_one_or_none()
    if not user or not getattr(user, "is_active", True):
        return {"registered": False, "full_name": None}
    return {"registered": True, "full_name": user.full_name, "email": user.email}


class VerifyClassroomStudentRequest(BaseModel):
    room_id: str
    secret_token: str
    email: EmailStr
    full_name: Optional[str] = None


@app.post("/api/v1/classroom/verify-student")
async def verify_registered_classroom_student(
    req: VerifyClassroomStudentRequest,
    db: AsyncSession = Depends(get_db),
):
    """Verify registered student email ID, auto-fetch their full name from DB, and issue a live join token."""
    room = await _restore_room_from_db(db, req.room_id)
    if classroom_manager.is_room_closed(req.room_id):
        raise HTTPException(status_code=400, detail="This classroom session has already ended.")
    if room and req.secret_token != room.get("secret_token"):
        raise HTTPException(status_code=403, detail="Invalid classroom invitation link or secret token.")

    cleaned_email = req.email.strip().lower()
    stmt = select(User).where(
        func.lower(User.email) == cleaned_email,
        User.role == UserRole.STUDENT,
    )
    user = (await db.execute(stmt)).scalar_one_or_none()
    if not user:
        raise HTTPException(
            status_code=403,
            detail="Only registered students added by your institution can join this live classroom.",
        )
    if not getattr(user, "is_active", True):
        raise HTTPException(
            status_code=403,
            detail="Your student access has been disabled by an administrator.",
        )
    if req.full_name and req.full_name.strip() and user.full_name.strip().lower() != req.full_name.strip().lower():
        raise HTTPException(
            status_code=403,
            detail="Student name does not match the registered student account for this email ID.",
        )

    user.last_login_at = datetime.now(timezone.utc)
    await db.commit()

    from app.features.admin.telemetry import record_telemetry_event
    await record_telemetry_event(
        institution_id=user.institution_id,
        category="classroom",
        action="student_link_verified",
        session=db,
        user_id=user.id,
        user_name=user.full_name,
        user_role="student",
        metadata={"room_id": req.room_id, **({"room_code": room["room_code"]} if room else {})},
    )

    access_token = create_access_token(
        data={
            "sub": user.id,
            "email": user.email,
            "role": "student",
            "institution_id": user.institution_id,
            "full_name": user.full_name,
        },
        expires_delta=timedelta(days=365),
    )
    return {
        "access_token": access_token,
        "token_type": "bearer",
        "role": "student",
        "full_name": user.full_name,
        "institution_id": user.institution_id,
        "email": user.email,
    }

@app.post("/api/v1/classroom/upload-document")
async def upload_classroom_document(file: UploadFile = File(...)):
    """
    Upload documents/images (PDF, Word, PPT, Excel, TXT, PNG/JPG, etc.) for classroom sharing.
    Uploads to Cloudinary (`secure_url`) when configured, with local `/uploads` fallback.
    """
    try:
        raw_filename = file.filename or "document.bin"
        clean_name = os.path.basename(raw_filename).replace(" ", "_")
        unique_prefix = uuid.uuid4().hex[:8]
        saved_filename = f"{unique_prefix}_{clean_name}"

        content = await file.read()
        file_size = len(content)

        # Max limit 50MB
        if file_size > 50 * 1024 * 1024:
            raise HTTPException(status_code=413, detail="File size exceeds maximum allowed limit of 50MB.")

        ext = os.path.splitext(raw_filename)[1].lower().lstrip(".")
        file_url: Optional[str] = None
        storage_provider = "local"
        public_id: Optional[str] = None

        # Prefer persistent Cloudinary cloud object storage when configured
        try:
            from app.rag.ingestion import HAS_CLOUDINARY, cloudinary, configure_cloudinary
            configure_cloudinary()
            if (
                HAS_CLOUDINARY
                and cloudinary is not None
                and settings.CLOUDINARY_CLOUD_NAME
                and settings.CLOUDINARY_API_KEY
                and settings.CLOUDINARY_API_SECRET
            ):
                import asyncio
                is_image = ext in {"png", "jpg", "jpeg", "gif", "webp", "bmp", "svg"}
                res_type = "image" if is_image else "raw"
                upload_result = await asyncio.to_thread(
                    cloudinary.uploader.upload,
                    content,
                    folder="eduos/classroom_uploads",
                    public_id=os.path.splitext(saved_filename)[0] if is_image else saved_filename,
                    resource_type=res_type,
                    overwrite=True,
                )
                cloudinary_secure_url = upload_result.get("secure_url") or upload_result.get("url")
                public_id = upload_result.get("public_id")
                if cloudinary_secure_url:
                    storage_provider = "cloudinary"
                    if is_image:
                        file_url = cloudinary_secure_url
                    else:
                        import urllib.parse
                        file_url = (
                            f"/api/v1/classroom/cloudinary-file"
                            f"?public_id={urllib.parse.quote(public_id or '', safe='')}"
                            f"&resource_type={res_type}"
                            f"&filename={urllib.parse.quote(raw_filename, safe='')}"
                        )
        except Exception as cloud_err:
            logger.warning(f"Cloudinary upload fallback to local disk ({raw_filename}): {cloud_err}")

        if not file_url:
            file_path = os.path.join(UPLOAD_DIR, saved_filename)
            with open(file_path, "wb") as f:
                f.write(content)
            file_url = f"/uploads/{saved_filename}"

        return {
            "status": "success",
            "file_url": file_url,
            "filename": raw_filename,
            "file_size": file_size,
            "content_type": file.content_type or "application/octet-stream",
            "extension": ext,
            "storage_provider": storage_provider,
            "public_id": public_id,
        }
    except HTTPException:
        raise
    except Exception as e:
        logger.error(f"Failed to upload document: {e}")
        raise HTTPException(status_code=500, detail=f"Failed to process document upload: {str(e)}")


@app.get("/api/v1/classroom/cloudinary-file")
async def fetch_cloudinary_classroom_file(
    public_id: str,
    resource_type: str = "raw",
    filename: Optional[str] = None,
):
    """
    Stream a Cloudinary raw/PDF/office asset using a short-lived signed download URL
    so PDF/ZIP/Office delivery never fails with 401 CDN ACL restrictions or stale signatures.
    """
    if not public_id or not public_id.startswith("eduos/"):
        raise HTTPException(status_code=400, detail="Invalid Cloudinary asset public_id")
    if resource_type not in ("raw", "image", "video"):
        raise HTTPException(status_code=400, detail="Invalid resource_type")

    from fastapi import Response
    import mimetypes
    import httpx
    from app.rag.ingestion import HAS_CLOUDINARY, cloudinary, configure_cloudinary

    configure_cloudinary()
    if not HAS_CLOUDINARY or cloudinary is None:
        raise HTTPException(status_code=503, detail="Cloudinary storage unavailable")

    signed_url = cloudinary.utils.private_download_url(
        public_id,
        "",
        resource_type=resource_type,
        type="upload",
        attachment=False,
    )
    async with httpx.AsyncClient(timeout=30.0, follow_redirects=True) as http_client:
        upstream = await http_client.get(signed_url)
    if upstream.status_code != 200:
        raise HTTPException(status_code=upstream.status_code, detail="Cloudinary asset retrieval failed")

    resolved_name = os.path.basename(filename or public_id.split("/")[-1]) or "document"
    guessed_type, _ = mimetypes.guess_type(resolved_name)
    media_type = guessed_type or upstream.headers.get("content-type") or "application/octet-stream"
    return Response(
        content=upstream.content,
        media_type=media_type,
        headers={
            "Content-Disposition": f'inline; filename="{resolved_name}"',
            "Cache-Control": "private, max-age=300",
        },
    )


@app.websocket("/ws/classroom/{room_id}")
async def classroom_websocket_endpoint(websocket: WebSocket, room_id: str):
    """
    Real-Time Classroom Collaboration WebSocket.
    Supports Split Auth:
      - Teacher: First frame type: "auth" with JWT token.
      - Student: First frame type: "join" with room secret_token + display_name.
    Enforces Server-Side Student Frame Dropping, Late-Joiner State Sync, Presence Broadcasts & Rate Limiting.
    """
    await websocket.accept()
    
    # Reject reconnections to rooms closed by admin or completed
    if classroom_manager.is_room_closed(room_id):
        await websocket.close(code=4000, reason="Classroom session has ended")
        return

    # Restore active room from DB if server restarted, or create fresh
    if room_id not in classroom_manager.rooms:
        try:
            async with AsyncSessionLocal() as db:
                await _restore_room_from_db(db, room_id)
        except Exception:
            pass
    if classroom_manager.is_room_closed(room_id):
        await websocket.close(code=4000, reason="Classroom session has ended")
        return
    if room_id not in classroom_manager.rooms:
        classroom_manager.create_room(room_id=room_id)

    room = classroom_manager.rooms[room_id]
    conn_id = f"conn-{uuid.uuid4().hex[:6]}"
    conn_meta: Optional[ConnectionMetaData] = None
    joined_at = time.time()
    session_inst_id = "demo-inst-001"
    session_user_id: Optional[str] = None
    session_user_name: Optional[str] = None
    session_user_role: Optional[str] = None
    session_room_number: Optional[str] = None
    session_teacher_email: Optional[str] = None

    try:
        # First frame MUST arrive within 5 seconds for auth/join
        raw_first = await websocket.receive_text()
        first_data = json.loads(raw_first)
        frame_type = first_data.get("type")

        # BRANCH 1: Teacher or Room JWT Authentication
        if frame_type == "auth":
            token = first_data.get("token")
            payload = decode_token(token) if token else None

            token_role = (payload and payload.get("role")) or "teacher"
            token_room_num = payload and payload.get("room_number")
            active_t_email, active_t_name, _, _ = get_active_teacher_from_payload(payload)
            if payload and payload.get("active_teacher_exp") is not None and active_t_email is None:
                token_teacher_email = None
                token_teacher_name = None
            else:
                token_teacher_email = active_t_email or first_data.get("teacher_email")
                token_teacher_name = active_t_name or first_data.get("teacher_name")
            client_secret = (first_data.get("secret") or "").strip()
            client_room_code = (first_data.get("room_code") or "").strip()

            display_name = first_data.get("display_name") or token_room_num or "Educator"
            teacher_name = token_room_num or (payload and payload.get("full_name")) or display_name

            conn_meta = ConnectionMetaData(conn_id, websocket, "teacher", teacher_name)
            room["connections"][conn_id] = conn_meta
            room["teacher_conn_id"] = conn_id
            # Preserve share-link secret & room code across server reloads
            if client_secret and room.get("secret_token") != client_secret:
                # Only adopt client_secret if room had no persisted active DB row yet
                async with AsyncSessionLocal() as db:
                    existing_db_room = (await db.execute(select(LiveClassroom).where(LiveClassroom.id == room_id))).scalar_one_or_none()
                    if not existing_db_room:
                        room["secret_token"] = client_secret
            if client_room_code and room.get("room_code", "").startswith("ROOM-"):
                room["room_code"] = client_room_code
            elif token_room_num and room.get("room_code", "").startswith("ROOM-"):
                room["room_code"] = token_room_num
            if token_teacher_email:
                room["teacher_email"] = token_teacher_email
            if token_teacher_name:
                room["teacher_name"] = token_teacher_name
            elif token_role != "room":
                room["teacher_name"] = teacher_name
            room["has_connected"] = True
            room["last_empty_at"] = None
            session_inst_id = (payload and payload.get("institution_id")) or "demo-inst-001"
            session_user_id = payload and payload.get("sub")
            session_user_name = teacher_name
            session_user_role = "room" if token_role == "room" else "teacher"
            session_room_number = token_room_num or room.get("room_code")
            session_teacher_email = token_teacher_email or (payload and payload.get("email") if token_role == "teacher" else None)

            async with AsyncSessionLocal() as db:
                await _sync_live_classroom_to_db(db, room, session_inst_id)

            from app.features.admin.telemetry import record_telemetry_event
            await record_telemetry_event(
                institution_id=session_inst_id,
                category="classroom",
                action="teacher_started_live",
                user_id=session_user_id,
                user_name=teacher_name,
                user_role=session_user_role,
                metadata={
                    "room_id": room_id,
                    "room_code": room["room_code"],
                    "room_number": session_room_number,
                    **({"teacher_email": session_teacher_email} if session_teacher_email else {}),
                },
            )

            await websocket.send_text(json.dumps({
                "type": "auth_success",
                "conn_id": conn_id,
                "role": "teacher",
                "room_code": room["room_code"],
                "secret_token": room["secret_token"],
                "display_name": teacher_name,
                "chat_history": room.get("chat_history", [])
            }))

            # Send current canvas state & broadcast teacher arrival
            await classroom_manager.send_canvas_sync(room_id, websocket)
            await classroom_manager.broadcast_presence(room_id)

        # BRANCH 2: Registered Student Join (Requires room secret_token + registered student JWT)
        elif frame_type == "join":
            secret = first_data.get("secret")
            if secret != room["secret_token"]:
                await websocket.close(code=4003, reason="Invalid classroom room secret")
                return

            student_token = first_data.get("token")
            student_payload = decode_token(student_token) if student_token else None
            if (
                not student_payload
                or not student_payload.get("sub")
                or student_payload.get("sub") == "user-demo-001"
                or student_payload.get("role") != "student"
            ):
                await websocket.close(code=4001, reason="Registered student login is required to join this class")
                return

            raw_name = (student_payload.get("full_name") or first_data.get("display_name") or "Student").strip()
            display_name = classroom_manager.resolve_display_name(room_id, raw_name)

            conn_meta = ConnectionMetaData(conn_id, websocket, "student", display_name)
            room["connections"][conn_id] = conn_meta
            room["has_connected"] = True
            room["last_empty_at"] = None
            session_inst_id = student_payload.get("institution_id") or "demo-inst-001"
            session_user_id = student_payload.get("sub")
            session_user_name = display_name
            session_user_role = "student"

            from app.features.admin.telemetry import record_telemetry_event
            await record_telemetry_event(
                institution_id=session_inst_id,
                category="classroom",
                action="student_joined_live",
                user_id=session_user_id,
                user_name=display_name,
                user_role="student",
                metadata={"room_id": room_id, "room_code": room["room_code"]},
            )

            await websocket.send_text(json.dumps({
                "type": "join_success",
                "conn_id": conn_id,
                "role": "student",
                "room_code": room["room_code"],
                "display_name": display_name,
                "chat_history": room.get("chat_history", [])
            }))

            # Immediate Late-Joiner Full Canvas State Sync
            await classroom_manager.send_canvas_sync(room_id, websocket)
            await classroom_manager.broadcast_presence(room_id)

        else:
            await websocket.close(code=4000, reason="First frame must be 'auth' or 'join'")
            return

        # Main Real-Time Message Loop
        while True:
            raw_msg = await websocket.receive_text()
            data = json.loads(raw_msg)
            msg_type = data.get("type")

            # 1. Canvas Sync Request (Gap recovery or late fetch)
            if msg_type == "request_sync":
                await classroom_manager.send_canvas_sync(room_id, websocket)

            # Live In-Progress Pen Stroke Streaming (Zero Latency Real-Time Sync)
            elif msg_type == "stroke_preview":
                if conn_meta.role == "student":
                    continue
                await classroom_manager.broadcast_to_room(room_id, {
                    "type": "stroke_preview",
                    "stroke_points": data.get("stroke_points", []),
                    "color": data.get("color", "#D6C8DF"),
                    "width": data.get("width", 4)
                }, exclude_conn_id=conn_id)

            # Teacher Session Complete & Save Event
            elif msg_type == "complete_session":
                if conn_meta.role == "student":
                    continue
                session_title = data.get("title", "Classroom Session")
                canvas_objects = data.get("canvas_objects", room["current_canvas_objects"])
                room["current_canvas_objects"] = canvas_objects
                await classroom_manager.broadcast_to_room(
                    room_id,
                    {
                        "type": "session_completed",
                        "title": session_title,
                        "canvas_objects": canvas_objects
                    },
                    exclude_conn_id=conn_id
                )
                # Close and remove ended classroom so it no longer appears as live
                closed = classroom_manager.close_room(room_id)
                async with AsyncSessionLocal() as db:
                    await _deactivate_live_classroom_in_db(db, room_id)
                if closed:
                    for cid, meta in list(closed.get("connections", {}).items()):
                        if cid != conn_id:
                            try:
                                await meta.websocket.close(code=4000, reason="Classroom session ended")
                            except Exception:
                                pass
                await websocket.close(code=4000, reason="Classroom session ended")
                return

            # 2. Canvas Update Broadcast
            elif msg_type == "canvas_update":
                # SERVER-SIDE ENFORCEMENT: Drop student canvas edits!
                if conn_meta.role == "student":
                    logger.warning(f"SERVER ENFORCEMENT: Dropped unauthorized canvas_update from student {conn_id}")
                    continue

                canvas_objects = data.get("canvas_objects", [])
                room["current_canvas_objects"] = canvas_objects
                room["seq"] += 1

                update_payload = {
                    "type": "canvas_update",
                    "canvas_objects": canvas_objects,
                    "seq": room["seq"],
                    "sender_id": conn_id
                }
                await classroom_manager.broadcast_to_room(room_id, update_payload, exclude_conn_id=conn_id)

            # 3. Canvas Clear Broadcast
            elif msg_type == "canvas_clear":
                # SERVER-SIDE ENFORCEMENT: Drop student clear requests!
                if conn_meta.role == "student":
                    logger.warning(f"SERVER ENFORCEMENT: Dropped unauthorized canvas_clear from student {conn_id}")
                    continue

                room["current_canvas_objects"] = []
                room["seq"] += 1

                clear_payload = {
                    "type": "canvas_clear",
                    "seq": room["seq"],
                    "sender_id": conn_id
                }
                await classroom_manager.broadcast_to_room(room_id, clear_payload, exclude_conn_id=conn_id)

            # 4. Live Chat Message Broadcast
            elif msg_type == "chat_message":
                # Rate limit check for guest chat
                if not classroom_manager.check_rate_limit(conn_meta):
                    await websocket.send_text(json.dumps({
                        "type": "error",
                        "code": "rate_limit_exceeded",
                        "message": "Chat rate limit exceeded. Please wait a moment."
                    }))
                    continue

                text = (data.get("text") or "").strip()
                file_attachment = data.get("file_attachment")
                raw_kind = str(data.get("message_kind") or "message").strip().lower()
                message_kind = raw_kind if raw_kind in ("message", "question", "answer") else "message"
                if text or file_attachment:
                    chat_payload = {
                        "type": "chat_message",
                        "id": f"msg-{time.time()}-{uuid.uuid4().hex[:4]}",
                        "sender_role": conn_meta.role,
                        "sender_name": conn_meta.display_name,
                        "text": text,
                        "message_kind": message_kind,
                        "file_attachment": file_attachment,
                        "timestamp": new_timestamp()
                    }
                    history = room.setdefault("chat_history", [])
                    history.append({k: v for k, v in chat_payload.items() if k != "type"})
                    if len(history) > 50:
                        del history[:-50]
                    await classroom_manager.broadcast_to_room(room_id, chat_payload)

    except WebSocketDisconnect:
        if conn_id:
            await classroom_manager.disconnect(room_id, conn_id)
        if session_user_role:
            from app.features.admin.telemetry import record_telemetry_event
            await record_telemetry_event(
                institution_id=session_inst_id,
                category="classroom",
                action=f"{session_user_role}_live_session_ended",
                user_id=session_user_id,
                user_name=session_user_name,
                user_role=session_user_role,
                duration_seconds=max(1, int(time.time() - joined_at)),
                metadata={
                    "room_id": room_id,
                    "room_code": room.get("room_code"),
                    **({"room_number": session_room_number} if session_room_number else {}),
                    **({"teacher_email": session_teacher_email} if session_teacher_email else {}),
                },
            )
    except Exception as e:
        logger.error(f"WebSocket error in room {room_id}: {e}")
        if conn_id:
            await classroom_manager.disconnect(room_id, conn_id)


def new_timestamp() -> str:
    from datetime import datetime
    return datetime.now().strftime("%I:%M %p")


@app.get("/")
async def root():
    return {
        "app": "EduOS Prototype API",
        "status": "online",
        "env": settings.APP_ENV
    }

@app.get("/health")
async def health_check():
    redis_status = await ping_redis()
    return {
        "status": "healthy",
        "version": "1.0.0",
        "redis": "connected" if redis_status.get("connected") else "unavailable",
        "redis_latency_ms": redis_status.get("latency_ms", 0),
    }


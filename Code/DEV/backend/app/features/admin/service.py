import json
import re
import secrets
import string
import uuid
from typing import List, Optional
from fastapi import HTTPException, status
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import select, func

from app.core.config import settings
from app.core.redis_client import ping_redis
from app.core.security import get_password_hash
from app.ai.orchestrator import AIOrchestrator
from app.ws.stream import classroom_manager
from app.db.models import (
    User,
    UserRole,
    Conversation,
    Message,
    KnowledgeChunk,
    Subject,
    Topic,
    CanvasSession,
    CanvasObject,
    TelemetryEvent,
)
from app.features.admin.schemas import (
    AdminUserSummary,
    CreateUserRequest,
    CreateUserResponse,
    BulkStudentRequest,
    BulkStudentResponse,
    BulkStudentResultItem,
    UpdateUserRequest,
    ResetPasswordResponse,
    AdminMonitoringResponse,
    ProviderTelemetry,
    LiveClassroomInfo,
    AIEventMetadata,
    CanvasSessionMonitorItem,
    UserActivityTelemetryItem,
    RoomTelemetryItem,
    SystemActivityEventItem,
)


def generate_temp_password(length: int = 10) -> str:
    """Generate a readable temporary password without ambiguous characters."""
    alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789!@#$"
    return "".join(secrets.choice(alphabet) for _ in range(length))


def _normalize_tag(raw: Optional[str]) -> Optional[str]:
    if raw is None:
        return None
    cleaned = raw.strip()
    return cleaned[:64] if cleaned else None


def _to_user_summary(user: User) -> AdminUserSummary:
    role_val = user.role.value if hasattr(user.role, "value") else str(user.role)
    room_num = getattr(user, "room_number", None) or (user.full_name if role_val == "room" else None)
    return AdminUserSummary(
        id=user.id,
        email=user.email,
        full_name=room_num or user.full_name,
        room_number=room_num,
        role=role_val,
        tag=getattr(user, "tag", None),
        is_active=bool(getattr(user, "is_active", True)),
        must_change_password=bool(getattr(user, "must_change_password", False)),
        last_login_at=getattr(user, "last_login_at", None),
        created_at=user.created_at,
    )


class AdminService:
    def __init__(self, session: AsyncSession):
        self.session = session

    async def list_users(
        self,
        institution_id: str,
        role: Optional[str] = None,
        search: Optional[str] = None,
        tag: Optional[str] = None,
    ) -> List[AdminUserSummary]:
        stmt = select(User).where(User.institution_id == institution_id)
        if role and role != "all":
            try:
                stmt = stmt.where(User.role == UserRole(role))
            except ValueError:
                raise HTTPException(status_code=400, detail=f"Invalid role filter: {role}")

        stmt = stmt.order_by(User.created_at.desc())
        res = await self.session.execute(stmt)
        users = list(res.scalars().all())

        if tag and tag.strip().lower() != "all":
            t_norm = tag.strip().lower()
            if t_norm == "untagged":
                users = [u for u in users if not getattr(u, "tag", None)]
            else:
                users = [u for u in users if (getattr(u, "tag", None) or "").lower() == t_norm]

        if search:
            q = search.strip().lower()
            users = [
                u for u in users
                if q in u.full_name.lower()
                or q in u.email.lower()
                or q in (getattr(u, "room_number", None) or "").lower()
                or q in (getattr(u, "tag", None) or "").lower()
            ]

        return [_to_user_summary(u) for u in users]

    async def create_user(self, institution_id: str, req: CreateUserRequest) -> CreateUserResponse:
        if req.role == UserRole.ROOM:
            raw_room = (req.room_number or req.full_name or "").strip()
            if not raw_room:
                raise HTTPException(
                    status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                    detail="Room number is required when creating a classroom room.",
                )
            dup_room_res = await self.session.execute(
                select(User).where(
                    User.institution_id == institution_id,
                    User.role == UserRole.ROOM,
                    func.lower(User.room_number) == raw_room.lower(),
                )
            )
            if dup_room_res.scalar_one_or_none():
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail=f"Classroom '{raw_room}' already exists.",
                )
            if req.email:
                normalized_email = req.email.strip().lower()
            else:
                slug = re.sub(r"[^a-z0-9]+", "-", raw_room.lower()).strip("-") or "room"
                normalized_email = f"room.{slug}.{uuid.uuid4().hex[:6]}@room.eduos.local"
            display_name = raw_room
            room_num_val: Optional[str] = raw_room
        else:
            if not req.email or not (req.full_name or "").strip():
                raise HTTPException(
                    status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                    detail="Full name and email are required.",
                )
            normalized_email = req.email.strip().lower()
            display_name = req.full_name.strip()
            room_num_val = req.room_number.strip() if req.room_number else None

        existing_res = await self.session.execute(select(User).where(User.email == normalized_email))
        if existing_res.scalar_one_or_none():
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=f"A user with email '{normalized_email}' already exists.",
            )

        raw_temp_password = (req.temp_password or "").strip() or generate_temp_password()
        new_user = User(
            id=str(uuid.uuid4()),
            institution_id=institution_id,
            email=normalized_email,
            hashed_password=get_password_hash(raw_temp_password),
            full_name=display_name,
            room_number=room_num_val,
            role=req.role,
            tag=_normalize_tag(req.tag),
            is_active=req.is_active,
            must_change_password=req.must_change_password,
        )
        self.session.add(new_user)
        await self.session.commit()
        await self.session.refresh(new_user)

        return CreateUserResponse(user=_to_user_summary(new_user), temp_password=raw_temp_password)

    async def bulk_create_students(
        self, institution_id: str, req: BulkStudentRequest
    ) -> BulkStudentResponse:
        results: List[BulkStudentResultItem] = []
        created_count = 0
        skipped_count = 0
        shared_pw = (req.default_temp_password or "").strip()
        shared_tag = _normalize_tag(req.default_tag)

        for item in req.students:
            normalized_email = item.email.strip().lower()
            target_role = item.role if item.role in (UserRole.STUDENT, UserRole.TEACHER, UserRole.HOD) else UserRole.STUDENT
            role_str = target_role.value
            row_tag = _normalize_tag(item.tag) or shared_tag
            existing_res = await self.session.execute(select(User).where(User.email == normalized_email))
            if existing_res.scalar_one_or_none():
                skipped_count += 1
                results.append(
                    BulkStudentResultItem(
                        email=normalized_email,
                        full_name=item.full_name.strip(),
                        role=role_str,
                        tag=row_tag,
                        status="skipped_existing",
                    )
                )
                continue

            raw_pw = (item.temp_password or "").strip() or shared_pw or generate_temp_password()
            student = User(
                id=str(uuid.uuid4()),
                institution_id=institution_id,
                email=normalized_email,
                hashed_password=get_password_hash(raw_pw),
                full_name=item.full_name.strip(),
                role=target_role,
                tag=row_tag,
                is_active=True,
                must_change_password=bool(getattr(req, "must_change_password", True)),
            )
            self.session.add(student)
            await self.session.flush()
            await self.session.refresh(student)
            created_count += 1
            results.append(
                BulkStudentResultItem(
                    email=normalized_email,
                    full_name=student.full_name,
                    role=role_str,
                    tag=row_tag,
                    status="created",
                    temp_password=raw_pw,
                    user=_to_user_summary(student),
                )
            )

        await self.session.commit()
        return BulkStudentResponse(
            created_count=created_count,
            skipped_count=skipped_count,
            results=results,
        )

    async def update_user(
        self,
        institution_id: str,
        acting_user_id: str,
        user_id: str,
        req: UpdateUserRequest,
    ) -> AdminUserSummary:
        res = await self.session.execute(
            select(User).where(User.id == user_id, User.institution_id == institution_id)
        )
        user = res.scalar_one_or_none()
        if not user:
            raise HTTPException(status_code=404, detail="User not found")

        if user.id == acting_user_id and req.is_active is False:
            raise HTTPException(status_code=400, detail="You cannot revoke your own admin access.")

        if req.full_name is not None:
            user.full_name = req.full_name.strip()
        if req.room_number is not None:
            user.room_number = req.room_number.strip() or None
            if user.role == UserRole.ROOM and user.room_number:
                user.full_name = user.room_number
        if req.role is not None:
            user.role = req.role
        if req.tag is not None:
            user.tag = _normalize_tag(req.tag)
        if req.is_active is not None:
            user.is_active = req.is_active
        if req.must_change_password is not None:
            user.must_change_password = req.must_change_password

        await self.session.commit()
        await self.session.refresh(user)
        return _to_user_summary(user)

    async def reset_user_password(
        self,
        institution_id: str,
        user_id: str,
        temp_password: Optional[str] = None,
    ) -> ResetPasswordResponse:
        res = await self.session.execute(
            select(User).where(User.id == user_id, User.institution_id == institution_id)
        )
        user = res.scalar_one_or_none()
        if not user:
            raise HTTPException(status_code=404, detail="User not found")

        raw_pw = (temp_password or "").strip() or generate_temp_password()
        user.hashed_password = get_password_hash(raw_pw)
        user.must_change_password = True
        await self.session.commit()

        return ResetPasswordResponse(user_id=user.id, email=user.email, temp_password=raw_pw)

    async def delete_user(self, institution_id: str, acting_user_id: str, user_id: str) -> None:
        if user_id == acting_user_id:
            raise HTTPException(status_code=400, detail="You cannot delete your own admin account.")

        res = await self.session.execute(
            select(User).where(User.id == user_id, User.institution_id == institution_id)
        )
        user = res.scalar_one_or_none()
        if not user:
            raise HTTPException(status_code=404, detail="User not found")

        if user.role == UserRole.SUPER_ADMIN:
            raise HTTPException(status_code=400, detail="Super Admin accounts cannot be deleted.")

        await self.session.delete(user)
        await self.session.commit()

    async def get_monitoring_snapshot(self, institution_id: str) -> AdminMonitoringResponse:
        # 1. Users breakdown (tenant-scoped)
        users_res = await self.session.execute(
            select(User).where(User.institution_id == institution_id)
        )
        users = list(users_res.scalars().all())
        user_map = {u.id: u.full_name for u in users}

        role_counts = {"student": 0, "teacher": 0, "room": 0, "hod": 0, "college_admin": 0, "super_admin": 0}
        active_users = 0
        for u in users:
            r_val = u.role.value if hasattr(u.role, "value") else str(u.role)
            role_counts[r_val] = role_counts.get(r_val, 0) + 1
            if getattr(u, "is_active", True):
                active_users += 1

        # 2. Conversations & AI Message Telemetry (metadata only — preserves student chat privacy)
        conv_res = await self.session.execute(
            select(Conversation.id, Conversation.mode, Conversation.user_id).where(
                Conversation.institution_id == institution_id
            )
        )
        conversations = conv_res.all()
        conv_mode_map = {c.id: c.mode for c in conversations}

        msg_res = await self.session.execute(
            select(
                Message.id,
                Message.conversation_id,
                Message.provider_used,
                Message.response_mode,
                Message.tokens_used,
                Message.latency_ms,
                Message.created_at,
            )
            .where(Message.institution_id == institution_id)
            .order_by(Message.created_at.desc())
        )
        messages = msg_res.all()

        total_tokens = sum(m.tokens_used or 0 for m in messages)
        latencies = [m.latency_ms for m in messages if m.latency_ms is not None]

        provider_stats: dict[str, dict] = {}
        mode_breakdown = {"institution_grounded": 0, "hybrid": 0, "general": 0}
        for m in messages:
            if m.provider_used:
                ps = provider_stats.setdefault(m.provider_used, {"count": 0, "tokens": 0, "latencies": []})
                ps["count"] += 1
                ps["tokens"] += (m.tokens_used or 0)
                if m.latency_ms is not None:
                    ps["latencies"].append(m.latency_ms)
            if m.response_mode:
                rm = m.response_mode.value if hasattr(m.response_mode, "value") else str(m.response_mode)
                mode_breakdown[rm] = mode_breakdown.get(rm, 0) + 1

        # TelemetryEvent rows (canvas AI calls, active canvas duration, logins, live classroom events)
        te_res = await self.session.execute(
            select(TelemetryEvent)
            .where(TelemetryEvent.institution_id == institution_id)
            .order_by(TelemetryEvent.created_at.desc())
        )
        telemetry_events = list(te_res.scalars().all())

        canvas_ai_events = [e for e in telemetry_events if e.category == "ai_canvas"]
        canvas_activity_events = [e for e in telemetry_events if e.category == "canvas_activity"]

        canvas_ai_tokens = sum(e.tokens_used or 0 for e in canvas_ai_events)
        prompt_tokens_total = sum(e.prompt_tokens or 0 for e in telemetry_events)
        completion_tokens_total = sum(e.completion_tokens or 0 for e in telemetry_events)
        total_tokens += canvas_ai_tokens

        for e in canvas_ai_events:
            if e.provider_used:
                ps = provider_stats.setdefault(e.provider_used, {"count": 0, "tokens": 0, "latencies": []})
                ps["count"] += 1
                ps["tokens"] += (e.tokens_used or 0)
                if e.latency_ms is not None:
                    ps["latencies"].append(e.latency_ms)
            if e.latency_ms is not None:
                latencies.append(e.latency_ms)

        avg_latency = round(sum(latencies) / len(latencies), 1) if latencies else None
        total_canvas_time_seconds = sum(e.duration_seconds or 0 for e in telemetry_events if e.category in ("canvas_activity", "classroom"))

        recent_ai_events = [
            AIEventMetadata(
                id=m.id,
                mode=conv_mode_map.get(m.conversation_id, "unknown"),
                provider_used=m.provider_used,
                response_mode=m.response_mode.value if hasattr(m.response_mode, "value") else m.response_mode,
                tokens_used=m.tokens_used,
                latency_ms=m.latency_ms,
                created_at=m.created_at,
            )
            for m in messages[:15]
        ] + [
            AIEventMetadata(
                id=e.id,
                mode=f"canvas:{e.action}",
                provider_used=e.provider_used,
                response_mode="vision_canvas",
                tokens_used=e.tokens_used,
                latency_ms=e.latency_ms,
                created_at=e.created_at,
            )
            for e in canvas_ai_events[:15]
        ]
        recent_ai_events.sort(key=lambda item: item.created_at, reverse=True)
        recent_ai_events = recent_ai_events[:25]

        # 3. Academic & Canvas Counts (single combined scalar query + batched GROUP BY object counts)
        counts_row = (
            await self.session.execute(
                select(
                    select(func.count(Subject.id)).where(Subject.institution_id == institution_id).scalar_subquery(),
                    select(func.count(Topic.id)).where(Topic.institution_id == institution_id).scalar_subquery(),
                    select(func.count(KnowledgeChunk.id)).where(KnowledgeChunk.institution_id == institution_id).scalar_subquery(),
                )
            )
        ).one()
        subj_count, topic_count, chunk_count = (int(c or 0) for c in counts_row)

        canvas_res = await self.session.execute(
            select(CanvasSession)
            .where(CanvasSession.institution_id == institution_id)
            .order_by(CanvasSession.updated_at.desc())
            .limit(15)
        )
        canvas_sessions_raw = list(canvas_res.scalars().all())
        session_ids = [cs.id for cs in canvas_sessions_raw]
        obj_counts_map: dict[str, int] = {}
        if session_ids:
            obj_count_rows = await self.session.execute(
                select(CanvasObject.canvas_session_id, func.count(CanvasObject.id))
                .where(CanvasObject.canvas_session_id.in_(session_ids))
                .group_by(CanvasObject.canvas_session_id)
            )
            obj_counts_map = {sid: int(cnt or 0) for sid, cnt in obj_count_rows.all()}

        canvas_items: List[CanvasSessionMonitorItem] = [
            CanvasSessionMonitorItem(
                id=cs.id,
                topic_id=cs.topic_id,
                owner_name=user_map.get(cs.owner_user_id, cs.owner_user_id),
                object_count=obj_counts_map.get(cs.id, 0),
                updated_at=cs.updated_at,
            )
            for cs in canvas_sessions_raw
        ]

        # 4. AI Providers status
        orchestrator = AIOrchestrator()
        providers: List[ProviderTelemetry] = []
        for p in orchestrator.providers:
            configured = await p.health_check()
            p_stat = provider_stats.get(p.name, {"count": 0, "tokens": 0, "latencies": []})
            p_lats = p_stat["latencies"]
            providers.append(
                ProviderTelemetry(
                    name=p.name,
                    priority=p.priority,
                    configured=configured,
                    supports_vision=bool(getattr(p, "supports_vision", True)),
                    message_count=p_stat["count"],
                    tokens_used=p_stat.get("tokens", 0),
                    avg_latency_ms=round(sum(p_lats) / len(p_lats), 1) if p_lats else None,
                )
            )

        # 5. Live WebSocket Classrooms (deduplicated & active connections only)
        live_classrooms: List[LiveClassroomInfo] = []
        total_live_students = 0
        active_live_codes: set[str] = set()
        for room in classroom_manager.get_live_rooms():
            r_id = room["room_id"]
            r_code = room["room_code"]
            active_live_codes.add(r_code.strip().lower())
            students = [
                conn.display_name
                for conn in room["connections"].values()
                if conn.role == "student"
            ]
            total_live_students += len(students)
            live_classrooms.append(
                LiveClassroomInfo(
                    room_id=r_id,
                    room_code=r_code,
                    teacher_connected=room["teacher_conn_id"] is not None,
                    teacher_name=room.get("teacher_name"),
                    teacher_email=room.get("teacher_email"),
                    student_count=len(students),
                    students=students,
                    object_count=len(room.get("current_canvas_objects", [])),
                    seq=room.get("seq", 0),
                    created_at=room.get("created_at", 0.0),
                )
            )

        redis_health = await ping_redis()
        services = {
            "database": True,
            "tavily_search": bool(settings.TAVILY_API_KEY and "your_" not in settings.TAVILY_API_KEY),
            "cloudinary_storage": bool(settings.CLOUDINARY_CLOUD_NAME and "your_" not in settings.CLOUDINARY_CLOUD_NAME),
            "redis_configured": bool(settings.REDIS_URL),
            "redis_connected": bool(redis_health.get("connected")),
        }

        # 6. Per-user Canvas Time, AI Tokens & Activity Aggregation
        conv_owner_map = {c.id: c.user_id for c in conversations}
        canvas_obj_by_owner: dict[str, int] = {}
        for cs in canvas_sessions_raw:
            matching_item = next((ci for ci in canvas_items if ci.id == cs.id), None)
            if matching_item:
                canvas_obj_by_owner[cs.owner_user_id] = canvas_obj_by_owner.get(cs.owner_user_id, 0) + matching_item.object_count

        per_user_stats: dict[str, dict] = {}
        for u in users:
            per_user_stats[u.id] = {
                "canvas_time_seconds": 0,
                "ai_calls_count": 0,
                "tokens_used": 0,
                "last_activity_at": getattr(u, "last_login_at", None),
            }

        for m in messages:
            uid = conv_owner_map.get(m.conversation_id)
            if uid and uid in per_user_stats:
                st = per_user_stats[uid]
                st["ai_calls_count"] += 1
                st["tokens_used"] += (m.tokens_used or 0)
                if not st["last_activity_at"] or (m.created_at and m.created_at > st["last_activity_at"]):
                    st["last_activity_at"] = m.created_at

        email_to_user_id: dict[str, str] = {
            u.email.strip().lower(): u.id
            for u in users
            if getattr(u, "email", None)
        }

        for e in telemetry_events:
            target_uids: list[str] = []
            uid = e.user_id
            if not uid and e.user_name:
                # Match by name if user_id missing (e.g. demo guest classroom participant)
                matched = next((u.id for u in users if u.full_name == e.user_name), None)
                uid = matched
            if uid and uid in per_user_stats:
                target_uids.append(uid)

            # Also attribute Room activity to the checked-in teacher's registered email account
            if e.metadata_json:
                try:
                    parsed_md = json.loads(e.metadata_json)
                    if isinstance(parsed_md, dict):
                        t_mail = (parsed_md.get("teacher_email") or "").strip().lower()
                        t_uid = email_to_user_id.get(t_mail)
                        if t_uid and t_uid in per_user_stats and t_uid not in target_uids:
                            target_uids.append(t_uid)
                except Exception:
                    pass

            for target_uid in target_uids:
                st = per_user_stats[target_uid]
                if e.category in ("canvas_activity", "classroom"):
                    st["canvas_time_seconds"] += (e.duration_seconds or 0)
                if e.category == "ai_canvas":
                    st["ai_calls_count"] += 1
                    st["tokens_used"] += (e.tokens_used or 0)
                if not st["last_activity_at"] or (e.created_at and e.created_at > st["last_activity_at"]):
                    st["last_activity_at"] = e.created_at

        user_telemetry: List[UserActivityTelemetryItem] = []
        for u in users:
            st = per_user_stats[u.id]
            user_telemetry.append(
                UserActivityTelemetryItem(
                    user_id=u.id,
                    full_name=u.full_name,
                    email=u.email,
                    role=u.role.value if hasattr(u.role, "value") else str(u.role),
                    tag=getattr(u, "tag", None),
                    canvas_time_seconds=st["canvas_time_seconds"],
                    canvas_objects_count=canvas_obj_by_owner.get(u.id, 0),
                    ai_calls_count=st["ai_calls_count"],
                    tokens_used=st["tokens_used"],
                    last_activity_at=st["last_activity_at"],
                )
            )
        user_telemetry.sort(key=lambda item: (item.canvas_time_seconds + item.tokens_used), reverse=True)

        # 6b. Per-Classroom ("Room") Activity, Teachers Seen & AI Token Telemetry
        room_users = [u for u in users if (u.role.value if hasattr(u.role, "value") else str(u.role)) == "room"]
        room_stats_map: dict[str, dict] = {}
        for ru in room_users:
            r_num = getattr(ru, "room_number", None) or ru.full_name
            ust = per_user_stats.get(ru.id, {})
            room_stats_map[r_num.strip().lower()] = {
                "room_id": ru.id,
                "room_number": r_num,
                "tag": getattr(ru, "tag", None),
                "is_active": bool(getattr(ru, "is_active", True)),
                "active_now": r_num.strip().lower() in active_live_codes,
                "canvas_time_seconds": ust.get("canvas_time_seconds", 0),
                "canvas_objects_count": canvas_obj_by_owner.get(ru.id, 0),
                "ai_calls_count": ust.get("ai_calls_count", 0),
                "tokens_used": ust.get("tokens_used", 0),
                "live_sessions_count": 0,
                "teachers_seen": set(),
                "last_activity_at": ust.get("last_activity_at"),
            }

        for lc in live_classrooms:
            if lc.teacher_email:
                r_key = lc.room_code.strip().lower()
                if r_key in room_stats_map:
                    room_stats_map[r_key]["teachers_seen"].add(lc.teacher_email)

        for e in telemetry_events:
            md = {}
            if e.metadata_json:
                try:
                    parsed_md = json.loads(e.metadata_json)
                    if isinstance(parsed_md, dict):
                        md = parsed_md
                except Exception:
                    md = {}
            ev_room = (md.get("room_number") or md.get("room_code") or "").strip()
            if not ev_room and e.user_role == "room":
                ev_room = (e.user_name or "").strip()
            if not ev_room:
                continue
            r_key = ev_room.lower()
            entry = room_stats_map.get(r_key)
            if not entry:
                continue
            t_email = (md.get("teacher_email") or "").strip()
            if t_email:
                entry["teachers_seen"].add(t_email)
            if e.category == "classroom" and e.action == "teacher_started_live":
                entry["live_sessions_count"] += 1
            if not entry["last_activity_at"] or (e.created_at and e.created_at > entry["last_activity_at"]):
                entry["last_activity_at"] = e.created_at

        room_telemetry: List[RoomTelemetryItem] = [
            RoomTelemetryItem(
                room_id=v["room_id"],
                room_number=v["room_number"],
                tag=v["tag"],
                is_active=v["is_active"],
                active_now=v["active_now"],
                canvas_time_seconds=v["canvas_time_seconds"],
                canvas_objects_count=v["canvas_objects_count"],
                ai_calls_count=v["ai_calls_count"],
                tokens_used=v["tokens_used"],
                live_sessions_count=v["live_sessions_count"],
                teachers_seen=sorted(v["teachers_seen"]),
                last_activity_at=v["last_activity_at"],
            )
            for v in room_stats_map.values()
        ]
        room_telemetry.sort(
            key=lambda item: (1 if item.active_now else 0, item.canvas_time_seconds + item.tokens_used),
            reverse=True,
        )

        system_activity_log: List[SystemActivityEventItem] = []
        for e in telemetry_events[:40]:
            meta_summary = None
            if e.metadata_json:
                try:
                    md = json.loads(e.metadata_json)
                    if isinstance(md, dict):
                        meta_summary = ", ".join(f"{k}={v}" for k, v in md.items() if v is not None)[:120]
                except Exception:
                    meta_summary = None
            system_activity_log.append(
                SystemActivityEventItem(
                    id=e.id,
                    category=e.category,
                    action=e.action,
                    user_name=e.user_name or (user_map.get(e.user_id) if e.user_id else None),
                    user_role=e.user_role,
                    provider_used=e.provider_used,
                    tokens_used=e.tokens_used or 0,
                    latency_ms=e.latency_ms,
                    duration_seconds=e.duration_seconds or 0,
                    metadata_summary=meta_summary,
                    created_at=e.created_at,
                )
            )

        summary = {
            "total_users": len(users),
            "active_users": active_users,
            "students_count": role_counts["student"],
            "teachers_count": role_counts["teacher"],
            "rooms_count": role_counts["room"],
            "hod_count": role_counts["hod"],
            "college_admins_count": role_counts["college_admin"],
            "super_admins_count": role_counts["super_admin"],
            "admins_count": role_counts["college_admin"] + role_counts["super_admin"],
            "total_conversations": len(conversations),
            "teacher_conversations": sum(1 for c in conversations if c.mode == "teacher"),
            "student_conversations": sum(1 for c in conversations if c.mode == "student"),
            "total_ai_messages": len(messages),
            "canvas_ai_calls": len(canvas_ai_events),
            "total_ai_calls": len(messages) + len(canvas_ai_events),
            "total_tokens_used": total_tokens,
            "prompt_tokens_total": prompt_tokens_total,
            "completion_tokens_total": completion_tokens_total,
            "canvas_time_seconds": total_canvas_time_seconds,
            "canvas_heartbeats": len(canvas_activity_events),
            "total_system_events": len(telemetry_events) + len(messages),
            "avg_latency_ms": avg_latency,
            "active_classrooms": len(live_classrooms),
            "connected_live_students": total_live_students,
            "subjects_count": int(subj_count),
            "topics_count": int(topic_count),
            "knowledge_chunks_count": int(chunk_count),
            "canvas_sessions_count": len(canvas_items),
        }

        return AdminMonitoringResponse(
            institution_id=institution_id,
            summary=summary,
            providers=providers,
            services=services,
            live_classrooms=live_classrooms,
            recent_ai_events=recent_ai_events,
            canvas_sessions=canvas_items,
            response_mode_breakdown=mode_breakdown,
            user_telemetry=user_telemetry,
            room_telemetry=room_telemetry,
            system_activity_log=system_activity_log,
        )

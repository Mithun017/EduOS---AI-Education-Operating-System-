from typing import Optional
from datetime import datetime, timedelta, timezone
import uuid
from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, EmailStr, Field
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import select, func, or_

from app.db.session import get_db
from app.db.models import User, UserRole, Institution, LiveClassroom
from app.core.security import (
    verify_password,
    get_password_hash,
    create_access_token,
    revoke_access_token,
    require_strict_token_payload,
    get_active_teacher_from_payload,
)

TEACHER_CHECKIN_TTL = timedelta(hours=1)

router = APIRouter(prefix="/api/v1/auth", tags=["Authentication"])


class LoginRequest(BaseModel):
    email: Optional[str] = None
    room_number: Optional[str] = None
    password: str
    teacher_email: Optional[str] = None


class LoginResponse(BaseModel):
    access_token: str
    token_type: str = "bearer"
    role: str
    full_name: str
    institution_id: str
    email: str
    must_change_password: bool = False
    room_number: Optional[str] = None
    active_teacher_email: Optional[str] = None
    active_teacher_name: Optional[str] = None
    active_teacher_expires_at: Optional[str] = None


class RoomTeacherCheckInRequest(BaseModel):
    teacher_email: Optional[str] = None


class ChangePasswordRequest(BaseModel):
    current_password: str
    new_password: str = Field(..., min_length=6, max_length=128)


@router.post("/login", response_model=LoginResponse)
async def login(req: LoginRequest, db: AsyncSession = Depends(get_db)):
    raw_identifier = (req.room_number or req.email or "").strip()
    if not raw_identifier:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Email or Room Number is required",
        )

    normalized_identifier = raw_identifier.lower()
    if req.room_number or "@" not in raw_identifier:
        stmt = select(User).where(
            User.role == UserRole.ROOM,
            or_(
                func.lower(User.room_number) == normalized_identifier,
                func.lower(User.full_name) == normalized_identifier,
                func.lower(User.email) == normalized_identifier,
            ),
        )
    else:
        stmt = select(User).where(func.lower(User.email) == normalized_identifier)

    result = await db.execute(stmt)
    user = result.scalar_one_or_none()

    if not user or not verify_password(req.password, user.hashed_password):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid room/email or password",
            headers={"WWW-Authenticate": "Bearer"},
        )

    if not getattr(user, "is_active", True):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Your account access has been disabled by an administrator.",
        )

    user.last_login_at = datetime.now(timezone.utc)
    await db.commit()

    role_val = user.role.value if hasattr(user.role, "value") else str(user.role)
    room_num = getattr(user, "room_number", None) or (user.full_name if role_val == "room" else None)

    active_teacher_email: Optional[str] = None
    active_teacher_name: Optional[str] = None
    active_teacher_id: Optional[str] = None
    active_teacher_exp: Optional[int] = None
    active_teacher_expires_at: Optional[str] = None
    raw_teacher_email = (req.teacher_email or "").strip().lower()
    if role_val == "room" and raw_teacher_email:
        active_teacher_email = raw_teacher_email
        expire_dt = datetime.now(timezone.utc) + TEACHER_CHECKIN_TTL
        active_teacher_exp = int(expire_dt.timestamp())
        active_teacher_expires_at = expire_dt.isoformat()
        t_res = await db.execute(
            select(User).where(
                User.institution_id == user.institution_id,
                func.lower(User.email) == raw_teacher_email,
            )
        )
        t_user = t_res.scalar_one_or_none()
        if t_user:
            active_teacher_id = t_user.id
            active_teacher_name = t_user.full_name
        else:
            active_teacher_name = raw_teacher_email.split("@")[0]

    from app.features.admin.telemetry import record_telemetry_event
    login_meta = {}
    if room_num:
        login_meta["room_number"] = room_num
    if active_teacher_email:
        login_meta["teacher_email"] = active_teacher_email
    await record_telemetry_event(
        institution_id=user.institution_id,
        category="auth",
        action="room_login" if role_val == "room" else "user_login",
        session=db,
        user_id=user.id,
        user_name=room_num or user.full_name,
        user_role=role_val,
        metadata=login_meta or None,
    )
    token_data = {
        "sub": user.id,
        "email": user.email,
        "role": role_val,
        "institution_id": user.institution_id,
        "full_name": room_num or user.full_name,
        "room_number": room_num,
        "active_teacher_email": active_teacher_email,
        "active_teacher_name": active_teacher_name,
        "active_teacher_id": active_teacher_id,
        "active_teacher_exp": active_teacher_exp,
    }
    long_session_expires = timedelta(days=365)
    access_token = create_access_token(data=token_data, expires_delta=long_session_expires)

    return LoginResponse(
        access_token=access_token,
        role=role_val,
        full_name=room_num or user.full_name,
        institution_id=user.institution_id,
        email=user.email,
        must_change_password=bool(getattr(user, "must_change_password", False)),
        room_number=room_num,
        active_teacher_email=active_teacher_email,
        active_teacher_name=active_teacher_name,
        active_teacher_expires_at=active_teacher_expires_at,
    )


@router.post("/room-teacher", response_model=LoginResponse)
async def check_in_room_teacher(
    req: RoomTeacherCheckInRequest,
    db: AsyncSession = Depends(get_db),
    token_payload: dict = Depends(require_strict_token_payload),
):
    """Allow an incoming teacher to optionally attach or clear their email on an active Room session."""
    stmt = select(User).where(
        User.id == token_payload["sub"],
        User.institution_id == token_payload["institution_id"],
    )
    user = (await db.execute(stmt)).scalar_one_or_none()
    if not user:
        raise HTTPException(status_code=404, detail="Room account not found")

    role_val = user.role.value if hasattr(user.role, "value") else str(user.role)
    room_num = getattr(user, "room_number", None) or user.full_name

    raw_teacher_email = (req.teacher_email or "").strip().lower()
    active_teacher_email: Optional[str] = None
    active_teacher_name: Optional[str] = None
    active_teacher_id: Optional[str] = None
    active_teacher_exp: Optional[int] = None
    active_teacher_expires_at: Optional[str] = None
    if raw_teacher_email:
        active_teacher_email = raw_teacher_email
        expire_dt = datetime.now(timezone.utc) + TEACHER_CHECKIN_TTL
        active_teacher_exp = int(expire_dt.timestamp())
        active_teacher_expires_at = expire_dt.isoformat()
        t_res = await db.execute(
            select(User).where(
                User.institution_id == user.institution_id,
                func.lower(User.email) == raw_teacher_email,
            )
        )
        t_user = t_res.scalar_one_or_none()
        if t_user:
            active_teacher_id = t_user.id
            active_teacher_name = t_user.full_name
        else:
            active_teacher_name = raw_teacher_email.split("@")[0]

    from app.features.admin.telemetry import record_telemetry_event
    await record_telemetry_event(
        institution_id=user.institution_id,
        category="classroom",
        action="room_teacher_checkin" if active_teacher_email else "room_teacher_cleared",
        session=db,
        user_id=user.id,
        user_name=room_num,
        user_role=role_val,
        metadata={
            "room_number": room_num,
            **({"teacher_email": active_teacher_email} if active_teacher_email else {}),
        },
    )

    # Sync active teacher mail onto any live classroom session for this Room
    try:
        from app.ws.stream import classroom_manager
        needle = (room_num or "").strip().lower()
        for r in classroom_manager.rooms.values():
            if (r.get("room_code") or "").strip().lower() == needle:
                r["teacher_email"] = active_teacher_email
                r["teacher_name"] = active_teacher_name or room_num
        live_rows = (
            await db.execute(
                select(LiveClassroom).where(
                    LiveClassroom.institution_id == user.institution_id,
                    LiveClassroom.is_active.is_(True),
                    func.lower(LiveClassroom.room_code) == needle,
                )
            )
        ).scalars().all()
        for row in live_rows:
            row.teacher_email = active_teacher_email
            row.teacher_name = active_teacher_name or room_num
        if live_rows:
            await db.commit()
    except Exception:
        pass

    token_data = {
        "sub": user.id,
        "email": user.email,
        "role": role_val,
        "institution_id": user.institution_id,
        "full_name": room_num,
        "room_number": room_num,
        "active_teacher_email": active_teacher_email,
        "active_teacher_name": active_teacher_name,
        "active_teacher_id": active_teacher_id,
        "active_teacher_exp": active_teacher_exp,
    }
    long_session_expires = timedelta(days=365)
    return LoginResponse(
        access_token=create_access_token(data=token_data, expires_delta=long_session_expires),
        role=role_val,
        full_name=room_num,
        institution_id=user.institution_id,
        email=user.email,
        must_change_password=bool(getattr(user, "must_change_password", False)),
        room_number=room_num,
        active_teacher_email=active_teacher_email,
        active_teacher_name=active_teacher_name,
        active_teacher_expires_at=active_teacher_expires_at,
    )


@router.post("/change-password")
async def change_password(
    req: ChangePasswordRequest,
    db: AsyncSession = Depends(get_db),
    token_payload: dict = Depends(require_strict_token_payload),
):
    stmt = select(User).where(
        User.id == token_payload["sub"],
        User.institution_id == token_payload["institution_id"],
    )
    result = await db.execute(stmt)
    user = result.scalar_one_or_none()

    if not user or not verify_password(req.current_password, user.hashed_password):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Current password is incorrect",
        )

    user.hashed_password = get_password_hash(req.new_password)
    user.must_change_password = False
    await db.commit()
    return {"status": "success", "message": "Password updated successfully"}


class BootstrapAdminRequest(BaseModel):
    full_name: str = Field(..., min_length=2, max_length=120)
    email: EmailStr
    password: str = Field(..., min_length=6, max_length=128)


@router.get("/admin-bootstrap-status")
async def admin_bootstrap_status(db: AsyncSession = Depends(get_db)):
    """Returns whether an initial admin account still needs to be created."""
    res = await db.execute(
        select(func.count(User.id)).where(
            User.role.in_([UserRole.SUPER_ADMIN, UserRole.COLLEGE_ADMIN]),
            User.is_active.is_(True),
        )
    )
    admin_count = res.scalar() or 0
    return {"needs_setup": admin_count == 0}


@router.post("/admin-bootstrap", response_model=LoginResponse, status_code=status.HTTP_201_CREATED)
async def bootstrap_first_admin(req: BootstrapAdminRequest, db: AsyncSession = Depends(get_db)):
    """Creates the first super_admin ONLY when no active admin accounts exist."""
    res = await db.execute(
        select(func.count(User.id)).where(
            User.role.in_([UserRole.SUPER_ADMIN, UserRole.COLLEGE_ADMIN]),
            User.is_active.is_(True),
        )
    )
    if (res.scalar() or 0) > 0:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="An administrator account already exists.",
        )

    inst_res = await db.execute(select(Institution).limit(1))
    inst = inst_res.scalar_one_or_none()
    if not inst:
        inst = Institution(id="demo-inst-001", name="EduOS Institution")
        db.add(inst)
        await db.flush()

    normalized_email = req.email.strip().lower()
    new_admin = User(
        id=str(uuid.uuid4()),
        institution_id=inst.id,
        email=normalized_email,
        hashed_password=get_password_hash(req.password),
        full_name=req.full_name.strip(),
        role=UserRole.SUPER_ADMIN,
        is_active=True,
        must_change_password=False,
        last_login_at=datetime.now(timezone.utc),
    )
    db.add(new_admin)
    await db.commit()

    token_data = {
        "sub": new_admin.id,
        "email": new_admin.email,
        "role": UserRole.SUPER_ADMIN.value,
        "institution_id": new_admin.institution_id,
        "full_name": new_admin.full_name,
    }
    return LoginResponse(
        access_token=create_access_token(data=token_data, expires_delta=timedelta(days=365)),
        role=UserRole.SUPER_ADMIN.value,
        full_name=new_admin.full_name,
        institution_id=new_admin.institution_id,
        email=new_admin.email,
        must_change_password=False,
    )


@router.post("/refresh-session", response_model=LoginResponse)
async def refresh_session(
    db: AsyncSession = Depends(get_db),
    token_payload: dict = Depends(require_strict_token_payload),
):
    """Silently extend an active Admin, Teacher, Room, or Student session for another 365 days."""
    stmt = select(User).where(
        User.id == token_payload["sub"],
        User.institution_id == token_payload["institution_id"],
    )
    user = (await db.execute(stmt)).scalar_one_or_none()
    if not user:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Account not found",
        )
    if not getattr(user, "is_active", True):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Your account access has been disabled by an administrator.",
        )

    role_val = user.role.value if hasattr(user.role, "value") else str(user.role)
    room_num = getattr(user, "room_number", None) or (user.full_name if role_val == "room" else None)

    if role_val == "room":
        active_teacher_email, active_teacher_name, active_teacher_id, active_teacher_exp = get_active_teacher_from_payload(token_payload)
        active_teacher_expires_at = (
            datetime.fromtimestamp(float(active_teacher_exp), tz=timezone.utc).isoformat()
            if (active_teacher_email and active_teacher_exp is not None)
            else None
        )
    else:
        active_teacher_email = None
        active_teacher_name = None
        active_teacher_id = None
        active_teacher_exp = None
        active_teacher_expires_at = None

    token_data = {
        "sub": user.id,
        "email": user.email,
        "role": role_val,
        "institution_id": user.institution_id,
        "full_name": room_num or user.full_name,
        "room_number": room_num,
        "active_teacher_email": active_teacher_email,
        "active_teacher_name": active_teacher_name,
        "active_teacher_id": active_teacher_id,
        "active_teacher_exp": active_teacher_exp,
    }
    return LoginResponse(
        access_token=create_access_token(data=token_data, expires_delta=timedelta(days=365)),
        role=role_val,
        full_name=room_num or user.full_name,
        institution_id=user.institution_id,
        email=user.email,
        must_change_password=bool(getattr(user, "must_change_password", False)),
        room_number=room_num,
        active_teacher_email=active_teacher_email,
        active_teacher_name=active_teacher_name,
        active_teacher_expires_at=active_teacher_expires_at,
    )


@router.post("/logout")
async def logout_session(
    token_payload: dict = Depends(require_strict_token_payload),
):
    """Revoke active access token in hosted Redis (fail-open if Redis is unavailable)."""
    revoked = await revoke_access_token(token_payload)
    return {"status": "logged_out", "redis_revoked": revoked}

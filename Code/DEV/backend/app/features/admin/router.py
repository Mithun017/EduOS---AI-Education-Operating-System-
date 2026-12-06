from typing import List, Optional
from fastapi import APIRouter, Depends, HTTPException, status, UploadFile, File
from fastapi.responses import Response
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.session import get_db
from app.core.security import require_admin
from app.core.redis_client import init_redis
from app.core.key_vault import (
    get_or_create_policy,
    list_vault_records_masked,
    reveal_single_key,
    rotate_all_keys,
    serialize_policy,
)
from app.ws.stream import classroom_manager
from app.features.admin.service import AdminService
from app.features.admin.bulk_import import parse_uploaded_students_file, generate_student_template_xlsx
from app.features.admin.config_manager import (
    get_db_api_config,
    apply_db_api_config_updates,
    test_provider_connection,
    get_all_providers_live_status,
)
from app.features.admin.telemetry import record_telemetry_event
from app.features.admin.schemas import (
    AdminUserSummary,
    CreateUserRequest,
    CreateUserResponse,
    BulkStudentRequest,
    BulkStudentResponse,
    BulkParseFileResponse,
    UpdateUserRequest,
    ResetPasswordRequest,
    ResetPasswordResponse,
    AdminMonitoringResponse,
    UpdateApiConfigRequest,
    TestApiProviderRequest,
    RevealApiKeyRequest,
    UpdateEncryptionPolicyRequest,
    RotateApiKeysRequest,
)

router = APIRouter(prefix="/api/v1/admin", tags=["Admin Console & Monitoring"])


@router.get("/users", response_model=List[AdminUserSummary])
async def list_users(
    role: Optional[str] = None,
    search: Optional[str] = None,
    tag: Optional[str] = None,
    db: AsyncSession = Depends(get_db),
    admin_payload: dict = Depends(require_admin),
):
    service = AdminService(db)
    return await service.list_users(
        institution_id=admin_payload["institution_id"],
        role=role,
        search=search,
        tag=tag,
    )


@router.post("/users", response_model=CreateUserResponse, status_code=status.HTTP_201_CREATED)
async def create_user(
    req: CreateUserRequest,
    db: AsyncSession = Depends(get_db),
    admin_payload: dict = Depends(require_admin),
):
    service = AdminService(db)
    return await service.create_user(
        institution_id=admin_payload["institution_id"],
        req=req,
    )


@router.post("/users/bulk-students", response_model=BulkStudentResponse, status_code=status.HTTP_201_CREATED)
async def bulk_create_students(
    req: BulkStudentRequest,
    db: AsyncSession = Depends(get_db),
    admin_payload: dict = Depends(require_admin),
):
    service = AdminService(db)
    return await service.bulk_create_students(
        institution_id=admin_payload["institution_id"],
        req=req,
    )


@router.post("/users/bulk-parse-file", response_model=BulkParseFileResponse)
async def bulk_parse_student_file(
    file: UploadFile = File(...),
    admin_payload: dict = Depends(require_admin),
):
    content = await file.read()
    return parse_uploaded_students_file(file.filename or "students.csv", content)


@router.get("/users/bulk-template")
async def download_bulk_template(
    format: str = "xlsx",
    admin_payload: dict = Depends(require_admin),
):
    fmt = format.lower().strip()
    if fmt == "csv":
        csv_body = "Full Name,Email,Role,Temporary Password (Optional)\nMaya Lin,maya.lin@college.edu,student,\nRohan Patel,rohan.patel@college.edu,student,Welcome@2026\n"
        return Response(
            content=csv_body.encode("utf-8"),
            media_type="text/csv",
            headers={"Content-Disposition": 'attachment; filename="eduos_students_template.csv"'},
        )
    xlsx_bytes = generate_student_template_xlsx()
    return Response(
        content=xlsx_bytes,
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": 'attachment; filename="eduos_students_template.xlsx"'},
    )


@router.patch("/users/{user_id}", response_model=AdminUserSummary)
async def update_user(
    user_id: str,
    req: UpdateUserRequest,
    db: AsyncSession = Depends(get_db),
    admin_payload: dict = Depends(require_admin),
):
    service = AdminService(db)
    return await service.update_user(
        institution_id=admin_payload["institution_id"],
        acting_user_id=admin_payload["sub"],
        user_id=user_id,
        req=req,
    )


@router.post("/users/{user_id}/reset-password", response_model=ResetPasswordResponse)
async def reset_user_password(
    user_id: str,
    req: ResetPasswordRequest = ResetPasswordRequest(),
    db: AsyncSession = Depends(get_db),
    admin_payload: dict = Depends(require_admin),
):
    service = AdminService(db)
    return await service.reset_user_password(
        institution_id=admin_payload["institution_id"],
        user_id=user_id,
        temp_password=req.temp_password,
    )


@router.delete("/users/{user_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_user(
    user_id: str,
    db: AsyncSession = Depends(get_db),
    admin_payload: dict = Depends(require_admin),
):
    service = AdminService(db)
    await service.delete_user(
        institution_id=admin_payload["institution_id"],
        acting_user_id=admin_payload["sub"],
        user_id=user_id,
    )
    return None


@router.get("/monitoring", response_model=AdminMonitoringResponse)
async def get_monitoring(
    db: AsyncSession = Depends(get_db),
    admin_payload: dict = Depends(require_admin),
):
    service = AdminService(db)
    return await service.get_monitoring_snapshot(institution_id=admin_payload["institution_id"])


@router.post("/classrooms/{room_id}/close")
async def close_classroom_room(
    room_id: str,
    db: AsyncSession = Depends(get_db),
    admin_payload: dict = Depends(require_admin),
):
    room = classroom_manager.close_room(room_id)
    from datetime import datetime, timezone
    from sqlalchemy import select
    from app.db.models import LiveClassroom
    row = (await db.execute(select(LiveClassroom).where(LiveClassroom.id == room_id))).scalar_one_or_none()
    if row:
        row.is_active = False
        row.ended_at = datetime.now(timezone.utc)
        await db.commit()
    if not room and not row:
        raise HTTPException(status_code=404, detail="Classroom room not found")
    for meta in list((room or {}).get("connections", {}).values()):
        try:
            await meta.websocket.close(code=4000, reason="Closed by administrator")
        except Exception:
            pass
    return {"status": "closed", "room_id": room_id}


@router.get("/api-config")
async def get_api_config(
    db: AsyncSession = Depends(get_db),
    admin_payload: dict = Depends(require_admin),
):
    return await get_db_api_config(db, user_role=admin_payload.get("role", "college_admin"))


@router.put("/api-config")
async def update_api_config(
    req: UpdateApiConfigRequest,
    db: AsyncSession = Depends(get_db),
    admin_payload: dict = Depends(require_admin),
):
    updates = req.model_dump(exclude={"clear_keys", "custom_keys"}, exclude_none=True)
    try:
        result = await apply_db_api_config_updates(
            db=db,
            updates=updates,
            clear_keys=req.clear_keys,
            custom_keys=req.custom_keys,
            updated_by_email=admin_payload.get("email"),
            user_role=admin_payload.get("role", "college_admin"),
        )
    except PermissionError as exc:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=str(exc))
    if "REDIS_URL" in updates or "REDIS_URL" in (req.clear_keys or []):
        await init_redis(force_reload=True)
    await record_telemetry_event(
        institution_id=admin_payload["institution_id"],
        category="admin",
        action="api_keys_updated",
        session=db,
        user_id=admin_payload.get("sub"),
        user_name=admin_payload.get("full_name"),
        user_role=admin_payload.get("role"),
        metadata={"updated_keys": sorted(list(updates.keys())), "cleared_keys": req.clear_keys or []},
    )
    return result


@router.post("/api-config/reveal")
async def reveal_api_key(
    req: RevealApiKeyRequest,
    db: AsyncSession = Depends(get_db),
    admin_payload: dict = Depends(require_admin),
):
    if admin_payload.get("role") != "super_admin":
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Only Super Admin has permission to view decrypted API keys.",
        )
    try:
        revealed = await reveal_single_key(db, req.key_name.strip())
    except ValueError as exc:
        raise HTTPException(status_code=404, detail=str(exc))

    await record_telemetry_event(
        institution_id=admin_payload["institution_id"],
        category="admin",
        action="api_key_revealed",
        session=db,
        user_id=admin_payload.get("sub"),
        user_name=admin_payload.get("full_name"),
        user_role=admin_payload.get("role"),
        metadata={"key_name": revealed["key_name"]},
    )
    return revealed


@router.get("/api-config/encryption")
async def get_api_encryption_policy(
    db: AsyncSession = Depends(get_db),
    admin_payload: dict = Depends(require_admin),
):
    vault_keys, policy = await list_vault_records_masked(db)
    return {
        "policy": policy,
        "vault_keys": vault_keys,
        "can_reveal_secrets": admin_payload.get("role") == "super_admin",
    }


@router.put("/api-config/encryption")
async def update_api_encryption_policy(
    req: UpdateEncryptionPolicyRequest,
    db: AsyncSession = Depends(get_db),
    admin_payload: dict = Depends(require_admin),
):
    outcome = await rotate_all_keys(
        db=db,
        algorithm=req.algorithm,
        strength=req.strength,
        kdf_iterations=req.kdf_iterations,
        auto_rotate_interval_hours=req.auto_rotate_interval_hours,
        custom_seed=req.custom_seed,
        updated_by_email=admin_payload.get("email"),
        rotate_material=req.reencrypt_now,
    )
    await record_telemetry_event(
        institution_id=admin_payload["institution_id"],
        category="admin",
        action="api_encryption_policy_updated",
        session=db,
        user_id=admin_payload.get("sub"),
        user_name=admin_payload.get("full_name"),
        user_role=admin_payload.get("role"),
        metadata={
            "algorithm": outcome["policy"]["algorithm"],
            "strength": outcome["policy"]["strength"],
            "kdf_iterations": outcome["policy"]["kdf_iterations"],
            "auto_rotate_interval_hours": outcome["policy"]["auto_rotate_interval_hours"],
            "key_version": outcome["policy"]["current_key_version"],
            "rotated_keys_count": outcome["rotated_keys_count"],
        },
    )
    vault_keys, _ = await list_vault_records_masked(db)
    return {**outcome, "vault_keys": vault_keys}


@router.post("/api-config/rotate")
async def rotate_api_keys_now(
    req: Optional[RotateApiKeysRequest] = None,
    db: AsyncSession = Depends(get_db),
    admin_payload: dict = Depends(require_admin),
):
    outcome = await rotate_all_keys(
        db=db,
        custom_seed=req.custom_seed if req else None,
        updated_by_email=admin_payload.get("email"),
        rotate_material=True,
    )
    await record_telemetry_event(
        institution_id=admin_payload["institution_id"],
        category="admin",
        action="api_keys_rotated",
        session=db,
        user_id=admin_payload.get("sub"),
        user_name=admin_payload.get("full_name"),
        user_role=admin_payload.get("role"),
        metadata={
            "key_version": outcome["policy"]["current_key_version"],
            "rotated_keys_count": outcome["rotated_keys_count"],
        },
    )
    vault_keys, _ = await list_vault_records_masked(db)
    return {**outcome, "vault_keys": vault_keys}


@router.get("/api-config/status")
async def get_api_config_live_status(
    db: AsyncSession = Depends(get_db),
    admin_payload: dict = Depends(require_admin),
):
    from app.core.key_vault import sync_keys_from_db
    await sync_keys_from_db(db)
    return await get_all_providers_live_status(db=db)


@router.post("/api-config/test")
async def test_api_config(
    req: TestApiProviderRequest,
    db: AsyncSession = Depends(get_db),
    admin_payload: dict = Depends(require_admin),
):
    from app.core.key_vault import sync_keys_from_db
    await sync_keys_from_db(db)
    return await test_provider_connection(
        provider_id=req.provider_id,
        override_key=req.override_key,
        override_base_url=req.override_base_url,
    )

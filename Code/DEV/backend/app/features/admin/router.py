from typing import List, Optional
from fastapi import APIRouter, Depends, HTTPException, status, UploadFile, File
from fastapi.responses import Response
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.session import get_db
from app.core.security import require_admin
from app.core.redis_client import init_redis
from app.ws.stream import classroom_manager
from app.features.admin.service import AdminService
from app.features.admin.bulk_import import parse_uploaded_students_file, generate_student_template_xlsx
from app.features.admin.config_manager import (
    get_masked_api_config,
    apply_api_config_updates,
    test_provider_connection,
    get_all_providers_live_status,
)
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
async def get_api_config(admin_payload: dict = Depends(require_admin)):
    return get_masked_api_config()


@router.put("/api-config")
async def update_api_config(
    req: UpdateApiConfigRequest,
    admin_payload: dict = Depends(require_admin),
):
    updates = req.model_dump(exclude={"clear_keys"}, exclude_none=True)
    result = apply_api_config_updates(updates=updates, clear_keys=req.clear_keys)
    if "REDIS_URL" in updates or "REDIS_URL" in (req.clear_keys or []):
        await init_redis(force_reload=True)
    return result


@router.get("/api-config/status")
async def get_api_config_live_status(admin_payload: dict = Depends(require_admin)):
    return await get_all_providers_live_status()


@router.post("/api-config/test")
async def test_api_config(
    req: TestApiProviderRequest,
    admin_payload: dict = Depends(require_admin),
):
    return await test_provider_connection(
        provider_id=req.provider_id,
        override_key=req.override_key,
        override_base_url=req.override_base_url,
    )

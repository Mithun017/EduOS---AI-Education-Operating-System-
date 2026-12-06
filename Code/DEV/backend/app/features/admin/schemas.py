from datetime import datetime
from typing import Optional, List, Dict, Any
from pydantic import BaseModel, EmailStr, Field
from app.db.models import UserRole


class AdminUserSummary(BaseModel):
    id: str
    email: str
    full_name: str
    room_number: Optional[str] = None
    role: str
    tag: Optional[str] = None
    is_active: bool
    must_change_password: bool
    last_login_at: Optional[datetime] = None
    created_at: datetime


class CreateUserRequest(BaseModel):
    full_name: Optional[str] = Field(None, min_length=1, max_length=120)
    email: Optional[EmailStr] = None
    room_number: Optional[str] = Field(None, min_length=1, max_length=120)
    role: UserRole = UserRole.STUDENT
    tag: Optional[str] = Field(None, max_length=64)
    temp_password: Optional[str] = Field(None, min_length=6, max_length=128)
    is_active: bool = True
    must_change_password: bool = True


class CreateUserResponse(BaseModel):
    user: AdminUserSummary
    temp_password: str


class BulkStudentItem(BaseModel):
    full_name: str = Field(..., min_length=1, max_length=120)
    email: EmailStr
    role: UserRole = UserRole.STUDENT
    tag: Optional[str] = Field(None, max_length=64)
    temp_password: Optional[str] = Field(None, min_length=6, max_length=128)


class BulkStudentRequest(BaseModel):
    students: List[BulkStudentItem] = Field(..., min_length=1, max_length=500)
    default_temp_password: Optional[str] = Field(None, min_length=6, max_length=128)
    default_tag: Optional[str] = Field(None, max_length=64)
    must_change_password: bool = True


class BulkStudentResultItem(BaseModel):
    email: str
    full_name: str
    role: str = "student"
    tag: Optional[str] = None
    status: str  # created | skipped_existing
    temp_password: Optional[str] = None
    user: Optional[AdminUserSummary] = None


class BulkParseFileResponse(BaseModel):
    detected_format: str
    rows: List[Dict[str, Any]]
    warnings: List[str] = []


class BulkStudentResponse(BaseModel):
    created_count: int
    skipped_count: int
    results: List[BulkStudentResultItem]


class UpdateUserRequest(BaseModel):
    full_name: Optional[str] = Field(None, min_length=1, max_length=120)
    room_number: Optional[str] = Field(None, min_length=1, max_length=120)
    role: Optional[UserRole] = None
    tag: Optional[str] = Field(None, max_length=64)
    is_active: Optional[bool] = None
    must_change_password: Optional[bool] = None


class ResetPasswordRequest(BaseModel):
    temp_password: Optional[str] = Field(None, min_length=6, max_length=128)


class ResetPasswordResponse(BaseModel):
    user_id: str
    email: str
    temp_password: str


class ProviderTelemetry(BaseModel):
    name: str
    priority: int
    configured: bool
    supports_vision: bool
    message_count: int
    tokens_used: int = 0
    avg_latency_ms: Optional[float] = None


class LiveClassroomInfo(BaseModel):
    room_id: str
    room_code: str
    teacher_connected: bool
    teacher_name: Optional[str] = None
    teacher_email: Optional[str] = None
    student_count: int
    students: List[str]
    object_count: int
    seq: int
    created_at: float


class AIEventMetadata(BaseModel):
    id: str
    mode: str
    provider_used: Optional[str] = None
    response_mode: Optional[str] = None
    tokens_used: Optional[int] = None
    latency_ms: Optional[int] = None
    created_at: datetime


class CanvasSessionMonitorItem(BaseModel):
    id: str
    topic_id: str
    owner_name: str
    object_count: int
    updated_at: datetime


class UserActivityTelemetryItem(BaseModel):
    user_id: str
    full_name: str
    email: str
    role: str
    tag: Optional[str] = None
    canvas_time_seconds: int = 0
    canvas_objects_count: int = 0
    ai_calls_count: int = 0
    tokens_used: int = 0
    last_activity_at: Optional[datetime] = None


class SystemActivityEventItem(BaseModel):
    id: str
    category: str
    action: str
    user_name: Optional[str] = None
    user_role: Optional[str] = None
    provider_used: Optional[str] = None
    tokens_used: int = 0
    latency_ms: Optional[int] = None
    duration_seconds: int = 0
    metadata_summary: Optional[str] = None
    created_at: datetime


class RoomTelemetryItem(BaseModel):
    room_id: str
    room_number: str
    tag: Optional[str] = None
    is_active: bool = True
    active_now: bool = False
    canvas_time_seconds: int = 0
    canvas_objects_count: int = 0
    ai_calls_count: int = 0
    tokens_used: int = 0
    live_sessions_count: int = 0
    teachers_seen: List[str] = []
    last_activity_at: Optional[datetime] = None


class AdminMonitoringResponse(BaseModel):
    institution_id: str
    summary: Dict[str, Any]
    providers: List[ProviderTelemetry]
    services: Dict[str, bool]
    live_classrooms: List[LiveClassroomInfo]
    recent_ai_events: List[AIEventMetadata]
    canvas_sessions: List[CanvasSessionMonitorItem]
    response_mode_breakdown: Dict[str, int]
    user_telemetry: List[UserActivityTelemetryItem] = []
    room_telemetry: List[RoomTelemetryItem] = []
    system_activity_log: List[SystemActivityEventItem] = []


class UpdateApiConfigRequest(BaseModel):
    NVIDIA_NIM_API_KEY: Optional[str] = None
    NVIDIA_NIM_BASE_URL: Optional[str] = None
    GOOGLE_GEMINI_API_KEY: Optional[str] = None
    GROQ_API_KEY: Optional[str] = None
    TAVILY_API_KEY: Optional[str] = None
    CLOUDINARY_CLOUD_NAME: Optional[str] = None
    CLOUDINARY_API_KEY: Optional[str] = None
    CLOUDINARY_API_SECRET: Optional[str] = None
    REDIS_URL: Optional[str] = None
    RATE_LIMIT_REQUESTS_PER_MINUTE: Optional[int] = None
    JWT_SECRET_KEY: Optional[str] = None
    JWT_ALGORITHM: Optional[str] = None
    JWT_ACCESS_TOKEN_EXPIRE_MINUTES: Optional[int] = None
    JWT_REFRESH_TOKEN_EXPIRE_DAYS: Optional[int] = None
    APP_ENV: Optional[str] = None
    APP_HOST: Optional[str] = None
    APP_PORT: Optional[int] = None
    custom_keys: Optional[Dict[str, str]] = None
    clear_keys: List[str] = []


class TestApiProviderRequest(BaseModel):
    provider_id: str
    override_key: Optional[str] = None
    override_base_url: Optional[str] = None


class RevealApiKeyRequest(BaseModel):
    key_name: str


class UpdateEncryptionPolicyRequest(BaseModel):
    algorithm: Optional[str] = None
    strength: Optional[str] = None
    kdf_iterations: Optional[int] = None
    auto_rotate_interval_hours: Optional[int] = None
    custom_seed: Optional[str] = None
    reencrypt_now: bool = True


class RotateApiKeysRequest(BaseModel):
    custom_seed: Optional[str] = None


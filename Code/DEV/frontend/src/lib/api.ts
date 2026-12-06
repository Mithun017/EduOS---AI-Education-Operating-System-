export const API_BASE_URL = "";

export interface AcademicTopic {
  id: string;
  name: string;
  description: string | null;
}

export interface AcademicUnit {
  id: string;
  name: string;
  unit_number: number;
  topics: AcademicTopic[];
}

export interface AcademicSubject {
  id: string;
  name: string;
  code: string;
  units: AcademicUnit[];
}

export interface LoginResponse {
  access_token: string;
  token_type: string;
  role: string;
  full_name: string;
  institution_id: string;
  email?: string;
  must_change_password?: boolean;
  room_number?: string | null;
  active_teacher_email?: string | null;
  active_teacher_name?: string | null;
  active_teacher_expires_at?: string | null;
}

export const fetchAcademicContext = async (): Promise<AcademicSubject[]> => {
  const response = await fetch(`${API_BASE_URL}/api/v1/academic/context`);
  if (!response.ok) {
    throw new Error("Failed to fetch academic context");
  }
  return response.json();
};

export const loginUser = async (
  emailOrRoom: string,
  password: string,
  options?: { roomNumber?: string; teacherEmail?: string }
): Promise<LoginResponse> => {
  const payload: Record<string, any> = {
    email: emailOrRoom,
    password,
  };
  if (options?.roomNumber) payload.room_number = options.roomNumber;
  if (options?.teacherEmail !== undefined) payload.teacher_email = options.teacherEmail;

  const response = await fetch(`${API_BASE_URL}/api/v1/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!response.ok) {
    const errorData = await response.json().catch(() => ({}));
    throw new Error(errorData.detail || "Authentication failed");
  }
  return response.json();
};

export const checkInRoomTeacher = async (
  token: string,
  teacherEmail?: string
): Promise<LoginResponse> => {
  const response = await fetch(`${API_BASE_URL}/api/v1/auth/room-teacher`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${token}`,
    },
    body: JSON.stringify({ teacher_email: teacherEmail || "" }),
  });
  if (!response.ok) {
    const errorData = await response.json().catch(() => ({}));
    throw new Error(errorData.detail || "Failed to update room teacher");
  }
  return response.json();
};

export const refreshAuthSession = async (token: string): Promise<LoginResponse> => {
  const response = await fetch(`${API_BASE_URL}/api/v1/auth/refresh-session`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${token}`,
    },
  });
  if (!response.ok) {
    const errorData = await response.json().catch(() => ({}));
    const err = new Error(errorData.detail || "Session refresh failed") as Error & { status?: number };
    err.status = response.status;
    throw err;
  }
  return response.json();
};

export const logoutUserSession = async (token?: string): Promise<void> => {
  if (!token) return;
  try {
    await fetch(`${API_BASE_URL}/api/v1/auth/logout`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${token}`,
      },
      keepalive: true,
    });
  } catch {
    // Fail-open client logout so local session always clears
  }
};

export const lookupLiveClassroom = async (roomNumber: string): Promise<{
  found: boolean;
  room_id: string;
  room_code: string;
  secret_token: string;
  teacher_name?: string | null;
  teacher_email?: string | null;
  student_count: number;
}> => {
  const params = new URLSearchParams({ room_number: roomNumber.trim() });
  const response = await fetch(`${API_BASE_URL}/api/v1/classroom/lookup?${params.toString()}`);
  if (!response.ok) {
    const err = await response.json().catch(() => ({}));
    throw new Error(err.detail || "No active live session found for that Room");
  }
  return response.json();
};

export const lookupRegisteredStudentForLink = async (
  roomId: string,
  secretToken: string,
  email: string
): Promise<{ registered: boolean; full_name?: string | null; email?: string }> => {
  const params = new URLSearchParams({
    room_id: roomId,
    secret_token: secretToken,
    email: email.trim(),
  });
  const response = await fetch(`${API_BASE_URL}/api/v1/classroom/lookup-student?${params.toString()}`);
  if (!response.ok) {
    const err = await response.json().catch(() => ({}));
    throw new Error(err.detail || "Could not verify classroom invitation");
  }
  return response.json();
};

export const verifyClassroomStudent = async (
  roomId: string,
  secretToken: string,
  email: string,
  fullName?: string
): Promise<LoginResponse> => {
  const response = await fetch(`${API_BASE_URL}/api/v1/classroom/verify-student`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      room_id: roomId,
      secret_token: secretToken,
      email: email.trim(),
      ...(fullName && fullName.trim() ? { full_name: fullName.trim() } : {}),
    }),
  });
  if (!response.ok) {
    const err = await response.json().catch(() => ({}));
    throw new Error(err.detail || "Student verification failed");
  }
  return response.json();
};

export const askTeacherHTTP = async (
  token: string,
  topicId: string,
  message: string,
  responseModeHint: string | null = "hybrid"
) => {
  const response = await fetch(`${API_BASE_URL}/api/v1/teacher-assistant/ask`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${token}`
    },
    body: JSON.stringify({
      topic_id: topicId,
      message,
      response_mode_hint: responseModeHint
    })
  });
  if (!response.ok) {
    throw new Error("Failed to communicate with Teacher Assistant");
  }
  return response.json();
};

export const askStudentHTTP = async (
  token: string,
  topicId: string,
  conversationId: string | null,
  message: string
) => {
  const response = await fetch(`${API_BASE_URL}/api/v1/student-assistant/ask`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${token}`
    },
    body: JSON.stringify({
      topic_id: topicId,
      conversation_id: conversationId,
      message
    })
  });
  if (!response.ok) {
    throw new Error("Failed to communicate with Student Assistant");
  }
  return response.json();
};

export const getAdminBootstrapStatus = async (): Promise<{ needs_setup: boolean }> => {
  const res = await fetch(`${API_BASE_URL}/api/v1/auth/admin-bootstrap-status`);
  if (!res.ok) return { needs_setup: false };
  return res.json();
};

export const bootstrapFirstAdmin = async (
  fullName: string,
  email: string,
  password: string
): Promise<LoginResponse> => {
  const res = await fetch(`${API_BASE_URL}/api/v1/auth/admin-bootstrap`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ full_name: fullName, email, password }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.detail || "Admin setup failed");
  }
  return res.json();
};

export const changePassword = async (
  token: string,
  currentPassword: string,
  newPassword: string
): Promise<{ status: string; message: string }> => {
  const response = await fetch(`${API_BASE_URL}/api/v1/auth/change-password`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${token}`
    },
    body: JSON.stringify({ current_password: currentPassword, new_password: newPassword }),
  });
  if (!response.ok) {
    const errorData = await response.json().catch(() => ({}));
    throw new Error(errorData.detail || "Failed to update password");
  }
  return response.json();
};

// ============================================================================
// Admin Console & Monitoring APIs
// ============================================================================
export interface AdminUserSummary {
  id: string;
  email: string;
  full_name: string;
  room_number?: string | null;
  role: string;
  tag?: string | null;
  is_active: boolean;
  must_change_password: boolean;
  last_login_at: string | null;
  created_at: string;
}

export interface CreateAdminUserResponse {
  user: AdminUserSummary;
  temp_password: string;
}

export type BulkImportRole = "student" | "teacher" | "hod";

export interface BulkParsedStudentRow {
  full_name: string;
  email: string;
  role: BulkImportRole;
  tag?: string | null;
  temp_password?: string | null;
}

export interface BulkParseFileResponse {
  detected_format: string;
  rows: BulkParsedStudentRow[];
  warnings: string[];
}

export interface BulkStudentResponse {
  created_count: number;
  skipped_count: number;
  results: Array<{
    email: string;
    full_name: string;
    role?: string;
    tag?: string | null;
    status: string;
    temp_password?: string | null;
    user?: AdminUserSummary | null;
  }>;
}

export interface AdminMonitoringSnapshot {
  institution_id: string;
  summary: Record<string, any>;
  providers: Array<{
    name: string;
    priority: number;
    configured: boolean;
    supports_vision: boolean;
    message_count: number;
    tokens_used?: number;
    avg_latency_ms: number | null;
  }>;
  services: Record<string, boolean>;
  live_classrooms: Array<{
    room_id: string;
    room_code: string;
    teacher_connected: boolean;
    teacher_name?: string | null;
    teacher_email?: string | null;
    student_count: number;
    students: string[];
    object_count: number;
    seq: number;
    created_at: number;
  }>;
  recent_ai_events: Array<{
    id: string;
    mode: string;
    provider_used: string | null;
    response_mode: string | null;
    tokens_used: number | null;
    latency_ms: number | null;
    created_at: string;
  }>;
  canvas_sessions: Array<{
    id: string;
    topic_id: string;
    owner_name: string;
    object_count: number;
    updated_at: string;
  }>;
  response_mode_breakdown: Record<string, number>;
  user_telemetry?: Array<{
    user_id: string;
    full_name: string;
    email: string;
    role: string;
    tag?: string | null;
    canvas_time_seconds: number;
    canvas_objects_count: number;
    ai_calls_count: number;
    tokens_used: number;
    last_activity_at: string | null;
  }>;
  room_telemetry?: Array<{
    room_id: string;
    room_number: string;
    tag?: string | null;
    is_active: boolean;
    active_now: boolean;
    canvas_time_seconds: number;
    canvas_objects_count: number;
    ai_calls_count: number;
    tokens_used: number;
    live_sessions_count: number;
    teachers_seen: string[];
    last_activity_at: string | null;
  }>;
  system_activity_log?: Array<{
    id: string;
    category: string;
    action: string;
    user_name?: string | null;
    user_role?: string | null;
    provider_used?: string | null;
    tokens_used: number;
    latency_ms?: number | null;
    duration_seconds: number;
    metadata_summary?: string | null;
    created_at: string;
  }>;
}

const adminHeaders = (token: string) => ({
  "Content-Type": "application/json",
  "Authorization": `Bearer ${token}`
});

const TRANSIENT_ADMIN_STATUSES = new Set([410, 502, 503, 504]);

const adminGetFetch = async (url: string, token: string): Promise<Response> => {
  const maxAttempts = 2;
  let lastError: unknown = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const res = await fetch(url, {
        headers: adminHeaders(token),
        cache: "no-store",
      });
      if (!TRANSIENT_ADMIN_STATUSES.has(res.status) || attempt === maxAttempts) {
        return res;
      }
    } catch (err) {
      lastError = err;
      if (attempt === maxAttempts) {
        throw err;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 650));
  }
  throw lastError instanceof Error ? lastError : new Error("Network request failed");
};

const throwAdminApiError = async (res: Response, fallback: string): Promise<never> => {
  const errData = await res.json().catch(() => ({}));
  if (
    errData?.error === "Unimplemented" &&
    typeof errData?.message === "string" &&
    errData.message.includes("/v2 apis")
  ) {
    const err = new Error(
      `Port 8000 is being answered by Docker ChromaDB instead of the EduOS backend (${res.status})`
    ) as Error & { status?: number };
    err.status = res.status;
    throw err;
  }
  const rawMsg =
    (typeof errData?.detail === "string" && errData.detail) ||
    (typeof errData?.error === "string" && errData.error) ||
    (typeof errData?.message === "string" && errData.message) ||
    "";
  const msg = rawMsg ? `${rawMsg} (${res.status})` : `${fallback} (${res.status})`;
  const err = new Error(msg) as Error & { status?: number };
  err.status = res.status;
  throw err;
};

export const fetchAdminUsers = async (
  token: string,
  role?: string,
  search?: string,
  tag?: string
): Promise<AdminUserSummary[]> => {
  const params = new URLSearchParams();
  if (role && role !== "all") params.set("role", role);
  if (search) params.set("search", search);
  if (tag && tag !== "all") params.set("tag", tag);
  const qs = params.toString();
  const res = await adminGetFetch(`${API_BASE_URL}/api/v1/admin/users${qs ? `?${qs}` : ""}`, token);
  if (!res.ok) {
    await throwAdminApiError(res, "Failed to load users");
  }
  return res.json();
};

export const createAdminUser = async (
  token: string,
  payload: {
    full_name?: string;
    email?: string;
    room_number?: string;
    role: string;
    tag?: string | null;
    temp_password?: string;
    is_active?: boolean;
    must_change_password?: boolean;
  }
): Promise<CreateAdminUserResponse> => {
  const res = await fetch(`${API_BASE_URL}/api/v1/admin/users`, {
    method: "POST",
    headers: adminHeaders(token),
    body: JSON.stringify(payload)
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.detail || "Failed to create user");
  }
  return res.json();
};

export const bulkGrantStudents = async (
  token: string,
  students: Array<{
    full_name: string;
    email: string;
    role?: BulkImportRole | string;
    tag?: string | null;
    temp_password?: string | null;
  }>,
  defaultTempPassword?: string,
  defaultTag?: string | null,
  mustChangePassword: boolean = true
): Promise<BulkStudentResponse> => {
  const sanitizedStudents = students.map((s) => {
    const trimmedPass = s.temp_password?.trim();
    const trimmedTag = s.tag?.trim();
    return {
      full_name: s.full_name.trim(),
      email: s.email.trim().toLowerCase(),
      ...(s.role ? { role: s.role } : {}),
      ...(trimmedTag ? { tag: trimmedTag } : {}),
      ...(trimmedPass ? { temp_password: trimmedPass } : {}),
    };
  });
  const trimmedDefault = defaultTempPassword?.trim();
  const trimmedDefaultTag = defaultTag?.trim();
  const res = await fetch(`${API_BASE_URL}/api/v1/admin/users/bulk-students`, {
    method: "POST",
    headers: adminHeaders(token),
    body: JSON.stringify({
      students: sanitizedStudents,
      ...(trimmedDefault ? { default_temp_password: trimmedDefault } : {}),
      ...(trimmedDefaultTag ? { default_tag: trimmedDefaultTag } : {}),
      must_change_password: mustChangePassword,
    })
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.detail || "Bulk student creation failed");
  }
  return res.json();
};

export const parseBulkStudentFile = async (
  token: string,
  file: File
): Promise<BulkParseFileResponse> => {
  const formData = new FormData();
  formData.append("file", file);
  const res = await fetch(`${API_BASE_URL}/api/v1/admin/users/bulk-parse-file`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
    },
    body: formData,
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.detail || "Failed to parse uploaded student file");
  }
  return res.json();
};

export const downloadBulkStudentTemplate = async (
  token: string,
  format: "xlsx" | "csv" = "xlsx"
): Promise<Blob> => {
  const res = await fetch(
    `${API_BASE_URL}/api/v1/admin/users/bulk-template?format=${encodeURIComponent(format)}`,
    {
      method: "GET",
      headers: {
        Authorization: `Bearer ${token}`,
      },
    }
  );
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.detail || "Failed to download template");
  }
  return res.blob();
};

export const updateAdminUser = async (
  token: string,
  userId: string,
  payload: { full_name?: string; role?: string; tag?: string | null; is_active?: boolean; must_change_password?: boolean }
): Promise<AdminUserSummary> => {
  const res = await fetch(`${API_BASE_URL}/api/v1/admin/users/${userId}`, {
    method: "PATCH",
    headers: adminHeaders(token),
    body: JSON.stringify(payload)
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.detail || "Failed to update user");
  }
  return res.json();
};

export const resetAdminUserPassword = async (
  token: string,
  userId: string,
  tempPassword?: string
): Promise<{ user_id: string; email: string; temp_password: string }> => {
  const res = await fetch(`${API_BASE_URL}/api/v1/admin/users/${userId}/reset-password`, {
    method: "POST",
    headers: adminHeaders(token),
    body: JSON.stringify(tempPassword ? { temp_password: tempPassword } : {})
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.detail || "Failed to reset password");
  }
  return res.json();
};

export const deleteAdminUser = async (token: string, userId: string): Promise<void> => {
  const res = await fetch(`${API_BASE_URL}/api/v1/admin/users/${userId}`, {
    method: "DELETE",
    headers: adminHeaders(token)
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.detail || "Failed to delete user");
  }
};

export const fetchAdminMonitoring = async (token: string): Promise<AdminMonitoringSnapshot> => {
  const res = await adminGetFetch(`${API_BASE_URL}/api/v1/admin/monitoring`, token);
  if (!res.ok) {
    await throwAdminApiError(res, "Failed to load monitoring data");
  }
  return res.json();
};

export const closeAdminClassroom = async (token: string, roomId: string): Promise<void> => {
  const res = await fetch(`${API_BASE_URL}/api/v1/admin/classrooms/${roomId}/close`, {
    method: "POST",
    headers: adminHeaders(token)
  });
  if (!res.ok) {
    await throwAdminApiError(res, "Failed to close classroom");
  }
};

export interface EncryptionAlgorithmOption {
  algorithm: string;
  strength: string;
  key_bits: number;
  default_iterations: number;
  description: string;
}

export interface ApiEncryptionPolicy {
  algorithm: string;
  strength: string;
  kdf_iterations: number;
  current_key_version: number;
  auto_rotate_interval_hours: number;
  last_rotated_at: string | null;
  next_rotation_at: string | null;
  updated_by_email?: string | null;
  available_algorithms?: EncryptionAlgorithmOption[];
}

export interface VaultKeyRecord {
  id: string;
  key_name: string;
  provider_id: string;
  label: string;
  is_secret: boolean;
  masked_preview: string;
  encryption_algorithm: string;
  encryption_strength: string;
  kdf_iterations: number;
  key_version: number;
  last_rotated_at: string | null;
  updated_by_email?: string | null;
  updated_at: string | null;
}

export interface AdminApiConfig {
  providers: Array<{
    id: string;
    label: string;
    env_key: string;
    is_set: boolean;
    masked_key: string;
    base_url?: string;
  }>;
  cloudinary: {
    cloud_name: string;
    api_key_set: boolean;
    api_key_masked: string;
    api_secret_set: boolean;
    api_secret_masked: string;
  };
  redis?: {
    is_set: boolean;
    masked_url: string;
    host: string;
    tls: boolean;
    is_hosted: boolean;
  };
  jwt?: {
    secret_set: boolean;
    secret_masked: string;
    algorithm: string;
    access_token_expire_minutes: number;
    refresh_token_expire_days: number;
  };
  app_settings?: {
    app_env: string;
    app_host: string;
    app_port: number;
  };
  rate_limit_requests_per_minute: number;
  source?: string;
  table_name?: string;
  can_reveal_secrets?: boolean;
  can_edit_core_settings?: boolean;
  encryption_policy?: ApiEncryptionPolicy;
  vault_keys?: VaultKeyRecord[];
}

export interface TestApiProviderResult {
  provider: string;
  status: "ok" | "error";
  latency_ms: number;
  detail: string;
  metrics?: Record<string, any>;
}

export interface AdminApiStatusResponse {
  statuses: Record<string, TestApiProviderResult>;
  checked_at: number;
}

export const fetchAdminApiConfig = async (token: string): Promise<AdminApiConfig> => {
  const res = await adminGetFetch(`${API_BASE_URL}/api/v1/admin/api-config`, token);
  if (!res.ok) {
    await throwAdminApiError(res, "Failed to load API configuration");
  }
  return res.json();
};

export const updateAdminApiConfig = async (
  token: string,
  payload: Record<string, any>
): Promise<AdminApiConfig> => {
  const res = await fetch(`${API_BASE_URL}/api/v1/admin/api-config`, {
    method: "PUT",
    headers: adminHeaders(token),
    body: JSON.stringify(payload)
  });
  if (!res.ok) {
    await throwAdminApiError(res, "Failed to save API configuration");
  }
  return res.json();
};

export const testAdminApiProvider = async (
  token: string,
  providerId: string,
  overrideKey?: string,
  overrideBaseUrl?: string
): Promise<TestApiProviderResult> => {
  const res = await fetch(`${API_BASE_URL}/api/v1/admin/api-config/test`, {
    method: "POST",
    headers: adminHeaders(token),
    body: JSON.stringify({
      provider_id: providerId,
      override_key: overrideKey || undefined,
      override_base_url: overrideBaseUrl || undefined
    })
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.detail || "Failed to test provider");
  }
  return res.json();
};

export const fetchAdminApiStatus = async (token: string): Promise<AdminApiStatusResponse> => {
  const res = await adminGetFetch(`${API_BASE_URL}/api/v1/admin/api-config/status`, token);
  if (!res.ok) {
    await throwAdminApiError(res, "Failed to verify live API connectivity");
  }
  return res.json();
};

export const revealAdminApiKey = async (
  token: string,
  keyName: string
): Promise<{
  key_name: string;
  provider_id: string;
  label: string;
  plaintext_value: string;
  encryption_algorithm: string;
  encryption_strength: string;
  key_version: number;
}> => {
  const res = await fetch(`${API_BASE_URL}/api/v1/admin/api-config/reveal`, {
    method: "POST",
    headers: adminHeaders(token),
    body: JSON.stringify({ key_name: keyName })
  });
  if (!res.ok) {
    await throwAdminApiError(res, "Failed to decrypt API key");
  }
  return res.json();
};

export const updateAdminEncryptionPolicy = async (
  token: string,
  payload: {
    algorithm?: string;
    strength?: string;
    kdf_iterations?: number;
    auto_rotate_interval_hours?: number;
    custom_seed?: string;
    reencrypt_now?: boolean;
  }
): Promise<{
  policy: ApiEncryptionPolicy;
  rotated_keys_count: number;
  vault_keys: VaultKeyRecord[];
}> => {
  const res = await fetch(`${API_BASE_URL}/api/v1/admin/api-config/encryption`, {
    method: "PUT",
    headers: adminHeaders(token),
    body: JSON.stringify(payload)
  });
  if (!res.ok) {
    await throwAdminApiError(res, "Failed to update encryption policy");
  }
  return res.json();
};

export const rotateAdminApiKeys = async (
  token: string,
  customSeed?: string
): Promise<{
  policy: ApiEncryptionPolicy;
  rotated_keys_count: number;
  vault_keys: VaultKeyRecord[];
}> => {
  const res = await fetch(`${API_BASE_URL}/api/v1/admin/api-config/rotate`, {
    method: "POST",
    headers: adminHeaders(token),
    body: JSON.stringify({ custom_seed: customSeed || undefined })
  });
  if (!res.ok) {
    await throwAdminApiError(res, "Failed to rotate encrypted API keys");
  }
  return res.json();
};
export interface CanvasObject {
  id: string;
  type: 'stroke' | 'shape' | 'formula' | 'text' | 'image' | 'document';
  geometry_json: string;
  style_json?: string | null;
  recognized_as?: string | null;
  order_index: number;
}

export interface CanvasSession {
  id: string;
  topic_id: string;
  conversation_id: string | null;
  owner_user_id: string;
  objects: CanvasObject[];
}

export const fetchCanvasSession = async (
  token: string,
  topicId: string,
  conversationId: string | null = null
): Promise<CanvasSession> => {
  let url = `${API_BASE_URL}/api/v1/canvas/session?topic_id=${topicId}`;
  if (conversationId) {
    url += `&conversation_id=${conversationId}`;
  }
  const response = await fetch(url, {
    headers: { "Authorization": `Bearer ${token}` }
  });
  if (!response.ok) {
    const err: any = new Error(`Failed to fetch canvas session (${response.status})`);
    err.status = response.status;
    throw err;
  }
  return response.json();
};

export const saveCanvasObjects = async (
  token: string,
  sessionId: string,
  objects: CanvasObject[],
  options?: { keepalive?: boolean }
): Promise<{ status: string; saved_count: number }> => {
  const controller = new AbortController();
  const timeoutId = window.setTimeout(() => controller.abort(), 12000);
  try {
    const response = await fetch(`${API_BASE_URL}/api/v1/canvas/${sessionId}/objects`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(token ? { "Authorization": `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ objects }),
      signal: options?.keepalive ? undefined : controller.signal,
      keepalive: Boolean(options?.keepalive),
    });
    if (!response.ok) {
      throw new Error(`Failed to save canvas objects (${response.status})`);
    }
    return response.json();
  } finally {
    window.clearTimeout(timeoutId);
  }
};

export interface SavedCanvasHistoryDTO {
  id: string;
  title: string;
  topic_id?: string | null;
  timestamp: string;
  objects: any[];
  objectCount: number;
}

export const fetchSavedCanvasHistory = async (
  token: string
): Promise<SavedCanvasHistoryDTO[]> => {
  const response = await fetch(`${API_BASE_URL}/api/v1/canvas/history`, {
    headers: {
      "Authorization": `Bearer ${token}`,
    },
    cache: "no-store",
  });
  if (!response.ok) {
    const err: any = new Error(`Failed to load canvas history (${response.status})`);
    err.status = response.status;
    throw err;
  }
  return response.json();
};

export const createSavedCanvasHistory = async (
  token: string,
  payload: {
    id?: string;
    title: string;
    topic_id?: string | null;
    objects: any[];
  }
): Promise<SavedCanvasHistoryDTO> => {
  const response = await fetch(`${API_BASE_URL}/api/v1/canvas/history`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${token}`,
    },
    body: JSON.stringify(payload),
    keepalive: true,
  });
  if (!response.ok) {
    throw new Error(`Failed to save canvas history (${response.status})`);
  }
  return response.json();
};

export const deleteSavedCanvasHistory = async (
  token: string,
  noteId: string
): Promise<void> => {
  const response = await fetch(`${API_BASE_URL}/api/v1/canvas/history/${encodeURIComponent(noteId)}`, {
    method: "DELETE",
    headers: {
      "Authorization": `Bearer ${token}`,
    },
  });
  if (!response.ok) {
    throw new Error(`Failed to delete canvas history (${response.status})`);
  }
};

export interface RecognizeFormulaResult {
  formula_text: string;
  content_type?: string;
  transcription?: string | null;
  latex?: string | null;
  plottable_expression?: string | null;
  summary?: string | null;
  concepts?: string[];
  detected_language?: string;
  provider_used?: string | null;
}

export const recognizeFormula = async (
  token: string,
  sessionId: string,
  strokesJson?: string,
  imageBase64?: string,
  mode: string = "auto"
): Promise<RecognizeFormulaResult> => {
  const response = await fetch(`${API_BASE_URL}/api/v1/canvas/${sessionId || "local-board"}/recognize-formula`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { "Authorization": `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ strokes_json: strokesJson, image_base64: imageBase64, mode })
  });
  if (!response.ok) {
    throw new Error("Failed to recognize formula");
  }
  return response.json();
};

export const plotFormula = async (
  token: string,
  sessionId: string,
  formulaText: string
): Promise<{ chart_type: string; labels: string[]; series: any[] }> => {
  const response = await fetch(`${API_BASE_URL}/api/v1/canvas/${sessionId || "local-board"}/plot`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { "Authorization": `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ formula_text: formulaText })
  });
  if (!response.ok) {
    throw new Error("Failed to plot formula");
  }
  return response.json();
};

export const fetch3DKnowledgeGraph = async (
  token: string,
  topic: string,
  details?: string
) => {
  const response = await fetch(`${API_BASE_URL}/api/v1/canvas/knowledge-graph`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${token}`
    },
    body: JSON.stringify({ topic, ...(details ? { details } : {}) })
  });
  if (!response.ok) {
    throw new Error("Failed to generate 3D knowledge graph");
  }
  return response.json();
};

export interface TeacherResourcesResponse {
  title: string;
  overview: string;
  learning_objectives: string[];
  key_concepts: Array<{ term: string; explanation: string }>;
  worked_example: { problem: string; solution_steps: string[] };
  board_summary: string[];
  quiz_questions: Array<{ question: string; answer: string }>;
  provider_used?: string | null;
}

export interface PptSlideItem {
  title: string;
  bullets: string[];
  speaker_notes?: string;
}

export interface PptOutlineResponse {
  title: string;
  subtitle?: string;
  slides: PptSlideItem[];
  provider_used?: string | null;
}

export interface FetchedImagesResponse {
  query: string;
  images: Array<{ url: string; description: string }>;
  resources: Array<{ title: string; url: string; snippet: string }>;
}

export const generateTeacherResources = async (
  token: string,
  topic: string,
  audience = "Undergraduate / High School Class",
  durationMinutes = 50,
  details?: string
): Promise<TeacherResourcesResponse> => {
  const response = await fetch(`${API_BASE_URL}/api/v1/canvas/teacher-resources`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { "Authorization": `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ topic, audience, duration_minutes: durationMinutes, ...(details ? { details } : {}) }),
  });
  if (!response.ok) {
    throw new Error("Failed to generate teaching content");
  }
  return response.json();
};

export const generatePptOutline = async (
  token: string,
  topic: string,
  slideCount = 6,
  details?: string
): Promise<PptOutlineResponse> => {
  const response = await fetch(`${API_BASE_URL}/api/v1/canvas/ppt-outline`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { "Authorization": `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ topic, slide_count: slideCount, ...(details ? { details } : {}) }),
  });
  if (!response.ok) {
    throw new Error("Failed to generate PPT outline");
  }
  return response.json();
};

export const downloadTeacherPptx = async (
  token: string,
  topic: string,
  subtitle: string,
  slides: PptSlideItem[]
): Promise<Blob> => {
  const response = await fetch(`${API_BASE_URL}/api/v1/canvas/generate-ppt`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { "Authorization": `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ topic, subtitle, slides }),
  });
  if (!response.ok) {
    throw new Error("Failed to build PowerPoint file");
  }
  return response.blob();
};

export const fetchTopicImages = async (
  token: string,
  query: string,
  maxResults = 6,
  details?: string
): Promise<FetchedImagesResponse> => {
  const response = await fetch(`${API_BASE_URL}/api/v1/canvas/fetch-images`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { "Authorization": `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ query, max_results: maxResults, ...(details ? { details } : {}) }),
  });
  if (!response.ok) {
    throw new Error("Failed to fetch topic images");
  }
  return response.json();
};

export const searchWebForSelection = async (
  token: string,
  query: string,
  imageBase64?: string,
  strokesJson?: string
) => {
  const response = await fetch(`${API_BASE_URL}/api/v1/canvas/web-search`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { "Authorization": `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ query, image_base64: imageBase64, strokes_json: strokesJson })
  });
  if (!response.ok) {
    throw new Error("Failed to perform web search for selection");
  }
  return response.json();
};

export const visualizeConceptForSelection = async (
  token: string,
  text: string,
  imageBase64?: string,
  strokesJson?: string
) => {
  const response = await fetch(`${API_BASE_URL}/api/v1/canvas/visualize`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { "Authorization": `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ text, image_base64: imageBase64, strokes_json: strokesJson })
  });
  if (!response.ok) {
    throw new Error("Failed to visualize concept");
  }
  return response.json();
};

export interface CanvasDrawingElement {
  kind: "logic_gate" | "rect" | "circle" | "line" | "arrow" | "text" | "path";
  gate?: string;
  x?: number;
  y?: number;
  w?: number;
  h?: number;
  cx?: number;
  cy?: number;
  r?: number;
  x1?: number;
  y1?: number;
  x2?: number;
  y2?: number;
  d?: string;
  inputs?: string[];
  output?: string;
  label?: string;
  text?: string;
  fontSize?: number;
  align?: "left" | "center" | "right";
  color?: string;
  dashed?: boolean;
}

export interface CanvasAskResponse {
  answer: string;
  board_summary?: string | null;
  key_points: string[];
  follow_up_suggestions: string[];
  plottable_expression?: string | null;
  plot_title?: string | null;
  drawing_elements?: CanvasDrawingElement[];
  drawing_title?: string | null;
  analyzed_canvas: boolean;
  provider_used?: string | null;
}

export const askAboutCanvas = async (
  token: string,
  payload: {
    question: string;
    role: "teacher" | "student";
    topic_name?: string;
    image_base64?: string;
    strokes_json?: string;
    room_number?: string;
    teacher_email?: string;
  }
): Promise<CanvasAskResponse> => {
  const response = await fetch(`${API_BASE_URL}/api/v1/canvas/ask-about-canvas`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { "Authorization": `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(payload),
  });
  if (!response.ok) {
    throw new Error("Failed to analyze canvas question");
  }
  return response.json();
};

export const sendCanvasHeartbeat = async (
  token: string,
  payload: {
    topic_id: string;
    duration_seconds: number;
    object_count: number;
    strokes_added?: number;
    role?: string;
    room_number?: string;
    teacher_email?: string;
  }
): Promise<void> => {
  await fetch(`${API_BASE_URL}/api/v1/canvas/telemetry-heartbeat`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { "Authorization": `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(payload),
    keepalive: true,
  }).catch(() => {});
};

export const uploadClassroomDocument = async (file: File): Promise<{
  file_url: string;
  filename: string;
  file_size: number;
  content_type: string;
  extension?: string;
}> => {
  try {
    const formData = new FormData();
    formData.append('file', file);

    const response = await fetch(`${API_BASE_URL}/api/v1/classroom/upload-document`, {
      method: "POST",
      body: formData,
    });

    if (response.ok) {
      const data = await response.json();
      return {
        file_url: data.file_url,
        filename: data.filename || file.name,
        file_size: data.file_size || file.size,
        content_type: data.content_type || file.type || 'application/octet-stream',
        extension: data.extension || file.name.split('.').pop()?.toLowerCase() || ''
      };
    }
  } catch (err) {
    console.warn("Classroom document upload endpoint unreachable, falling back to local object data URL", err);
  }

  // Fallback: Read as base64 data URL for offline / resilient delivery across network
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const result = reader.result as string;
      const ext = file.name.split('.').pop()?.toLowerCase() || '';
      resolve({
        file_url: result || URL.createObjectURL(file),
        filename: file.name,
        file_size: file.size,
        content_type: file.type || 'application/octet-stream',
        extension: ext
      });
    };
    reader.onerror = () => {
      resolve({
        file_url: URL.createObjectURL(file),
        filename: file.name,
        file_size: file.size,
        content_type: file.type || 'application/octet-stream',
        extension: file.name.split('.').pop()?.toLowerCase() || ''
      });
    };
    reader.readAsDataURL(file);
  });
};



import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  ShieldCheck,
  Users,
  Activity,
  UserPlus,
  KeyRound,
  Copy,
  Check,
  Search,
  RefreshCw,
  LogOut,
  Trash2,
  Ban,
  CheckCircle2,
  Cpu,
  Radio,
  Database,
  Eye,
  EyeOff,
  Sun,
  Moon,
  Upload,
  Download,
  AlertTriangle,
  Sparkles,
  XCircle,
  Settings2,
  Zap,
  Save,
  FileSpreadsheet,
  Table2,
  ClipboardPaste,
  Plus,
  X,
  Tag,
  DoorOpen,
} from 'lucide-react';
import {
  loginUser,
  refreshAuthSession,
  getAdminBootstrapStatus,
  bootstrapFirstAdmin,
  fetchAdminUsers,
  createAdminUser,
  bulkGrantStudents,
  parseBulkStudentFile,
  downloadBulkStudentTemplate,
  updateAdminUser,
  resetAdminUserPassword,
  deleteAdminUser,
  fetchAdminMonitoring,
  closeAdminClassroom,
  fetchAdminApiConfig,
  fetchAdminApiStatus,
  revealAdminApiKey,
  updateAdminApiConfig,
  updateAdminEncryptionPolicy,
  rotateAdminApiKeys,
  testAdminApiProvider,
  type AdminUserSummary,
  type AdminMonitoringSnapshot,
  type BulkStudentResponse,
  type BulkParsedStudentRow,
  type BulkImportRole,
  type AdminApiConfig,
  type TestApiProviderResult,
} from '../../lib/api';
import { ApiUsageAndConnectivityPanel } from './ApiUsageAndConnectivityPanel';
import { DbVaultEncryptionPanel } from './DbVaultEncryptionPanel';
import { useEduOSStore } from '../../store/store';

interface AdminSession {
  token: string;
  email: string;
  fullName: string;
  role: string;
  institutionId: string;
}

const ADMIN_STORAGE_KEY = 'eduos-admin-session';
const ADMIN_TAB_STORAGE_KEY = 'eduos-admin-active-tab';
const ADMIN_CACHE_PREFIX = 'eduos-admin-cache:';
type AdminTabId = 'monitoring' | 'users' | 'bulk' | 'apis';

const readInitialAdminTab = (): AdminTabId => {
  try {
    const params = new URLSearchParams(window.location.search);
    const urlTab = params.get('tab');
    if (urlTab === 'monitoring' || urlTab === 'users' || urlTab === 'bulk' || urlTab === 'apis') {
      return urlTab;
    }
    const saved = sessionStorage.getItem(ADMIN_TAB_STORAGE_KEY);
    if (saved === 'monitoring' || saved === 'users' || saved === 'bulk' || saved === 'apis') {
      return saved;
    }
  } catch {
    // Ignore storage/URL errors
  }
  return 'monitoring';
};

interface AdminCacheSnapshot {
  allUsers: AdminUserSummary[];
  monitoring: AdminMonitoringSnapshot | null;
  apiConfig: AdminApiConfig | null;
  updatedAt: number;
}

const getAdminCacheKey = (email?: string | null): string | null =>
  email ? `${ADMIN_CACHE_PREFIX}${email.trim().toLowerCase()}` : null;

const readAdminCache = (email?: string | null): AdminCacheSnapshot | null => {
  const key = getAdminCacheKey(email);
  if (!key) return null;
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    return {
      allUsers: Array.isArray(parsed.allUsers) ? parsed.allUsers : [],
      monitoring: parsed.monitoring ?? null,
      apiConfig: parsed.apiConfig ?? null,
      updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : Date.now(),
    };
  } catch {
    return null;
  }
};

const writeAdminCache = (email: string | null | undefined, snapshot: AdminCacheSnapshot): void => {
  const key = getAdminCacheKey(email);
  if (!key) return;
  try {
    localStorage.setItem(key, JSON.stringify(snapshot));
  } catch {
    // Ignore storage quota errors
  }
};

const clearAdminCache = (email?: string | null): void => {
  const key = getAdminCacheKey(email);
  if (!key) return;
  try {
    localStorage.removeItem(key);
  } catch {
    // Ignore
  }
};

const readStoredAdminSession = (): AdminSession | null => {
  try {
    const persisted = localStorage.getItem(ADMIN_STORAGE_KEY);
    if (persisted) return JSON.parse(persisted);
    const legacy = sessionStorage.getItem(ADMIN_STORAGE_KEY);
    if (legacy) {
      localStorage.setItem(ADMIN_STORAGE_KEY, legacy);
      sessionStorage.removeItem(ADMIN_STORAGE_KEY);
      return JSON.parse(legacy);
    }
    return null;
  } catch {
    return null;
  }
};

const generateReadableTempPassword = (): string => {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789!@#$';
  let out = '';
  for (let i = 0; i < 10; i++) {
    out += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return out;
};

export const AdminPage: React.FC = () => {
  const { theme, toggleTheme } = useEduOSStore();

  const [initialBoot] = useState(() => {
    const session = readStoredAdminSession();
    const cached = session?.email ? readAdminCache(session.email) : null;
    return { session, cached };
  });

  const [adminSession, setAdminSession] = useState<AdminSession | null>(initialBoot.session);

  // Admin Login Form
  const [loginRole, setLoginRole] = useState<'super_admin' | 'college_admin'>('super_admin');
  const [loginEmail, setLoginEmail] = useState('');
  const [loginPassword, setLoginPassword] = useState('');
  const [loginFullName, setLoginFullName] = useState('');
  const [needsBootstrap, setNeedsBootstrap] = useState(false);
  const [loginError, setLoginError] = useState<string | null>(null);
  const [isLoggingIn, setIsLoggingIn] = useState(false);

  // Console State (instant hydration from last synced snapshot for 0ms reload flash)
  const [activeTab, setActiveTabState] = useState<AdminTabId>(() => readInitialAdminTab());
  const setActiveTab = useCallback((nextTab: AdminTabId) => {
    setActiveTabState(nextTab);
    try {
      sessionStorage.setItem(ADMIN_TAB_STORAGE_KEY, nextTab);
      const url = new URL(window.location.href);
      url.searchParams.set('tab', nextTab);
      window.history.replaceState(null, '', url.toString());
    } catch {
      // Ignore history/storage errors
    }
  }, []);
  const activeTabRef = useRef<AdminTabId>(activeTab);
  activeTabRef.current = activeTab;
  const adminMainRef = useRef<HTMLElement | null>(null);

  const handleAdminWheel = useCallback((e: React.WheelEvent<HTMLDivElement>) => {
    const mainEl = adminMainRef.current;
    if (!mainEl || e.ctrlKey || e.deltaY === 0) return;

    const dy =
      e.deltaMode === 1
        ? e.deltaY * 32
        : e.deltaMode === 2
          ? e.deltaY * mainEl.clientHeight
          : e.deltaY;
    if (!dy) return;

    const target = e.target as HTMLElement | null;
    if (!target) return;

    const numInput = target.closest('input[type="number"]') as HTMLInputElement | null;
    if (numInput && document.activeElement === numInput) {
      numInput.blur();
    }

    // Hovering over the sticky top header/tabs: forward vertical wheel directly to <main>
    if (!mainEl.contains(target)) {
      mainEl.scrollTop += dy;
      return;
    }

    // Walk up from target to <main> to check if an inner vertical scroller can absorb the wheel
    let node: HTMLElement | null = target;
    while (node && node !== mainEl) {
      const style = window.getComputedStyle(node);
      const oy = style.overflowY;
      const isVerticalScroller =
        (oy === 'auto' || oy === 'scroll' || oy === 'overlay') &&
        node.scrollHeight > node.clientHeight + 2;

      if (isVerticalScroller) {
        const canScrollDown = dy > 0 && node.scrollTop + node.clientHeight < node.scrollHeight - 1;
        const canScrollUp = dy < 0 && node.scrollTop > 1;
        if (canScrollDown || canScrollUp) {
          return;
        }
        // Inner scroller is at its boundary — immediately chain scroll up to <main>
        e.preventDefault();
        mainEl.scrollTop += dy;
        return;
      }
      node = node.parentElement;
    }
  }, []);
  const [users, setUsers] = useState<AdminUserSummary[]>(() => initialBoot.cached?.allUsers ?? []);
  const [allUsers, setAllUsers] = useState<AdminUserSummary[]>(() => initialBoot.cached?.allUsers ?? []);
  const [monitoring, setMonitoring] = useState<AdminMonitoringSnapshot | null>(() => initialBoot.cached?.monitoring ?? null);
  const [monitorRoleFilter, setMonitorRoleFilter] = useState<'all' | 'room' | 'teacher' | 'student' | 'college_admin' | 'super_admin'>('all');
  const [monitorSearchQuery, setMonitorSearchQuery] = useState('');
  const [apiConfig, setApiConfig] = useState<AdminApiConfig | null>(() => initialBoot.cached?.apiConfig ?? null);
  const [apiDraft, setApiDraft] = useState<Record<string, string>>({});
  const [rateLimitDraft, setRateLimitDraft] = useState<number>(() => initialBoot.cached?.apiConfig?.rate_limit_requests_per_minute ?? 100);
  const [revealedKeys, setRevealedKeys] = useState<Record<string, boolean>>({});
  const [revealedDbKeys, setRevealedDbKeys] = useState<Record<string, string>>({});
  const [revealingDbKey, setRevealingDbKey] = useState<string | null>(null);
  const [isUpdatingEncryption, setIsUpdatingEncryption] = useState(false);
  const [isRotatingKeys, setIsRotatingKeys] = useState(false);
  const [customKeyName, setCustomKeyName] = useState('');
  const [customKeyValue, setCustomKeyValue] = useState('');
  const [apiTestResults, setApiTestResults] = useState<Record<string, TestApiProviderResult>>({});
  const [testingProvider, setTestingProvider] = useState<string | null>(null);
  const [isCheckingApiStatus, setIsCheckingApiStatus] = useState(false);
  const [isSavingApis, setIsSavingApis] = useState(false);
  const [apiSavedBanner, setApiSavedBanner] = useState<string | null>(null);
  const [isLoadingData, setIsLoadingData] = useState(false);
  const [lastSyncedAt, setLastSyncedAt] = useState<number | null>(() => initialBoot.cached?.updatedAt ?? null);
  const [dataError, setDataError] = useState<string | null>(null);
  const [autoRefresh, setAutoRefresh] = useState(true);
  const adminTokenRef = useRef<string | null>(adminSession?.token ?? null);
  adminTokenRef.current = adminSession?.token ?? null;
  const isLoadingRef = useRef(false);
  const requestSeqRef = useRef(0);
  const lastSyncAtRef = useRef<number>(initialBoot.cached?.updatedAt ?? 0);
  const isRateLimitDirtyRef = useRef(false);
  const latestAllUsersRef = useRef<AdminUserSummary[]>(allUsers);
  latestAllUsersRef.current = allUsers;
  const latestMonitoringRef = useRef<AdminMonitoringSnapshot | null>(monitoring);
  latestMonitoringRef.current = monitoring;
  const latestApiConfigRef = useRef<AdminApiConfig | null>(apiConfig);
  latestApiConfigRef.current = apiConfig;

  // User Filter
  const [roleFilter, setRoleFilter] = useState<string>('all');
  const [tagFilter, setTagFilter] = useState<string>('all');
  const [searchQuery, setSearchQuery] = useState('');

  // Create User Form (Users & Access tab — Student | Teacher | Room | Admin)
  const [newName, setNewName] = useState('');
  const [newEmail, setNewEmail] = useState('');
  const [newRole, setNewRole] = useState<'student' | 'teacher' | 'room' | 'college_admin'>('teacher');
  const [newTag, setNewTag] = useState('');
  const [newTempPassword, setNewTempPassword] = useState(() => generateReadableTempPassword());
  const [showTempPw, setShowTempPw] = useState(true);
  const [requirePwChange, setRequirePwChange] = useState(true);
  const [isCreating, setIsCreating] = useState(false);
  const [issuedCredentials, setIssuedCredentials] = useState<{
    fullName: string;
    email: string;
    role: string;
    tag?: string | null;
    tempPassword: string;
  } | null>(null);
  const [copiedCreds, setCopiedCreds] = useState(false);

  // Bulk Access Tab (Student | Teacher option switch + Bulk Import)
  const [quickBulkRole, setQuickBulkRole] = useState<'student' | 'teacher'>('student');
  const [bulkMode, setBulkMode] = useState<'file' | 'paste' | 'table'>('file');
  const [bulkDefaultTag, setBulkDefaultTag] = useState('');
  const [bulkInput, setBulkInput] = useState('');
  const [bulkRows, setBulkRows] = useState<BulkParsedStudentRow[]>([]);
  const [bulkWarnings, setBulkWarnings] = useState<string[]>([]);
  const [bulkFileName, setBulkFileName] = useState<string | null>(null);
  const [isParsingFile, setIsParsingFile] = useState(false);
  const [isDraggingFile, setIsDraggingFile] = useState(false);
  const [passwordPolicy, setPasswordPolicy] = useState<'random' | 'shared'>('random');
  const [sharedTempPassword, setSharedTempPassword] = useState('');
  const [bulkRequirePwChange, setBulkRequirePwChange] = useState(true);
  const [isBulkSubmitting, setIsBulkSubmitting] = useState(false);
  const [bulkResult, setBulkResult] = useState<BulkStudentResponse | null>(null);
  const [copiedBulkCreds, setCopiedBulkCreds] = useState(false);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
  }, [theme]);

  useEffect(() => {
    if (!adminSession) {
      getAdminBootstrapStatus()
        .then((res) => setNeedsBootstrap(!!res.needs_setup))
        .catch(() => setNeedsBootstrap(false));
    }
  }, [adminSession]);

  useEffect(() => {
    if (!adminSession?.token) return;
    let cancelled = false;
    const extendSession = async () => {
      try {
        const refreshed = await refreshAuthSession(adminSession.token);
        if (cancelled) return;
        const updated: AdminSession = {
          ...adminSession,
          token: refreshed.access_token,
          email: refreshed.email || adminSession.email,
          fullName: refreshed.full_name || adminSession.fullName,
          role: refreshed.role || adminSession.role,
          institutionId: refreshed.institution_id || adminSession.institutionId,
        };
        localStorage.setItem(ADMIN_STORAGE_KEY, JSON.stringify(updated));
        setAdminSession(updated);
      } catch (err: any) {
        if (!cancelled && err?.status === 401) {
          localStorage.removeItem(ADMIN_STORAGE_KEY);
          sessionStorage.removeItem(ADMIN_STORAGE_KEY);
          setAdminSession(null);
        }
      }
    };
    extendSession();
    const refreshInterval = setInterval(extendSession, 6 * 60 * 60 * 1000);
    return () => {
      cancelled = true;
      clearInterval(refreshInterval);
    };
  }, [adminSession?.email]);

  const loadConsoleData = useCallback(async (opts?: { silent?: boolean; skipApiConfig?: boolean }) => {
    const token = adminTokenRef.current;
    if (!token) return;
    const silent = Boolean(opts?.silent);
    const skipApiConfig = Boolean(opts?.skipApiConfig);
    const reqId = ++requestSeqRef.current;
    isLoadingRef.current = true;
    if (!silent) {
      setIsLoadingData(true);
    }
    try {
      const isFiltered = roleFilter !== 'all' || tagFilter !== 'all' || searchQuery.trim() !== '';
      const [usersRes, monitorRes, apiCfgRes, unfilteredUsersRes] = await Promise.allSettled([
        fetchAdminUsers(token, roleFilter, searchQuery, tagFilter),
        fetchAdminMonitoring(token),
        skipApiConfig ? Promise.resolve(null) : fetchAdminApiConfig(token),
        isFiltered ? fetchAdminUsers(token, 'all', '', 'all') : Promise.resolve(null),
      ]);

      if (reqId !== requestSeqRef.current) return;

      const failures: Array<{ label: string; err: any }> = [];

      let nextAllUsers = latestAllUsersRef.current;
      let nextMonitoring = latestMonitoringRef.current;
      let nextApiConfig = latestApiConfigRef.current;

      if (usersRes.status === 'fulfilled') {
        setUsers(usersRes.value);
        if (!isFiltered) {
          setAllUsers(usersRes.value);
          nextAllUsers = usersRes.value;
        }
      } else {
        failures.push({ label: 'Users', err: usersRes.reason });
      }

      if (unfilteredUsersRes.status === 'fulfilled' && unfilteredUsersRes.value !== null) {
        setAllUsers(unfilteredUsersRes.value);
        nextAllUsers = unfilteredUsersRes.value;
      } else if (unfilteredUsersRes.status === 'rejected') {
        failures.push({ label: 'User summary', err: unfilteredUsersRes.reason });
      }

      if (monitorRes.status === 'fulfilled') {
        setMonitoring(monitorRes.value);
        nextMonitoring = monitorRes.value;
      } else {
        failures.push({ label: 'Monitoring', err: monitorRes.reason });
      }

      if (apiCfgRes.status === 'fulfilled' && apiCfgRes.value !== null) {
        setApiConfig(apiCfgRes.value);
        nextApiConfig = apiCfgRes.value;
        if (!isRateLimitDirtyRef.current) {
          setRateLimitDraft(apiCfgRes.value.rate_limit_requests_per_minute);
        }
      } else if (apiCfgRes.status === 'rejected') {
        failures.push({ label: 'API configuration', err: apiCfgRes.reason });
      }

      if (failures.length < 4) {
        const now = Date.now();
        lastSyncAtRef.current = now;
        setLastSyncedAt(now);
        writeAdminCache(adminSession?.email, {
          allUsers: nextAllUsers,
          monitoring: nextMonitoring,
          apiConfig: nextApiConfig,
          updatedAt: now,
        });
      }

      if (failures.length === 0) {
        setDataError(null);
      } else {
        const authErr = failures.find(({ err }) => {
          const m = String(err?.message || '').toLowerCase();
          return (
            err?.status === 401 ||
            m.includes('invalid or expired authentication token') ||
            m.includes('authentication required')
          );
        });
        if (authErr) {
          setDataError(authErr.err?.message || 'Authentication expired');
          localStorage.removeItem(ADMIN_STORAGE_KEY);
          sessionStorage.removeItem(ADMIN_STORAGE_KEY);
          clearAdminCache(adminSession?.email);
          setAdminSession(null);
        } else {
          const summary = failures
            .map(({ label, err }) => `${label}: ${err?.message || 'Request failed'}`)
            .join(' • ');
          setDataError(summary);
        }
      }
    } finally {
      if (reqId === requestSeqRef.current) {
        isLoadingRef.current = false;
        setIsLoadingData(false);
      }
    }
  }, [adminSession?.email, roleFilter, tagFilter, searchQuery]);

  useEffect(() => {
    loadConsoleData();
  }, [loadConsoleData]);

  const refreshLiveApiStatus = useCallback(async () => {
    const token = adminTokenRef.current;
    if (!token) return;
    setIsCheckingApiStatus(true);
    try {
      const res = await fetchAdminApiStatus(token);
      if (res?.statuses) {
        setApiTestResults((prev) => ({ ...prev, ...res.statuses }));
      }
    } catch {
      // Non-fatal: individual Test Live buttons remain usable
    } finally {
      setIsCheckingApiStatus(false);
    }
  }, []);

  const isAuthenticated = Boolean(adminSession?.token);
  const lastStatusTabCheckRef = useRef<string | null>(null);

  useEffect(() => {
    if (isAuthenticated && activeTab === 'apis') {
      if (lastStatusTabCheckRef.current !== 'apis') {
        lastStatusTabCheckRef.current = 'apis';
        refreshLiveApiStatus();
      }
    } else {
      lastStatusTabCheckRef.current = activeTab;
      setRevealedDbKeys({});
    }
  }, [isAuthenticated, activeTab, refreshLiveApiStatus]);

  useEffect(() => {
    if (!adminSession?.email || !autoRefresh) return;
    const timer = setInterval(() => {
      if (!isLoadingRef.current && document.visibilityState !== 'hidden') {
        loadConsoleData({ silent: true, skipApiConfig: activeTabRef.current === 'apis' });
      }
    }, 5000);

    const handleResumeSync = () => {
      if (document.visibilityState === 'hidden' || isLoadingRef.current) return;
      if (Date.now() - lastSyncAtRef.current >= 2500) {
        loadConsoleData({ silent: true, skipApiConfig: activeTabRef.current === 'apis' });
      }
    };

    const handleCrossTabSync = (e: StorageEvent) => {
      const cacheKey = getAdminCacheKey(adminSession?.email);
      if (e.key === ADMIN_STORAGE_KEY && !e.newValue) {
        setAdminSession(null);
        return;
      }
      if (cacheKey && e.key === cacheKey && e.newValue) {
        try {
          const snap = JSON.parse(e.newValue) as AdminCacheSnapshot;
          if (snap.allUsers) setAllUsers(snap.allUsers);
          if (snap.monitoring) setMonitoring(snap.monitoring);
          if (snap.apiConfig) setApiConfig(snap.apiConfig);
          if (typeof snap.updatedAt === 'number') {
            lastSyncAtRef.current = snap.updatedAt;
            setLastSyncedAt(snap.updatedAt);
          }
        } catch {
          // Ignore malformed cross-tab cache
        }
      }
    };

    document.addEventListener('visibilitychange', handleResumeSync);
    window.addEventListener('focus', handleResumeSync);
    window.addEventListener('storage', handleCrossTabSync);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', handleResumeSync);
      window.removeEventListener('focus', handleResumeSync);
      window.removeEventListener('storage', handleCrossTabSync);
    };
  }, [adminSession?.email, autoRefresh, loadConsoleData]);

  const handleAdminLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoginError(null);
    setIsLoggingIn(true);
    try {
      const res = needsBootstrap
        ? await bootstrapFirstAdmin(loginFullName.trim(), loginEmail.trim(), loginPassword)
        : await loginUser(loginEmail.trim(), loginPassword);
      if (res.role !== 'super_admin' && res.role !== 'college_admin') {
        setLoginError(`Access denied: role '${res.role}' is not an administrator.`);
        return;
      }
      if (!needsBootstrap && res.role !== loginRole) {
        const actualLabel = res.role === 'super_admin' ? 'Super Admin' : 'Admin';
        setLoginError(`Role mismatch: this account is registered as ${actualLabel}. Please select ${actualLabel} from the dropdown.`);
        return;
      }
      const session: AdminSession = {
        token: res.access_token,
        email: res.email || loginEmail.trim(),
        fullName: res.full_name,
        role: res.role,
        institutionId: res.institution_id,
      };
      localStorage.setItem(ADMIN_STORAGE_KEY, JSON.stringify(session));
      sessionStorage.removeItem(ADMIN_STORAGE_KEY);
      const cached = readAdminCache(session.email);
      if (cached) {
        setUsers(cached.allUsers);
        setAllUsers(cached.allUsers);
        setMonitoring(cached.monitoring);
        setApiConfig(cached.apiConfig);
        if (cached.apiConfig?.rate_limit_requests_per_minute) {
          setRateLimitDraft(cached.apiConfig.rate_limit_requests_per_minute);
        }
        setLastSyncedAt(cached.updatedAt);
        lastSyncAtRef.current = cached.updatedAt;
      }
      setAdminSession(session);
      setNeedsBootstrap(false);
      setLoginPassword('');
    } catch (err: any) {
      setLoginError(err?.message || 'Invalid administrator credentials');
    } finally {
      setIsLoggingIn(false);
    }
  };

  const handleAdminLogout = () => {
    clearAdminCache(adminSession?.email);
    localStorage.removeItem(ADMIN_STORAGE_KEY);
    sessionStorage.removeItem(ADMIN_STORAGE_KEY);
    setAdminSession(null);
    setUsers([]);
    setAllUsers([]);
    setMonitoring(null);
    setApiConfig(null);
    setLastSyncedAt(null);
  };

  const tagBadgeClass = (tag?: string | null) => {
    const t = (tag || '').trim().toLowerCase();
    if (t === 'imp' || t === 'important') return 'bg-rose-500/15 text-rose-300 border-rose-500/30';
    if (t === 'demo') return 'bg-sky-500/15 text-sky-300 border-sky-500/30';
    if (t === 'testing' || t === 'test') return 'bg-amber-500/15 text-amber-300 border-amber-500/30';
    return 'bg-purple-500/15 text-purple-300 border-purple-500/30';
  };

  const handleCreateUser = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!adminSession) return;
    setIsCreating(true);
    setDataError(null);
    try {
      const payload =
        newRole === 'room'
          ? {
              room_number: newName.trim(),
              full_name: newName.trim(),
              role: 'room',
              tag: newTag.trim() || undefined,
              temp_password: newTempPassword.trim() || undefined,
              is_active: true,
              must_change_password: requirePwChange,
            }
          : {
              full_name: newName.trim(),
              email: newEmail.trim(),
              role: newRole,
              tag: newTag.trim() || undefined,
              temp_password: newTempPassword.trim() || undefined,
              is_active: true,
              must_change_password: requirePwChange,
            };
      const res = await createAdminUser(adminSession.token, payload);
      setIssuedCredentials({
        fullName: res.user.room_number || res.user.full_name,
        email: res.user.role === 'room' ? (res.user.room_number || res.user.full_name) : res.user.email,
        role: res.user.role,
        tag: res.user.tag,
        tempPassword: res.temp_password,
      });
      setNewName('');
      setNewEmail('');
      setNewTag('');
      setNewTempPassword(generateReadableTempPassword());
      await loadConsoleData();
    } catch (err: any) {
      setDataError(err?.message || 'Failed to create user');
    } finally {
      setIsCreating(false);
    }
  };

  const handleCopyCredentials = (creds: { fullName: string; email: string; role: string; tempPassword: string }) => {
    const loginUrl = `${window.location.origin}/login`;
    const isRoom = creds.role === 'room';
    const text = [
      `EduOS ${isRoom ? 'Classroom Room' : 'Account'} Access (${creds.role.toUpperCase()})`,
      isRoom ? `Room Number: ${creds.fullName}` : `Name: ${creds.fullName}`,
      ...(!isRoom ? [`Email: ${creds.email}`] : []),
      `Password: ${creds.tempPassword}`,
      `Login URL: ${loginUrl}`,
    ].join('\n');
    navigator.clipboard.writeText(text);
    setCopiedCreds(true);
    setTimeout(() => setCopiedCreds(false), 2000);
  };

  const handleToggleAccess = async (user: AdminUserSummary) => {
    if (!adminSession) return;
    try {
      await updateAdminUser(adminSession.token, user.id, { is_active: !user.is_active });
      await loadConsoleData();
    } catch (err: any) {
      setDataError(err?.message || 'Failed to update access');
    }
  };

  const handleTagChange = async (user: AdminUserSummary, tagValue: string) => {
    if (!adminSession) return;
    try {
      await updateAdminUser(adminSession.token, user.id, { tag: tagValue.trim() });
      await loadConsoleData();
    } catch (err: any) {
      setDataError(err?.message || 'Failed to update tag');
    }
  };

  const handleResetPassword = async (user: AdminUserSummary) => {
    if (!adminSession) return;
    try {
      const res = await resetAdminUserPassword(adminSession.token, user.id);
      setIssuedCredentials({
        fullName: user.full_name,
        email: res.email,
        role: user.role,
        tempPassword: res.temp_password,
      });
      await loadConsoleData();
    } catch (err: any) {
      setDataError(err?.message || 'Failed to reset password');
    }
  };

  const handleDeleteUser = async (user: AdminUserSummary) => {
    if (!adminSession) return;
    if (!window.confirm(`Delete account for ${user.full_name} (${user.email})? This cannot be undone.`)) return;
    try {
      await deleteAdminUser(adminSession.token, user.id);
      await loadConsoleData();
    } catch (err: any) {
      setDataError(err?.message || 'Failed to delete user');
    }
  };

  const normalizeBulkRole = (raw?: string | null): BulkImportRole => {
    const val = (raw || '').trim().toLowerCase();
    if (val === 'teacher' || val === 'faculty' || val === 'educator') return 'teacher';
    if (val === 'hod' || val === 'head') return 'hod';
    return 'student';
  };

  const deriveNameFromEmail = (email: string): string => {
    const local = email.split('@')[0] || 'Student';
    return local
      .split(/[._-]+/)
      .filter(Boolean)
      .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
      .join(' ') || 'Student';
  };

  const parseBulkTextToRows = (
    rawText: string
  ): { rows: BulkParsedStudentRow[]; warnings: string[] } => {
    const trimmed = rawText.trim();
    const warnings: string[] = [];
    if (!trimmed) return { rows: [], warnings };

    // Try JSON array or { students: [...] }
    if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
      try {
        const parsedJson = JSON.parse(trimmed);
        const list = Array.isArray(parsedJson)
          ? parsedJson
          : Array.isArray(parsedJson?.students)
            ? parsedJson.students
            : null;
        if (list) {
          const rows: BulkParsedStudentRow[] = [];
          const seen = new Set<string>();
          list.forEach((item: any, idx: number) => {
            if (typeof item === 'string' && item.includes('@')) {
              const email = item.trim().toLowerCase();
              if (!seen.has(email)) {
                seen.add(email);
                rows.push({ full_name: deriveNameFromEmail(email), email, role: 'student' });
              }
              return;
            }
            if (item && typeof item === 'object') {
              const rawEmail = String(item.email || item.Email || item.mail || '').trim().toLowerCase();
              if (!rawEmail.includes('@')) {
                warnings.push(`JSON item ${idx + 1}: missing valid email`);
                return;
              }
              if (seen.has(rawEmail)) {
                warnings.push(`Duplicate skipped: ${rawEmail}`);
                return;
              }
              seen.add(rawEmail);
              const fullName =
                String(item.full_name || item.name || item.fullName || '').trim() ||
                deriveNameFromEmail(rawEmail);
              const pw = String(item.temp_password || item.password || '').trim();
              rows.push({
                full_name: fullName,
                email: rawEmail,
                role: normalizeBulkRole(item.role),
                ...(pw ? { temp_password: pw } : {}),
              });
            }
          });
          return { rows: rows.slice(0, 500), warnings };
        }
      } catch {
        // Fall through to line-by-line parsing
      }
    }

    const lines = trimmed
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);

    const rows: BulkParsedStudentRow[] = [];
    const seen = new Set<string>();

    lines.forEach((line, idx) => {
      // Split by tab (Excel/Sheets paste) first, otherwise comma/semicolon
      const parts = (line.includes('\t') ? line.split('\t') : line.split(/[,\t;]+/))
        .map((p) => p.trim().replace(/^["']|["']$/g, ''))
        .filter((p) => p.length > 0);

      if (parts.length === 0) return;

      // Skip obvious header line
      const joinedLower = parts.join(' ').toLowerCase();
      if (
        idx === 0 &&
        joinedLower.includes('email') &&
        !parts.some((p) => p.includes('@'))
      ) {
        return;
      }

      const emailIdx = parts.findIndex((p) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(p));
      if (emailIdx === -1) {
        warnings.push(`Line ${idx + 1}: no valid email found ("${line.slice(0, 40)}")`);
        return;
      }

      const email = parts[emailIdx].toLowerCase();
      if (seen.has(email)) {
        warnings.push(`Line ${idx + 1}: duplicate skipped (${email})`);
        return;
      }
      seen.add(email);

      const remaining = parts.filter((_, i) => i !== emailIdx);
      let fullName = '';
      let role: BulkImportRole = 'student';
      let tempPassword: string | undefined;

      for (const token of remaining) {
        const lower = token.toLowerCase();
        if (!fullName && !['student', 'teacher', 'hod', 'faculty', 'educator'].includes(lower)) {
          fullName = token;
        } else if (['student', 'teacher', 'hod', 'faculty', 'educator'].includes(lower)) {
          role = normalizeBulkRole(lower);
        } else if (!tempPassword) {
          tempPassword = token;
        }
      }

      rows.push({
        full_name: fullName || deriveNameFromEmail(email),
        email,
        role,
        ...(tempPassword ? { temp_password: tempPassword } : {}),
      });
    });

    if (rows.length > 500) {
      warnings.push(`Truncated to maximum 500 students per batch (from ${rows.length}).`);
    }
    return { rows: rows.slice(0, 500), warnings };
  };

  const handleBulkFileUpload = async (file: File) => {
    if (!adminSession) return;
    setIsParsingFile(true);
    setDataError(null);
    setBulkWarnings([]);
    try {
      const parsed = await parseBulkStudentFile(adminSession.token, file);
      setBulkFileName(`${file.name} (${parsed.detected_format.toUpperCase()})`);
      setBulkRows(parsed.rows);
      setBulkWarnings(parsed.warnings || []);
      if (parsed.rows.length === 0) {
        setDataError('No valid student rows were found in the uploaded file.');
      }
    } catch (err: any) {
      setDataError(err?.message || 'Failed to parse student file');
    } finally {
      setIsParsingFile(false);
    }
  };

  const handleDownloadTemplate = async (format: 'xlsx' | 'csv') => {
    if (!adminSession) return;
    setDataError(null);
    try {
      const blob = await downloadBulkStudentTemplate(adminSession.token, format);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `eduos_students_template.${format}`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err: any) {
      setDataError(err?.message || `Failed to download .${format} template`);
    }
  };

  const handleParseTextIntoRows = () => {
    setDataError(null);
    const { rows, warnings } = parseBulkTextToRows(bulkInput);
    setBulkWarnings(warnings);
    setBulkFileName(null);
    if (rows.length === 0) {
      setDataError('Enter at least one valid line, CSV, TSV (Excel paste), or JSON array.');
      return;
    }
    setBulkRows(rows);
  };

  const handleAddTableRows = (count: number) => {
    setBulkRows((prev) => {
      const spaceLeft = Math.max(0, 500 - prev.length);
      const toAdd = Math.min(count, spaceLeft);
      const additions: BulkParsedStudentRow[] = Array.from({ length: toAdd }, () => ({
        full_name: '',
        email: '',
        role: quickBulkRole,
        tag: '',
        temp_password: '',
      }));
      return [...prev, ...additions];
    });
  };

  const handleUpdateBulkRow = (
    idx: number,
    patch: Partial<BulkParsedStudentRow>
  ) => {
    setBulkRows((prev) => prev.map((row, i) => (i === idx ? { ...row, ...patch } : row)));
  };

  const handleRemoveBulkRow = (idx: number) => {
    setBulkRows((prev) => prev.filter((_, i) => i !== idx));
  };

  const handleBulkSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!adminSession) return;

    let rowsToSubmit = bulkRows;
    if (bulkMode === 'paste' && rowsToSubmit.length === 0) {
      const { rows, warnings } = parseBulkTextToRows(bulkInput);
      setBulkWarnings(warnings);
      rowsToSubmit = rows;
      if (rows.length > 0) setBulkRows(rows);
    }

    const cleanedRows = rowsToSubmit
      .map((r) => ({
        full_name: r.full_name.trim() || deriveNameFromEmail(r.email.trim()),
        email: r.email.trim().toLowerCase(),
        role: (r.role === 'teacher' ? 'teacher' : quickBulkRole) as BulkImportRole,
        tag: r.tag?.trim() || undefined,
        temp_password: r.temp_password?.trim() || undefined,
      }))
      .filter((r) => r.email.includes('@'));

    if (cleanedRows.length === 0) {
      setDataError('Stage or enter at least one valid user row before provisioning.');
      return;
    }

    const shortRowPw = cleanedRows.find(
      (r) => r.temp_password && r.temp_password.length < 6
    );
    if (shortRowPw) {
      setDataError(
        `Row password for ${shortRowPw.email} must be at least 6 characters (or leave blank to auto-generate).`
      );
      return;
    }

    let cohortPassword: string | undefined;
    if (passwordPolicy === 'shared') {
      if (sharedTempPassword.trim().length < 6) {
        setDataError('Shared cohort temporary password must be at least 6 characters.');
        return;
      }
      cohortPassword = sharedTempPassword.trim();
    }

    setIsBulkSubmitting(true);
    setDataError(null);
    try {
      const res = await bulkGrantStudents(
        adminSession.token,
        cleanedRows,
        cohortPassword,
        bulkDefaultTag.trim() || undefined,
        bulkRequirePwChange
      );
      setBulkResult(res);
      await loadConsoleData();
    } catch (err: any) {
      setDataError(err?.message || 'Bulk provisioning failed');
    } finally {
      setIsBulkSubmitting(false);
    }
  };

  const handleCopyBulkCredentials = () => {
    if (!bulkResult || bulkResult.results.length === 0) return;
    const loginUrl = `${window.location.origin}/login`;
    const text = bulkResult.results
      .map(
        (r) =>
          `${r.full_name} <${r.email}> [${(r.role || 'student').toUpperCase()}] | Status: ${r.status}${
            r.temp_password ? ` | Temp Password: ${r.temp_password}` : ''
          } | Login: ${loginUrl}`
      )
      .join('\n');
    navigator.clipboard.writeText(text);
    setCopiedBulkCreds(true);
    setTimeout(() => setCopiedBulkCreds(false), 2000);
  };

  const handleDownloadBulkCsv = () => {
    if (!bulkResult) return;
    const rows = [
      ['Full Name', 'Email', 'Role', 'Status', 'Temporary Password', 'Login URL'],
      ...bulkResult.results.map((r) => [
        r.full_name,
        r.email,
        r.role || 'student',
        r.status,
        r.temp_password || '',
        `${window.location.origin}/login`,
      ]),
    ];
    const csv = rows.map((r) => r.map((v) => `"${String(v).replace(/"/g, '""')}"`).join(',')).join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `eduos_student_access_${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleDownloadBulkJson = () => {
    if (!bulkResult) return;
    const payload = bulkResult.results.map((r) => ({
      full_name: r.full_name,
      email: r.email,
      role: r.role || 'student',
      status: r.status,
      temp_password: r.temp_password || null,
      login_url: `${window.location.origin}/login`,
    }));
    const blob = new Blob([JSON.stringify(payload, null, 2)], {
      type: 'application/json;charset=utf-8;',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `eduos_student_access_${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleCloseClassroom = async (roomId: string) => {
    if (!adminSession) return;
    try {
      await closeAdminClassroom(adminSession.token, roomId);
      await loadConsoleData();
    } catch (err: any) {
      setDataError(err?.message || 'Failed to close classroom');
    }
  };

  const handleTestProvider = async (providerId: string, envKey?: string) => {
    if (!adminSession) return;
    setTestingProvider(providerId);
    try {
      const overrideKey = envKey ? apiDraft[envKey]?.trim() : undefined;
      const overrideBaseUrl = providerId === 'nvidia_nim' ? apiDraft.NVIDIA_NIM_BASE_URL?.trim() : undefined;
      const res = await testAdminApiProvider(adminSession.token, providerId, overrideKey, overrideBaseUrl);
      setApiTestResults((prev) => ({ ...prev, [providerId]: res }));
    } catch (err: any) {
      setApiTestResults((prev) => ({
        ...prev,
        [providerId]: {
          provider: providerId,
          status: 'error',
          latency_ms: 0,
          detail: err?.message || 'Test failed',
        },
      }));
    } finally {
      setTestingProvider(null);
    }
  };

  const handleSaveApiConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!adminSession) return;
    setIsSavingApis(true);
    setApiSavedBanner(null);
    setDataError(null);
    try {
      const payload: Record<string, any> = {
        RATE_LIMIT_REQUESTS_PER_MINUTE: rateLimitDraft,
      };
      for (const [k, v] of Object.entries(apiDraft)) {
        if (v && v.trim()) {
          payload[k] = v.trim();
        }
      }
      if (customKeyName.trim() && customKeyValue.trim()) {
        payload.custom_keys = { [customKeyName.trim().toUpperCase().replace(/\s+/g, '_')]: customKeyValue.trim() };
      }
      const updated = await updateAdminApiConfig(adminSession.token, payload);
      setApiConfig(updated);
      setApiDraft({});
      setCustomKeyName('');
      setCustomKeyValue('');
      setRevealedDbKeys({});
      isRateLimitDirtyRef.current = false;
      setRateLimitDraft(updated.rate_limit_requests_per_minute);
      setApiSavedBanner('Encrypted API, JWT & App settings updated in Supabase `api-env` table and applied live.');
      await Promise.all([loadConsoleData(), refreshLiveApiStatus()]);
    } catch (err: any) {
      setDataError(err?.message || 'Failed to save API configuration');
    } finally {
      setIsSavingApis(false);
    }
  };

  const handleClearApiKey = async (envKey: string) => {
    if (!adminSession) return;
    if (!window.confirm(`Clear ${envKey} from live configuration?`)) return;
    setIsSavingApis(true);
    try {
      const updated = await updateAdminApiConfig(adminSession.token, { clear_keys: [envKey] });
      setApiConfig(updated);
      setApiDraft((prev) => {
        const next = { ...prev };
        delete next[envKey];
        return next;
      });
      setApiSavedBanner(`${envKey} cleared from live configuration.`);
      await Promise.all([loadConsoleData(), refreshLiveApiStatus()]);
    } catch (err: any) {
      setDataError(err?.message || 'Failed to clear API key');
    } finally {
      setIsSavingApis(false);
    }
  };

  const handleRevealDbKeyToggle = async (keyName: string) => {
    if (!adminSession) return;
    if (revealedDbKeys[keyName] !== undefined) {
      setRevealedDbKeys((prev) => {
        const next = { ...prev };
        delete next[keyName];
        return next;
      });
      return;
    }
    setRevealingDbKey(keyName);
    setDataError(null);
    try {
      const res = await revealAdminApiKey(adminSession.token, keyName);
      setRevealedDbKeys((prev) => ({ ...prev, [keyName]: res.plaintext_value }));
    } catch (err: any) {
      setDataError(err?.message || `Failed to view ${keyName}`);
    } finally {
      setRevealingDbKey(null);
    }
  };

  const handleApplyEncryptionPolicy = async (payload: {
    algorithm: string;
    kdf_iterations: number;
    auto_rotate_interval_hours: number;
    custom_seed?: string;
    reencrypt_now: boolean;
  }) => {
    if (!adminSession) return;
    setIsUpdatingEncryption(true);
    setDataError(null);
    try {
      const res = await updateAdminEncryptionPolicy(adminSession.token, payload);
      setApiConfig((prev) =>
        prev
          ? { ...prev, encryption_policy: res.policy, vault_keys: res.vault_keys }
          : prev
      );
      setRevealedDbKeys({});
      setApiSavedBanner(
        `Encryption updated to ${res.policy.algorithm} (${res.policy.kdf_iterations.toLocaleString()} KDF rounds, v${res.policy.current_key_version}) and re-encrypted ${res.rotated_keys_count} keys.`
      );
      await loadConsoleData();
    } catch (err: any) {
      setDataError(err?.message || 'Failed to update encryption policy');
    } finally {
      setIsUpdatingEncryption(false);
    }
  };

  const handleRotateKeysNow = async (customSeed?: string) => {
    if (!adminSession) return;
    setIsRotatingKeys(true);
    setDataError(null);
    try {
      const res = await rotateAdminApiKeys(adminSession.token, customSeed);
      setApiConfig((prev) =>
        prev
          ? { ...prev, encryption_policy: res.policy, vault_keys: res.vault_keys }
          : prev
      );
      setRevealedDbKeys({});
      setApiSavedBanner(
        `Rotated encryption to v${res.policy.current_key_version} and re-encrypted ${res.rotated_keys_count} keys in api-env.`
      );
      await loadConsoleData();
    } catch (err: any) {
      setDataError(err?.message || 'Failed to rotate API keys');
    } finally {
      setIsRotatingKeys(false);
    }
  };

  // ============================================================================
  // 1. STANDALONE ADMIN LOGIN GATE
  // ============================================================================
  if (!adminSession) {
    return (
      <div className="min-h-dvh w-full overflow-y-auto flex items-center justify-center p-4 bg-[var(--bg-app)] text-[var(--text-primary)]">
        <div className="w-full max-w-md glass-panel p-6 sm:p-8 space-y-6 shadow-2xl border border-[var(--border-subtle)]">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2.5">
              <div className="w-10 h-10 rounded-xl bg-[var(--accent-primary)] text-[var(--text-inverse)] flex items-center justify-center shadow-lg">
                <ShieldCheck size={22} />
              </div>
              <div>
                <h1 className="text-base font-extrabold text-[var(--text-primary)]">EduOS Admin Console</h1>
                <p className="text-[11px] text-[var(--text-secondary)]">Isolated Administration & Monitoring</p>
              </div>
            </div>
            <button
              onClick={toggleTheme}
              className="p-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--glass-bg)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
              title="Toggle theme"
            >
              {theme === 'light' ? <Moon size={15} /> : <Sun size={15} />}
            </button>
          </div>

          {loginError && (
            <div className="p-3 rounded-xl bg-rose-500/15 border border-rose-500/30 text-rose-400 text-xs font-medium flex items-center gap-2">
              <AlertTriangle size={15} className="shrink-0" />
              <span>{loginError}</span>
            </div>
          )}

          <form onSubmit={handleAdminLogin} className="space-y-4">
            {needsBootstrap && (
              <div className="space-y-1.5">
                <label className="text-xs font-bold text-[var(--text-secondary)] uppercase tracking-wider">
                  Full Name (Initial Super Admin Setup)
                </label>
                <input
                  type="text"
                  required
                  value={loginFullName}
                  onChange={(e) => setLoginFullName(e.target.value)}
                  placeholder="Your Full Name"
                  className="w-full px-3.5 py-2.5 bg-[var(--input-bg)] border border-[var(--border-subtle)] rounded-xl text-xs font-semibold text-[var(--text-primary)] focus:outline-none focus:border-[var(--accent-primary)]"
                />
              </div>
            )}
            <div className="space-y-1.5">
              <label className="text-xs font-bold text-[var(--text-secondary)] uppercase tracking-wider">
                Access Level
              </label>
              <select
                value={loginRole}
                onChange={(e) => setLoginRole(e.target.value as 'super_admin' | 'college_admin')}
                className="w-full px-3.5 py-2.5 bg-[var(--input-bg)] border border-[var(--border-subtle)] rounded-xl text-xs font-semibold text-[var(--text-primary)] focus:outline-none focus:border-[var(--accent-primary)]"
              >
                <option value="super_admin">Super Admin</option>
                <option value="college_admin">Admin</option>
              </select>
            </div>

            <div className="space-y-1.5">
              <label className="text-xs font-bold text-[var(--text-secondary)] uppercase tracking-wider">
                Administrator Email
              </label>
              <input
                type="email"
                required
                value={loginEmail}
                onChange={(e) => setLoginEmail(e.target.value)}
                placeholder="admin@yourcollege.edu"
                className="w-full px-3.5 py-2.5 bg-[var(--input-bg)] border border-[var(--border-subtle)] rounded-xl text-xs font-semibold text-[var(--text-primary)] focus:outline-none focus:border-[var(--accent-primary)]"
              />
            </div>

            <div className="space-y-1.5">
              <label className="text-xs font-bold text-[var(--text-secondary)] uppercase tracking-wider">
                Password
              </label>
              <input
                type="password"
                required
                value={loginPassword}
                onChange={(e) => setLoginPassword(e.target.value)}
                placeholder="Enter admin password"
                className="w-full px-3.5 py-2.5 bg-[var(--input-bg)] border border-[var(--border-subtle)] rounded-xl text-xs font-semibold text-[var(--text-primary)] focus:outline-none focus:border-[var(--accent-primary)]"
              />
            </div>

            <button
              type="submit"
              disabled={isLoggingIn}
              className="w-full py-3 rounded-xl bg-[var(--accent-primary)] text-[var(--text-inverse)] font-bold text-xs shadow-lg hover:opacity-95 transition-all cursor-pointer disabled:opacity-50"
            >
              {isLoggingIn
                ? 'Verifying Administrator...'
                : needsBootstrap
                ? 'Create Super Admin & Enter Console'
                : 'Sign In to Admin Console'}
            </button>
          </form>

          <p className="text-[10px] text-[var(--text-secondary)] text-center leading-relaxed">
            Restricted to authorized <code className="font-mono text-[var(--text-primary)]">super_admin</code> and <code className="font-mono text-[var(--text-primary)]">college_admin</code> accounts.
          </p>
        </div>
      </div>
    );
  }

  const summary = monitoring?.summary || {};

  // ============================================================================
  // 2. ADMIN DASHBOARD
  // ============================================================================
  return (
    <div
      onWheel={handleAdminWheel}
      className="flex flex-col h-dvh max-h-dvh w-full overflow-hidden bg-[var(--bg-app)] text-[var(--text-primary)]"
    >
      {/* Admin Top Header */}
      <header className="border-b border-[var(--border-subtle)] bg-[var(--glass-bg)] backdrop-blur-md px-3 sm:px-4 md:px-6 py-2.5 sm:py-3 flex flex-wrap items-center justify-between gap-2.5 sm:gap-3 shrink-0">
        <div className="flex items-center gap-2.5 sm:gap-3 min-w-0">
          <div className="w-8 h-8 sm:w-9 sm:h-9 rounded-xl bg-[var(--accent-primary)] text-[var(--text-inverse)] flex items-center justify-center shadow shrink-0">
            <ShieldCheck size={18} />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <h1 className="text-xs sm:text-sm md:text-base font-extrabold text-[var(--text-primary)] truncate">
                EduOS Admin & Monitoring
              </h1>
              <span className="px-2 py-0.5 rounded-full text-[9px] font-mono font-bold uppercase bg-[var(--accent-primary-soft)] text-[var(--accent-primary)] border border-[var(--border-subtle)] shrink-0">
                {adminSession.institutionId}
              </span>
            </div>
            <p className="text-[10px] text-[var(--text-secondary)] truncate">
              Signed in as {adminSession.fullName} ({adminSession.email})
            </p>
          </div>
        </div>

        {/* Navigation Tabs */}
        <div className="flex items-center gap-1 sm:gap-1.5 bg-[var(--input-bg)] p-1 rounded-xl border border-[var(--border-subtle)] overflow-x-auto overflow-y-hidden max-w-full scrollbar-thin">
          <button
            onClick={() => setActiveTab('monitoring')}
            className={`flex items-center gap-1.5 px-2.5 sm:px-3 py-1.5 rounded-lg text-xs font-bold whitespace-nowrap transition-all cursor-pointer shrink-0 ${
              activeTab === 'monitoring'
                ? 'bg-[var(--accent-primary)] text-[var(--text-inverse)] shadow'
                : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
            }`}
          >
            <Activity size={14} />
            <span>System Monitoring</span>
          </button>
          <button
            onClick={() => setActiveTab('users')}
            className={`flex items-center gap-1.5 px-2.5 sm:px-3 py-1.5 rounded-lg text-xs font-bold whitespace-nowrap transition-all cursor-pointer shrink-0 ${
              activeTab === 'users'
                ? 'bg-[var(--accent-primary)] text-[var(--text-inverse)] shadow'
                : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
            }`}
          >
            <Users size={14} />
            <span>Users & Access ({allUsers.length || users.length})</span>
          </button>
          <button
            onClick={() => setActiveTab('bulk')}
            className={`flex items-center gap-1.5 px-2.5 sm:px-3 py-1.5 rounded-lg text-xs font-bold whitespace-nowrap transition-all cursor-pointer shrink-0 ${
              activeTab === 'bulk'
                ? 'bg-[var(--accent-primary)] text-[var(--text-inverse)] shadow'
                : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
            }`}
          >
            <Upload size={14} />
            <span>Bulk Access</span>
          </button>
          <button
            onClick={() => setActiveTab('apis')}
            className={`flex items-center gap-1.5 px-2.5 sm:px-3 py-1.5 rounded-lg text-xs font-bold whitespace-nowrap transition-all cursor-pointer shrink-0 ${
              activeTab === 'apis'
                ? 'bg-[var(--accent-primary)] text-[var(--text-inverse)] shadow'
                : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
            }`}
          >
            <Settings2 size={14} />
            <span>API & Keys</span>
          </button>
        </div>

        {/* Right Controls */}
        <div className="flex items-center gap-2">
          <button
            onClick={() => setAutoRefresh(!autoRefresh)}
            className={`px-2.5 py-1.5 rounded-xl text-[11px] font-bold border transition-all cursor-pointer flex items-center gap-1.5 ${
              autoRefresh
                ? 'bg-emerald-500/15 text-emerald-400 border-emerald-500/30'
                : 'bg-[var(--glass-bg)] text-[var(--text-secondary)] border-[var(--border-subtle)]'
            }`}
            title={
              lastSyncedAt
                ? `Toggle 5s live monitoring sync (last synced ${new Date(lastSyncedAt).toLocaleTimeString()})`
                : 'Toggle 5s live monitoring sync'
            }
          >
            <span className={`w-2 h-2 rounded-full ${autoRefresh ? 'bg-emerald-400 animate-pulse' : 'bg-slate-500'}`} />
            <span>{autoRefresh ? 'Live 5s' : 'Paused'}</span>
          </button>

          <button
            onClick={() => {
              loadConsoleData();
              if (activeTab === 'apis') {
                refreshLiveApiStatus();
              }
            }}
            disabled={isLoadingData}
            className="p-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--glass-bg)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
            title="Refresh now"
          >
            <RefreshCw size={15} className={isLoadingData ? 'animate-spin' : ''} />
          </button>

          <button
            onClick={toggleTheme}
            className="p-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--glass-bg)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
            title="Toggle theme"
          >
            {theme === 'light' ? <Moon size={15} /> : <Sun size={15} />}
          </button>

          <button
            onClick={handleAdminLogout}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-rose-500/15 text-rose-400 border border-rose-500/30 hover:bg-rose-500/25 text-xs font-bold cursor-pointer"
          >
            <LogOut size={14} />
            <span>Sign Out</span>
          </button>
        </div>
      </header>

      {/* Main Scrollable Content */}
      <main ref={adminMainRef} className="flex-1 min-h-0 overflow-y-auto p-4 md:p-6 space-y-6">
        {dataError && (
          <div className="p-3.5 rounded-xl bg-rose-500/15 border border-rose-500/30 text-rose-400 text-xs font-medium flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <AlertTriangle size={16} />
              <span>{dataError}</span>
            </div>
            <button onClick={() => setDataError(null)} className="cursor-pointer hover:opacity-75">
              <XCircle size={15} />
            </button>
          </div>
        )}

        {/* Newly Issued / Reset Credentials Banner */}
        {issuedCredentials && (
          <div className="glass-panel p-4 border-2 border-emerald-500/50 bg-emerald-500/10 flex flex-wrap items-center justify-between gap-4 animate-fade-in">
            <div className="space-y-1">
              <div className="flex items-center gap-2 text-emerald-400 text-xs font-extrabold uppercase tracking-wider">
                <CheckCircle2 size={16} />
                <span>Temporary Access Credentials Ready</span>
              </div>
              <p className="text-xs text-[var(--text-primary)]">
                <strong>{issuedCredentials.fullName}</strong> ({issuedCredentials.role}) —{' '}
                {issuedCredentials.role === 'room' ? 'Room Number:' : 'Email:'}{' '}
                <code className="font-mono px-1.5 py-0.5 rounded bg-[var(--card-bg)]">{issuedCredentials.email}</code> | Password:{' '}
                <code className="font-mono px-1.5 py-0.5 rounded bg-[var(--card-bg)] text-amber-300 font-bold">
                  {issuedCredentials.tempPassword}
                </code>
              </p>
            </div>
            <div className="flex items-center gap-2">
              <button
                onClick={() => handleCopyCredentials(issuedCredentials)}
                className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-emerald-500 text-slate-950 font-bold text-xs cursor-pointer shadow"
              >
                {copiedCreds ? <Check size={14} /> : <Copy size={14} />}
                <span>{copiedCreds ? 'Copied!' : 'Copy Credentials'}</span>
              </button>
              <button
                onClick={() => setIssuedCredentials(null)}
                className="px-2.5 py-1.5 rounded-xl border border-[var(--border-subtle)] text-xs text-[var(--text-secondary)] cursor-pointer"
              >
                Dismiss
              </button>
            </div>
          </div>
        )}

        {/* ==================================================================== */}
        {/* TAB 1: SYSTEM MONITORING & TELEMETRY                                 */}
        {/* ==================================================================== */}
        {activeTab === 'monitoring' && (
          <div className="space-y-6">
            {/* Top KPI Grid */}
            <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-3">
              {[
                { label: 'Total Users & Rooms', value: summary.total_users ?? 0, sub: `${summary.active_users ?? 0} active • ${summary.rooms_count ?? 0} rooms`, icon: Users },
                { label: 'Rooms / Teachers / Students', value: `${summary.rooms_count ?? 0} / ${summary.teachers_count ?? 0} / ${summary.students_count ?? 0}`, sub: `${summary.admins_count ?? 0} admin accounts`, icon: ShieldCheck },
                {
                  label: 'AI Tokens Used',
                  value: (summary.total_tokens_used ?? 0).toLocaleString(),
                  sub: `${summary.total_ai_calls ?? summary.total_ai_messages ?? 0} AI calls${summary.avg_latency_ms ? ` • ${summary.avg_latency_ms} ms` : ''}`,
                  icon: Zap,
                },
                {
                  label: 'Canvas Time Spent',
                  value: (() => {
                    const sec = Number(summary.canvas_time_seconds ?? 0);
                    if (sec >= 3600) return `${Math.floor(sec / 3600)}h ${Math.floor((sec % 3600) / 60)}m`;
                    if (sec >= 60) return `${Math.floor(sec / 60)}m ${sec % 60}s`;
                    return `${sec}s`;
                  })(),
                  sub: `${summary.canvas_sessions_count ?? 0} boards • ${summary.canvas_ai_calls ?? 0} canvas AI`,
                  icon: Sparkles,
                },
                { label: 'Live Classrooms', value: summary.active_classrooms ?? 0, sub: `${summary.connected_live_students ?? 0} live students`, icon: Radio },
                { label: 'System Events', value: summary.total_system_events ?? summary.total_ai_messages ?? 0, sub: `${summary.knowledge_chunks_count ?? 0} knowledge chunks`, icon: Cpu },
              ].map((kpi) => (
                <div key={kpi.label} className="glass-panel p-4 space-y-1.5 border border-[var(--border-subtle)]">
                  <div className="flex items-center justify-between text-[var(--text-secondary)]">
                    <span className="text-[10px] font-bold uppercase tracking-wider">{kpi.label}</span>
                    <kpi.icon size={15} className="text-[var(--accent-primary)]" />
                  </div>
                  <div className="text-2xl font-extrabold font-mono text-[var(--text-primary)]">{kpi.value}</div>
                  <div className="text-[10px] text-[var(--text-secondary)]">{kpi.sub}</div>
                </div>
              ))}
            </div>

            {/* Platform Users Breakdown & Role Filter inside System Monitoring */}
            <div className="glass-panel p-5 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border-subtle)] pb-3">
                <div>
                  <h3 className="text-sm font-extrabold flex items-center gap-2">
                    <Users size={16} className="text-[var(--accent-primary)]" />
                    <span>All Platform Users & Rooms (Rooms, Teachers, Students, Admins)</span>
                  </h3>
                  <p className="text-[11px] text-[var(--text-secondary)] mt-0.5">
                    Filter across classrooms and user roles in real time or search by room number, name, or email.
                  </p>
                </div>

                <div className="relative">
                  <Search size={14} className="absolute left-2.5 top-2.5 text-[var(--text-secondary)]" />
                  <input
                    type="text"
                    value={monitorSearchQuery}
                    onChange={(e) => setMonitorSearchQuery(e.target.value)}
                    placeholder="Filter by name, email, or tag..."
                    className="pl-8 pr-3 py-1.5 bg-[var(--input-bg)] border border-[var(--border-subtle)] rounded-xl text-xs focus:outline-none focus:border-[var(--accent-primary)]"
                  />
                </div>
              </div>

              {/* Role Filter Pills */}
              <div className="flex flex-wrap gap-2">
                {([
                  { id: 'all', label: 'All', count: allUsers.length },
                  { id: 'room', label: 'Rooms', count: allUsers.filter((u) => u.role === 'room').length },
                  { id: 'teacher', label: 'Teachers', count: allUsers.filter((u) => u.role === 'teacher').length },
                  { id: 'student', label: 'Students', count: allUsers.filter((u) => u.role === 'student').length },
                  { id: 'college_admin', label: 'Admins', count: allUsers.filter((u) => u.role === 'college_admin').length },
                  { id: 'super_admin', label: 'Super Admin', count: allUsers.filter((u) => u.role === 'super_admin').length },
                ] as const).map((pill) => (
                  <button
                    key={pill.id}
                    type="button"
                    onClick={() => setMonitorRoleFilter(pill.id)}
                    className={`flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-bold border transition-all cursor-pointer ${
                      monitorRoleFilter === pill.id
                        ? 'bg-[var(--accent-primary)] text-[var(--text-inverse)] border-[var(--accent-primary)] shadow'
                        : 'bg-[var(--card-bg)] text-[var(--text-secondary)] border-[var(--border-subtle)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    <span>{pill.label}</span>
                    <span
                      className={`px-1.5 py-0.2 rounded-md text-[10px] font-mono ${
                        monitorRoleFilter === pill.id
                          ? 'bg-black/20 text-white'
                          : 'bg-[var(--input-bg)] text-[var(--text-primary)]'
                      }`}
                    >
                      {pill.count}
                    </span>
                  </button>
                ))}
              </div>

              <div className="overflow-x-auto max-h-72 overflow-y-auto">
                <table className="w-full text-left text-xs">
                  <thead className="sticky top-0 bg-[var(--bg-secondary)] text-[10px] uppercase text-[var(--text-secondary)] border-b border-[var(--border-subtle)]">
                    <tr>
                      <th className="py-2 pr-3">Name & Email</th>
                      <th className="py-2 pr-3">Role</th>
                      <th className="py-2 pr-3">Status</th>
                      <th className="py-2 pr-3">Last Login</th>
                      <th className="py-2 text-right">Quick Access</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border-subtle)]/50">
                    {allUsers
                      .filter((u) => {
                        if (monitorRoleFilter !== 'all' && u.role !== monitorRoleFilter) return false;
                        if (monitorSearchQuery.trim()) {
                          const q = monitorSearchQuery.trim().toLowerCase();
                          return (
                            u.full_name.toLowerCase().includes(q) ||
                            u.email.toLowerCase().includes(q) ||
                            (u.tag || '').toLowerCase().includes(q)
                          );
                        }
                        return true;
                      })
                      .map((u) => {
                        const roleLabel =
                          u.role === 'super_admin'
                            ? 'Super Admin'
                            : u.role === 'college_admin'
                              ? 'Admin'
                              : u.role === 'room'
                                ? 'Room'
                                : u.role === 'teacher'
                                  ? 'Teacher'
                                  : u.role === 'student'
                                    ? 'Student'
                                    : u.role;
                        const roleTone =
                          u.role === 'super_admin'
                            ? 'bg-purple-500/15 text-purple-300 border-purple-500/30'
                            : u.role === 'college_admin'
                              ? 'bg-sky-500/15 text-sky-300 border-sky-500/30'
                              : u.role === 'room'
                                ? 'bg-cyan-500/15 text-cyan-300 border-cyan-500/30'
                                : u.role === 'teacher'
                                  ? 'bg-amber-500/15 text-amber-300 border-amber-500/30'
                                  : 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30';
                        return (
                          <tr key={u.id} className="hover:bg-[var(--card-hover-bg)]/40">
                            <td className="py-2 pr-3">
                              <div className="flex items-center gap-2">
                                <span className="font-bold text-[var(--text-primary)]">{u.room_number || u.full_name}</span>
                                {u.tag && (
                                  <span className={`px-1.5 py-0.2 rounded border text-[9px] font-mono font-bold uppercase ${tagBadgeClass(u.tag)}`}>
                                    {u.tag}
                                  </span>
                                )}
                              </div>
                              <div className="text-[11px] font-mono text-[var(--text-secondary)]">
                                {u.role === 'room' ? `Room Login: ${u.room_number || u.full_name}` : u.email}
                              </div>
                            </td>
                            <td className="py-2 pr-3">
                              <span className={`inline-block px-2 py-0.5 rounded-lg border text-[10px] font-mono font-bold ${roleTone}`}>
                                {roleLabel}
                              </span>
                            </td>
                            <td className="py-2 pr-3">
                              <span
                                className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold border ${
                                  u.is_active
                                    ? 'bg-emerald-500/15 text-emerald-400 border-emerald-500/30'
                                    : 'bg-rose-500/15 text-rose-400 border-rose-500/30'
                                }`}
                              >
                                {u.is_active ? 'Active' : 'Revoked'}
                              </span>
                            </td>
                            <td className="py-2 pr-3 text-[11px] font-mono text-[var(--text-secondary)]">
                              {u.last_login_at ? new Date(u.last_login_at).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' }) : 'Never'}
                            </td>
                            <td className="py-2 text-right">
                              <button
                                type="button"
                                onClick={() => {
                                  setRoleFilter(u.role);
                                  setActiveTab('users');
                                }}
                                className="px-2.5 py-1 rounded-lg bg-[var(--card-bg)] hover:bg-[var(--card-hover-bg)] border border-[var(--border-subtle)] text-[10px] font-bold text-[var(--text-primary)] cursor-pointer"
                              >
                                Manage
                              </button>
                            </td>
                          </tr>
                        );
                      })}
                    {allUsers.filter((u) => {
                      if (monitorRoleFilter !== 'all' && u.role !== monitorRoleFilter) return false;
                      if (monitorSearchQuery.trim()) {
                        const q = monitorSearchQuery.trim().toLowerCase();
                        return u.full_name.toLowerCase().includes(q) || u.email.toLowerCase().includes(q);
                      }
                      return true;
                    }).length === 0 && (
                      <tr>
                        <td colSpan={5} className="py-6 text-center text-[var(--text-secondary)]">
                          No users match the selected monitoring filter.
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </div>

            {/* Middle Row: AI Providers + Services + Live Classrooms */}
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
              {/* AI Providers & Infrastructure Health */}
              <div className="glass-panel p-5 space-y-4">
                <div className="flex items-center justify-between border-b border-[var(--border-subtle)] pb-2.5">
                  <div className="flex items-center gap-2 font-bold text-sm">
                    <Cpu size={17} className="text-[var(--accent-primary)]" />
                    <span>AI Providers & Infrastructure</span>
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="text-[10px] font-mono text-[var(--text-secondary)]">Failover Chain</span>
                    <button
                      onClick={() => setActiveTab('apis')}
                      className="flex items-center gap-1 px-2.5 py-1 rounded-lg bg-[var(--accent-primary-soft)] text-[var(--accent-primary)] border border-[var(--border-subtle)] hover:border-[var(--accent-primary)] text-[10px] font-bold cursor-pointer"
                    >
                      <Settings2 size={12} />
                      <span>Configure APIs</span>
                    </button>
                  </div>
                </div>

                <div className="space-y-2">
                  {(monitoring?.providers || []).map((prov) => (
                    <div
                      key={prov.name}
                      className="flex items-center justify-between p-3 rounded-xl bg-[var(--card-bg)] border border-[var(--border-subtle)] text-xs"
                    >
                      <div className="flex items-center gap-2.5">
                        <span className="px-2 py-0.5 rounded font-mono text-[10px] font-bold bg-[var(--accent-primary-soft)] text-[var(--accent-primary)]">
                          P{prov.priority}
                        </span>
                        <div>
                          <div className="font-bold text-[var(--text-primary)]">{prov.name}</div>
                          <div className="text-[10px] text-[var(--text-secondary)]">
                            {prov.supports_vision ? 'Vision + Text' : 'Text Only'} • {prov.message_count} calls • {(prov.tokens_used ?? 0).toLocaleString()} tokens
                            {prov.avg_latency_ms ? ` • ${prov.avg_latency_ms} ms avg` : ''}
                          </div>
                        </div>
                      </div>
                      <span
                        className={`px-2 py-0.5 rounded-full text-[10px] font-bold border ${
                          prov.configured
                            ? 'bg-emerald-500/15 text-emerald-400 border-emerald-500/30'
                            : 'bg-amber-500/15 text-amber-400 border-amber-500/30'
                        }`}
                      >
                        {prov.configured ? 'Configured' : 'No Key'}
                      </span>
                    </div>
                  ))}
                </div>

                {/* Infrastructure Services */}
                <div className="pt-2 border-t border-[var(--border-subtle)] flex flex-wrap gap-2">
                  {Object.entries(monitoring?.services || {}).map(([svc, ok]) => (
                    <span
                      key={svc}
                      className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-[10px] font-mono font-bold border ${
                        ok
                          ? 'bg-emerald-500/10 text-emerald-400 border-emerald-500/30'
                          : 'bg-slate-500/10 text-slate-400 border-slate-500/30'
                      }`}
                    >
                      <Database size={11} />
                      {svc}: {ok ? 'OK' : 'OFF'}
                    </span>
                  ))}
                </div>

                {/* Response Mode Breakdown */}
                <div className="pt-2 border-t border-[var(--border-subtle)] flex flex-wrap items-center justify-between gap-2 text-[11px]">
                  <span className="font-bold text-[var(--text-secondary)]">RAG Grounding Modes:</span>
                  <div className="flex gap-2 font-mono">
                    {Object.entries(monitoring?.response_mode_breakdown || {}).map(([mode, count]) => (
                      <span key={mode} className="px-2 py-0.5 rounded bg-[var(--input-bg)] border border-[var(--border-subtle)]">
                        {mode}: <strong>{count}</strong>
                      </span>
                    ))}
                  </div>
                </div>
              </div>

              {/* Live Classrooms Monitor */}
              <div className="glass-panel p-5 space-y-4">
                <div className="flex items-center justify-between border-b border-[var(--border-subtle)] pb-2.5">
                  <div className="flex items-center gap-2 font-bold text-sm">
                    <Radio size={17} className="text-emerald-400" />
                    <span>Live Classroom Sessions</span>
                  </div>
                  <span className="text-[10px] font-mono text-[var(--text-secondary)]">
                    {(monitoring?.live_classrooms || []).length} active
                  </span>
                </div>

                {(monitoring?.live_classrooms || []).length === 0 ? (
                  <div className="p-8 text-center border border-dashed border-[var(--border-subtle)] rounded-xl text-xs text-[var(--text-secondary)]">
                    No live classrooms are currently active.
                  </div>
                ) : (
                  <div className="space-y-2.5 max-h-72 overflow-y-auto pr-1">
                    {(monitoring?.live_classrooms || []).map((room) => (
                      <div
                        key={room.room_id}
                        className="p-3 rounded-xl bg-[var(--card-bg)] border border-[var(--border-subtle)] flex items-center justify-between gap-3 text-xs"
                      >
                        <div className="space-y-1 min-w-0">
                          <div className="flex items-center gap-2">
                            <span className="font-mono font-extrabold text-[var(--accent-primary)]">{room.room_code}</span>
                            <span className="text-[10px] font-mono text-[var(--text-secondary)]">({room.room_id})</span>
                          </div>
                          <div className="text-[10px] text-[var(--text-secondary)]">
                            {room.teacher_email || room.teacher_name ? (
                              <>
                                Host:{' '}
                                <strong className={room.teacher_connected ? 'text-emerald-400' : 'text-amber-400'}>
                                  {room.teacher_email || room.teacher_name}
                                </strong>{' '}
                                •{' '}
                              </>
                            ) : (
                              <>
                                Board:{' '}
                                <strong className={room.teacher_connected ? 'text-emerald-400' : 'text-amber-400'}>
                                  {room.teacher_connected ? 'Online' : 'Disconnected'}
                                </strong>{' '}
                                •{' '}
                              </>
                            )}
                            Students: <strong>{room.student_count}</strong> • Objects: <strong>{room.object_count}</strong>
                          </div>
                          {room.students.length > 0 && (
                            <div className="text-[10px] text-[var(--text-primary)] truncate">
                              Attendees: {room.students.join(', ')}
                            </div>
                          )}
                        </div>
                        <button
                          onClick={() => handleCloseClassroom(room.room_id)}
                          className="px-2.5 py-1.5 rounded-lg bg-rose-500/15 text-rose-400 border border-rose-500/30 hover:bg-rose-500/25 text-[10px] font-bold shrink-0 cursor-pointer"
                        >
                          Close Room
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>

            {/* Bottom Row: AI Metadata Audit Log + Recent Canvas Sessions */}
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
              {/* Recent AI Events (Metadata Only — Student Privacy Preserved) */}
              <div className="glass-panel p-5 space-y-3">
                <div className="flex items-center justify-between border-b border-[var(--border-subtle)] pb-2.5">
                  <span className="font-bold text-sm">Recent AI & Token Telemetry (Privacy-Safe)</span>
                  <span className="text-[10px] font-mono text-[var(--text-secondary)]">
                    {(summary.total_tokens_used ?? 0).toLocaleString()} total tokens
                  </span>
                </div>
                <div className="max-h-64 overflow-y-auto">
                  {(monitoring?.recent_ai_events || []).length === 0 ? (
                    <p className="text-xs text-[var(--text-secondary)] py-6 text-center">No AI requests logged yet.</p>
                  ) : (
                    <table className="w-full text-left text-[11px]">
                      <thead className="text-[var(--text-secondary)] border-b border-[var(--border-subtle)]">
                        <tr>
                          <th className="py-1.5">Mode</th>
                          <th className="py-1.5">Provider</th>
                          <th className="py-1.5">Tokens</th>
                          <th className="py-1.5">Latency</th>
                          <th className="py-1.5">Time</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[var(--border-subtle)]/40">
                        {(monitoring?.recent_ai_events || []).map((ev) => (
                          <tr key={ev.id}>
                            <td className="py-1.5 font-bold capitalize">{ev.mode}</td>
                            <td className="py-1.5 font-mono text-[var(--accent-primary)]">{ev.provider_used || '—'}</td>
                            <td className="py-1.5 font-mono text-emerald-300 font-bold">{ev.tokens_used ?? 0}</td>
                            <td className="py-1.5 font-mono text-[var(--text-secondary)]">{ev.latency_ms ? `${ev.latency_ms} ms` : '—'}</td>
                            <td className="py-1.5 text-[var(--text-secondary)] font-mono">
                              {new Date(ev.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </div>
              </div>

              {/* Recent Canvas Sessions */}
              <div className="glass-panel p-5 space-y-3">
                <div className="flex items-center justify-between border-b border-[var(--border-subtle)] pb-2.5">
                  <span className="font-bold text-sm">Active Whiteboard Sessions</span>
                  <span className="text-[10px] font-mono text-[var(--text-secondary)]">Persisted DB Boards</span>
                </div>
                <div className="max-h-64 overflow-y-auto space-y-2">
                  {(monitoring?.canvas_sessions || []).length === 0 ? (
                    <p className="text-xs text-[var(--text-secondary)] py-6 text-center">No canvas sessions stored yet.</p>
                  ) : (
                    (monitoring?.canvas_sessions || []).map((cs) => (
                      <div
                        key={cs.id}
                        className="p-2.5 rounded-xl bg-[var(--card-bg)] border border-[var(--border-subtle)] flex items-center justify-between text-xs"
                      >
                        <div className="min-w-0">
                          <div className="font-bold text-[var(--text-primary)] truncate">{cs.owner_name}</div>
                          <div className="text-[10px] font-mono text-[var(--text-secondary)] truncate">
                            Topic: {cs.topic_id} • {cs.object_count} objects
                          </div>
                        </div>
                        <span className="text-[10px] font-mono text-[var(--text-secondary)] shrink-0">
                          {new Date(cs.updated_at).toLocaleDateString()}
                        </span>
                      </div>
                    ))
                  )}
                </div>
              </div>
            </div>

            {/* Classroom ("Room") Activity, Teachers Seen & AI Token Telemetry */}
            <div className="glass-panel p-5 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-2.5">
                <div className="flex items-center gap-2 font-bold text-sm">
                  <DoorOpen size={17} className="text-cyan-400" />
                  <span>Classroom (Room) Telemetry & Session Tracking</span>
                </div>
                <div className="flex items-center gap-2">
                  <span className="text-[10px] font-mono text-[var(--text-secondary)]">
                    {(monitoring?.room_telemetry || []).length} configured room{(monitoring?.room_telemetry || []).length === 1 ? '' : 's'}
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      setNewRole('room');
                      setRequirePwChange(false);
                      setActiveTab('users');
                    }}
                    className="px-2.5 py-1 rounded-lg bg-cyan-500/15 text-cyan-300 border border-cyan-500/30 hover:bg-cyan-500/25 text-[10px] font-bold cursor-pointer"
                  >
                    + Add Room
                  </button>
                </div>
              </div>

              {(monitoring?.room_telemetry || []).length === 0 ? (
                <p className="text-xs text-[var(--text-secondary)] py-5 text-center">
                  No Rooms configured yet. Create a Classroom in Users & Access → Room to track canvas time, AI usage, and visiting teachers per classroom.
                </p>
              ) : (
                <div className="overflow-x-auto max-h-64 overflow-y-auto">
                  <table className="w-full text-left text-[11px]">
                    <thead className="text-[var(--text-secondary)] border-b border-[var(--border-subtle)]">
                      <tr>
                        <th className="py-1.5 pr-3">Classroom</th>
                        <th className="py-1.5 pr-3">Status</th>
                        <th className="py-1.5 pr-3">Canvas Time</th>
                        <th className="py-1.5 pr-3">Live Classes</th>
                        <th className="py-1.5 pr-3">Teachers (Optional Check-In)</th>
                        <th className="py-1.5 pr-3">AI Calls</th>
                        <th className="py-1.5 text-right">Tokens</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--border-subtle)]/40">
                      {(monitoring?.room_telemetry || []).map((rm) => {
                        const sec = rm.canvas_time_seconds || 0;
                        const timeLabel =
                          sec >= 3600
                            ? `${Math.floor(sec / 3600)}h ${Math.floor((sec % 3600) / 60)}m`
                            : sec >= 60
                              ? `${Math.floor(sec / 60)}m ${sec % 60}s`
                              : `${sec}s`;
                        return (
                          <tr key={rm.room_id}>
                            <td className="py-2 pr-3">
                              <div className="flex items-center gap-1.5">
                                <span className="font-extrabold text-[var(--text-primary)]">{rm.room_number}</span>
                                {rm.tag && (
                                  <span className={`px-1.5 py-0.2 rounded border text-[9px] font-mono font-bold uppercase ${tagBadgeClass(rm.tag)}`}>
                                    {rm.tag}
                                  </span>
                                )}
                              </div>
                            </td>
                            <td className="py-2 pr-3">
                              {rm.active_now ? (
                                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-500/15 text-emerald-400 border border-emerald-500/30">
                                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" />
                                  Live Now
                                </span>
                              ) : (
                                <span className="text-[10px] font-mono text-[var(--text-secondary)]">
                                  {rm.is_active ? 'Ready' : 'Disabled'}
                                </span>
                              )}
                            </td>
                            <td className="py-2 pr-3 font-mono text-sky-300 font-bold">{timeLabel}</td>
                            <td className="py-2 pr-3 font-mono">{rm.live_sessions_count}</td>
                            <td className="py-2 pr-3">
                              {rm.teachers_seen.length > 0 ? (
                                <div className="flex flex-wrap gap-1">
                                  {rm.teachers_seen.map((te) => (
                                    <span
                                      key={te}
                                      className="px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-300 border border-amber-500/30 text-[10px] font-mono"
                                    >
                                      {te}
                                    </span>
                                  ))}
                                </div>
                              ) : (
                                <span className="text-[10px] text-[var(--text-secondary)] italic">No teacher email entered</span>
                              )}
                            </td>
                            <td className="py-2 pr-3 font-mono">{rm.ai_calls_count}</td>
                            <td className="py-2 font-mono text-emerald-300 font-bold text-right">
                              {rm.tokens_used.toLocaleString()}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>

            {/* User Engagement (Canvas Time + Tokens) & Live System Event Feed */}
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
              {/* Per-User Canvas Time & Token Consumption */}
              <div className="glass-panel p-5 space-y-3">
                <div className="flex items-center justify-between border-b border-[var(--border-subtle)] pb-2.5">
                  <span className="font-bold text-sm">User Canvas Time & AI Usage</span>
                  <span className="text-[10px] font-mono text-[var(--text-secondary)]">Per-User Breakdown</span>
                </div>
                <div className="max-h-64 overflow-y-auto">
                  <table className="w-full text-left text-[11px]">
                    <thead className="text-[var(--text-secondary)] border-b border-[var(--border-subtle)]">
                      <tr>
                        <th className="py-1.5">User</th>
                        <th className="py-1.5">Canvas Time</th>
                        <th className="py-1.5">Objects</th>
                        <th className="py-1.5">AI Calls</th>
                        <th className="py-1.5 text-right">Tokens</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--border-subtle)]/40">
                      {(monitoring?.user_telemetry || []).map((ut) => {
                        const sec = ut.canvas_time_seconds || 0;
                        const timeLabel =
                          sec >= 3600
                            ? `${Math.floor(sec / 3600)}h ${Math.floor((sec % 3600) / 60)}m`
                            : sec >= 60
                              ? `${Math.floor(sec / 60)}m ${sec % 60}s`
                              : `${sec}s`;
                        return (
                          <tr key={ut.user_id}>
                            <td className="py-2 pr-2">
                              <div className="font-bold text-[var(--text-primary)]">{ut.full_name}</div>
                              <div className="text-[10px] font-mono text-[var(--text-secondary)]">{ut.role}</div>
                            </td>
                            <td className="py-2 font-mono text-sky-300 font-bold">{timeLabel}</td>
                            <td className="py-2 font-mono">{ut.canvas_objects_count}</td>
                            <td className="py-2 font-mono">{ut.ai_calls_count}</td>
                            <td className="py-2 font-mono text-emerald-300 font-bold text-right">
                              {ut.tokens_used.toLocaleString()}
                            </td>
                          </tr>
                        );
                      })}
                      {(monitoring?.user_telemetry || []).length === 0 && (
                        <tr>
                          <td colSpan={5} className="py-6 text-center text-[var(--text-secondary)]">
                            No user telemetry recorded yet.
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
              </div>

              {/* System-Wide Activity Feed */}
              <div className="glass-panel p-5 space-y-3">
                <div className="flex items-center justify-between border-b border-[var(--border-subtle)] pb-2.5">
                  <span className="font-bold text-sm">System Activity Stream</span>
                  <span className="text-[10px] font-mono text-[var(--text-secondary)]">
                    Last {(monitoring?.system_activity_log || []).length} events
                  </span>
                </div>
                <div className="max-h-64 overflow-y-auto space-y-2">
                  {(monitoring?.system_activity_log || []).length === 0 ? (
                    <p className="text-xs text-[var(--text-secondary)] py-6 text-center">
                      Canvas activity, logins, AI OCR, and classroom events will appear here in real time.
                    </p>
                  ) : (
                    (monitoring?.system_activity_log || []).map((act) => (
                      <div
                        key={act.id}
                        className="p-2.5 rounded-xl bg-[var(--card-bg)] border border-[var(--border-subtle)] flex items-center justify-between gap-2 text-[11px]"
                      >
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <span className="px-1.5 py-0.2 rounded bg-[var(--accent-primary-soft)] text-[var(--accent-primary)] font-mono text-[9px] font-bold uppercase">
                              {act.category}
                            </span>
                            <span className="font-bold text-[var(--text-primary)]">{act.action}</span>
                            {act.user_name && (
                              <span className="text-[10px] text-[var(--text-secondary)]">by {act.user_name}</span>
                            )}
                          </div>
                          <div className="text-[10px] font-mono text-[var(--text-secondary)] truncate mt-0.5">
                            {[
                              act.provider_used ? `provider=${act.provider_used}` : '',
                              act.tokens_used > 0 ? `tokens=${act.tokens_used}` : '',
                              act.duration_seconds > 0 ? `duration=${act.duration_seconds}s` : '',
                              act.metadata_summary || '',
                            ]
                              .filter(Boolean)
                              .join(' • ') || 'Recorded'}
                          </div>
                        </div>
                        <span className="text-[10px] font-mono text-[var(--text-secondary)] shrink-0">
                          {new Date(act.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                        </span>
                      </div>
                    ))
                  )}
                </div>
              </div>
            </div>
          </div>
        )}

        {/* ==================================================================== */}
        {/* TAB 2: USERS & TEMPORARY PASSWORD PROVISIONING                       */}
        {/* ==================================================================== */}
        {activeTab === 'users' && (
          <div className="grid grid-cols-1 xl:grid-cols-3 gap-6">
            {/* Left: Unified Create User Card (Student | Teacher | Admin + Optional Tag) */}
            <div className="glass-panel p-5 space-y-4 h-fit">
              <div className="flex items-center gap-2 border-b border-[var(--border-subtle)] pb-3">
                <UserPlus size={18} className="text-[var(--accent-primary)]" />
                <div>
                  <h2 className="text-sm font-extrabold">
                    {newRole === 'college_admin'
                      ? 'Create Admin & Grant Access'
                      : newRole === 'room'
                        ? 'Create Classroom (Room) & Access'
                        : newRole === 'teacher'
                          ? 'Create Teacher & Grant Access'
                          : 'Create Student & Grant Access'}
                  </h2>
                  <p className="text-[10px] text-[var(--text-secondary)]">
                    Switch between Student, Teacher, Room, or Admin with optional tags (IMP, Demo, Testing)
                  </p>
                </div>
              </div>

              {/* 4-Way Account Type Option Switch: Student | Teacher | Room | Admin */}
              <div className="grid grid-cols-4 gap-1 p-1 rounded-xl bg-[var(--input-bg)] border border-[var(--border-subtle)]">
                {([
                  { id: 'student', label: 'Student' },
                  { id: 'teacher', label: 'Teacher' },
                  { id: 'room', label: 'Room' },
                  { id: 'college_admin', label: 'Admin' },
                ] as const).map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => {
                      setNewRole(opt.id);
                      setRequirePwChange(opt.id !== 'room');
                    }}
                    className={`py-2 px-1.5 rounded-lg text-xs font-bold transition-all cursor-pointer ${
                      newRole === opt.id
                        ? 'bg-[var(--accent-primary)] text-[var(--text-inverse)] shadow'
                        : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>

              <form onSubmit={handleCreateUser} className="space-y-3.5">
                <div className="space-y-1">
                  <label className="text-[11px] font-bold uppercase text-[var(--text-secondary)]">
                    {newRole === 'room' ? 'Room Number' : 'Full Name'}
                  </label>
                  <input
                    type="text"
                    required
                    value={newName}
                    onChange={(e) => setNewName(e.target.value)}
                    placeholder={
                      newRole === 'room'
                        ? 'e.g. Room 101 or CSE-204'
                        : newRole === 'college_admin'
                          ? 'e.g. Admin Coordinator'
                          : newRole === 'teacher'
                            ? 'e.g. Dr. Priya Sharma'
                            : 'e.g. Aarav Kumar'
                    }
                    className="w-full px-3 py-2 bg-[var(--input-bg)] border border-[var(--border-subtle)] rounded-xl text-xs focus:outline-none focus:border-[var(--accent-primary)]"
                  />
                </div>

                {newRole !== 'room' && (
                  <div className="space-y-1">
                    <label className="text-[11px] font-bold uppercase text-[var(--text-secondary)]">Email Address</label>
                    <input
                      type="email"
                      required
                      value={newEmail}
                      onChange={(e) => setNewEmail(e.target.value)}
                      placeholder={
                        newRole === 'college_admin'
                          ? 'e.g. admin.ops@college.edu'
                          : newRole === 'teacher'
                            ? 'e.g. priya.sharma@college.edu'
                            : 'e.g. aarav.kumar@college.edu'
                      }
                      className="w-full px-3 py-2 bg-[var(--input-bg)] border border-[var(--border-subtle)] rounded-xl text-xs focus:outline-none focus:border-[var(--accent-primary)]"
                    />
                  </div>
                )}

                {/* Optional Tag Selector */}
                <div className="space-y-1.5">
                  <label className="text-[11px] font-bold uppercase text-[var(--text-secondary)] flex items-center gap-1.5">
                    <Tag size={12} className="text-[var(--accent-primary)]" />
                    <span>Tag (Optional)</span>
                  </label>
                  <div className="flex flex-wrap gap-1.5">
                    {[
                      { value: '', label: 'None' },
                      { value: 'imp', label: 'IMP' },
                      { value: 'demo', label: 'Demo' },
                      { value: 'testing', label: 'Testing' },
                    ].map((preset) => (
                      <button
                        key={preset.label}
                        type="button"
                        onClick={() => setNewTag(preset.value)}
                        className={`px-2.5 py-1 rounded-lg text-[11px] font-bold border transition-all cursor-pointer ${
                          newTag.toLowerCase() === preset.value
                            ? 'bg-[var(--accent-primary)] text-[var(--text-inverse)] border-[var(--accent-primary)]'
                            : 'bg-[var(--card-bg)] text-[var(--text-secondary)] border-[var(--border-subtle)] hover:text-[var(--text-primary)]'
                        }`}
                      >
                        {preset.label}
                      </button>
                    ))}
                    <input
                      type="text"
                      maxLength={32}
                      value={newTag}
                      onChange={(e) => setNewTag(e.target.value)}
                      placeholder="Custom tag..."
                      className="flex-1 min-w-[90px] px-2.5 py-1 rounded-lg bg-[var(--input-bg)] border border-[var(--border-subtle)] text-[11px] font-mono focus:outline-none focus:border-[var(--accent-primary)]"
                    />
                  </div>
                </div>

                <div className="space-y-1">
                  <div className="flex items-center justify-between">
                    <label className="text-[11px] font-bold uppercase text-[var(--text-secondary)]">
                      Temporary Password
                    </label>
                    <button
                      type="button"
                      onClick={() => setNewTempPassword(generateReadableTempPassword())}
                      className="text-[10px] font-bold text-[var(--accent-primary)] hover:underline cursor-pointer"
                    >
                      Generate Random
                    </button>
                  </div>
                  <div className="relative flex items-center">
                    <input
                      type={showTempPw ? 'text' : 'password'}
                      required
                      minLength={6}
                      value={newTempPassword}
                      onChange={(e) => setNewTempPassword(e.target.value)}
                      className="w-full px-3 py-2 pr-9 bg-[var(--input-bg)] border border-[var(--border-subtle)] rounded-xl text-xs font-mono focus:outline-none focus:border-[var(--accent-primary)]"
                    />
                    <button
                      type="button"
                      onClick={() => setShowTempPw(!showTempPw)}
                      className="absolute right-2.5 text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
                    >
                      {showTempPw ? <EyeOff size={14} /> : <Eye size={14} />}
                    </button>
                  </div>
                </div>

                <label className="flex items-center gap-2 text-xs text-[var(--text-secondary)] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={requirePwChange}
                    onChange={(e) => setRequirePwChange(e.target.checked)}
                    className="rounded"
                  />
                  <span>Require password change on first login</span>
                </label>

                <button
                  type="submit"
                  disabled={isCreating}
                  className="w-full py-2.5 rounded-xl bg-[var(--accent-primary)] text-[var(--text-inverse)] font-bold text-xs shadow-lg hover:opacity-95 transition-all cursor-pointer disabled:opacity-50"
                >
                  {isCreating
                    ? 'Creating Access...'
                    : newRole === 'college_admin'
                      ? 'Create Admin & Generate Access'
                      : newRole === 'room'
                        ? 'Create Room & Generate Access'
                        : newRole === 'teacher'
                          ? 'Create Teacher & Generate Access'
                          : 'Create Student & Generate Access'}
                </button>
              </form>
            </div>

            {/* Right: User Directory Table */}
            <div className="xl:col-span-2 glass-panel p-5 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border-subtle)] pb-3">
                <h2 className="text-sm font-extrabold">User Directory & Access Control</h2>
                <div className="flex flex-wrap items-center gap-2">
                  <div className="relative">
                    <Search size={14} className="absolute left-2.5 top-2.5 text-[var(--text-secondary)]" />
                    <input
                      type="text"
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                      placeholder="Search name, email, tag..."
                      className="pl-8 pr-3 py-1.5 bg-[var(--input-bg)] border border-[var(--border-subtle)] rounded-xl text-xs focus:outline-none focus:border-[var(--accent-primary)]"
                    />
                  </div>
                  <select
                    value={tagFilter}
                    onChange={(e) => setTagFilter(e.target.value)}
                    className="px-2.5 py-1.5 bg-[var(--input-bg)] border border-[var(--border-subtle)] rounded-xl text-xs font-semibold focus:outline-none"
                  >
                    <option value="all">All Tags</option>
                    <option value="imp">IMP</option>
                    <option value="demo">Demo</option>
                    <option value="testing">Testing</option>
                    <option value="untagged">Untagged</option>
                  </select>
                  <select
                    value={roleFilter}
                    onChange={(e) => setRoleFilter(e.target.value)}
                    className="px-3 py-1.5 bg-[var(--input-bg)] border border-[var(--border-subtle)] rounded-xl text-xs font-semibold focus:outline-none"
                  >
                    <option value="all">All Roles</option>
                    <option value="room">Rooms</option>
                    <option value="teacher">Teachers</option>
                    <option value="student">Students</option>
                    <option value="college_admin">Admins</option>
                    <option value="super_admin">Super Admin</option>
                  </select>
                </div>
              </div>

              <div className="overflow-x-auto overflow-y-hidden">
                <table className="w-full text-left text-xs">
                  <thead className="text-[10px] uppercase text-[var(--text-secondary)] border-b border-[var(--border-subtle)]">
                    <tr>
                      <th className="py-2 pr-3">User & Tag</th>
                      <th className="py-2 pr-3">Role</th>
                      <th className="py-2 pr-3">Access Status</th>
                      <th className="py-2 pr-3">Last Login</th>
                      <th className="py-2 text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border-subtle)]/50">
                    {users.map((u) => {
                      const isSelf = u.id === adminSession.institutionId || u.email === adminSession.email;
                      return (
                        <tr key={u.id} className="hover:bg-[var(--glass-bg)]/50">
                          <td className="py-2.5 pr-3">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="font-bold text-[var(--text-primary)]">{u.room_number || u.full_name}</span>
                              {u.tag && (
                                <span className={`px-1.5 py-0.2 rounded border text-[9px] font-mono font-bold uppercase ${tagBadgeClass(u.tag)}`}>
                                  {u.tag}
                                </span>
                              )}
                            </div>
                            <div className="text-[11px] font-mono text-[var(--text-secondary)]">
                              {u.role === 'room' ? `Room Login: ${u.room_number || u.full_name}` : u.email}
                            </div>
                            <div className="flex flex-wrap items-center gap-1 mt-1">
                              {['', 'imp', 'demo', 'testing'].map((tVal) => (
                                <button
                                  key={tVal || 'none'}
                                  type="button"
                                  onClick={() => handleTagChange(u, tVal)}
                                  className={`px-1.5 py-0.2 rounded text-[9px] font-mono border cursor-pointer ${
                                    (u.tag || '').toLowerCase() === tVal
                                      ? 'bg-[var(--accent-primary)]/20 text-[var(--accent-primary)] border-[var(--accent-primary)]/40 font-bold'
                                      : 'bg-[var(--input-bg)] text-[var(--text-secondary)] border-[var(--border-subtle)] opacity-70 hover:opacity-100'
                                  }`}
                                  title={tVal ? `Set tag: ${tVal.toUpperCase()}` : 'Clear tag'}
                                >
                                  {tVal ? tVal.toUpperCase() : 'No Tag'}
                                </button>
                              ))}
                              {u.must_change_password && (
                                <span className="px-1.5 py-0.2 rounded text-[9px] font-mono bg-amber-500/15 text-amber-400 border border-amber-500/30">
                                  Temp PW Pending
                                </span>
                              )}
                            </div>
                          </td>
                          <td className="py-2.5 pr-3">
                            <span
                              className={`inline-block px-2.5 py-1 rounded-lg border text-[11px] font-mono font-bold ${
                                u.role === 'super_admin'
                                  ? 'bg-purple-500/15 text-purple-300 border-purple-500/30'
                                  : u.role === 'college_admin'
                                    ? 'bg-sky-500/15 text-sky-300 border-sky-500/30'
                                    : u.role === 'room'
                                      ? 'bg-cyan-500/15 text-cyan-300 border-cyan-500/30'
                                      : u.role === 'teacher'
                                        ? 'bg-amber-500/15 text-amber-300 border-amber-500/30'
                                        : 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
                              }`}
                            >
                              {u.role === 'super_admin'
                                ? 'super_admin'
                                : u.role === 'college_admin'
                                  ? 'admin'
                                  : u.role}
                            </span>
                          </td>
                          <td className="py-2.5 pr-3">
                            <button
                              disabled={isSelf}
                              onClick={() => handleToggleAccess(u)}
                              className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[10px] font-bold border cursor-pointer disabled:opacity-50 ${
                                u.is_active
                                  ? 'bg-emerald-500/15 text-emerald-400 border-emerald-500/30'
                                  : 'bg-rose-500/15 text-rose-400 border-rose-500/30'
                              }`}
                              title={u.is_active ? 'Click to revoke access' : 'Click to grant access'}
                            >
                              {u.is_active ? <CheckCircle2 size={11} /> : <Ban size={11} />}
                              <span>{u.is_active ? 'Active' : 'Revoked'}</span>
                            </button>
                          </td>
                          <td className="py-2.5 pr-3 text-[11px] font-mono text-[var(--text-secondary)]">
                            {u.last_login_at ? new Date(u.last_login_at).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' }) : 'Never'}
                          </td>
                          <td className="py-2.5 text-right">
                            <div className="inline-flex items-center gap-1.5">
                              <button
                                onClick={() => handleResetPassword(u)}
                                className="p-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--card-bg)] text-amber-400 hover:bg-amber-500/15 cursor-pointer"
                                title="Reset to a new temporary password"
                              >
                                <KeyRound size={13} />
                              </button>
                              {!isSelf && u.role !== 'super_admin' && (
                                <button
                                  onClick={() => handleDeleteUser(u)}
                                  className="p-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--card-bg)] text-rose-400 hover:bg-rose-500/15 cursor-pointer"
                                  title="Delete user"
                                >
                                  <Trash2 size={13} />
                                </button>
                              )}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                    {users.length === 0 && (
                      <tr>
                        <td colSpan={5} className="py-8 text-center text-[var(--text-secondary)]">
                          No users match the current filter.
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        )}

        {/* ==================================================================== */}
        {/* TAB 3: BULK ACCESS (STUDENT | TEACHER OPTION SWITCH)                 */}
        {/* ==================================================================== */}
        {activeTab === 'bulk' && (
          <div className="grid grid-cols-1 xl:grid-cols-12 gap-6">
            <div className="xl:col-span-7 glass-panel p-5 space-y-4">
              <div className="flex flex-wrap items-start justify-between gap-3 border-b border-[var(--border-subtle)] pb-3">
                <div>
                  <h2 className="text-sm font-extrabold">Bulk Import Students & Teachers</h2>
                  <p className="text-[11px] text-[var(--text-secondary)] mt-0.5">
                    Switch between Student & Teacher modes, attach optional tags (IMP, Demo, Testing), or import Excel/CSV/JSON.
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => handleDownloadTemplate('xlsx')}
                    className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-400 border border-emerald-500/30 text-[11px] font-bold cursor-pointer"
                  >
                    <FileSpreadsheet size={13} />
                    <span>.xlsx Template</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => handleDownloadTemplate('csv')}
                    className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-[var(--card-bg)] hover:bg-[var(--card-hover-bg)] text-[var(--text-secondary)] border border-[var(--border-subtle)] text-[11px] font-bold cursor-pointer"
                  >
                    <Download size={13} />
                    <span>.csv Template</span>
                  </button>
                </div>
              </div>

              {/* Role Mode Option Switch (NO Dropdown — Option Switch) */}
              <div className="flex flex-wrap items-center justify-between gap-3 p-2.5 rounded-xl bg-[var(--card-bg)] border border-[var(--border-subtle)]">
                <span className="text-[11px] font-bold uppercase text-[var(--text-secondary)]">
                  Account Type Mode
                </span>
                <div className="inline-flex gap-1 p-1 rounded-xl bg-[var(--input-bg)] border border-[var(--border-subtle)]">
                  {([
                    { id: 'student', label: 'Student' },
                    { id: 'teacher', label: 'Teacher' },
                  ] as const).map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => setQuickBulkRole(opt.id)}
                      className={`px-4 py-1.5 rounded-lg text-xs font-bold transition-all cursor-pointer ${
                        quickBulkRole === opt.id
                          ? 'bg-[var(--accent-primary)] text-[var(--text-inverse)] shadow'
                          : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>

              {/* Input Method Sub-tabs */}
              <div className="flex flex-wrap gap-1.5 p-1 rounded-xl bg-[var(--input-bg)] border border-[var(--border-subtle)]">
                <button
                  type="button"
                  onClick={() => setBulkMode('file')}
                  className={`flex-1 min-w-[130px] flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg text-xs font-bold transition-all cursor-pointer ${
                    bulkMode === 'file'
                      ? 'bg-[var(--accent-primary)] text-[var(--text-inverse)] shadow'
                      : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  <FileSpreadsheet size={14} />
                  <span>Excel / File</span>
                </button>
                <button
                  type="button"
                  onClick={() => setBulkMode('paste')}
                  className={`flex-1 min-w-[130px] flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg text-xs font-bold transition-all cursor-pointer ${
                    bulkMode === 'paste'
                      ? 'bg-[var(--accent-primary)] text-[var(--text-inverse)] shadow'
                      : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  <ClipboardPaste size={14} />
                  <span>Paste / JSON</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setBulkMode('table');
                    if (bulkRows.length === 0) handleAddTableRows(3);
                  }}
                  className={`flex-1 min-w-[120px] flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg text-xs font-bold transition-all cursor-pointer ${
                    bulkMode === 'table'
                      ? 'bg-[var(--accent-primary)] text-[var(--text-inverse)] shadow'
                      : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  <Table2 size={14} />
                  <span>Table Builder</span>
                </button>
              </div>

              <form onSubmit={handleBulkSubmit} className="space-y-4">
                {/* Mode 1: Excel / CSV / TSV / JSON / TXT Upload */}
                {bulkMode === 'file' && (
                  <label
                    onDragOver={(e) => {
                      e.preventDefault();
                      setIsDraggingFile(true);
                    }}
                    onDragLeave={() => setIsDraggingFile(false)}
                    onDrop={(e) => {
                      e.preventDefault();
                      setIsDraggingFile(false);
                      const file = e.dataTransfer.files?.[0];
                      if (file) void handleBulkFileUpload(file);
                    }}
                    className={`flex flex-col items-center justify-center gap-2 p-6 rounded-xl border-2 border-dashed transition-colors cursor-pointer ${
                      isDraggingFile
                        ? 'border-[var(--accent-primary)] bg-[var(--accent-primary)]/10'
                        : 'border-[var(--border-subtle)] bg-[var(--input-bg)]/60 hover:border-[var(--accent-primary)]/60'
                    }`}
                  >
                    <input
                      type="file"
                      accept=".xlsx,.xlsm,.csv,.tsv,.json,.txt"
                      className="hidden"
                      onChange={(e) => {
                        const file = e.target.files?.[0];
                        if (file) void handleBulkFileUpload(file);
                        e.target.value = '';
                      }}
                    />
                    <div className="p-2.5 rounded-xl bg-[var(--accent-primary)]/15 text-[var(--accent-primary)]">
                      <Upload size={20} />
                    </div>
                    <div className="text-center">
                      <p className="text-xs font-bold text-[var(--text-primary)]">
                        {isParsingFile
                          ? 'Parsing uploaded workbook...'
                          : bulkFileName
                            ? `Loaded: ${bulkFileName}`
                            : 'Drop an Excel / CSV / JSON file here or click to browse'}
                      </p>
                      <p className="text-[11px] text-[var(--text-secondary)] mt-1">
                        Supports <code className="font-mono">.xlsx</code>, <code className="font-mono">.xlsm</code>,{' '}
                        <code className="font-mono">.csv</code>, <code className="font-mono">.tsv</code>,{' '}
                        <code className="font-mono">.json</code>, <code className="font-mono">.txt</code> • Columns: Full Name, Email, Role, Tag (opt.), Temp Password (opt.)
                      </p>
                    </div>
                  </label>
                )}

                {/* Mode 2: Smart Copy-Paste (Excel/Google Sheets TSV, CSV, JSON, Email List) */}
                {bulkMode === 'paste' && (
                  <div className="space-y-2.5">
                    <textarea
                      rows={6}
                      value={bulkInput}
                      onChange={(e) => setBulkInput(e.target.value)}
                      className="w-full p-3 bg-[var(--input-bg)] border border-[var(--border-subtle)] rounded-xl text-xs font-mono focus:outline-none focus:border-[var(--accent-primary)]"
                      placeholder={'Paste directly from Excel / Google Sheets, CSV, JSON array, or emails:\nMaya Lin\tmaya.lin@college.edu\tstudent\nRohan Patel, rohan.patel@college.edu, teacher'}
                    />
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-[11px] text-[var(--text-secondary)]">
                        Auto-detects tabs (Excel paste), commas, semicolons, JSON, or email-only lines.
                      </span>
                      <button
                        type="button"
                        onClick={handleParseTextIntoRows}
                        className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[var(--card-bg)] hover:bg-[var(--card-hover-bg)] border border-[var(--border-subtle)] text-xs font-bold cursor-pointer"
                      >
                        <Sparkles size={13} className="text-[var(--accent-primary)]" />
                        <span>Parse into Preview Table</span>
                      </button>
                    </div>
                  </div>
                )}

                {/* Mode 3 Toolbar: Table Builder */}
                {bulkMode === 'table' && (
                  <div className="flex flex-wrap items-center justify-between gap-2 p-2.5 rounded-xl bg-[var(--input-bg)] border border-[var(--border-subtle)]">
                    <span className="text-[11px] text-[var(--text-secondary)]">
                      Switch any row between <strong>Student</strong> and <strong>Teacher</strong> inline below.
                    </span>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => handleAddTableRows(1)}
                        className="flex items-center gap-1 px-2.5 py-1 rounded-lg bg-[var(--accent-primary)]/15 text-[var(--accent-primary)] border border-[var(--accent-primary)]/30 text-[11px] font-bold cursor-pointer"
                      >
                        <Plus size={12} />
                        <span>Add Row</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => handleAddTableRows(5)}
                        className="flex items-center gap-1 px-2.5 py-1 rounded-lg bg-[var(--card-bg)] hover:bg-[var(--card-hover-bg)] border border-[var(--border-subtle)] text-[11px] font-bold cursor-pointer"
                      >
                        <Plus size={12} />
                        <span>+5 Rows</span>
                      </button>
                    </div>
                  </div>
                )}

                {/* Parse Warnings */}
                {bulkWarnings.length > 0 && (
                  <div className="p-3 rounded-xl bg-amber-500/10 border border-amber-500/30 text-amber-300 text-[11px] space-y-1">
                    <div className="flex items-center gap-1.5 font-bold">
                      <AlertTriangle size={13} />
                      <span>Import Notes ({bulkWarnings.length})</span>
                    </div>
                    <ul className="list-disc pl-5 space-y-0.5 max-h-24 overflow-y-auto">
                      {bulkWarnings.map((w, i) => (
                        <li key={i}>{w}</li>
                      ))}
                    </ul>
                  </div>
                )}

                {/* Staged Preview & Inline Editor with Per-Row Student | Teacher Switch */}
                {(bulkRows.length > 0 || bulkMode === 'table') && (
                  <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--card-bg)] overflow-hidden">
                    <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 border-b border-[var(--border-subtle)] bg-[var(--input-bg)]/70">
                      <span className="text-[11px] font-bold text-[var(--text-primary)]">
                        Staged Accounts ({bulkRows.length} / 500)
                      </span>
                      <div className="flex flex-wrap items-center gap-2">
                        {bulkRows.length > 0 && (
                          <button
                            type="button"
                            onClick={() =>
                              setBulkRows((prev) => prev.map((row) => ({ ...row, role: quickBulkRole })))
                            }
                            className="px-2 py-0.5 rounded-md bg-[var(--card-bg)] hover:bg-[var(--card-hover-bg)] border border-[var(--border-subtle)] text-[10px] font-bold text-[var(--text-secondary)] cursor-pointer"
                          >
                            Apply {quickBulkRole === 'teacher' ? 'Teacher' : 'Student'} to All
                          </button>
                        )}
                        {bulkMode !== 'table' && (
                          <button
                            type="button"
                            onClick={() => handleAddTableRows(1)}
                            className="flex items-center gap-1 text-[11px] font-bold text-[var(--accent-primary)] cursor-pointer"
                          >
                            <Plus size={12} />
                            <span>Add Row</span>
                          </button>
                        )}
                        {bulkRows.length > 0 && (
                          <button
                            type="button"
                            onClick={() => {
                              setBulkRows([]);
                              setBulkWarnings([]);
                              setBulkFileName(null);
                            }}
                            className="flex items-center gap-1 text-[11px] font-bold text-rose-400 cursor-pointer"
                          >
                            <Trash2 size={12} />
                            <span>Clear All</span>
                          </button>
                        )}
                      </div>
                    </div>

                    <div className="max-h-64 overflow-y-auto overflow-x-auto">
                      <table className="w-full text-left text-[11px]">
                        <thead className="sticky top-0 bg-[var(--bg-secondary)] border-b border-[var(--border-subtle)] text-[var(--text-secondary)]">
                          <tr>
                            <th className="py-2 px-2.5 font-semibold">#</th>
                            <th className="py-2 px-2 font-semibold">Full Name</th>
                            <th className="py-2 px-2 font-semibold">Email</th>
                            <th className="py-2 px-2 font-semibold">Mode Switch</th>
                            <th className="py-2 px-2 font-semibold">Tag (Opt.)</th>
                            <th className="py-2 px-2 font-semibold">Temp Password</th>
                            <th className="py-2 px-2 text-right font-semibold"></th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-[var(--border-subtle)]">
                          {bulkRows.map((row, idx) => (
                            <tr key={idx} className="hover:bg-[var(--card-hover-bg)]/40">
                              <td className="py-1.5 px-2.5 font-mono text-[var(--text-secondary)]">
                                {idx + 1}
                              </td>
                              <td className="py-1.5 px-2">
                                <input
                                  type="text"
                                  value={row.full_name}
                                  onChange={(e) =>
                                    handleUpdateBulkRow(idx, { full_name: e.target.value })
                                  }
                                  placeholder="Full Name"
                                  className="w-full min-w-[115px] px-2 py-1 rounded bg-[var(--input-bg)] border border-[var(--border-subtle)] text-[11px]"
                                />
                              </td>
                              <td className="py-1.5 px-2">
                                <input
                                  type="email"
                                  value={row.email}
                                  onChange={(e) =>
                                    handleUpdateBulkRow(idx, { email: e.target.value })
                                  }
                                  placeholder="user@college.edu"
                                  className="w-full min-w-[155px] px-2 py-1 rounded bg-[var(--input-bg)] border border-[var(--border-subtle)] text-[11px] font-mono"
                                />
                              </td>
                              <td className="py-1.5 px-2">
                                <div className="inline-flex p-0.5 rounded-lg bg-[var(--input-bg)] border border-[var(--border-subtle)]">
                                  {(['student', 'teacher'] as const).map((rOpt) => (
                                    <button
                                      key={rOpt}
                                      type="button"
                                      onClick={() => handleUpdateBulkRow(idx, { role: rOpt })}
                                      className={`px-2 py-0.5 rounded text-[10px] font-bold capitalize cursor-pointer ${
                                        (row.role === 'teacher' ? 'teacher' : 'student') === rOpt
                                          ? 'bg-[var(--accent-primary)] text-[var(--text-inverse)] shadow'
                                          : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                                      }`}
                                    >
                                      {rOpt}
                                    </button>
                                  ))}
                                </div>
                              </td>
                              <td className="py-1.5 px-2">
                                <input
                                  type="text"
                                  value={row.tag || ''}
                                  onChange={(e) =>
                                    handleUpdateBulkRow(idx, { tag: e.target.value })
                                  }
                                  placeholder="imp/demo"
                                  className="w-20 px-2 py-1 rounded bg-[var(--input-bg)] border border-[var(--border-subtle)] text-[11px] font-mono"
                                />
                              </td>
                              <td className="py-1.5 px-2">
                                <input
                                  type="text"
                                  value={row.temp_password || ''}
                                  onChange={(e) =>
                                    handleUpdateBulkRow(idx, { temp_password: e.target.value })
                                  }
                                  placeholder="Auto"
                                  className="w-24 px-2 py-1 rounded bg-[var(--input-bg)] border border-[var(--border-subtle)] text-[11px] font-mono"
                                />
                              </td>
                              <td className="py-1.5 px-2 text-right">
                                <button
                                  type="button"
                                  onClick={() => handleRemoveBulkRow(idx)}
                                  title="Remove row"
                                  className="p-1 rounded text-[var(--text-secondary)] hover:text-rose-400 cursor-pointer"
                                >
                                  <X size={13} />
                                </button>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}

                {/* Batch Optional Tag */}
                <div className="p-3 rounded-xl bg-[var(--input-bg)]/80 border border-[var(--border-subtle)] space-y-2">
                  <div className="flex items-center gap-1.5 text-[11px] font-bold text-[var(--text-primary)]">
                    <Tag size={12} className="text-[var(--accent-primary)]" />
                    <span>Batch Default Tag (Optional, applied to rows without a custom tag)</span>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {[
                      { value: '', label: 'None' },
                      { value: 'imp', label: 'IMP' },
                      { value: 'demo', label: 'Demo' },
                      { value: 'testing', label: 'Testing' },
                    ].map((preset) => (
                      <button
                        key={preset.label}
                        type="button"
                        onClick={() => setBulkDefaultTag(preset.value)}
                        className={`px-2.5 py-1 rounded-lg text-[11px] font-bold border transition-all cursor-pointer ${
                          bulkDefaultTag.toLowerCase() === preset.value
                            ? 'bg-[var(--accent-primary)] text-[var(--text-inverse)] border-[var(--accent-primary)]'
                            : 'bg-[var(--card-bg)] text-[var(--text-secondary)] border-[var(--border-subtle)] hover:text-[var(--text-primary)]'
                        }`}
                      >
                        {preset.label}
                      </button>
                    ))}
                    <input
                      type="text"
                      maxLength={32}
                      value={bulkDefaultTag}
                      onChange={(e) => setBulkDefaultTag(e.target.value)}
                      placeholder="Custom tag..."
                      className="flex-1 min-w-[100px] px-2.5 py-1 rounded-lg bg-[var(--card-bg)] border border-[var(--border-subtle)] text-[11px] font-mono focus:outline-none focus:border-[var(--accent-primary)]"
                    />
                  </div>
                </div>

                {/* Password Policy Options */}
                <div className="p-3.5 rounded-xl bg-[var(--input-bg)]/80 border border-[var(--border-subtle)] space-y-2.5">
                  <div className="flex items-center justify-between">
                    <span className="text-[11px] font-bold text-[var(--text-primary)] flex items-center gap-1.5">
                      <KeyRound size={13} className="text-amber-400" />
                      <span>Temporary Password Policy (for users without a custom password)</span>
                    </span>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    <button
                      type="button"
                      onClick={() => setPasswordPolicy('random')}
                      className={`p-2.5 rounded-lg border text-left transition-all cursor-pointer ${
                        passwordPolicy === 'random'
                          ? 'border-[var(--accent-primary)] bg-[var(--accent-primary)]/10 text-[var(--text-primary)]'
                          : 'border-[var(--border-subtle)] bg-[var(--card-bg)] text-[var(--text-secondary)]'
                      }`}
                    >
                      <div className="text-xs font-bold">Unique Random Password</div>
                      <div className="text-[10px] opacity-80">Each user gets their own generated temp password</div>
                    </button>
                    <button
                      type="button"
                      onClick={() => setPasswordPolicy('shared')}
                      className={`p-2.5 rounded-lg border text-left transition-all cursor-pointer ${
                        passwordPolicy === 'shared'
                          ? 'border-[var(--accent-primary)] bg-[var(--accent-primary)]/10 text-[var(--text-primary)]'
                          : 'border-[var(--border-subtle)] bg-[var(--card-bg)] text-[var(--text-secondary)]'
                      }`}
                    >
                      <div className="text-xs font-bold">Shared Cohort Password</div>
                      <div className="text-[10px] opacity-80">Use one temporary password for this entire batch</div>
                    </button>
                  </div>

                  {passwordPolicy === 'shared' && (
                    <div className="flex items-center gap-2 pt-1">
                      <input
                        type="text"
                        value={sharedTempPassword}
                        onChange={(e) => setSharedTempPassword(e.target.value)}
                        placeholder="Enter cohort temp password (min 6 chars)"
                        className="flex-1 px-3 py-2 rounded-lg bg-[var(--card-bg)] border border-[var(--border-subtle)] text-xs font-mono focus:outline-none focus:border-[var(--accent-primary)]"
                      />
                      <button
                        type="button"
                        onClick={() => setSharedTempPassword(generateReadableTempPassword())}
                        className="px-3 py-2 rounded-lg bg-[var(--card-bg)] hover:bg-[var(--card-hover-bg)] border border-[var(--border-subtle)] text-xs font-bold cursor-pointer"
                      >
                        Generate
                      </button>
                    </div>
                  )}
                </div>

                <label className="flex items-center gap-2 text-xs text-[var(--text-secondary)] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={bulkRequirePwChange}
                    onChange={(e) => setBulkRequirePwChange(e.target.checked)}
                    className="rounded"
                  />
                  <span>Require password change on first login</span>
                </label>

                <button
                  type="submit"
                  disabled={isBulkSubmitting || isParsingFile}
                  className="w-full py-2.5 rounded-xl bg-[var(--accent-primary)] text-[var(--text-inverse)] font-bold text-xs shadow-lg hover:opacity-95 cursor-pointer disabled:opacity-50"
                >
                  {isBulkSubmitting
                    ? 'Provisioning Accounts...'
                    : bulkRows.length > 0
                      ? `Grant Access & Generate Temp Passwords (${bulkRows.filter((r) => r.email.includes('@')).length} staged)`
                      : 'Grant Access & Generate Temp Passwords'}
                </button>
              </form>
            </div>

            <div className="xl:col-span-5 glass-panel p-5 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-3">
                <div>
                  <h2 className="text-sm font-extrabold">Provisioned Credentials</h2>
                  <p className="text-[10px] text-[var(--text-secondary)]">
                    Share these credentials with users so they can log in at /login
                  </p>
                </div>
                {bulkResult && bulkResult.results.length > 0 && (
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={handleCopyBulkCredentials}
                      className="flex items-center gap-1 px-2.5 py-1.5 rounded-xl bg-[var(--card-bg)] hover:bg-[var(--card-hover-bg)] border border-[var(--border-subtle)] text-[11px] font-bold cursor-pointer"
                    >
                      {copiedBulkCreds ? <Check size={12} className="text-emerald-400" /> : <Copy size={12} />}
                      <span>{copiedBulkCreds ? 'Copied' : 'Copy All'}</span>
                    </button>
                    <button
                      type="button"
                      onClick={handleDownloadBulkCsv}
                      className="flex items-center gap-1 px-2.5 py-1.5 rounded-xl bg-emerald-500/15 text-emerald-400 border border-emerald-500/30 text-[11px] font-bold cursor-pointer"
                    >
                      <Download size={12} />
                      <span>CSV</span>
                    </button>
                    <button
                      type="button"
                      onClick={handleDownloadBulkJson}
                      className="flex items-center gap-1 px-2.5 py-1.5 rounded-xl bg-sky-500/15 text-sky-400 border border-sky-500/30 text-[11px] font-bold cursor-pointer"
                    >
                      <Download size={12} />
                      <span>JSON</span>
                    </button>
                  </div>
                )}
              </div>

              {!bulkResult ? (
                <div className="p-10 text-center border border-dashed border-[var(--border-subtle)] rounded-xl text-xs text-[var(--text-secondary)] space-y-2">
                  <p>Upload an Excel/CSV/JSON file, paste from Google Sheets, or add rows in the Table Builder on the left.</p>
                  <p className="text-[11px] opacity-80">
                    All newly created accounts require changing their temporary password on first sign-in.
                  </p>
                </div>
              ) : (
                <div className="space-y-3">
                  <div className="flex gap-3 text-xs">
                    <span className="px-2.5 py-1 rounded-lg bg-emerald-500/15 text-emerald-400 font-bold">
                      Created: {bulkResult.created_count}
                    </span>
                    <span className="px-2.5 py-1 rounded-lg bg-amber-500/15 text-amber-400 font-bold">
                      Skipped (Existing): {bulkResult.skipped_count}
                    </span>
                  </div>

                  <div className="max-h-[420px] overflow-y-auto space-y-2">
                    {bulkResult.results.map((item, idx) => (
                      <div
                        key={idx}
                        className="p-3 rounded-xl bg-[var(--card-bg)] border border-[var(--border-subtle)] flex items-center justify-between gap-2 text-xs"
                      >
                        <div className="min-w-0">
                          <div className="flex items-center gap-2">
                            <span className="font-bold text-[var(--text-primary)] truncate">{item.full_name}</span>
                            <span className="px-1.5 py-0.5 rounded bg-[var(--input-bg)] border border-[var(--border-subtle)] text-[9px] uppercase font-mono text-[var(--text-secondary)]">
                              {item.role || 'student'}
                            </span>
                            {item.tag && (
                              <span className={`px-1.5 py-0.5 rounded border text-[9px] uppercase font-mono font-bold ${tagBadgeClass(item.tag)}`}>
                                {item.tag}
                              </span>
                            )}
                          </div>
                          <div className="text-[11px] font-mono text-[var(--text-secondary)] truncate">{item.email}</div>
                        </div>
                        {item.status === 'created' && item.temp_password ? (
                          <code className="px-2 py-1 rounded bg-[var(--input-bg)] border border-[var(--border-subtle)] font-mono text-amber-300 font-bold shrink-0">
                            {item.temp_password}
                          </code>
                        ) : (
                          <span className="text-[10px] font-mono text-amber-400 shrink-0">Already Exists</span>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </div>
        )}
        {/* ==================================================================== */}
        {/* TAB 4: LIVE API & PROVIDER CONFIGURATION                             */}
        {/* ==================================================================== */}
        {activeTab === 'apis' && (
          <form onSubmit={handleSaveApiConfig} className="space-y-6">
            {apiSavedBanner && (
              <div className="p-3.5 rounded-xl bg-emerald-500/15 border border-emerald-500/30 text-emerald-400 text-xs font-bold flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <CheckCircle2 size={16} />
                  <span>{apiSavedBanner}</span>
                </div>
                <button type="button" onClick={() => setApiSavedBanner(null)} className="cursor-pointer">
                  <XCircle size={15} />
                </button>
              </div>
            )}

            <ApiUsageAndConnectivityPanel
              apiConfig={apiConfig}
              monitoring={monitoring}
              liveStatuses={apiTestResults}
              isCheckingStatus={isCheckingApiStatus}
              onRefreshLiveStatus={refreshLiveApiStatus}
            />

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
              {/* AI & Search Providers */}
              <div className="glass-panel p-5 space-y-4">
                <div className="flex items-center justify-between border-b border-[var(--border-subtle)] pb-3">
                  <div className="flex items-center gap-2">
                    <Cpu size={18} className="text-[var(--accent-primary)]" />
                    <div>
                      <h2 className="text-sm font-extrabold">AI & Search Provider APIs</h2>
                      <p className="text-[10px] text-[var(--text-secondary)]">
                        Updates apply immediately to the main app and store encrypted in Supabase `api-env`
                      </p>
                    </div>
                  </div>
                </div>

                <div className="space-y-4">
                  {(apiConfig?.providers || []).map((prov) => {
                    const testRes = apiTestResults[prov.id];
                    const isRevealed = !!revealedKeys[prov.env_key];
                    return (
                      <div key={prov.id} className="p-3.5 rounded-xl bg-[var(--card-bg)] border border-[var(--border-subtle)] space-y-2.5">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-xs font-extrabold text-[var(--text-primary)]">{prov.label}</span>
                            <span
                              className={`px-2 py-0.5 rounded-full text-[9px] font-mono font-bold border ${
                                prov.is_set
                                  ? 'bg-emerald-500/15 text-emerald-400 border-emerald-500/30'
                                  : 'bg-amber-500/15 text-amber-400 border-amber-500/30'
                              }`}
                            >
                              {prov.is_set ? `Active: ${prov.masked_key}` : 'Not Configured'}
                            </span>
                            {testRes && (
                              <span
                                className={`px-2 py-0.5 rounded-full text-[9px] font-mono font-bold border ${
                                  testRes.status === 'ok'
                                    ? 'bg-emerald-500/15 text-emerald-400 border-emerald-500/30'
                                    : 'bg-rose-500/15 text-rose-400 border-rose-500/30'
                                }`}
                              >
                                {testRes.status === 'ok' ? `● Online • ${testRes.latency_ms}ms` : '● Offline'}
                              </span>
                            )}
                          </div>

                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => handleTestProvider(prov.id, prov.env_key)}
                              disabled={testingProvider === prov.id}
                              className="flex items-center gap-1 px-2.5 py-1 rounded-lg bg-[var(--accent-primary-soft)] text-[var(--accent-primary)] border border-[var(--border-subtle)] text-[10px] font-bold cursor-pointer disabled:opacity-50"
                            >
                              <Zap size={11} />
                              <span>{testingProvider === prov.id ? 'Testing...' : 'Test Live'}</span>
                            </button>
                            {prov.is_set && (apiConfig?.can_reveal_secrets || adminSession?.role === 'super_admin') && (
                              <button
                                type="button"
                                onClick={() => handleRevealDbKeyToggle(prov.env_key)}
                                disabled={revealingDbKey === prov.env_key}
                                className="flex items-center gap-1 px-2 py-1 rounded-lg bg-[var(--input-bg)] text-[var(--text-primary)] border border-[var(--border-subtle)] text-[10px] font-bold cursor-pointer disabled:opacity-50"
                                title="Super Admin: View decrypted key from DB"
                              >
                                {revealedDbKeys[prov.env_key] !== undefined ? <EyeOff size={11} /> : <Eye size={11} />}
                                <span>{revealedDbKeys[prov.env_key] !== undefined ? 'Hide' : 'View'}</span>
                              </button>
                            )}
                            {prov.is_set && (
                              <button
                                type="button"
                                onClick={() => handleClearApiKey(prov.env_key)}
                                className="px-2 py-1 rounded-lg bg-rose-500/10 text-rose-400 border border-rose-500/30 text-[10px] font-bold cursor-pointer"
                              >
                                Clear
                              </button>
                            )}
                          </div>
                        </div>

                        {revealedDbKeys[prov.env_key] !== undefined && (
                          <div className="text-[11px] font-mono px-2.5 py-1.5 rounded-lg bg-emerald-500/10 border border-emerald-500/30 text-emerald-300 break-all select-all">
                            DB Plaintext: {revealedDbKeys[prov.env_key]}
                          </div>
                        )}

                        <div className="relative flex items-center">
                          <input
                            type={isRevealed ? 'text' : 'password'}
                            value={apiDraft[prov.env_key] ?? ''}
                            onChange={(e) => setApiDraft((prev) => ({ ...prev, [prov.env_key]: e.target.value }))}
                            placeholder={prov.is_set ? `Enter new ${prov.env_key} to replace` : `Paste ${prov.env_key}`}
                            className="w-full px-3 py-2 pr-9 bg-[var(--input-bg)] border border-[var(--border-subtle)] rounded-xl text-xs font-mono focus:outline-none focus:border-[var(--accent-primary)]"
                          />
                          <button
                            type="button"
                            onClick={() => setRevealedKeys((prev) => ({ ...prev, [prov.env_key]: !prev[prov.env_key] }))}
                            className="absolute right-2.5 text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
                          >
                            {isRevealed ? <EyeOff size={14} /> : <Eye size={14} />}
                          </button>
                        </div>

                        {prov.id === 'nvidia_nim' && (
                          <input
                            type="text"
                            value={apiDraft.NVIDIA_NIM_BASE_URL ?? prov.base_url ?? ''}
                            onChange={(e) => setApiDraft((prev) => ({ ...prev, NVIDIA_NIM_BASE_URL: e.target.value }))}
                            placeholder="https://integrate.api.nvidia.com/v1"
                            className="w-full px-3 py-1.5 bg-[var(--input-bg)] border border-[var(--border-subtle)] rounded-xl text-[11px] font-mono text-[var(--text-secondary)] focus:outline-none focus:border-[var(--accent-primary)]"
                          />
                        )}

                        {testRes && (
                          <div
                            className={`text-[11px] font-mono px-2.5 py-1.5 rounded-lg border ${
                              testRes.status === 'ok'
                                ? 'bg-emerald-500/10 text-emerald-400 border-emerald-500/30'
                                : 'bg-rose-500/10 text-rose-400 border-rose-500/30'
                            }`}
                          >
                            {testRes.status === 'ok' ? 'PASS' : 'FAIL'} ({testRes.latency_ms} ms): {testRes.detail}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>

              {/* Storage & Rate Limits */}
              <div className="space-y-6">
                <div className="glass-panel p-5 space-y-4">
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-3">
                    <div className="flex items-center gap-2">
                      <Database size={18} className="text-[var(--accent-primary)]" />
                      <div>
                        <div className="flex flex-wrap items-center gap-2">
                          <h2 className="text-sm font-extrabold">Cloudinary Object Storage</h2>
                          {apiTestResults.cloudinary && (
                            <span
                              className={`px-2 py-0.5 rounded-full text-[9px] font-mono font-bold border ${
                                apiTestResults.cloudinary.status === 'ok'
                                  ? 'bg-emerald-500/15 text-emerald-400 border-emerald-500/30'
                                  : 'bg-rose-500/15 text-rose-400 border-rose-500/30'
                              }`}
                            >
                              {apiTestResults.cloudinary.status === 'ok'
                                ? `● Online • ${apiTestResults.cloudinary.latency_ms}ms`
                                : '● Offline'}
                            </span>
                          )}
                        </div>
                        <p className="text-[10px] text-[var(--text-secondary)]">Used for institutional document storage</p>
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => handleTestProvider('cloudinary')}
                      disabled={testingProvider === 'cloudinary'}
                      className="flex items-center gap-1 px-2.5 py-1 rounded-lg bg-[var(--accent-primary-soft)] text-[var(--accent-primary)] border border-[var(--border-subtle)] text-[10px] font-bold cursor-pointer"
                    >
                      <Zap size={11} />
                      <span>{testingProvider === 'cloudinary' ? 'Testing...' : 'Test Cloudinary'}</span>
                    </button>
                  </div>

                  <div className="space-y-3">
                    <div className="space-y-1">
                      <label className="text-[11px] font-bold uppercase text-[var(--text-secondary)]">Cloud Name</label>
                      <input
                        type="text"
                        value={apiDraft.CLOUDINARY_CLOUD_NAME ?? apiConfig?.cloudinary.cloud_name ?? ''}
                        onChange={(e) => setApiDraft((prev) => ({ ...prev, CLOUDINARY_CLOUD_NAME: e.target.value }))}
                        placeholder="Cloud name"
                        className="w-full px-3 py-2 bg-[var(--input-bg)] border border-[var(--border-subtle)] rounded-xl text-xs font-mono focus:outline-none focus:border-[var(--accent-primary)]"
                      />
                    </div>
                    <div className="space-y-1">
                      <label className="text-[11px] font-bold uppercase text-[var(--text-secondary)]">
                        API Key {apiConfig?.cloudinary.api_key_set && `(${apiConfig.cloudinary.api_key_masked})`}
                      </label>
                      <input
                        type="password"
                        value={apiDraft.CLOUDINARY_API_KEY ?? ''}
                        onChange={(e) => setApiDraft((prev) => ({ ...prev, CLOUDINARY_API_KEY: e.target.value }))}
                        placeholder="Enter new Cloudinary API key"
                        className="w-full px-3 py-2 bg-[var(--input-bg)] border border-[var(--border-subtle)] rounded-xl text-xs font-mono focus:outline-none focus:border-[var(--accent-primary)]"
                      />
                    </div>
                    <div className="space-y-1">
                      <label className="text-[11px] font-bold uppercase text-[var(--text-secondary)]">
                        API Secret {apiConfig?.cloudinary.api_secret_set && `(${apiConfig.cloudinary.api_secret_masked})`}
                      </label>
                      <input
                        type="password"
                        value={apiDraft.CLOUDINARY_API_SECRET ?? ''}
                        onChange={(e) => setApiDraft((prev) => ({ ...prev, CLOUDINARY_API_SECRET: e.target.value }))}
                        placeholder="Enter new Cloudinary API secret"
                        className="w-full px-3 py-2 bg-[var(--input-bg)] border border-[var(--border-subtle)] rounded-xl text-xs font-mono focus:outline-none focus:border-[var(--accent-primary)]"
                      />
                    </div>

                    {apiTestResults.cloudinary && (
                      <div
                        className={`text-[11px] font-mono px-2.5 py-1.5 rounded-lg border ${
                          apiTestResults.cloudinary.status === 'ok'
                            ? 'bg-emerald-500/10 text-emerald-400 border-emerald-500/30'
                            : 'bg-rose-500/10 text-rose-400 border-rose-500/30'
                        }`}
                      >
                        {apiTestResults.cloudinary.status === 'ok' ? 'PASS' : 'FAIL'} ({apiTestResults.cloudinary.latency_ms} ms):{' '}
                        {apiTestResults.cloudinary.detail}
                      </div>
                    )}
                  </div>
                </div>

                {/* Hosted Redis Cache & Rate Limiter Card */}
                <div className="glass-panel p-5 space-y-4">
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-3">
                    <div className="flex items-center gap-2 min-w-0">
                      <Zap size={18} className="text-[var(--accent-primary)] shrink-0" />
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <h2 className="text-sm font-extrabold">Hosted Redis (Upstash / Cache)</h2>
                          <span
                            className={`px-2 py-0.5 rounded-full text-[9px] font-mono font-bold border ${
                              apiConfig?.redis?.is_set
                                ? 'bg-emerald-500/15 text-emerald-400 border-emerald-500/30'
                                : 'bg-amber-500/15 text-amber-400 border-amber-500/30'
                            }`}
                          >
                            {apiConfig?.redis?.is_set
                              ? `${apiConfig.redis.is_hosted ? 'Cloud' : 'Local'}${apiConfig.redis.tls ? ' TLS' : ''}`
                              : 'Not Configured'}
                          </span>
                          {apiTestResults.redis && (
                            <span
                              className={`px-2 py-0.5 rounded-full text-[9px] font-mono font-bold border ${
                                apiTestResults.redis.status === 'ok'
                                  ? 'bg-emerald-500/15 text-emerald-400 border-emerald-500/30'
                                  : 'bg-rose-500/15 text-rose-400 border-rose-500/30'
                              }`}
                            >
                              {apiTestResults.redis.status === 'ok'
                                ? `● Online • ${apiTestResults.redis.latency_ms}ms`
                                : '● Offline'}
                            </span>
                          )}
                        </div>
                        <p className="text-[10px] text-[var(--text-secondary)] truncate">
                          {apiConfig?.redis?.is_set
                            ? `Active: ${apiConfig.redis.masked_url}`
                            : 'Configure Upstash rediss:// URL for hosted caching & rate limiting'}
                        </p>
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => handleTestProvider('redis', 'REDIS_URL')}
                        disabled={testingProvider === 'redis'}
                        className="flex items-center gap-1 px-2.5 py-1 rounded-lg bg-[var(--accent-primary-soft)] text-[var(--accent-primary)] border border-[var(--border-subtle)] text-[10px] font-bold cursor-pointer disabled:opacity-50"
                      >
                        <Zap size={11} />
                        <span>{testingProvider === 'redis' ? 'Testing...' : 'Test Live'}</span>
                      </button>
                      {apiConfig?.redis?.is_set && (apiConfig?.can_reveal_secrets || adminSession?.role === 'super_admin') && (
                        <button
                          type="button"
                          onClick={() => handleRevealDbKeyToggle('REDIS_URL')}
                          disabled={revealingDbKey === 'REDIS_URL'}
                          className="flex items-center gap-1 px-2 py-1 rounded-lg bg-[var(--input-bg)] text-[var(--text-primary)] border border-[var(--border-subtle)] text-[10px] font-bold cursor-pointer disabled:opacity-50"
                          title="Super Admin: View decrypted REDIS_URL from DB"
                        >
                          {revealedDbKeys.REDIS_URL !== undefined ? <EyeOff size={11} /> : <Eye size={11} />}
                          <span>{revealedDbKeys.REDIS_URL !== undefined ? 'Hide' : 'View'}</span>
                        </button>
                      )}
                      {apiConfig?.redis?.is_set && (
                        <button
                          type="button"
                          onClick={() => handleClearApiKey('REDIS_URL')}
                          className="px-2 py-1 rounded-lg bg-rose-500/10 text-rose-400 border border-rose-500/30 text-[10px] font-bold cursor-pointer"
                        >
                          Clear
                        </button>
                      )}
                    </div>
                  </div>

                  <div className="space-y-2.5">
                    {revealedDbKeys.REDIS_URL !== undefined && (
                      <div className="text-[11px] font-mono px-2.5 py-1.5 rounded-lg bg-emerald-500/10 border border-emerald-500/30 text-emerald-300 break-all select-all">
                        DB Plaintext: {revealedDbKeys.REDIS_URL}
                      </div>
                    )}
                    <div className="relative flex items-center">
                      <input
                        type={revealedKeys.REDIS_URL ? 'text' : 'password'}
                        value={apiDraft.REDIS_URL ?? ''}
                        onChange={(e) => setApiDraft((prev) => ({ ...prev, REDIS_URL: e.target.value }))}
                        placeholder={
                          apiConfig?.redis?.is_set
                            ? 'Enter new REDIS_URL (rediss://...) to replace'
                            : 'Paste Upstash REDIS_URL (rediss://default:...@host:6379)'
                        }
                        className="w-full px-3 py-2 pr-9 bg-[var(--input-bg)] border border-[var(--border-subtle)] rounded-xl text-xs font-mono focus:outline-none focus:border-[var(--accent-primary)]"
                      />
                      <button
                        type="button"
                        onClick={() => setRevealedKeys((prev) => ({ ...prev, REDIS_URL: !prev.REDIS_URL }))}
                        className="absolute right-2.5 text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
                      >
                        {revealedKeys.REDIS_URL ? <EyeOff size={14} /> : <Eye size={14} />}
                      </button>
                    </div>

                    {apiTestResults.redis && (
                      <div
                        className={`text-[11px] font-mono px-2.5 py-1.5 rounded-lg border ${
                          apiTestResults.redis.status === 'ok'
                            ? 'bg-emerald-500/10 text-emerald-400 border-emerald-500/30'
                            : 'bg-rose-500/10 text-rose-400 border-rose-500/30'
                        }`}
                      >
                        {apiTestResults.redis.status === 'ok' ? 'PASS' : 'FAIL'} ({apiTestResults.redis.latency_ms} ms):{' '}
                        {apiTestResults.redis.detail}
                      </div>
                    )}
                  </div>
                </div>

                <div className="glass-panel p-5 space-y-4">
                  <div className="border-b border-[var(--border-subtle)] pb-2.5">
                    <h2 className="text-sm font-extrabold">AI Orchestrator Rate Limit</h2>
                    <p className="text-[10px] text-[var(--text-secondary)]">
                      Maximum AI requests per minute per institution
                    </p>
                  </div>
                  <div className="space-y-1">
                    <label className="text-[11px] font-bold uppercase text-[var(--text-secondary)]">
                      Requests Per Minute
                    </label>
                    <input
                      type="number"
                      min={1}
                      max={10000}
                      value={rateLimitDraft}
                      onChange={(e) => {
                        isRateLimitDirtyRef.current = true;
                        setRateLimitDraft(Number(e.target.value) || 100);
                      }}
                      className="w-full px-3 py-2 bg-[var(--input-bg)] border border-[var(--border-subtle)] rounded-xl text-xs font-mono focus:outline-none focus:border-[var(--accent-primary)]"
                    />
                  </div>
                  <div className="pt-2 border-t border-[var(--border-subtle)] space-y-2">
                    <label className="text-[10px] font-bold uppercase text-[var(--text-secondary)]">
                      Add New / Custom API Key to DB Vault (Optional)
                    </label>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      <input
                        type="text"
                        value={customKeyName}
                        onChange={(e) => setCustomKeyName(e.target.value)}
                        placeholder="KEY_NAME (e.g. OPENAI_API_KEY)"
                        className="px-3 py-2 bg-[var(--input-bg)] border border-[var(--border-subtle)] rounded-xl text-xs font-mono focus:outline-none focus:border-[var(--accent-primary)]"
                      />
                      <input
                        type="password"
                        value={customKeyValue}
                        onChange={(e) => setCustomKeyValue(e.target.value)}
                        placeholder="Paste secret key value"
                        className="px-3 py-2 bg-[var(--input-bg)] border border-[var(--border-subtle)] rounded-xl text-xs font-mono focus:outline-none focus:border-[var(--accent-primary)]"
                      />
                    </div>
                  </div>
                  <button
                    type="submit"
                    disabled={isSavingApis}
                    className="w-full flex items-center justify-center gap-2 py-3 rounded-xl bg-[var(--accent-primary)] text-[var(--text-inverse)] font-bold text-xs shadow-lg hover:opacity-95 cursor-pointer disabled:opacity-50"
                  >
                    <Save size={15} />
                    <span>{isSavingApis ? 'Encrypting & Saving to DB...' : 'Save & Apply DB Key Configuration Live'}</span>
                  </button>
                </div>
              </div>
            </div>

            <div className="glass-panel p-5 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-3">
                <div className="flex items-center gap-2">
                  <KeyRound size={18} className="text-[var(--accent-primary)]" />
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="text-sm font-extrabold">JWT Security &amp; App Runtime Settings (`api-env`)</h2>
                      <span
                        className={`px-2 py-0.5 rounded-full text-[9px] font-mono font-bold border ${
                          apiConfig?.can_edit_core_settings || adminSession?.role === 'super_admin'
                            ? 'bg-emerald-500/15 text-emerald-400 border-emerald-500/30'
                            : 'bg-amber-500/15 text-amber-400 border-amber-500/30'
                        }`}
                      >
                        {apiConfig?.can_edit_core_settings || adminSession?.role === 'super_admin'
                          ? 'Super Admin Editable'
                          : 'View Only (Super Admin required to change)'}
                      </span>
                    </div>
                    <p className="text-[10px] text-[var(--text-secondary)]">
                      Stored encrypted in Supabase `api-env` (removed from `.env`). Only Super Admin can modify or reveal secrets.
                    </p>
                  </div>
                </div>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-3.5">
                <div className="md:col-span-2 space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <label className="text-[10px] font-bold uppercase text-[var(--text-secondary)]">
                      JWT_SECRET_KEY{' '}
                      {apiConfig?.jwt?.secret_set ? `(${apiConfig.jwt.secret_masked})` : ''}
                    </label>
                    {apiConfig?.jwt?.secret_set && (apiConfig?.can_reveal_secrets || adminSession?.role === 'super_admin') && (
                      <button
                        type="button"
                        onClick={() => handleRevealDbKeyToggle('JWT_SECRET_KEY')}
                        disabled={revealingDbKey === 'JWT_SECRET_KEY'}
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-[var(--input-bg)] border border-[var(--border-subtle)] text-[10px] font-bold cursor-pointer"
                      >
                        {revealedDbKeys.JWT_SECRET_KEY !== undefined ? <EyeOff size={10} /> : <Eye size={10} />}
                        <span>{revealedDbKeys.JWT_SECRET_KEY !== undefined ? 'Hide' : 'View'}</span>
                      </button>
                    )}
                  </div>
                  {revealedDbKeys.JWT_SECRET_KEY !== undefined && (
                    <div className="text-[11px] font-mono px-2.5 py-1 rounded-lg bg-emerald-500/10 border border-emerald-500/30 text-emerald-300 break-all select-all">
                      DB Plaintext: {revealedDbKeys.JWT_SECRET_KEY}
                    </div>
                  )}
                  <input
                    type={revealedKeys.JWT_SECRET_KEY ? 'text' : 'password'}
                    disabled={!(apiConfig?.can_edit_core_settings || adminSession?.role === 'super_admin')}
                    value={apiDraft.JWT_SECRET_KEY ?? ''}
                    onChange={(e) => setApiDraft((prev) => ({ ...prev, JWT_SECRET_KEY: e.target.value }))}
                    placeholder="Enter new JWT_SECRET_KEY (Super Admin)"
                    className="w-full px-3 py-2 bg-[var(--input-bg)] border border-[var(--border-subtle)] rounded-xl text-xs font-mono focus:outline-none focus:border-[var(--accent-primary)] disabled:opacity-60"
                  />
                </div>

                <div className="space-y-1">
                  <label className="text-[10px] font-bold uppercase text-[var(--text-secondary)]">JWT_ALGORITHM</label>
                  <select
                    disabled={!(apiConfig?.can_edit_core_settings || adminSession?.role === 'super_admin')}
                    value={apiDraft.JWT_ALGORITHM ?? apiConfig?.jwt?.algorithm ?? 'HS256'}
                    onChange={(e) => setApiDraft((prev) => ({ ...prev, JWT_ALGORITHM: e.target.value }))}
                    className="w-full px-3 py-2 bg-[var(--input-bg)] border border-[var(--border-subtle)] rounded-xl text-xs font-mono focus:outline-none focus:border-[var(--accent-primary)] disabled:opacity-60"
                  >
                    <option value="HS256">HS256</option>
                    <option value="HS384">HS384</option>
                    <option value="HS512">HS512</option>
                  </select>
                </div>

                <div className="space-y-1">
                  <label className="text-[10px] font-bold uppercase text-[var(--text-secondary)]">
                    JWT_ACCESS_TOKEN_EXPIRE_MINUTES
                  </label>
                  <input
                    type="number"
                    min={1}
                    disabled={!(apiConfig?.can_edit_core_settings || adminSession?.role === 'super_admin')}
                    value={apiDraft.JWT_ACCESS_TOKEN_EXPIRE_MINUTES ?? String(apiConfig?.jwt?.access_token_expire_minutes ?? 525600)}
                    onChange={(e) => setApiDraft((prev) => ({ ...prev, JWT_ACCESS_TOKEN_EXPIRE_MINUTES: e.target.value }))}
                    className="w-full px-3 py-2 bg-[var(--input-bg)] border border-[var(--border-subtle)] rounded-xl text-xs font-mono focus:outline-none focus:border-[var(--accent-primary)] disabled:opacity-60"
                  />
                </div>

                <div className="space-y-1">
                  <label className="text-[10px] font-bold uppercase text-[var(--text-secondary)]">
                    JWT_REFRESH_TOKEN_EXPIRE_DAYS
                  </label>
                  <input
                    type="number"
                    min={1}
                    disabled={!(apiConfig?.can_edit_core_settings || adminSession?.role === 'super_admin')}
                    value={apiDraft.JWT_REFRESH_TOKEN_EXPIRE_DAYS ?? String(apiConfig?.jwt?.refresh_token_expire_days ?? 365)}
                    onChange={(e) => setApiDraft((prev) => ({ ...prev, JWT_REFRESH_TOKEN_EXPIRE_DAYS: e.target.value }))}
                    className="w-full px-3 py-2 bg-[var(--input-bg)] border border-[var(--border-subtle)] rounded-xl text-xs font-mono focus:outline-none focus:border-[var(--accent-primary)] disabled:opacity-60"
                  />
                </div>

                <div className="space-y-1">
                  <label className="text-[10px] font-bold uppercase text-[var(--text-secondary)]">APP_ENV</label>
                  <select
                    disabled={!(apiConfig?.can_edit_core_settings || adminSession?.role === 'super_admin')}
                    value={apiDraft.APP_ENV ?? apiConfig?.app_settings?.app_env ?? 'development'}
                    onChange={(e) => setApiDraft((prev) => ({ ...prev, APP_ENV: e.target.value }))}
                    className="w-full px-3 py-2 bg-[var(--input-bg)] border border-[var(--border-subtle)] rounded-xl text-xs font-mono focus:outline-none focus:border-[var(--accent-primary)] disabled:opacity-60"
                  >
                    <option value="development">development</option>
                    <option value="staging">staging</option>
                    <option value="production">production</option>
                  </select>
                </div>

                <div className="space-y-1">
                  <label className="text-[10px] font-bold uppercase text-[var(--text-secondary)]">APP_HOST</label>
                  <input
                    type="text"
                    disabled={!(apiConfig?.can_edit_core_settings || adminSession?.role === 'super_admin')}
                    value={apiDraft.APP_HOST ?? apiConfig?.app_settings?.app_host ?? '0.0.0.0'}
                    onChange={(e) => setApiDraft((prev) => ({ ...prev, APP_HOST: e.target.value }))}
                    className="w-full px-3 py-2 bg-[var(--input-bg)] border border-[var(--border-subtle)] rounded-xl text-xs font-mono focus:outline-none focus:border-[var(--accent-primary)] disabled:opacity-60"
                  />
                </div>

                <div className="space-y-1">
                  <label className="text-[10px] font-bold uppercase text-[var(--text-secondary)]">APP_PORT</label>
                  <input
                    type="number"
                    min={1}
                    max={65535}
                    disabled={!(apiConfig?.can_edit_core_settings || adminSession?.role === 'super_admin')}
                    value={apiDraft.APP_PORT ?? String(apiConfig?.app_settings?.app_port ?? 8000)}
                    onChange={(e) => setApiDraft((prev) => ({ ...prev, APP_PORT: e.target.value }))}
                    className="w-full px-3 py-2 bg-[var(--input-bg)] border border-[var(--border-subtle)] rounded-xl text-xs font-mono focus:outline-none focus:border-[var(--accent-primary)] disabled:opacity-60"
                  />
                </div>
              </div>
            </div>

            <DbVaultEncryptionPanel
              policy={apiConfig?.encryption_policy}
              vaultKeys={apiConfig?.vault_keys || []}
              canRevealSecrets={!!(apiConfig?.can_reveal_secrets || adminSession?.role === 'super_admin')}
              revealedValues={revealedDbKeys}
              revealingKey={revealingDbKey}
              onRevealToggle={handleRevealDbKeyToggle}
              onApplyPolicy={handleApplyEncryptionPolicy}
              onRotateNow={handleRotateKeysNow}
              isUpdatingPolicy={isUpdatingEncryption}
              isRotating={isRotatingKeys}
            />
          </form>
        )}
      </main>
    </div>
  );
};

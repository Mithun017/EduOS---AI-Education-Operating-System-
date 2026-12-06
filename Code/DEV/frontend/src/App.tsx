import { useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate, Routes, Route, Navigate } from 'react-router-dom';
import { useEduOSStore } from './store/store';
import {
  refreshAuthSession,
  checkInRoomTeacher,
  fetchSavedCanvasHistory,
  deleteSavedCanvasHistory,
  logoutUserSession,
} from './lib/api';
import { TeacherAssistant } from './features/teacher-assistant/TeacherAssistant';
import { StudentAssistant } from './features/student-assistant/StudentAssistant';
import { FloatingChatWidget } from './features/chat/FloatingChatWidget';
import { ShareClassModal } from './features/canvas/ShareClassModal';
import { JoinClassModal } from './features/canvas/JoinClassModal';
import { EndClassModal } from './features/canvas/EndClassModal';
import { LoginModal } from './features/auth/LoginModal';
import { AdminPage } from './features/admin/AdminPage';
import type { AppHeaderControls } from './features/canvas/WorkspaceHeader';
import {
  PlusCircle,
  Trash2,
  History,
  FolderOpen,
  X
} from 'lucide-react';

function App() {
  const location = useLocation();
  const navigate = useNavigate();

  const {
    user,
    setUser,
    viewMode,
    setViewMode,
    theme,
    savedCanvasHistory,
    setSavedCanvasHistory,
    deleteCanvasFromHistory,
    loadCanvasSession,
    roomId,
    roomCode,
    roomRole,
    setRoomSession,
    roomWsSend
  } = useEduOSStore();

  const [sidebarOpen, setSidebarOpen] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth >= 768 : true
  );
  const [isShareModalOpen, setIsShareModalOpen] = useState(false);
  const [isJoinModalOpen, setIsJoinModalOpen] = useState(false);
  const [isEndClassModalOpen, setIsEndClassModalOpen] = useState(false);
  const [isLoginModalOpen, setIsLoginModalOpen] = useState(false);
  const [pendingJoinRoomId, setPendingJoinRoomId] = useState<string | null>(null);
  const [pendingJoinRoomSecret, setPendingJoinRoomSecret] = useState<string | null>(null);
  const confirmedJoinKeyRef = useRef<string | null>(null);
  const isCreatingRoomRef = useRef(false);

  const handleConfirmEndClass = (title: string, saveCanvas: boolean) => {
    if (roomWsSend) {
      roomWsSend({
        type: 'complete_session',
        title: title,
        save_requested: saveCanvas
      });
    }

    setRoomSession({ roomId: null, roomSecret: null });
    localStorage.removeItem('eduos_student_name');
    setIsEndClassModalOpen(false);
  };

  // Sync route path with viewMode and handle query parameters
  useEffect(() => {
    const pathname = location.pathname;
    const params = new URLSearchParams(location.search);
    const roomParam = params.get('room');
    const secretParam = params.get('secret');
    const codeParam = params.get('code');

    if (pathname === '/admin') {
      return;
    }

    if (pathname === '/student' || pathname === '/join' || roomParam) {
      if (viewMode !== 'student') setViewMode('student');

      if (roomParam && secretParam) {
        const storeState = useEduOSStore.getState();
        const currentUser = storeState.user;
        const linkKey = `${roomParam}:${secretParam}`;
        setPendingJoinRoomId(roomParam);
        setPendingJoinRoomSecret(secretParam);

        const alreadyVerifiedInStore =
          storeState.roomId === roomParam &&
          storeState.roomSecret === secretParam &&
          storeState.roomRole === 'student';

        if (
          currentUser?.role === 'student' &&
          currentUser?.token &&
          (confirmedJoinKeyRef.current === linkKey || alreadyVerifiedInStore)
        ) {
          confirmedJoinKeyRef.current = linkKey;
          setRoomSession({
            roomId: roomParam,
            roomCode: codeParam || storeState.roomCode || 'CLASSROOM',
            roomSecret: secretParam,
            roomRole: 'student',
            studentDisplayName: currentUser.fullName
          });
          setIsJoinModalOpen(false);
        } else {
          setRoomSession({
            roomId: null,
            roomCode: codeParam || 'CLASSROOM',
            roomSecret: secretParam,
            roomRole: 'student',
            studentDisplayName: currentUser?.role === 'student' ? currentUser.fullName : 'Student'
          });
          setIsJoinModalOpen(true);
        }
      }
    } else if (pathname === '/room') {
      if (viewMode !== 'teacher') setViewMode('teacher');
      const currentUser = useEduOSStore.getState().user;
      if (
        !currentUser ||
        currentUser.token === 'jwt-token-val-12345' ||
        currentUser.fullName === 'Prof. Sarah Jenkins'
      ) {
        if (currentUser) setUser(null);
        setIsLoginModalOpen(true);
      }
      if (roomRole !== 'teacher') setRoomSession({ roomId, roomRole: 'teacher' });
    } else if (pathname === '/login') {
      setIsLoginModalOpen(true);
    }
  }, [location.pathname, location.search]);

  // Theme attribute handler
  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
  }, [theme]);

  // Keep real main-app & student JWT sessions fresh (365-day rolling renewal)
  useEffect(() => {
    const token = user?.token;
    if (
      !token ||
      token.startsWith('jwt-token') ||
      token.startsWith('mock') ||
      token === 'demo-token'
    ) {
      return;
    }

    let cancelled = false;
    const renew = async () => {
      const latestUser = useEduOSStore.getState().user;
      if (!latestUser?.token || latestUser.token.startsWith('jwt-token')) return;
      try {
        const refreshed = await refreshAuthSession(latestUser.token);
        if (cancelled) return;
        setUser({
          ...latestUser,
          token: refreshed.access_token,
          role: refreshed.role || latestUser.role,
          fullName: refreshed.room_number || refreshed.full_name || latestUser.fullName,
          institutionId: refreshed.institution_id || latestUser.institutionId,
          email: refreshed.email || latestUser.email,
          roomNumber: refreshed.room_number || latestUser.roomNumber,
          activeTeacherEmail: refreshed.active_teacher_email || undefined,
          activeTeacherName: refreshed.active_teacher_name || undefined,
          activeTeacherExpiresAt: refreshed.active_teacher_expires_at
            ? Date.parse(refreshed.active_teacher_expires_at)
            : undefined,
        });
      } catch (err: any) {
        if (!cancelled && err?.status === 401) {
          // Clear stale/expired JWT (e.g. old 30-min tokens from before 365-day update)
          setUser(null);
        }
      }
    };

    renew();
    const timer = setInterval(renew, 6 * 60 * 60 * 1000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [user?.email, user?.role]);

  // Hydrate Saved Canvas History from Supabase on login/session change
  useEffect(() => {
    const token = useEduOSStore.getState().user?.token;
    if (!token || token === 'demo-token' || token.startsWith('mock')) {
      return;
    }
    let cancelled = false;
    fetchSavedCanvasHistory(token)
      .then((serverNotes) => {
        if (cancelled) return;
        setSavedCanvasHistory(
          serverNotes.map((n) => ({
            id: n.id,
            title: n.title,
            timestamp: n.timestamp,
            objects: Array.isArray(n.objects) ? n.objects : [],
            objectCount:
              typeof n.objectCount === 'number'
                ? n.objectCount
                : Array.isArray(n.objects)
                  ? n.objects.length
                  : 0,
          }))
        );
      })
      .catch((err) => {
        console.warn("Could not hydrate canvas history from backend:", err);
      });
    return () => {
      cancelled = true;
    };
  }, [user?.email, user?.role, setSavedCanvasHistory]);

  // Auto-clear temporary teacher mail ID from a Room session after 1 hour
  useEffect(() => {
    if (user?.role !== 'room' || !user.activeTeacherEmail) return;

    const ONE_HOUR_MS = 60 * 60 * 1000;
    const expiresAt = user.activeTeacherExpiresAt;
    if (!expiresAt) {
      setUser({
        ...user,
        activeTeacherExpiresAt: Date.now() + ONE_HOUR_MS,
      });
      return;
    }

    const clearExpiredTeacher = async () => {
      const latestUser = useEduOSStore.getState().user;
      if (!latestUser || latestUser.role !== 'room' || !latestUser.activeTeacherEmail) return;
      try {
        const res = await checkInRoomTeacher(latestUser.token, '');
        setUser({
          ...latestUser,
          token: res.access_token,
          activeTeacherEmail: undefined,
          activeTeacherName: undefined,
          activeTeacherExpiresAt: undefined,
        });
      } catch {
        setUser({
          ...latestUser,
          activeTeacherEmail: undefined,
          activeTeacherName: undefined,
          activeTeacherExpiresAt: undefined,
        });
      }
    };

    const remainingMs = expiresAt - Date.now();
    if (remainingMs <= 0) {
      clearExpiredTeacher();
      return;
    }

    const timeout = setTimeout(clearExpiredTeacher, remainingMs);
    return () => clearTimeout(timeout);
  }, [user?.role, user?.activeTeacherEmail, user?.activeTeacherExpiresAt]);

  const handleLogout = () => {
    const currentToken = user?.token;
    confirmedJoinKeyRef.current = null;
    void logoutUserSession(currentToken);
    setUser(null);
    setSavedCanvasHistory([]);
    localStorage.removeItem('eduos_student_name');
    setRoomSession({ roomId: null, roomSecret: null });
    setIsJoinModalOpen(false);
    setIsLoginModalOpen(true);
    navigate('/login');
  };

  const handleOpenShareClass = async (openModal: boolean = true) => {
    const currentRoom = useEduOSStore.getState();
    if (isCreatingRoomRef.current) return;
    isCreatingRoomRef.current = true;

    const currentUser = currentRoom.user;
    const roomLabel = currentUser?.roomNumber || (currentUser?.role === 'room' ? currentUser.fullName : undefined);

    try {
      const res = await fetch('/api/v1/classroom/create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          room_id: currentRoom.roomId || undefined,
          room_number: roomLabel,
          room_code: roomLabel,
          institution_id: currentUser?.institutionId || 'demo-inst-001',
          teacher_email: currentUser?.activeTeacherEmail || (currentUser?.role === 'teacher' ? currentUser.email : undefined),
          teacher_name: currentUser?.activeTeacherName || (currentUser?.role === 'teacher' ? currentUser.fullName : undefined),
        })
      });
      const data = await res.json();
      if (data.status === 'success') {
        setRoomSession({
          roomId: data.room_id,
          roomCode: data.room_code,
          roomSecret: data.secret_token,
          roomRole: 'teacher'
        });
        if (openModal) setIsShareModalOpen(true);
      }
    } catch (e) {
      console.warn("Classroom HTTP create failed, using client room generation", e);
      if (currentRoom.roomId && currentRoom.roomSecret) {
        if (openModal) setIsShareModalOpen(true);
      } else {
        const fallbackRoomId = `room-${Math.random().toString(36).substring(2, 8)}`;
        const fallbackSecret = `sec-${Math.random().toString(36).substring(2, 12)}`;
        const fallbackCode = roomLabel || `ROOM-${Math.random().toString(36).substring(2, 6).toUpperCase()}`;
        setRoomSession({
          roomId: fallbackRoomId,
          roomCode: fallbackCode,
          roomSecret: fallbackSecret,
          roomRole: 'teacher'
        });
        if (openModal) setIsShareModalOpen(true);
      }
    } finally {
      isCreatingRoomRef.current = false;
    }
  };

  const handleJoinClassSubmit = (displayName: string) => {
    if (!pendingJoinRoomId || !pendingJoinRoomSecret) return;

    confirmedJoinKeyRef.current = `${pendingJoinRoomId}:${pendingJoinRoomSecret}`;
    const existingCode = useEduOSStore.getState().roomCode || 'CLASSROOM';

    setRoomSession({
      roomId: pendingJoinRoomId,
      roomCode: existingCode,
      roomSecret: pendingJoinRoomSecret,
      roomRole: 'student',
      studentDisplayName: displayName
    });
    setViewMode('student');
    setIsJoinModalOpen(false);
    navigate(`/student?room=${pendingJoinRoomId}&secret=${pendingJoinRoomSecret}&code=${encodeURIComponent(existingCode)}`);
  };

  if (location.pathname === '/admin') {
    return <AdminPage />;
  }

  const appControls: AppHeaderControls = {
    sidebarOpen,
    onToggleSidebar: () => setSidebarOpen(!sidebarOpen),
    onOpenShareClass: () => {
      handleOpenShareClass(true);
    },
    onOpenLogin: () => setIsLoginModalOpen(true),
    onLogout: handleLogout,
  };

  return (
    <div className="flex flex-col h-dvh max-h-dvh w-full max-w-[100vw] overflow-hidden bg-[var(--bg-app)] text-[var(--text-primary)] transition-colors duration-300">
      {/* Main Workspace Layout (full height; all controls merged into workspace top bar) */}
      <main className="flex-1 flex overflow-hidden p-2 sm:p-3 gap-2 md:gap-3 transition-all duration-300 relative min-h-0">
        {/* Mobile Backdrop Overlay */}
        {sidebarOpen && (
          <div
            onClick={() => setSidebarOpen(false)}
            className="fixed inset-0 z-40 bg-black/60 backdrop-blur-xs md:hidden animate-fade-in"
          />
        )}

        {/* Collapsible Left Side Panel: Saved Whiteboard History */}
        <div
          className={`transition-all duration-300 flex flex-col gap-3 shrink-0 h-full max-h-full overflow-y-auto scrollbar-thin z-50 ${
            sidebarOpen
              ? 'fixed inset-y-0 left-0 w-72 p-3 bg-[var(--bg-app)] shadow-2xl md:relative md:inset-auto md:w-64 lg:w-72 md:p-0 md:bg-transparent md:shadow-none opacity-100'
              : 'w-0 opacity-0 overflow-hidden pointer-events-none p-0 border-0'
          }`}
        >
          <div className="glass-panel p-3.5 space-y-3 flex-1 flex flex-col min-h-0">
            {/* Header */}
            <div className="flex items-center justify-between border-b border-[var(--border-subtle)] pb-2">
              <div className="flex items-center gap-2 text-[var(--accent-primary)] font-bold">
                <History size={16} />
                <h4 className="text-xs font-extrabold uppercase tracking-wider text-[var(--text-primary)]">Canvas History</h4>
              </div>
              <div className="flex items-center gap-1.5">
                <button
                  onClick={() => {
                    loadCanvasSession({ id: 'blank', title: 'New Canvas', timestamp: '', objects: [], objectCount: 0 });
                    if (window.innerWidth < 768) setSidebarOpen(false);
                  }}
                  className="flex items-center gap-1 px-2 py-1 bg-[var(--accent-primary-soft)] text-[var(--accent-primary)] hover:bg-[var(--accent-primary)] hover:text-[var(--text-inverse)] rounded-lg text-[10px] font-bold transition-all cursor-pointer shadow-xs"
                  title="Start fresh blank canvas"
                >
                  <PlusCircle size={12} />
                  <span>New Canvas</span>
                </button>
                <button
                  onClick={() => setSidebarOpen(false)}
                  className="md:hidden p-1 text-[var(--text-secondary)] hover:text-[var(--text-primary)] rounded-lg hover:bg-[var(--glass-bg)] transition-colors cursor-pointer"
                  aria-label="Close Canvas History"
                  title="Close"
                >
                  <X size={15} />
                </button>
              </div>
            </div>

            {/* Session History List */}
            <div className="flex-1 overflow-y-auto space-y-2 pr-1 scrollbar-thin">
              {savedCanvasHistory.length > 0 ? (
                savedCanvasHistory.map((sess) => (
                  <div
                    key={sess.id}
                    className="p-3 bg-[var(--glass-bg)] border border-[var(--border-subtle)] hover:border-[var(--accent-primary)] rounded-xl transition-all flex items-center justify-between gap-2 group"
                  >
                    <div className="flex-1 min-w-0">
                      <h5 className="font-bold text-xs text-[var(--text-primary)] truncate">{sess.title}</h5>
                      <span className="text-[9px] text-[var(--text-secondary)] block mt-0.5">{sess.timestamp} • {sess.objectCount} items</span>
                    </div>

                    <div className="flex items-center gap-1">
                      <button
                        onClick={() => {
                          loadCanvasSession(sess);
                          if (window.innerWidth < 768) setSidebarOpen(false);
                        }}
                        className="p-1.5 bg-[var(--accent-primary-soft)] text-[var(--accent-primary)] hover:bg-[var(--accent-primary)] hover:text-[var(--text-inverse)] rounded-lg transition-all cursor-pointer"
                        title="Open Canvas Session"
                      >
                        <FolderOpen size={13} />
                      </button>

                      <button
                        onClick={() => {
                          deleteCanvasFromHistory(sess.id);
                          if (user?.token) {
                            void deleteSavedCanvasHistory(user.token, sess.id).catch((err) => {
                              console.warn("Failed to delete canvas history on server:", err);
                            });
                          }
                        }}
                        className="p-1.5 text-[var(--text-secondary)] hover:text-rose-400 hover:bg-rose-500/10 rounded-lg transition-all cursor-pointer"
                        title="Delete Session"
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>
                  </div>
                ))
              ) : (
                <div className="p-6 text-center border border-dashed border-[var(--border-subtle)] rounded-xl space-y-2 my-auto">
                  <div className="w-10 h-10 rounded-full bg-[var(--accent-primary-soft)] text-[var(--accent-primary)] flex items-center justify-center mx-auto">
                    <History size={18} />
                  </div>
                  <h6 className="text-xs font-bold text-[var(--text-primary)]">No Saved Sessions</h6>
                  <p className="text-[10px] text-[var(--text-secondary)] leading-relaxed">
                    Write or draw on the whiteboard, then click the <strong>Save</strong> button on the toolbar to store your sessions here!
                  </p>
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Feature Workspace with React Router Paths */}
        <div className="flex-1 min-w-0 h-full min-h-0 transition-all duration-300 overflow-hidden">
          <Routes>
            <Route path="/room" element={<TeacherAssistant appControls={appControls} />} />
            <Route path="/teacher" element={<Navigate to="/room" replace />} />
            <Route path="/student" element={<StudentAssistant appControls={appControls} />} />
            <Route path="/join" element={<StudentAssistant appControls={appControls} />} />
            <Route
              path="/login"
              element={
                viewMode === 'teacher' ? (
                  <TeacherAssistant appControls={appControls} />
                ) : (
                  <StudentAssistant appControls={appControls} />
                )
              }
            />
            <Route path="*" element={<Navigate to={viewMode === 'student' ? '/student' : '/room'} replace />} />
          </Routes>
        </div>
      </main>

      {/* Floating Bottom-Right Chat Access & Interface */}
      <FloatingChatWidget />

      {/* Real-Time Classroom Modals */}
      <ShareClassModal
        isOpen={isShareModalOpen}
        onClose={() => setIsShareModalOpen(false)}
        onEndClass={() => setIsEndClassModalOpen(true)}
      />
      <JoinClassModal
        isOpen={isJoinModalOpen}
        roomId={pendingJoinRoomId}
        roomSecret={pendingJoinRoomSecret}
        roomCode={roomCode || 'CLASSROOM'}
        onJoin={handleJoinClassSubmit}
      />
      <EndClassModal
        isOpen={isEndClassModalOpen}
        onClose={() => setIsEndClassModalOpen(false)}
        onConfirmEnd={handleConfirmEndClass}
      />
      <LoginModal isOpen={isLoginModalOpen} onClose={() => setIsLoginModalOpen(false)} />
    </div>
  );
}

export default App;

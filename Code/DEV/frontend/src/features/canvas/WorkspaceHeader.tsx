import React, { useState, useRef, useEffect } from 'react';
import {
  PanelLeftClose,
  PanelLeftOpen,
  Share2,
  Sun,
  Moon,
  LogOut,
  UserCheck,
  Mail,
  Check,
  ChevronDown,
  DoorOpen,
  Pencil,
  X,
  Clock,
} from 'lucide-react';
import { useEduOSStore } from '../../store/store';
import { checkInRoomTeacher } from '../../lib/api';

export interface AppHeaderControls {
  sidebarOpen: boolean;
  onToggleSidebar: () => void;
  onOpenShareClass: () => void;
  onOpenLogin: () => void;
  onLogout: () => void;
}

interface WorkspaceHeaderProps {
  badge?: React.ReactNode;
  title: string;
  subtitle?: React.ReactNode;
  workspaceActions?: React.ReactNode;
  appControls?: AppHeaderControls;
}

export const WorkspaceHeader: React.FC<WorkspaceHeaderProps> = ({
  badge,
  title,
  subtitle,
  workspaceActions,
  appControls,
}) => {
  const { user, setUser, theme, toggleTheme, roomId } = useEduOSStore();
  const [isSessionOpen, setIsSessionOpen] = useState(false);
  const [isEditingTeacherEmail, setIsEditingTeacherEmail] = useState(false);
  const [roomTeacherEmailDraft, setRoomTeacherEmailDraft] = useState('');
  const [isUpdatingRoomTeacher, setIsUpdatingRoomTeacher] = useState(false);
  const [savedTeacherMsg, setSavedTeacherMsg] = useState(false);
  const [nowTick, setNowTick] = useState(() => Date.now());
  const sessionRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!isSessionOpen) {
      setIsEditingTeacherEmail(false);
      return;
    }
    setNowTick(Date.now());
    const interval = setInterval(() => setNowTick(Date.now()), 30000);
    const handleOutside = (e: PointerEvent) => {
      if (sessionRef.current && !sessionRef.current.contains(e.target as Node)) {
        setIsSessionOpen(false);
      }
    };
    window.addEventListener('pointerdown', handleOutside);
    return () => {
      clearInterval(interval);
      window.removeEventListener('pointerdown', handleOutside);
    };
  }, [isSessionOpen]);

  const handleRoomTeacherCheckIn = async (e?: React.FormEvent, clearEmail = false) => {
    if (e) e.preventDefault();
    if (!user || user.role !== 'room') return;
    setIsUpdatingRoomTeacher(true);
    setSavedTeacherMsg(false);
    try {
      const targetEmail = clearEmail ? '' : roomTeacherEmailDraft.trim();
      const res = await checkInRoomTeacher(user.token, targetEmail);
      const parsedExp = res.active_teacher_expires_at
        ? Date.parse(res.active_teacher_expires_at)
        : (res.active_teacher_email ? Date.now() + 60 * 60 * 1000 : undefined);
      setUser({
        ...user,
        token: res.access_token,
        activeTeacherEmail: res.active_teacher_email || undefined,
        activeTeacherName: res.active_teacher_name || undefined,
        activeTeacherExpiresAt: parsedExp,
      });
      if (clearEmail) setRoomTeacherEmailDraft('');
      setIsEditingTeacherEmail(false);
      setSavedTeacherMsg(true);
      setTimeout(() => setSavedTeacherMsg(false), 2000);
    } catch (err) {
      console.warn('Room teacher check-in update failed:', err);
    } finally {
      setIsUpdatingRoomTeacher(false);
    }
  };

  const remainingTeacherMinutes =
    user?.activeTeacherEmail && user?.activeTeacherExpiresAt
      ? Math.max(0, Math.ceil((user.activeTeacherExpiresAt - nowTick) / 60000))
      : null;

  const sessionRoomLabel = user?.role === 'room' ? (user.roomNumber || user.fullName) : user?.fullName;

  return (
    <div className="bg-[var(--glass-bg)]/40 border-b border-[var(--border-subtle)] px-2.5 sm:px-3 py-2 flex flex-wrap items-center justify-between gap-2 shrink-0 relative z-30">
      {/* Left: Sidebar Toggle + EduOS Brand + Workspace Title */}
      <div className="flex items-center gap-2 min-w-0 flex-1">
        {appControls && (
          <button
            type="button"
            onClick={appControls.onToggleSidebar}
            className="p-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--glass-bg)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:border-[var(--accent-primary)] transition-all cursor-pointer shrink-0"
            title={appControls.sidebarOpen ? 'Collapse Left Panel' : 'Expand Left Panel'}
          >
            {appControls.sidebarOpen ? (
              <PanelLeftClose className="w-4 h-4" />
            ) : (
              <PanelLeftOpen className="w-4 h-4 text-[var(--accent-primary)]" />
            )}
          </button>
        )}

        <img
          src="/favicon.svg"
          alt="EduOS Logo"
          className="w-6 h-6 rounded-lg shadow-sm shrink-0"
        />

        {badge && (
          <div className="w-7 h-7 rounded-lg bg-[var(--accent-primary-soft)] flex items-center justify-center text-[var(--accent-primary)] font-extrabold border border-[var(--border-subtle)] shrink-0">
            {badge}
          </div>
        )}

        <div className="min-w-0">
          <h3 className="font-semibold text-xs sm:text-sm text-[var(--text-primary)] truncate leading-tight">
            {title}
          </h3>
          {subtitle && (
            <div className="text-[10px] text-[var(--text-secondary)] truncate leading-tight">
              {subtitle}
            </div>
          )}
        </div>
      </div>

      {/* Right: Workspace Tools + Theme + Unified Session Menu */}
      <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
        {workspaceActions}

        {/* Theme Toggle */}
        <button
          type="button"
          onClick={toggleTheme}
          className="flex items-center justify-center p-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--glass-bg)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:border-[var(--accent-primary)] transition-all cursor-pointer"
          title={theme === 'light' ? 'Switch to Dark Mode' : 'Switch to Light Mode'}
        >
          {theme === 'light' ? <Moon size={14} /> : <Sun size={14} />}
        </button>

        {/* Session Control Pill + Dropdown (Room No, Share Class, Teacher Mail ID, Sign Out) */}
        {user ? (
          <div ref={sessionRef} className="relative">
            <button
              type="button"
              onClick={() => {
                if (!isSessionOpen) {
                  setRoomTeacherEmailDraft(user.activeTeacherEmail || '');
                }
                setIsSessionOpen((prev) => !prev);
              }}
              className="flex items-center gap-2 bg-[var(--glass-bg)] hover:border-[var(--accent-primary)] px-3 py-1.5 rounded-xl border border-[var(--border-subtle)] transition-all cursor-pointer shadow-sm"
              title={`Session (${sessionRoomLabel})`}
            >
              <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse shrink-0" />
              <span className="text-xs font-bold text-[var(--text-primary)]">Session</span>
              <ChevronDown
                size={13}
                className={`text-[var(--text-secondary)] transition-transform duration-200 ${isSessionOpen ? 'rotate-180' : ''}`}
              />
            </button>

            {isSessionOpen && (
              <div className="absolute right-0 mt-2 w-72 max-w-[calc(100vw-1.5rem)] p-3.5 rounded-2xl bg-[var(--card-bg)] backdrop-blur-2xl border border-[var(--border-subtle)] shadow-2xl z-[120] space-y-3 animate-fade-in">
                {/* Room No / Active Session Header */}
                <div className="p-2.5 rounded-xl bg-[var(--input-bg)]/80 border border-[var(--border-subtle)] flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <div className="w-7 h-7 rounded-lg bg-[var(--accent-primary-soft)] text-[var(--accent-primary)] flex items-center justify-center shrink-0">
                      <DoorOpen size={14} />
                    </div>
                    <div className="min-w-0">
                      <span className="text-[9px] font-bold uppercase tracking-wider text-[var(--text-secondary)] block leading-none">
                        {user.role === 'room' ? 'Room Number' : user.role === 'student' ? 'Student' : 'Faculty'}
                      </span>
                      <span className="text-xs font-extrabold text-[var(--text-primary)] block truncate mt-0.5">
                        {sessionRoomLabel}
                      </span>
                    </div>
                  </div>
                  <span className="px-2 py-0.5 rounded-full text-[9px] font-mono font-bold bg-emerald-500/15 text-emerald-400 border border-emerald-500/30 shrink-0">
                    {user.role === 'room' ? 'Classroom' : user.role === 'student' ? 'Student' : 'Teacher'}
                  </span>
                </div>

                {/* Share Class / Share Link inside Session */}
                {appControls && (user.role === 'teacher' || user.role === 'room') && (
                  <button
                    type="button"
                    onClick={() => {
                      setIsSessionOpen(false);
                      appControls.onOpenShareClass();
                    }}
                    className="w-full flex items-center justify-center gap-2 py-2 px-3 rounded-xl bg-[var(--accent-primary-soft)] hover:bg-[var(--accent-primary)] text-[var(--accent-primary)] hover:text-white border border-[var(--border-subtle)] hover:border-[var(--accent-primary)] text-xs font-bold transition-all cursor-pointer"
                  >
                    <Share2 size={14} />
                    <span>{!roomId ? 'Share Class & Get Link' : 'Share Live Class Link'}</span>
                  </button>
                )}

                {/* Optional 1-Hour Teacher Activity Mail inside Session (pencil toggle) */}
                {user.role === 'room' && (
                  <div className="space-y-1.5 pt-2 border-t border-[var(--border-subtle)]">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[10px] font-bold uppercase tracking-wider text-[var(--text-secondary)] flex items-center gap-1.5">
                        <Mail size={11} className="text-[var(--accent-primary)]" />
                        <span>Teacher Mail (1h)</span>
                      </span>
                      <div className="flex items-center gap-1">
                        {savedTeacherMsg && (
                          <span className="text-[10px] font-bold text-emerald-400">Saved</span>
                        )}
                        {!isEditingTeacherEmail && remainingTeacherMinutes !== null && (
                          <span
                            className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-full bg-emerald-500/15 text-emerald-400 border border-emerald-500/30 text-[9px] font-mono font-bold"
                            title="Teacher mail auto-clears after 1 hour"
                          >
                            <Clock size={9} />
                            {remainingTeacherMinutes}m
                          </span>
                        )}
                        {!isEditingTeacherEmail && (
                          <button
                            type="button"
                            onClick={() => {
                              setRoomTeacherEmailDraft(user.activeTeacherEmail || '');
                              setIsEditingTeacherEmail(true);
                            }}
                            className="p-1 rounded-md border border-[var(--border-subtle)] bg-[var(--input-bg)]/80 text-[var(--text-secondary)] hover:text-[var(--accent-primary)] hover:border-[var(--accent-primary)] transition-all cursor-pointer"
                            title={user.activeTeacherEmail ? 'Edit teacher mail ID' : 'Enter teacher mail ID for 1h activity log'}
                          >
                            <Pencil size={11} />
                          </button>
                        )}
                        {!isEditingTeacherEmail && user.activeTeacherEmail && (
                          <button
                            type="button"
                            disabled={isUpdatingRoomTeacher}
                            onClick={() => handleRoomTeacherCheckIn(undefined, true)}
                            className="p-1 rounded-md border border-[var(--border-subtle)] text-[var(--text-secondary)] hover:text-rose-400 hover:border-rose-500/40 transition-all cursor-pointer"
                            title="Remove teacher mail ID"
                          >
                            <X size={11} />
                          </button>
                        )}
                      </div>
                    </div>

                    {isEditingTeacherEmail ? (
                      <form
                        onSubmit={(e) => handleRoomTeacherCheckIn(e, false)}
                        className="space-y-1.5"
                      >
                        <div className="flex items-center gap-1">
                          <input
                            type="email"
                            autoFocus
                            value={roomTeacherEmailDraft}
                            onChange={(e) => setRoomTeacherEmailDraft(e.target.value)}
                            placeholder="teacher@college.edu"
                            className="flex-1 min-w-0 px-2 py-1 bg-[var(--input-bg)] border border-[var(--accent-primary)]/60 rounded-lg text-[11px] text-[var(--text-primary)] focus:outline-none focus:border-[var(--accent-primary)]"
                          />
                          <button
                            type="submit"
                            disabled={isUpdatingRoomTeacher}
                            className="p-1.5 rounded-lg bg-[var(--accent-primary)] text-[var(--text-inverse)] cursor-pointer disabled:opacity-50 shrink-0"
                            title="Save teacher mail for 1 hour"
                          >
                            <Check size={12} />
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setRoomTeacherEmailDraft(user.activeTeacherEmail || '');
                              setIsEditingTeacherEmail(false);
                            }}
                            className="p-1.5 rounded-lg border border-[var(--border-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer shrink-0"
                            title="Cancel"
                          >
                            <X size={12} />
                          </button>
                        </div>
                        <p className="text-[9px] text-[var(--text-secondary)] leading-tight">
                          Saves your class & AI activity under this mail for 1 hr, then auto-removes.
                        </p>
                      </form>
                    ) : user.activeTeacherEmail ? (
                      <div className="px-2 py-1.5 rounded-lg bg-[var(--input-bg)]/60 border border-[var(--border-subtle)] flex items-center justify-between gap-2">
                        <div className="min-w-0">
                          {user.activeTeacherName && (
                            <span className="text-[11px] font-bold text-[var(--text-primary)] block truncate leading-tight">
                              {user.activeTeacherName}
                            </span>
                          )}
                          <span className="text-[10px] font-mono text-[var(--text-secondary)] block truncate">
                            {user.activeTeacherEmail}
                          </span>
                        </div>
                      </div>
                    ) : (
                      <p className="text-[10px] text-[var(--text-secondary)]">
                        Click pencil to tag your mail for 1h activity tracking.
                      </p>
                    )}
                  </div>
                )}

                {/* Sign Out */}
                {appControls && (
                  <div className="pt-2 border-t border-[var(--border-subtle)]">
                    <button
                      type="button"
                      onClick={() => {
                        setIsSessionOpen(false);
                        appControls.onLogout();
                      }}
                      className="w-full flex items-center justify-center gap-2 py-2 rounded-xl bg-rose-500/10 hover:bg-rose-500/20 text-rose-400 border border-rose-500/30 text-xs font-bold transition-all cursor-pointer"
                    >
                      <LogOut size={13} />
                      <span>Sign Out Session</span>
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>
        ) : (
          appControls && (
            <button
              type="button"
              onClick={appControls.onOpenLogin}
              className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-[var(--accent-primary)] text-[var(--text-inverse)] font-bold text-[11px] shadow-sm hover:scale-105 transition-all cursor-pointer"
            >
              <UserCheck size={13} />
              <span>Log In</span>
            </button>
          )
        )}
      </div>
    </div>
  );
};

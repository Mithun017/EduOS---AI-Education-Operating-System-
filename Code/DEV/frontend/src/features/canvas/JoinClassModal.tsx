import React, { useState, useEffect } from 'react';
import { GraduationCap, LogIn, ShieldCheck, AlertTriangle, UserCheck } from 'lucide-react';
import { lookupRegisteredStudentForLink, verifyClassroomStudent } from '../../lib/api';
import { useEduOSStore } from '../../store/store';

interface JoinClassModalProps {
  isOpen: boolean;
  roomId?: string | null;
  roomSecret?: string | null;
  roomCode: string;
  onJoin: (registeredStudentName: string) => void;
}

export const JoinClassModal: React.FC<JoinClassModalProps> = ({
  isOpen,
  roomId,
  roomSecret,
  roomCode,
  onJoin,
}) => {
  const { user, setUser } = useEduOSStore();
  const [studentEmail, setStudentEmail] = useState('');
  const [fetchedName, setFetchedName] = useState<string | null>(null);
  const [lookupStatus, setLookupStatus] = useState<'idle' | 'checking' | 'found' | 'not_found'>('idle');
  const [forceVerifyForm, setForceVerifyForm] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    setErrorMsg(null);
    setFetchedName(null);
    setLookupStatus('idle');
  }, [isOpen, roomId, roomSecret]);

  useEffect(() => {
    if (!isOpen) return;
    const trimmed = studentEmail.trim();
    if (!trimmed || !trimmed.includes('@') || !trimmed.includes('.')) {
      setFetchedName(null);
      setLookupStatus('idle');
      return;
    }

    let cancelled = false;
    setLookupStatus('checking');
    const timer = setTimeout(async () => {
      try {
        const res = await lookupRegisteredStudentForLink(roomId || '', roomSecret || '', trimmed);
        if (cancelled) return;
        if (res.registered && res.full_name) {
          setFetchedName(res.full_name);
          setLookupStatus('found');
          setErrorMsg(null);
        } else {
          setFetchedName(null);
          setLookupStatus('not_found');
        }
      } catch (err: any) {
        if (cancelled) return;
        setFetchedName(null);
        setLookupStatus('idle');
        if (err?.message) setErrorMsg(err.message);
      }
    }, 350);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [isOpen, studentEmail, roomId, roomSecret]);

  if (!isOpen) return null;

  const isRegisteredStudentSignedIn = Boolean(user && user.role === 'student' && user.token && !forceVerifyForm);

  const handleConfirmSignedInStudent = (e: React.FormEvent) => {
    e.preventDefault();
    if (!user || user.role !== 'student') return;
    onJoin(user.fullName);
  };

  const handleStudentVerifyAndJoin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!studentEmail.trim()) return;
    setErrorMsg(null);
    setIsLoading(true);
    try {
      const session = await verifyClassroomStudent(
        roomId || '',
        roomSecret || '',
        studentEmail.trim()
      );
      setUser({
        token: session.access_token,
        role: 'student',
        fullName: session.full_name,
        institutionId: session.institution_id,
        email: session.email || studentEmail.trim(),
      });
      setForceVerifyForm(false);
      onJoin(session.full_name);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Only registered students added by your institution can join.');
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/75 backdrop-blur-md animate-fade-in select-none">
      <div className="w-full max-w-sm bg-[var(--card-bg)] border border-[var(--border-subtle)] rounded-2xl shadow-2xl overflow-hidden glass-panel">
        {/* Header */}
        <div className="p-4 border-b border-[var(--border-subtle)] text-center space-y-1">
          <div className="w-10 h-10 rounded-2xl bg-[var(--accent-primary-soft)] text-[var(--accent-primary)] flex items-center justify-center mx-auto mb-2">
            <GraduationCap size={20} />
          </div>
          <h3 className="font-bold text-base text-[var(--text-primary)]">Join Live Classroom</h3>
          <p className="text-[10px] text-[var(--text-secondary)]">
            Classroom session:{' '}
            <span className="font-mono font-bold text-[var(--accent-primary)]">{roomCode}</span>
          </p>
        </div>

        {errorMsg && (
          <div className="mx-4 mt-3 p-2.5 rounded-xl bg-rose-500/15 border border-rose-500/30 text-rose-400 text-[11px] font-medium flex items-center gap-2">
            <AlertTriangle size={14} className="shrink-0" />
            <span>{errorMsg}</span>
          </div>
        )}

        {isRegisteredStudentSignedIn && user ? (
          <form onSubmit={handleConfirmSignedInStudent} className="p-4 space-y-4">
            <div className="p-3 rounded-xl bg-[var(--input-bg)] border border-[var(--border-subtle)] space-y-1">
              <span className="text-[10px] font-bold uppercase text-[var(--text-secondary)] block">
                Registered Student Account
              </span>
              <div className="text-xs font-extrabold text-[var(--text-primary)]">{user.fullName}</div>
              <div className="text-[11px] font-mono text-[var(--text-secondary)]">{user.email}</div>
            </div>

            <div className="p-2.5 bg-emerald-500/10 border border-emerald-500/20 rounded-xl flex items-center gap-2 text-emerald-400 text-[10px] leading-relaxed">
              <ShieldCheck size={16} className="shrink-0" />
              <span>Verified registered student access. You will join in Read-Only Live View with real-time Q&A.</span>
            </div>

            <button
              type="submit"
              className="w-full flex items-center justify-center gap-2 py-2.5 bg-[var(--accent-primary)] text-[var(--text-inverse)] font-bold text-xs rounded-xl shadow-lg hover:scale-102 transition-all cursor-pointer"
            >
              <LogIn size={15} />
              <span>Join Classroom Session</span>
            </button>

            <button
              type="button"
              onClick={() => setForceVerifyForm(true)}
              className="w-full text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] underline cursor-pointer"
            >
              Join with a different registered student
            </button>
          </form>
        ) : (
          <form onSubmit={handleStudentVerifyAndJoin} autoComplete="off" className="p-4 space-y-3.5">
            <div className="space-y-1">
              <label className="text-xs font-bold text-[var(--text-secondary)] uppercase tracking-wider">
                Registered Email ID
              </label>
              <input
                type="email"
                name="student_email_id"
                autoComplete="off"
                required
                value={studentEmail}
                onChange={(e) => setStudentEmail(e.target.value)}
                placeholder="e.g. aarav@college.edu"
                className="w-full px-3.5 py-2.5 bg-[var(--input-bg)] border border-[var(--border-subtle)] rounded-xl text-xs font-semibold text-[var(--text-primary)] placeholder-[var(--text-secondary)] focus:outline-none focus:border-[var(--accent-primary)] transition-all"
                autoFocus
              />
            </div>

            {/* Auto-fetched Student Name preview from database */}
            {lookupStatus === 'found' && fetchedName && (
              <div className="p-2.5 rounded-xl bg-emerald-500/10 border border-emerald-500/30 flex items-center gap-2.5 text-emerald-300">
                <UserCheck size={15} className="shrink-0 text-emerald-400" />
                <div className="min-w-0">
                  <span className="text-[9px] font-bold uppercase tracking-wider text-emerald-400/90 block leading-none">
                    Student Name (Auto-Fetched)
                  </span>
                  <span className="text-xs font-extrabold text-[var(--text-primary)] block truncate mt-0.5">
                    {fetchedName}
                  </span>
                </div>
              </div>
            )}

            {lookupStatus === 'not_found' && (
              <div className="p-2 rounded-xl bg-amber-500/10 border border-amber-500/30 text-amber-300 text-[10px]">
                No registered active student found for this email ID. Ask your Admin to register your email.
              </div>
            )}

            <div className="p-2.5 bg-sky-500/10 border border-sky-500/20 rounded-xl flex items-center gap-2 text-sky-400 text-[10px] leading-relaxed">
              <ShieldCheck size={16} className="shrink-0" />
              <span>Enter your registered email ID — your name is fetched automatically from your institution database.</span>
            </div>

            <button
              type="submit"
              disabled={isLoading || !studentEmail.trim() || lookupStatus === 'not_found'}
              className="w-full flex items-center justify-center gap-2 py-2.5 bg-[var(--accent-primary)] text-[var(--text-inverse)] font-bold text-xs rounded-xl shadow-lg hover:scale-102 transition-all cursor-pointer disabled:opacity-50"
            >
              <LogIn size={15} />
              <span>{isLoading ? 'Verifying Student...' : 'Verify & Join Class'}</span>
            </button>
          </form>
        )}
      </div>
    </div>
  );
};

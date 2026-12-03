import React, { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { UserCheck, ArrowRight, Sparkles, AlertTriangle, DoorOpen } from 'lucide-react';
import { loginUser } from '../../lib/api';
import { useEduOSStore } from '../../store/store';

interface LoginModalProps {
  isOpen: boolean;
  onClose: () => void;
}

export const LoginModal: React.FC<LoginModalProps> = ({ isOpen, onClose }) => {
  const navigate = useNavigate();
  const { setUser, setViewMode, setRoomSession } = useEduOSStore();

  const [activeTab, setActiveTab] = useState<'room' | 'account'>('room');

  // Room login fields (Room Number + Password only)
  const [roomNumberInput, setRoomNumberInput] = useState('');
  const [roomPassword, setRoomPassword] = useState('');

  // Standard user login fields (email or room number)
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');

  const [isLoading, setIsLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  if (!isOpen) return null;

  const finalizeUserSession = (session: {
    token: string;
    role: string;
    fullName: string;
    institutionId: string;
    email: string;
    roomNumber?: string;
    activeTeacherEmail?: string;
    activeTeacherName?: string;
  }) => {
    setUser(session);
    const targetMode = session.role === 'student' ? 'student' : 'teacher';
    setViewMode(targetMode);
    if (session.role === 'student') {
      setRoomSession({ roomId: null, roomRole: 'student', studentDisplayName: session.fullName });
      navigate('/student');
    } else {
      setRoomSession({
        roomId: null,
        roomCode: session.roomNumber || null,
        roomRole: 'teacher',
      });
      navigate('/teacher');
    }
    onClose();
  };

  const handleRoomLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanedRoom = roomNumberInput.trim();
    if (!cleanedRoom || !roomPassword) return;
    setErrorMsg(null);
    setIsLoading(true);
    try {
      const session = await loginUser(cleanedRoom, roomPassword, {
        roomNumber: cleanedRoom,
      });
      finalizeUserSession({
        token: session.access_token,
        role: session.role || 'room',
        fullName: session.room_number || session.full_name || cleanedRoom,
        institutionId: session.institution_id || 'demo-inst-001',
        email: session.email || '',
        roomNumber: session.room_number || session.full_name || cleanedRoom,
      });
    } catch (err: any) {
      setErrorMsg(err?.message || 'Invalid room number or password');
    } finally {
      setIsLoading(false);
    }
  };

  const handleAccountLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setIsLoading(true);

    try {
      const cleanedId = email.trim();
      const session = await loginUser(cleanedId, password);
      const userObj = {
        token: session.access_token,
        role: session.role || 'teacher',
        fullName: session.room_number || session.full_name || 'User',
        institutionId: session.institution_id || 'demo-inst-001',
        email: session.email || cleanedId,
        roomNumber: session.room_number || undefined,
        activeTeacherEmail: session.active_teacher_email || undefined,
        activeTeacherName: session.active_teacher_name || undefined,
      };

      finalizeUserSession(userObj);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Invalid credentials');
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/75 backdrop-blur-md animate-fade-in select-none">
      <div className="w-full max-w-md bg-[var(--card-bg)] border border-[var(--border-subtle)] rounded-2xl shadow-2xl overflow-hidden glass-panel">
        {/* Header Branding */}
        <div className="p-6 border-b border-[var(--border-subtle)] text-center space-y-2 bg-[var(--accent-primary-soft)]/30">
          <div className="w-12 h-12 rounded-2xl bg-[var(--accent-primary)] text-[var(--text-inverse)] flex items-center justify-center mx-auto shadow-lg">
            <Sparkles size={24} />
          </div>
          <h2 className="font-extrabold text-xl text-[var(--text-primary)]">
            Welcome to EduOS
          </h2>
          <p className="text-xs text-[var(--text-secondary)]">
            Classroom Board & Registered Faculty / Student Sign-In
          </p>

          <div className="grid grid-cols-2 gap-1.5 p-1 bg-[var(--input-bg)] border border-[var(--border-subtle)] rounded-xl mt-3">
            <button
              type="button"
              onClick={() => {
                setActiveTab('room');
                setErrorMsg(null);
              }}
              className={`flex items-center justify-center gap-1.5 py-1.5 px-2 rounded-lg text-xs font-bold transition-all cursor-pointer ${
                activeTab === 'room'
                  ? 'bg-[var(--accent-primary)] text-[var(--text-inverse)] shadow'
                  : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
              }`}
            >
              <DoorOpen size={14} />
              <span>Room</span>
            </button>

            <button
              type="button"
              onClick={() => {
                setActiveTab('account');
                setErrorMsg(null);
              }}
              className={`flex items-center justify-center gap-1.5 py-1.5 px-2 rounded-lg text-xs font-bold transition-all cursor-pointer ${
                activeTab === 'account'
                  ? 'bg-[var(--accent-primary)] text-[var(--text-inverse)] shadow'
                  : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
              }`}
            >
              <UserCheck size={14} />
              <span>Account</span>
            </button>
          </div>
        </div>

        {errorMsg && (
          <div className="mx-6 mt-4 p-2.5 rounded-xl bg-rose-500/15 border border-rose-500/30 text-rose-400 text-xs font-medium flex items-center gap-2">
            <AlertTriangle size={14} className="shrink-0" />
            <span>{errorMsg}</span>
          </div>
        )}

        {activeTab === 'room' ? (
          <form onSubmit={handleRoomLogin} autoComplete="off" className="p-6 space-y-4">
            <div className="space-y-1.5">
              <label className="text-xs font-bold text-[var(--text-secondary)] uppercase tracking-wider">
                Classroom / Room Number
              </label>
              <input
                type="text"
                name="room_number"
                autoComplete="off"
                required
                value={roomNumberInput}
                onChange={(e) => setRoomNumberInput(e.target.value)}
                placeholder="e.g. Room 101 or CSE-204"
                className="w-full px-3.5 py-2.5 bg-[var(--input-bg)] border border-[var(--border-subtle)] rounded-xl text-xs font-semibold text-[var(--text-primary)] focus:outline-none focus:border-[var(--accent-primary)]"
              />
            </div>

            <div className="space-y-1.5">
              <label className="text-xs font-bold text-[var(--text-secondary)] uppercase tracking-wider">
                Room Password
              </label>
              <input
                type="password"
                name="room_password"
                autoComplete="new-password"
                required
                value={roomPassword}
                onChange={(e) => setRoomPassword(e.target.value)}
                placeholder="••••••••"
                className="w-full px-3.5 py-2.5 bg-[var(--input-bg)] border border-[var(--border-subtle)] rounded-xl text-xs font-semibold text-[var(--text-primary)] focus:outline-none focus:border-[var(--accent-primary)]"
              />
            </div>

            <button
              type="submit"
              disabled={isLoading}
              className="w-full flex items-center justify-center gap-2 py-3 bg-[var(--accent-primary)] hover:scale-102 text-[var(--text-inverse)] font-bold text-xs rounded-xl shadow-lg transition-all cursor-pointer disabled:opacity-50"
            >
              <span>{isLoading ? 'Entering Classroom...' : 'Enter Classroom'}</span>
              <ArrowRight size={15} />
            </button>
          </form>
        ) : (
          <form onSubmit={handleAccountLogin} className="p-6 space-y-4">
            <div className="space-y-1.5">
              <label className="text-xs font-bold text-[var(--text-secondary)] uppercase tracking-wider">
                Email or Room Number
              </label>
              <input
                type="text"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="you@college.edu or Room 101"
                className="w-full px-3.5 py-2.5 bg-[var(--input-bg)] border border-[var(--border-subtle)] rounded-xl text-xs font-semibold text-[var(--text-primary)] focus:outline-none focus:border-[var(--accent-primary)]"
              />
            </div>

            <div className="space-y-1.5">
              <label className="text-xs font-bold text-[var(--text-secondary)] uppercase tracking-wider">
                Password / Temporary Password
              </label>
              <input
                type="password"
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="••••••••"
                className="w-full px-3.5 py-2.5 bg-[var(--input-bg)] border border-[var(--border-subtle)] rounded-xl text-xs font-semibold text-[var(--text-primary)] focus:outline-none focus:border-[var(--accent-primary)]"
              />
            </div>

            <button
              type="submit"
              disabled={isLoading}
              className="w-full flex items-center justify-center gap-2 py-3 bg-[var(--accent-primary)] hover:scale-102 text-[var(--text-inverse)] font-bold text-xs rounded-xl shadow-lg transition-all cursor-pointer disabled:opacity-50"
            >
              <span>{isLoading ? 'Signing In...' : 'Sign In'}</span>
              <ArrowRight size={15} />
            </button>
          </form>
        )}
      </div>
    </div>
  );
};

import React, { useState, useRef, useEffect } from 'react';
import {
  HelpCircle,
  X,
  Send,
  Bot,
  User,
  Sparkles,
  Paperclip,
  FileText,
  FileSpreadsheet,
  FileCode,
  File,
  Download,
  ExternalLink,
  Loader2,
  Eye,
  MessageSquare,
  Users,
  CheckCircle2,
  AlertTriangle
} from 'lucide-react';
import { useEduOSStore, type FileAttachment } from '../../store/store';
import { askTeacherHTTP, askStudentHTTP, askAboutCanvas, uploadClassroomDocument } from '../../lib/api';

interface ChatMessage {
  id: string;
  sender: 'user' | 'ai';
  text: string;
  timestamp: string;
  file_attachment?: FileAttachment;
  analyzedCanvas?: boolean;
  boardSummary?: string | null;
  keyPoints?: string[];
  followUpSuggestions?: string[];
}

// Helper to determine document categories, icons, and themes
const getFileMeta = (filename: string, extension?: string) => {
  const ext = (extension || filename.split('.').pop() || '').toLowerCase();

  if (ext === 'pdf') {
    return {
      category: 'pdf',
      label: 'PDF',
      icon: FileText,
      badgeClass: 'bg-rose-500/20 text-rose-400 border-rose-500/40',
      cardClass: 'bg-rose-950/20 border-rose-500/30 hover:border-rose-500/50',
      iconColor: 'text-rose-400',
      btnClass: 'bg-rose-500/15 text-rose-300 hover:bg-rose-500/30'
    };
  }

  if (['doc', 'docx', 'odt', 'rtf'].includes(ext)) {
    return {
      category: 'word',
      label: ext.toUpperCase(),
      icon: FileText,
      badgeClass: 'bg-blue-500/20 text-blue-400 border-blue-500/40',
      cardClass: 'bg-blue-950/20 border-blue-500/30 hover:border-blue-500/50',
      iconColor: 'text-blue-400',
      btnClass: 'bg-blue-500/15 text-blue-300 hover:bg-blue-500/30'
    };
  }

  if (['ppt', 'pptx', 'odp'].includes(ext)) {
    return {
      category: 'ppt',
      label: ext.toUpperCase(),
      icon: FileText,
      badgeClass: 'bg-amber-500/20 text-amber-400 border-amber-500/40',
      cardClass: 'bg-amber-950/20 border-amber-500/30 hover:border-amber-500/50',
      iconColor: 'text-amber-400',
      btnClass: 'bg-amber-500/15 text-amber-300 hover:bg-amber-500/30'
    };
  }

  if (['xls', 'xlsx', 'csv', 'ods'].includes(ext)) {
    return {
      category: 'excel',
      label: ext.toUpperCase(),
      icon: FileSpreadsheet,
      badgeClass: 'bg-emerald-500/20 text-emerald-400 border-emerald-500/40',
      cardClass: 'bg-emerald-950/20 border-emerald-500/30 hover:border-emerald-500/50',
      iconColor: 'text-emerald-400',
      btnClass: 'bg-emerald-500/15 text-emerald-300 hover:bg-emerald-500/30'
    };
  }

  if (['txt', 'md', 'json', 'py', 'js', 'ts', 'jsx', 'tsx', 'html', 'css'].includes(ext)) {
    return {
      category: 'text',
      label: ext.toUpperCase(),
      icon: FileCode,
      badgeClass: 'bg-cyan-500/20 text-cyan-400 border-cyan-500/40',
      cardClass: 'bg-cyan-950/20 border-cyan-500/30 hover:border-cyan-500/50',
      iconColor: 'text-cyan-400',
      btnClass: 'bg-cyan-500/15 text-cyan-300 hover:bg-cyan-500/30'
    };
  }

  return {
    category: 'other',
    label: (ext || 'DOC').toUpperCase(),
    icon: File,
    badgeClass: 'bg-purple-500/20 text-purple-400 border-purple-500/40',
    cardClass: 'bg-purple-950/20 border-purple-500/30 hover:border-purple-500/50',
    iconColor: 'text-purple-400',
    btnClass: 'bg-purple-500/15 text-purple-300 hover:bg-purple-500/30'
  };
};

const formatFileSize = (bytes?: number): string => {
  if (!bytes || bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(1))} ${sizes[i]}`;
};

// Reusable Document Card Component
const DocumentCard: React.FC<{ attachment: FileAttachment }> = ({ attachment }) => {
  const meta = getFileMeta(attachment.name, attachment.extension);
  const IconComponent = meta.icon;

  return (
    <div className={`mt-1.5 p-2.5 rounded-xl border ${meta.cardClass} flex flex-col gap-2 transition-all shadow-sm`}>
      <div className="flex items-center gap-2.5 min-w-0">
        <div className={`w-8 h-8 rounded-lg flex items-center justify-center shrink-0 border ${meta.badgeClass}`}>
          <IconComponent className={`w-4 h-4 ${meta.iconColor}`} />
        </div>
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-1.5">
            <span className={`px-1.5 py-0.2 rounded font-mono text-[8px] font-bold uppercase border ${meta.badgeClass}`}>
              {meta.label}
            </span>
            <p className="text-xs font-semibold text-[var(--text-primary)] truncate" title={attachment.name}>
              {attachment.name}
            </p>
          </div>
          <span className="text-[9px] text-[var(--text-secondary)] font-mono block mt-0.5">
            {formatFileSize(attachment.size)}
          </span>
        </div>
      </div>

      {/* Action Buttons: Download & View */}
      <div className="flex items-center gap-2 pt-1 border-t border-[var(--border-subtle)]">
        <a
          href={attachment.url}
          download={attachment.name}
          target="_blank"
          rel="noopener noreferrer"
          className={`flex-1 flex items-center justify-center gap-1 py-1 px-2 rounded-lg text-[10px] font-bold transition-all cursor-pointer ${meta.btnClass}`}
          title={`Download ${attachment.name}`}
        >
          <Download className="w-3 h-3" />
          <span>Download</span>
        </a>
        <a
          href={attachment.url}
          target="_blank"
          rel="noopener noreferrer"
          className="p-1 text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--glass-bg)] rounded-lg transition-all cursor-pointer"
          title="Open in new tab"
        >
          <ExternalLink className="w-3 h-3" />
        </a>
      </div>
    </div>
  );
};

export const FloatingChatWidget: React.FC = () => {
  const {
    user,
    viewMode,
    selectedTopic,
    roomCode,
    roomRole,
    studentDisplayName,
    connectedStudents,
    isLiveConnected,
    roomChatMessages,
    roomWsSend,
    teacherResponseMode,
    captureCanvasSnapshot,
  } = useEduOSStore();

  const [isOpen, setIsOpen] = useState(false);
  const [chatChannel, setChatChannel] = useState<'ai' | 'live'>('ai');
  const [analyzeCanvasMode, setAnalyzeCanvasMode] = useState(true);
  const [studentMessageKind, setStudentMessageKind] = useState<'question' | 'message'>('question');
  const [studentConversationId, setStudentConversationId] = useState<string | null>(null);
  const [chatError, setChatError] = useState<string | null>(null);
  const [lastSeenLiveCount, setLastSeenLiveCount] = useState(0);

  const [messages, setMessages] = useState<ChatMessage[]>([
    {
      id: 'welcome',
      sender: 'ai',
      text: `Hi! I'm your EduOS AI Assistant (${viewMode === 'teacher' ? 'Teacher' : 'Student'} mode). Keep "Analyze Canvas" ON to ask about what's currently drawn or written on the whiteboard, or switch it OFF for general topic help!`,
      timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      followUpSuggestions: [
        'Explain what is on the canvas',
        `Key points of ${selectedTopic?.name || 'this topic'}`,
        viewMode === 'teacher' ? 'Generate a quick class question' : 'Give me a simple example',
      ],
    }
  ]);
  const [inputText, setInputText] = useState('');
  const [attachedFile, setAttachedFile] = useState<File | null>(null);
  const [isUploading, setIsUploading] = useState(false);
  const [isLoading, setIsLoading] = useState(false);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);

  const unreadLiveCount =
    isOpen && chatChannel === 'live'
      ? 0
      : Math.max(0, roomChatMessages.length - lastSeenLiveCount);

  useEffect(() => {
    if (isOpen && chatChannel === 'live') {
      setLastSeenLiveCount(roomChatMessages.length);
    }
  }, [isOpen, chatChannel, roomChatMessages.length]);

  useEffect(() => {
    // Auto-switch to Live Class tab when joining/starting a room for the first time
    if (isLiveConnected && roomChatMessages.length > 0 && !isOpen) {
      // Leave unread counter active so the badge notifies the user cleanly
    }
  }, [isLiveConnected, roomChatMessages.length, isOpen]);

  const scrollToBottom = () => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  };

  useEffect(() => {
    if (isOpen) {
      scrollToBottom();
    }
  }, [messages, roomChatMessages, isOpen, chatChannel]);

  const handleFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      if (file.size > 50 * 1024 * 1024) {
        setChatError("File size exceeds maximum allowed limit of 50MB.");
        return;
      }
      setAttachedFile(file);
      setChatError(null);
    }
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
  };

  const askAIWithText = async (
    rawQuery: string,
    attachment?: FileAttachment,
    forceAnalyzeCanvas?: boolean
  ) => {
    const trimmed = rawQuery.trim();
    if (!trimmed && !attachment) return;

    const timeStr = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const userMsg: ChatMessage = {
      id: `user-${Date.now()}`,
      sender: 'user',
      text: trimmed || (attachment ? `Shared document: ${attachment.name}` : ''),
      timestamp: timeStr,
      file_attachment: attachment,
    };

    setMessages((prev) => [...prev, userMsg]);
    setInputText('');
    setAttachedFile(null);
    setChatError(null);
    setIsLoading(true);

    try {
      let promptQuery = trimmed;
      if (attachment) {
        promptQuery = promptQuery
          ? `${promptQuery} [Attached document: ${attachment.name}]`
          : `I shared a document (${attachment.name}). Summarize what to focus on for ${selectedTopic?.name || 'this topic'}.`;
      }

      const useCanvas = forceAnalyzeCanvas ?? analyzeCanvasMode;
      const snapshot = useCanvas && captureCanvasSnapshot ? await captureCanvasSnapshot() : null;
      const hasCanvasContent = Boolean(snapshot && (snapshot.imageBase64 || snapshot.objectCount > 0));

      if (useCanvas && hasCanvasContent && snapshot) {
        const res = await askAboutCanvas(user?.token || '', {
          question: promptQuery,
          role: viewMode,
          topic_name: selectedTopic?.name,
          image_base64: snapshot.imageBase64,
          strokes_json: snapshot.objectsJson,
          room_number: user?.roomNumber || (user?.role === 'room' ? user.fullName : roomCode || undefined),
          teacher_email: user?.activeTeacherEmail || (user?.role === 'teacher' ? user.email : undefined),
        });
        setMessages((prev) => [
          ...prev,
          {
            id: `ai-${Date.now()}`,
            sender: 'ai',
            text: res.answer,
            timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
            analyzedCanvas: res.analyzed_canvas,
            boardSummary: res.board_summary,
            keyPoints: res.key_points || [],
            followUpSuggestions: res.follow_up_suggestions || [],
          }
        ]);
      } else if (viewMode === 'teacher') {
        const res = await askTeacherHTTP(
          user?.token || '',
          selectedTopic?.id || '',
          promptQuery,
          teacherResponseMode || 'hybrid'
        );
        const data = res?.structured_data || res;
        const aiText =
          data?.summary ||
          res?.general_content ||
          res?.grounded_content ||
          (typeof data === 'string' ? data : 'I have prepared an explanation for your topic.');
        const keyPoints = Array.isArray(data?.key_points) ? data.key_points.slice(0, 4) : [];
        const boardNote = useCanvas && !hasCanvasContent
          ? 'Whiteboard is currently blank — answered from topic context.'
          : null;
        setMessages((prev) => [
          ...prev,
          {
            id: `ai-${Date.now()}`,
            sender: 'ai',
            text: aiText,
            timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
            boardSummary: boardNote,
            keyPoints,
            followUpSuggestions: [
              'Show a simple example',
              'Create a class quiz question',
              'Summarize key takeaways',
            ],
          }
        ]);
      } else {
        const res = await askStudentHTTP(
          user?.token || '',
          selectedTopic?.id || '',
          studentConversationId,
          promptQuery
        );
        if (res?.conversation_id) {
          setStudentConversationId(res.conversation_id);
        }
        const aiText = res?.text || res?.tutor_response || res?.content || 'Here is a helpful explanation for your question.';
        const boardNote = useCanvas && !hasCanvasContent
          ? 'Whiteboard has no drawings yet — answered from topic tutor.'
          : null;
        setMessages((prev) => [
          ...prev,
          {
            id: `ai-${Date.now()}`,
            sender: 'ai',
            text: aiText,
            timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
            boardSummary: boardNote,
            followUpSuggestions: Array.isArray(res?.suggested_actions) ? res.suggested_actions.slice(0, 3) : [],
          }
        ]);
      }
    } catch (err) {
      console.error("Floating chat AI error", err);
      setMessages((prev) => [
        ...prev,
        {
          id: `ai-${Date.now()}`,
          sender: 'ai',
          text: "I couldn't reach the AI service just now. Please verify your API connection or try again in a moment.",
          timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        }
      ]);
    } finally {
      setIsLoading(false);
    }
  };

  const handleSendMessage = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if ((!inputText.trim() && !attachedFile) || isLoading || isUploading) return;

    const userMsgText = inputText.trim();
    let fileAttachment: FileAttachment | undefined = undefined;
    setChatError(null);

    if (attachedFile) {
      setIsUploading(true);
      try {
        const uploadRes = await uploadClassroomDocument(attachedFile);
        fileAttachment = {
          name: uploadRes.filename,
          size: uploadRes.file_size,
          type: uploadRes.content_type,
          url: uploadRes.file_url,
          extension: uploadRes.extension
        };
      } catch (err) {
        console.error("Document upload failed", err);
        setChatError("Document upload failed. Please try again.");
        setIsUploading(false);
        return;
      } finally {
        setIsUploading(false);
      }
    }

    if (chatChannel === 'live') {
      if (!isLiveConnected || !roomWsSend) {
        setChatError("Join or share a live room to send messages to the teacher and class.");
        return;
      }
      if (!userMsgText && !fileAttachment) return;
      roomWsSend({
        type: 'chat_message',
        text: userMsgText,
        message_kind: roomRole === 'student' ? studentMessageKind : 'answer',
        file_attachment: fileAttachment
      });
      setInputText('');
      setAttachedFile(null);
      return;
    }

    await askAIWithText(userMsgText, fileAttachment);
  };

  const handleAskAIAboutStudentQuestion = async (questionText: string) => {
    setChatChannel('ai');
    setAnalyzeCanvasMode(true);
    await askAIWithText(questionText, undefined, true);
  };

  const currentParticipantName =
    roomRole === 'teacher'
      ? (user?.roomNumber || user?.fullName || 'Educator')
      : (studentDisplayName || user?.fullName || 'Student');

  return (
    <>
      {/* Round Circular Floating Action Button in Bottom Right */}
      <button
        onClick={() => setIsOpen(!isOpen)}
        className="fixed bottom-4 right-4 z-50 w-11 h-11 rounded-full flex items-center justify-center bg-slate-900 text-white hover:bg-slate-800 shadow-2xl transition-all duration-300 transform hover:scale-110 active:scale-95 cursor-pointer border-2 border-slate-700/60 group"
        title="Open Classroom Chat & AI Assistant"
      >
        <div className="relative flex items-center justify-center">
          {isOpen ? (
            <X className="w-5 h-5 transition-transform group-hover:rotate-90" />
          ) : (
            <HelpCircle className="w-6 h-6 text-white stroke-[2.2] transition-transform group-hover:scale-110" />
          )}
          {unreadLiveCount > 0 ? (
            <span className="absolute -top-2 -right-2 min-w-[16px] h-[16px] px-1 rounded-full bg-rose-500 text-white text-[9px] font-extrabold flex items-center justify-center border-2 border-slate-900">
              {unreadLiveCount}
            </span>
          ) : (
            <span className="absolute -top-1 -right-1 w-2.5 h-2.5 bg-emerald-400 rounded-full border-2 border-slate-900 animate-pulse" />
          )}
        </div>
      </button>

      {/* Compact Floating Chat Modal Box (keeps canvas unobstructed) */}
      {isOpen && (
        <div className="fixed bottom-16 right-4 z-50 w-[320px] sm:w-[340px] max-w-[calc(100vw-2rem)] h-[540px] sm:h-[580px] max-h-[calc(100vh-5.5rem)] bg-[var(--card-bg)] border border-[var(--border-subtle)] rounded-2xl shadow-2xl flex flex-col overflow-hidden backdrop-blur-xl transition-all duration-300 animate-fade-in">
          {/* Compact Single-Row Header with Small Mode Switch Pills */}
          <div className="bg-[var(--accent-primary-soft)] border-b border-[var(--border-subtle)] px-2.5 py-2 flex items-center justify-between gap-2 shrink-0">
            <div className="flex items-center gap-2 min-w-0">
              <div className="w-6 h-6 rounded-full bg-[var(--accent-primary)] text-[var(--text-inverse)] flex items-center justify-center shadow shrink-0">
                {chatChannel === 'live' ? <Users className="w-3.5 h-3.5" /> : <Bot className="w-3.5 h-3.5" />}
              </div>
              <div className="min-w-0">
                <h3 className="font-bold text-[11px] text-[var(--text-primary)] flex items-center gap-1 truncate leading-tight">
                  {chatChannel === 'live'
                    ? `Live ${roomCode ? `(${roomCode})` : 'Class'}`
                    : 'AI Assistant'}
                  <Sparkles className="w-2.5 h-2.5 text-[var(--accent-primary)] shrink-0" />
                </h3>
                <p className="text-[9px] text-[var(--text-secondary)] font-medium truncate leading-none mt-0.5">
                  {isLiveConnected ? (
                    <span className="text-emerald-400 font-bold flex items-center gap-1">
                      <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" />
                      {connectedStudents.length} live
                    </span>
                  ) : (
                    <span>{selectedTopic?.name || 'Whiteboard'}</span>
                  )}
                </p>
              </div>
            </div>

            <div className="flex items-center gap-1.5 shrink-0">
              {/* Compact Dual Pill Toggle: AI | Live */}
              <div className="inline-flex items-center gap-0.5 p-0.5 rounded-lg bg-[var(--input-bg)] border border-[var(--border-subtle)]">
                <button
                  type="button"
                  onClick={() => {
                    setChatChannel('ai');
                    setChatError(null);
                  }}
                  className={`flex items-center gap-1 py-0.5 px-2 rounded-md text-[10px] font-bold transition-all cursor-pointer ${
                    chatChannel === 'ai'
                      ? 'bg-[var(--accent-primary)] text-[var(--text-inverse)] shadow-xs'
                      : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                  }`}
                  title="AI Canvas Assistant"
                >
                  <Bot className="w-3 h-3" />
                  <span>AI</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setChatChannel('live');
                    setChatError(null);
                  }}
                  className={`flex items-center gap-1 py-0.5 px-2 rounded-md text-[10px] font-bold transition-all cursor-pointer ${
                    chatChannel === 'live'
                      ? 'bg-[var(--accent-primary)] text-[var(--text-inverse)] shadow-xs'
                      : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                  }`}
                  title="Live Classroom Chat"
                >
                  <MessageSquare className="w-3 h-3" />
                  <span>Live</span>
                  {isLiveConnected && (
                    <span
                      className={`px-1 rounded-full text-[8px] font-mono ${
                        unreadLiveCount > 0
                          ? 'bg-rose-500 text-white'
                          : chatChannel === 'live'
                            ? 'bg-black/20 text-white'
                            : 'bg-emerald-500/20 text-emerald-400'
                      }`}
                    >
                      {unreadLiveCount > 0 ? unreadLiveCount : roomChatMessages.length}
                    </span>
                  )}
                </button>
              </div>

              <button
                onClick={() => setIsOpen(false)}
                className="p-1 rounded-lg text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--glass-bg)] transition-all cursor-pointer"
                title="Close Chat"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>

          {/* Messages Area */}
          <div className="flex-1 overflow-y-auto p-2.5 space-y-2.5 scrollbar-thin">
            {chatError && (
              <div className="p-2.5 rounded-xl bg-rose-500/15 border border-rose-500/30 text-rose-300 text-[11px] flex items-center gap-2">
                <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                <span>{chatError}</span>
              </div>
            )}

            {chatChannel === 'live' ? (
              !isLiveConnected ? (
                <div className="p-5 text-center border border-dashed border-[var(--border-subtle)] rounded-xl text-xs text-[var(--text-secondary)] space-y-2 mt-4">
                  <Users className="w-7 h-7 mx-auto text-[var(--accent-primary)] opacity-80" />
                  <p className="font-bold text-[var(--text-primary)]">No Live Classroom Connected</p>
                  <p className="text-[11px]">
                    {viewMode === 'teacher'
                      ? 'Click "Share Class" in the top bar to open a live room so students can post questions to you in real time.'
                      : 'Join a class via your teacher’s link to ask questions directly to the teacher and view shared materials.'}
                  </p>
                  <button
                    type="button"
                    onClick={() => setChatChannel('ai')}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[var(--accent-primary)] text-[var(--text-inverse)] text-[11px] font-bold cursor-pointer mt-1"
                  >
                    <Bot className="w-3.5 h-3.5" />
                    <span>Ask AI Assistant Instead</span>
                  </button>
                </div>
              ) : roomChatMessages.length > 0 ? (
                roomChatMessages.map((msg) => {
                  const isTeacher = msg.sender_role === 'teacher';
                  const isQuestion = msg.message_kind === 'question';
                  const isOwn =
                    msg.sender_role === roomRole &&
                    msg.sender_name.trim().toLowerCase() === currentParticipantName.trim().toLowerCase();

                  return (
                    <div
                      key={msg.id}
                      className={`flex flex-col ${isOwn ? 'items-end' : 'items-start'} gap-1`}
                    >
                      <div className="flex items-center gap-1.5 text-[10px] px-1">
                        <span
                          className={`px-1.5 py-0.2 rounded font-mono text-[9px] font-bold uppercase border ${
                            isTeacher
                              ? 'bg-amber-500/20 text-amber-300 border-amber-500/30'
                              : 'bg-sky-500/20 text-sky-300 border-sky-500/30'
                          }`}
                        >
                          {isTeacher ? 'Teacher' : 'Student'}
                        </span>
                        <span className="font-bold text-[var(--text-primary)]">
                          {isOwn ? 'You' : msg.sender_name}
                        </span>
                        {isQuestion && (
                          <span className="px-1.5 py-0.2 rounded bg-rose-500/20 text-rose-300 border border-rose-500/30 font-mono text-[8px] font-bold uppercase">
                            ? Question to Teacher
                          </span>
                        )}
                        <span className="text-[9px] text-[var(--text-secondary)] font-mono">
                          {msg.timestamp}
                        </span>
                      </div>

                      <div
                        className={`max-w-[86%] rounded-2xl px-3.5 py-2.5 text-xs leading-relaxed shadow-sm ${
                          isOwn
                            ? 'bg-[var(--accent-primary)] text-[var(--text-inverse)] rounded-tr-none font-medium'
                            : isQuestion
                              ? 'bg-amber-500/10 border border-amber-500/30 text-[var(--text-primary)] rounded-tl-none'
                              : 'bg-[var(--glass-bg)] border border-[var(--border-subtle)] text-[var(--text-primary)] rounded-tl-none'
                        }`}
                      >
                        {msg.text && <p className="whitespace-pre-wrap">{msg.text}</p>}
                        {msg.file_attachment && <DocumentCard attachment={msg.file_attachment} />}
                        {isQuestion && roomRole === 'teacher' && msg.text && (
                          <div className="mt-2 pt-1.5 border-t border-[var(--border-subtle)]/60 flex justify-end">
                            <button
                              type="button"
                              onClick={() => handleAskAIAboutStudentQuestion(msg.text)}
                              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-[var(--card-bg)] hover:bg-[var(--card-hover-bg)] border border-[var(--border-subtle)] text-[10px] font-bold text-[var(--accent-primary)] cursor-pointer"
                            >
                              <Sparkles className="w-3 h-3" />
                              <span>Ask AI with Canvas</span>
                            </button>
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })
              ) : (
                <div className="p-4 text-center border border-dashed border-[var(--border-subtle)] rounded-xl text-[11px] text-[var(--text-secondary)] space-y-1.5">
                  <p className="font-semibold text-[var(--text-primary)]">
                    Live Room Connected ({roomCode || 'Classroom'})
                  </p>
                  <p>
                    {roomRole === 'student'
                      ? 'Post a question directly to your teacher or share study files below.'
                      : 'Students can post questions to you here in real time. Share notes, links, or replies anytime.'}
                  </p>
                </div>
              )
            ) : (
              /* AI ASSISTANT TAB (WITH CANVAS ANALYSIS SUPPORT) */
              messages.map((msg) => (
                <div
                  key={msg.id}
                  className={`flex items-start gap-2 ${
                    msg.sender === 'user' ? 'flex-row-reverse' : 'flex-row'
                  }`}
                >
                  <div
                    className={`w-6 h-6 rounded-full flex items-center justify-center text-[10px] shrink-0 mt-0.5 ${
                      msg.sender === 'user'
                        ? 'bg-[var(--accent-primary)] text-[var(--text-inverse)]'
                        : 'bg-indigo-500/20 text-indigo-400 border border-indigo-500/30'
                    }`}
                  >
                    {msg.sender === 'user' ? <User className="w-3.5 h-3.5" /> : <Bot className="w-3.5 h-3.5" />}
                  </div>

                  <div
                    className={`max-w-[85%] rounded-2xl px-3.5 py-2.5 text-xs shadow-sm leading-relaxed space-y-2 ${
                      msg.sender === 'user'
                        ? 'bg-[var(--accent-primary)] text-[var(--text-inverse)] rounded-tr-none font-medium'
                        : 'bg-[var(--glass-bg)] border border-[var(--border-subtle)] text-[var(--text-primary)] rounded-tl-none'
                    }`}
                  >
                    {msg.sender === 'ai' && (msg.analyzedCanvas || msg.boardSummary) && (
                      <div className="flex flex-col gap-1 pb-1.5 border-b border-[var(--border-subtle)]/70">
                        <span className="inline-flex w-fit items-center gap-1 px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-300 border border-emerald-500/30 text-[9px] font-mono font-bold">
                          <Eye className="w-3 h-3" />
                          {msg.analyzedCanvas ? 'Analyzed Whiteboard Canvas' : 'Topic Context'}
                        </span>
                        {msg.boardSummary && (
                          <span className="text-[10px] italic text-[var(--text-secondary)]">
                            {msg.boardSummary}
                          </span>
                        )}
                      </div>
                    )}

                    {msg.text && <p className="whitespace-pre-wrap">{msg.text}</p>}

                    {msg.keyPoints && msg.keyPoints.length > 0 && (
                      <ul className="space-y-1 pt-1 border-t border-[var(--border-subtle)]/60 text-[11px]">
                        {msg.keyPoints.map((kp, i) => (
                          <li key={i} className="flex items-start gap-1.5">
                            <CheckCircle2 className="w-3 h-3 text-emerald-400 shrink-0 mt-0.5" />
                            <span>{kp}</span>
                          </li>
                        ))}
                      </ul>
                    )}

                    {msg.file_attachment && <DocumentCard attachment={msg.file_attachment} />}

                    {msg.followUpSuggestions && msg.followUpSuggestions.length > 0 && (
                      <div className="flex flex-wrap gap-1 pt-1">
                        {msg.followUpSuggestions.map((sugg, idx) => (
                          <button
                            key={idx}
                            type="button"
                            disabled={isLoading}
                            onClick={() => askAIWithText(sugg)}
                            className="px-2 py-1 rounded-lg bg-[var(--card-bg)] hover:bg-[var(--card-hover-bg)] border border-[var(--border-subtle)] text-[10px] font-semibold text-[var(--accent-primary)] cursor-pointer disabled:opacity-50"
                          >
                            {sugg}
                          </button>
                        ))}
                      </div>
                    )}

                    <span
                      className={`block text-[9px] text-right font-mono ${
                        msg.sender === 'user' ? 'opacity-75' : 'text-[var(--text-secondary)]'
                      }`}
                    >
                      {msg.timestamp}
                    </span>
                  </div>
                </div>
              ))
            )}

            {isLoading && (
              <div className="flex items-center gap-2 p-2.5 bg-[var(--glass-bg)] border border-[var(--border-subtle)] rounded-xl text-[var(--accent-primary)] text-xs w-44 justify-center animate-pulse">
                <Sparkles className="w-3.5 h-3.5 animate-spin" />
                <span>{analyzeCanvasMode ? 'Analyzing canvas...' : 'Thinking...'}</span>
              </div>
            )}
            <div ref={messagesEndRef} />
          </div>

          {/* Hidden File Input */}
          <input
            type="file"
            ref={fileInputRef}
            onChange={handleFileSelect}
            className="hidden"
            accept=".pdf,.doc,.docx,.ppt,.pptx,.xls,.xlsx,.csv,.txt,.rtf,.odt,.ods,.odp,.md,.zip,application/*,image/*"
          />

          {/* Mode-Specific Controls Strip Above Input */}
          {chatChannel === 'ai' ? (
            <div className="px-3 py-1.5 bg-[var(--glass-bg)]/80 border-t border-[var(--border-subtle)] flex items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => setAnalyzeCanvasMode(!analyzeCanvasMode)}
                className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-[10px] font-bold border transition-all cursor-pointer ${
                  analyzeCanvasMode
                    ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/40'
                    : 'bg-[var(--card-bg)] text-[var(--text-secondary)] border-[var(--border-subtle)]'
                }`}
                title="When ON, AI inspects the whiteboard drawing & equations to answer your question"
              >
                <Eye className="w-3 h-3" />
                <span>Analyze Canvas: {analyzeCanvasMode ? 'ON' : 'OFF'}</span>
              </button>
              <button
                type="button"
                disabled={isLoading}
                onClick={() => askAIWithText('Explain what is drawn or written on the canvas right now.', undefined, true)}
                className="px-2.5 py-1 rounded-lg bg-[var(--accent-primary-soft)] hover:bg-[var(--accent-primary)] hover:text-[var(--text-inverse)] text-[var(--accent-primary)] text-[10px] font-bold transition-all cursor-pointer disabled:opacity-50"
              >
                Explain Board
              </button>
            </div>
          ) : (
            roomRole === 'student' && (
              <div className="px-3 py-1.5 bg-[var(--glass-bg)]/80 border-t border-[var(--border-subtle)] flex items-center justify-between gap-2">
                <span className="text-[10px] font-semibold text-[var(--text-secondary)]">Post type:</span>
                <div className="inline-flex p-0.5 rounded-lg bg-[var(--input-bg)] border border-[var(--border-subtle)]">
                  <button
                    type="button"
                    onClick={() => setStudentMessageKind('question')}
                    className={`px-2 py-0.5 rounded text-[10px] font-bold cursor-pointer ${
                      studentMessageKind === 'question'
                        ? 'bg-amber-500 text-slate-950'
                        : 'text-[var(--text-secondary)]'
                    }`}
                  >
                    Question to Teacher
                  </button>
                  <button
                    type="button"
                    onClick={() => setStudentMessageKind('message')}
                    className={`px-2 py-0.5 rounded text-[10px] font-bold cursor-pointer ${
                      studentMessageKind === 'message'
                        ? 'bg-[var(--accent-primary)] text-[var(--text-inverse)]'
                        : 'text-[var(--text-secondary)]'
                    }`}
                  >
                    Class Message
                  </button>
                </div>
              </div>
            )
          )}

          {/* Selected File Preview Chip before sending */}
          {attachedFile && (
            <div className="px-3 py-1.5 bg-[var(--accent-primary-soft)] border-t border-[var(--border-subtle)] flex items-center justify-between gap-2 animate-fade-in">
              <div className="flex items-center gap-2 min-w-0">
                {React.createElement(getFileMeta(attachedFile.name).icon, {
                  className: `w-4 h-4 shrink-0 ${getFileMeta(attachedFile.name).iconColor}`
                })}
                <span className="text-[11px] font-semibold text-[var(--text-primary)] truncate max-w-[180px]">
                  {attachedFile.name}
                </span>
                <span className="text-[9px] text-[var(--text-secondary)] font-mono shrink-0">
                  ({formatFileSize(attachedFile.size)})
                </span>
              </div>
              <button
                type="button"
                onClick={() => setAttachedFile(null)}
                className="p-1 rounded-md text-[var(--text-secondary)] hover:text-rose-400 hover:bg-rose-500/10 transition-colors cursor-pointer"
                title="Remove attachment"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          {/* Input Footer */}
          <form
            onSubmit={handleSendMessage}
            className="p-2 bg-[var(--glass-bg)] border-t border-[var(--border-subtle)] flex items-center gap-1.5"
          >
            {/* Attachment Button */}
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="p-1.5 text-[var(--text-secondary)] hover:text-[var(--accent-primary)] hover:bg-[var(--glass-bg)] rounded-lg border border-[var(--border-subtle)] transition-all cursor-pointer shadow-xs active:scale-95"
              title="Share Document (PDF, Word, PPT, Excel, etc.)"
            >
              <Paperclip className="w-3.5 h-3.5" />
            </button>

            {/* Input Field */}
            <input
              type="text"
              value={inputText}
              onChange={(e) => setInputText(e.target.value)}
              placeholder={
                attachedFile
                  ? "Add note or caption (optional)..."
                  : chatChannel === 'live'
                    ? roomRole === 'teacher'
                      ? "Reply to class or share document..."
                      : studentMessageKind === 'question'
                        ? "Post a question to your teacher..."
                        : "Message the classroom..."
                    : analyzeCanvasMode
                      ? "Ask AI about what's on the canvas..."
                      : `Ask ${viewMode === 'teacher' ? 'Teacher' : 'Tutor'} AI...`
              }
              className="flex-1 bg-[var(--input-bg)] border border-[var(--border-subtle)] rounded-lg px-2.5 py-1.5 text-[11px] text-[var(--text-primary)] placeholder-[var(--text-secondary)] focus:outline-none focus:border-[var(--accent-primary)] min-w-0"
            />

            {/* Send Button */}
            <button
              type="submit"
              disabled={(!inputText.trim() && !attachedFile) || isLoading || isUploading}
              className="p-1.5 bg-[var(--accent-primary)] disabled:opacity-40 text-[var(--text-inverse)] rounded-lg hover:opacity-90 transition-all cursor-pointer shadow-sm shrink-0"
              title="Send Message"
            >
              {isUploading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Send className="w-3.5 h-3.5" />}
            </button>
          </form>
        </div>
      )}
    </>
  );
};

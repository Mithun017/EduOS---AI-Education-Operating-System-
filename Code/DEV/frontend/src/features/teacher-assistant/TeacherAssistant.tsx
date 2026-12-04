import { useState } from 'react';
import { useEduOSStore } from '../../store/store';
import { BookOpen } from 'lucide-react';
import { DrawingCanvas } from '../canvas/DrawingCanvas';
import { SecondBrainGraphModal } from '../canvas/SecondBrainGraphModal';
import { WorkspaceHeader, type AppHeaderControls } from '../canvas/WorkspaceHeader';

interface TeacherAssistantProps {
  appControls?: AppHeaderControls;
}

export const TeacherAssistant: React.FC<TeacherAssistantProps> = ({ appControls }) => {
  const { selectedTopic, teacherResponseMode, setTeacherResponseMode } = useEduOSStore();
  const [isGraphicalViewOpen, setIsGraphicalViewOpen] = useState(false);

  return (
    <div className="flex flex-col h-full bg-[var(--glass-bg)] rounded-2xl border border-[var(--border-subtle)] overflow-hidden shadow-2xl transition-all duration-300">
      {/* Unified Header Bar (Workspace + Classroom Controls) */}
      <WorkspaceHeader
        title="EduOS - Live Teaching Assistant"
        subtitle={
          selectedTopic ? (
            <>
              Context: <span className="text-[var(--accent-primary)] font-medium">{selectedTopic.name}</span>
            </>
          ) : undefined
        }
        appControls={appControls}
        workspaceActions={
          <>
            <button
              onClick={() => setIsGraphicalViewOpen(true)}
              className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl text-[10px] font-bold border border-[var(--border-subtle)] bg-[var(--glass-bg)] text-[var(--accent-primary)] hover:border-[var(--accent-primary)] transition-all cursor-pointer shadow-sm hover:scale-105"
              title="Open Teacher Resource Studio (Roadmap, Teaching Content, PPT & Images)"
            >
              <BookOpen className="w-3.5 h-3.5 text-[var(--accent-primary)]" />
              <span>Resource Studio</span>
            </button>

            <div className="flex items-center gap-1 bg-[var(--glass-bg)] px-2 py-1.5 rounded-xl border border-[var(--border-subtle)]">
              <span className="text-[9px] text-[var(--text-secondary)] font-mono">Mode:</span>
              <select
                value={teacherResponseMode}
                onChange={(e: any) => setTeacherResponseMode(e.target.value)}
                className="bg-transparent text-[10px] text-[var(--accent-primary)] focus:outline-none cursor-pointer"
              >
                <option value="hybrid" className="bg-[var(--card-bg)] text-[var(--text-primary)]">Hybrid</option>
                <option value="institution_grounded" className="bg-[var(--card-bg)] text-[var(--text-primary)]">Grounded</option>
                <option value="general" className="bg-[var(--card-bg)] text-[var(--text-primary)]">General</option>
              </select>
            </div>
          </>
        }
      />

      {/* Interactive Whiteboard Workspace */}
      <div className="flex-1 min-h-0">
        <DrawingCanvas conversationId={null} />
      </div>

      {/* Second Brain Knowledge Graph Modal */}
      <SecondBrainGraphModal
        isOpen={isGraphicalViewOpen}
        onClose={() => setIsGraphicalViewOpen(false)}
      />
    </div>
  );
};

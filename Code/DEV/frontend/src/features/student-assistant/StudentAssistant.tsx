import { useState } from 'react';
import { useEduOSStore } from '../../store/store';
import { Network } from 'lucide-react';
import { DrawingCanvas } from '../canvas/DrawingCanvas';
import { SecondBrainGraphModal } from '../canvas/SecondBrainGraphModal';
import { WorkspaceHeader, type AppHeaderControls } from '../canvas/WorkspaceHeader';

interface StudentAssistantProps {
  appControls?: AppHeaderControls;
}

export const StudentAssistant: React.FC<StudentAssistantProps> = ({ appControls }) => {
  const { selectedTopic } = useEduOSStore();
  const [isGraphicalViewOpen, setIsGraphicalViewOpen] = useState(false);

  return (
    <div className="flex flex-col h-full bg-[var(--glass-bg)] rounded-2xl border border-[var(--border-subtle)] overflow-hidden shadow-2xl transition-all duration-300">
      {/* Unified Header Bar (Workspace + Student/Class Controls) */}
      <WorkspaceHeader
        title="EduOS - Student Interactive Board"
        subtitle={
          <>
            Live notes & study workspace{' '}
            {selectedTopic && (
              <>
                on <span className="text-[var(--accent-primary)] font-medium">{selectedTopic.name}</span>
              </>
            )}
          </>
        }
        appControls={appControls}
        workspaceActions={
          <button
            onClick={() => setIsGraphicalViewOpen(true)}
            className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl text-[10px] font-bold border border-[var(--border-subtle)] bg-[var(--glass-bg)] text-[var(--accent-primary)] hover:border-[var(--accent-primary)] transition-all cursor-pointer shadow-sm hover:scale-105"
            title="Open Second Brain Knowledge Graph (Nodes & Edges)"
          >
            <Network className="w-3.5 h-3.5 text-[var(--accent-primary)]" />
            <span>Graphical View</span>
          </button>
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

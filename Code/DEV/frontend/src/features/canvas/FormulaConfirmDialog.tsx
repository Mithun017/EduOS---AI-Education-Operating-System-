import React, { useState, useEffect } from 'react';
import { X, Check, BarChart2, GripHorizontal, Sparkles, Globe } from 'lucide-react';
import type { RecognizeFormulaResult } from '../../lib/api';

interface FormulaConfirmDialogProps {
  isOpen: boolean;
  onClose: () => void;
  recognizedText: string;
  ocrMetadata?: RecognizeFormulaResult | null;
  onConfirm: (finalFormula: string) => void;
  onVisualizeText?: (text: string) => void;
  onWebSearchText?: (text: string) => void;
}

const CONTENT_TYPE_LABELS: Record<string, string> = {
  math_equation: 'Math Equation',
  handwritten_text: 'Handwritten Text',
  diagram: 'Diagram / Sketch',
  graph_plot: '2D Coordinate Graph',
  chemistry: 'Chemistry Formula',
  table: 'Table / Grid',
  mixed: 'Mixed Notes & Math',
};

export const FormulaConfirmDialog: React.FC<FormulaConfirmDialogProps> = ({
  isOpen,
  onClose,
  recognizedText,
  ocrMetadata,
  onConfirm,
  onVisualizeText,
  onWebSearchText,
}) => {
  const [formula, setFormula] = useState(recognizedText);
  const [position, setPosition] = useState({ x: 0, y: 0 });
  const [isDragging, setIsDragging] = useState(false);
  const [dragOffset, setDragOffset] = useState({ x: 0, y: 0 });

  useEffect(() => {
    setFormula(recognizedText);
    setPosition({ x: 0, y: 0 });
  }, [recognizedText, isOpen]);

  if (!isOpen) return null;

  const handlePointerDown = (e: React.PointerEvent) => {
    setIsDragging(true);
    setDragOffset({
      x: e.clientX - position.x,
      y: e.clientY - position.y
    });
  };

  const handlePointerMove = (e: React.PointerEvent) => {
    if (!isDragging) return;
    setPosition({
      x: e.clientX - dragOffset.x,
      y: e.clientY - dragOffset.y
    });
  };

  const handlePointerUp = () => {
    setIsDragging(false);
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    onConfirm(formula);
  };

  const contentTypeLabel = ocrMetadata?.content_type
    ? CONTENT_TYPE_LABELS[ocrMetadata.content_type] || ocrMetadata.content_type
    : null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/40 backdrop-blur-xs select-none pointer-events-auto"
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
    >
      <div
        className="w-full max-w-lg bg-[var(--card-bg)] border border-[var(--border-subtle)] rounded-2xl shadow-2xl overflow-hidden glass-panel transition-transform"
        style={{
          transform: `translate(${position.x}px, ${position.y}px)`,
        }}
      >
        {/* Draggable Header */}
        <div
          onPointerDown={handlePointerDown}
          className="flex items-center justify-between p-4 border-b border-[var(--border-subtle)] cursor-grab active:cursor-grabbing hover:bg-[var(--accent-primary-soft)]/30 transition-colors"
          title="Click and drag header to move window anywhere on screen"
        >
          <div className="flex items-center gap-2 text-[var(--accent-primary)] font-bold">
            <GripHorizontal className="w-5 h-5 opacity-70" />
            <BarChart2 size={18} />
            <h3 className="font-bold text-sm text-[var(--text-primary)]">AI Handwriting & Formula Recognition</h3>
          </div>
          <div className="flex items-center gap-2">
            {contentTypeLabel && (
              <span className="px-2 py-0.5 rounded-full text-[10px] font-bold font-mono bg-[var(--accent-primary-soft)] text-[var(--accent-primary)] border border-[var(--border-subtle)]">
                {contentTypeLabel}
              </span>
            )}
            <button
              onClick={onClose}
              onPointerDown={(e) => e.stopPropagation()}
              className="p-1 rounded-lg hover:bg-rose-500/20 text-[var(--text-secondary)] hover:text-rose-400 transition-colors cursor-pointer"
            >
              <X size={18} />
            </button>
          </div>
        </div>

        {/* Form Body */}
        <form onSubmit={handleSubmit} className="p-4 space-y-3.5">
          <div className="space-y-2">
            <label className="text-xs font-semibold text-[var(--text-secondary)] uppercase tracking-wider">
              Recognized Handwriting / Equation
            </label>
            <input
              type="text"
              value={formula}
              onChange={(e) => setFormula(e.target.value)}
              className="w-full px-4 py-3 bg-[var(--input-bg)] border border-[var(--border-subtle)] rounded-xl text-[var(--text-primary)] placeholder-[var(--text-secondary)] focus:outline-none focus:border-[var(--accent-primary)] font-mono text-base transition-all"
              placeholder="e.g. y = x^2 - 4x + 3, A = B, or handwritten notes"
              autoFocus
            />
            <p className="text-xs text-[var(--text-secondary)] leading-relaxed">
              Review or edit the recognized content. Functions of <code className="font-mono text-[var(--text-primary)]">x</code> plot directly; equations and text create a clean note card.
            </p>
          </div>

          {ocrMetadata && (ocrMetadata.summary || ocrMetadata.latex || (ocrMetadata.transcription && ocrMetadata.transcription !== formula)) && (
            <div className="p-3 rounded-xl bg-[var(--glass-bg)] border border-[var(--border-subtle)] space-y-1.5 text-xs">
              {ocrMetadata.transcription && ocrMetadata.transcription !== formula && (
                <div>
                  <span className="text-[10px] font-bold uppercase text-[var(--accent-primary)] block">Full Transcription</span>
                  <p className="text-[var(--text-primary)] whitespace-pre-wrap">{ocrMetadata.transcription}</p>
                </div>
              )}
              {ocrMetadata.latex && (
                <div className="font-mono text-[11px] text-[var(--text-secondary)]">
                  <span className="font-bold text-[var(--accent-primary)]">LaTeX:</span> {ocrMetadata.latex}
                </div>
              )}
              {ocrMetadata.summary && (
                <p className="text-[var(--text-secondary)] leading-relaxed">{ocrMetadata.summary}</p>
              )}
            </div>
          )}

          {/* Action buttons */}
          <div className="flex flex-wrap gap-2 justify-between items-center pt-2">
            <div className="flex gap-1.5">
              {onVisualizeText && (
                <button
                  type="button"
                  onClick={() => onVisualizeText(formula)}
                  className="flex items-center gap-1 px-3 py-2 text-xs font-bold text-[var(--accent-primary)] bg-[var(--accent-primary-soft)] hover:opacity-90 border border-[var(--border-subtle)] rounded-xl transition-all cursor-pointer"
                  title="Explain this recognized handwriting visually"
                >
                  <Sparkles size={13} />
                  <span>Visualize</span>
                </button>
              )}
              {onWebSearchText && (
                <button
                  type="button"
                  onClick={() => onWebSearchText(formula)}
                  className="flex items-center gap-1 px-3 py-2 text-xs font-bold text-sky-400 bg-sky-500/15 hover:bg-sky-500/25 border border-sky-500/30 rounded-xl transition-all cursor-pointer"
                  title="Search web resources for this handwriting"
                >
                  <Globe size={13} />
                  <span>Web Search</span>
                </button>
              )}
            </div>

            <div className="flex gap-2 ml-auto">
              <button
                type="button"
                onClick={onClose}
                className="px-4 py-2 text-sm text-[var(--text-secondary)] bg-[var(--glass-bg)] hover:bg-[var(--glass-bg-hover)] border border-[var(--border-subtle)] rounded-xl transition-all cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                className="flex items-center gap-1.5 px-4 py-2 text-sm bg-[var(--accent-primary)] text-[var(--text-inverse)] font-bold rounded-xl shadow-lg hover:scale-105 active:scale-95 transition-all cursor-pointer"
              >
                <Check size={16} />
                <span>{ocrMetadata?.plottable_expression ? 'Plot Curve' : 'Confirm'}</span>
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
};

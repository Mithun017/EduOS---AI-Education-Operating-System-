import React, { useState, useEffect } from 'react';
import { X, Calculator, GripHorizontal, Sparkles, Globe, Send, Box, TrendingUp } from 'lucide-react';
import type { RecognizeFormulaResult } from '../../lib/api';

interface FormulaConfirmDialogProps {
  isOpen: boolean;
  onClose: () => void;
  recognizedText: string;
  ocrMetadata?: RecognizeFormulaResult | null;
  onConfirm: (finalFormula: string, preferredMode?: '2d' | '3d') => void;
  onMathPrompt?: (finalFormula: string, promptText: string) => void;
  onVisualizeText?: (text: string) => void;
  onWebSearchText?: (text: string) => void;
}

const CONTENT_TYPE_LABELS: Record<string, string> = {
  math_equation: 'Math Equation',
  handwritten_text: 'Handwritten Text',
  diagram: 'Diagram / Sketch',
  graph_plot: 'Coordinate Graph',
  chemistry: 'Chemistry Formula',
  table: 'Table / Grid',
  mixed: 'Mixed Notes & Math',
};

const QUICK_MATH_PROMPTS = [
  { label: 'Solve & Print on Board', prompt: 'Solve step by step and print the defined solution on the board' },
  { label: 'Differentiate', prompt: 'Find the derivative step by step' },
  { label: 'Integrate', prompt: 'Evaluate the integral step by step' },
  { label: 'Simplify / Factor', prompt: 'Simplify and factor step by step' },
  { label: 'Find Roots', prompt: 'Find all roots and intercepts step by step' },
  { label: 'Check Mistakes', prompt: 'Check the math steps for mistakes and show the corrected solution' },
];

export const FormulaConfirmDialog: React.FC<FormulaConfirmDialogProps> = ({
  isOpen,
  onClose,
  recognizedText,
  ocrMetadata,
  onConfirm,
  onMathPrompt,
  onVisualizeText,
  onWebSearchText,
}) => {
  const [formula, setFormula] = useState(recognizedText);
  const [mathPrompt, setMathPrompt] = useState('');
  const [position, setPosition] = useState({ x: 0, y: 0 });
  const [isDragging, setIsDragging] = useState(false);
  const [dragOffset, setDragOffset] = useState({ x: 0, y: 0 });

  useEffect(() => {
    setFormula(recognizedText);
    setMathPrompt('');
    setPosition({ x: 0, y: 0 });
  }, [recognizedText, isOpen]);

  if (!isOpen) return null;

  const handlePointerDown = (e: React.PointerEvent) => {
    setIsDragging(true);
    setDragOffset({
      x: e.clientX - position.x,
      y: e.clientY - position.y,
    });
  };

  const handlePointerMove = (e: React.PointerEvent) => {
    if (!isDragging) return;
    setPosition({
      x: e.clientX - dragOffset.x,
      y: e.clientY - dragOffset.y,
    });
  };

  const handlePointerUp = () => {
    setIsDragging(false);
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedPrompt = mathPrompt.trim();
    if (trimmedPrompt && onMathPrompt) {
      onMathPrompt(formula, trimmedPrompt);
    } else {
      onConfirm(formula);
    }
  };

  const contentTypeLabel = ocrMetadata?.content_type
    ? CONTENT_TYPE_LABELS[ocrMetadata.content_type] || ocrMetadata.content_type
    : null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/45 backdrop-blur-xs select-none pointer-events-auto"
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
    >
      <div
        className="w-full max-w-xl bg-[var(--card-bg)] border border-[var(--border-subtle)] rounded-2xl shadow-2xl overflow-hidden glass-panel transition-transform"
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
            <Calculator size={18} />
            <h3 className="font-bold text-sm text-[var(--text-primary)]">Math Assist</h3>
          </div>
          <div className="flex items-center gap-2">
            {contentTypeLabel && (
              <span className="px-2 py-0.5 rounded-full text-[10px] font-bold font-mono bg-[var(--accent-primary-soft)] text-[var(--accent-primary)] border border-[var(--border-subtle)]">
                {contentTypeLabel}
              </span>
            )}
            <button
              type="button"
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
          <div className="space-y-1.5">
            <label className="text-[11px] font-bold text-[var(--text-secondary)] uppercase tracking-wider">
              Detected Equation / Selection
            </label>
            <input
              type="text"
              value={formula}
              onChange={(e) => setFormula(e.target.value)}
              className="w-full px-3.5 py-2.5 bg-[var(--input-bg)] border border-[var(--border-subtle)] rounded-xl text-[var(--text-primary)] placeholder-[var(--text-secondary)] focus:outline-none focus:border-[var(--accent-primary)] font-mono text-sm transition-all"
              placeholder="e.g. 2x + 5 = 15, y = x^2 - 4, or z = sin(x) * cos(y)"
            />
          </div>

          {/* Prompt Bar for Math Actions */}
          <div className="space-y-2">
            <label className="text-[11px] font-bold text-[var(--text-secondary)] uppercase tracking-wider flex items-center justify-between">
              <span>Ask Math Assist (Optional Prompt)</span>
              <span className="text-[10px] font-normal normal-case text-[var(--accent-primary)]">
                Type &ldquo;solve&rdquo; to print solution right on the board
              </span>
            </label>
            <div className="flex gap-2">
              <input
                type="text"
                value={mathPrompt}
                onChange={(e) => setMathPrompt(e.target.value)}
                autoFocus
                placeholder="e.g. solve, find roots, differentiate, plot 3D, check mistakes..."
                className="flex-1 px-3.5 py-2.5 bg-[var(--input-bg)] border border-[var(--border-subtle)] rounded-xl text-xs text-[var(--text-primary)] placeholder-[var(--text-secondary)] focus:outline-none focus:border-[var(--accent-primary)] transition-all"
              />
              {onMathPrompt && (
                <button
                  type="button"
                  onClick={() => onMathPrompt(formula, mathPrompt.trim() || 'Solve step by step and print the defined solution on the board')}
                  className="px-3.5 py-2 rounded-xl bg-emerald-500/20 text-emerald-300 border border-emerald-500/40 hover:bg-emerald-500/30 font-bold text-xs flex items-center gap-1.5 cursor-pointer shrink-0 transition-all"
                  title="Solve and print clean defined steps directly onto the whiteboard"
                >
                  <Send size={13} />
                  <span>{mathPrompt.trim() ? 'Run Prompt' : 'Solve on Board'}</span>
                </button>
              )}
            </div>

            <div className="flex flex-wrap gap-1.5 pt-0.5">
              {QUICK_MATH_PROMPTS.map((chip) => (
                <button
                  key={chip.label}
                  type="button"
                  onClick={() => {
                    if (onMathPrompt) {
                      onMathPrompt(formula, chip.prompt);
                    } else {
                      setMathPrompt(chip.prompt);
                    }
                  }}
                  className="px-2.5 py-1 rounded-lg bg-[var(--input-bg)] border border-[var(--border-subtle)] hover:border-[var(--accent-primary)] text-[10px] font-semibold text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer transition-all"
                >
                  {chip.label}
                </button>
              ))}
            </div>
          </div>

          {ocrMetadata && (ocrMetadata.summary || ocrMetadata.latex || (ocrMetadata.transcription && ocrMetadata.transcription !== formula)) && (
            <div className="p-3 rounded-xl bg-[var(--glass-bg)] border border-[var(--border-subtle)] space-y-1 text-xs max-h-28 overflow-y-auto">
              {ocrMetadata.transcription && ocrMetadata.transcription !== formula && (
                <div>
                  <span className="text-[10px] font-bold uppercase text-[var(--accent-primary)] block">Transcription</span>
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
          <div className="flex flex-wrap gap-2 justify-between items-center pt-2 border-t border-[var(--border-subtle)]">
            <div className="flex gap-1.5">
              {onVisualizeText && (
                <button
                  type="button"
                  onClick={() => onVisualizeText(formula)}
                  className="flex items-center gap-1 px-2.5 py-1.5 text-xs font-bold text-[var(--accent-primary)] bg-[var(--accent-primary-soft)] hover:opacity-90 border border-[var(--border-subtle)] rounded-xl transition-all cursor-pointer"
                  title="Explain visually"
                >
                  <Sparkles size={13} />
                  <span>Visualize</span>
                </button>
              )}
              {onWebSearchText && (
                <button
                  type="button"
                  onClick={() => onWebSearchText(formula)}
                  className="flex items-center gap-1 px-2.5 py-1.5 text-xs font-bold text-sky-400 bg-sky-500/15 hover:bg-sky-500/25 border border-sky-500/30 rounded-xl transition-all cursor-pointer"
                  title="Grounded web research"
                >
                  <Globe size={13} />
                  <span>Web Search</span>
                </button>
              )}
            </div>

            <div className="flex flex-wrap gap-1.5 ml-auto">
              <button
                type="button"
                onClick={onClose}
                className="px-3 py-1.5 text-xs font-semibold text-[var(--text-secondary)] bg-[var(--glass-bg)] hover:bg-[var(--glass-bg-hover)] border border-[var(--border-subtle)] rounded-xl transition-all cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => onConfirm(formula, '3d')}
                className="flex items-center gap-1 px-3 py-1.5 text-xs font-bold bg-purple-500/20 text-purple-300 border border-purple-500/40 hover:bg-purple-500/30 rounded-xl transition-all cursor-pointer"
                title="Plot in 3D axes (+x, -x, +y, -y, +z, -z)"
              >
                <Box size={13} />
                <span>Plot 3D</span>
              </button>
              <button
                type="submit"
                className="flex items-center gap-1.5 px-3.5 py-1.5 text-xs bg-[var(--accent-primary)] text-[var(--text-inverse)] font-bold rounded-xl shadow-lg hover:scale-[1.02] active:scale-95 transition-all cursor-pointer"
              >
                <TrendingUp size={13} />
                <span>{mathPrompt.trim() ? 'Ask Math Assist' : 'Plot 2D Graph'}</span>
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
};

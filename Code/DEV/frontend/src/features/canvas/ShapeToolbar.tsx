import React, { useState, useRef, useLayoutEffect, useEffect } from 'react';
import { PenTool, Eraser, Trash2, Undo2, Redo2, Grid, Move, BarChart2, Edit3, Shapes, Globe, Sparkles, ChevronDown, Upload, Crop, Wand2, CircleDot, Columns3, Circle, Lasso, MousePointerClick } from 'lucide-react';

export type AnalysisToolKind = 'plot' | 'visualize' | 'web_search' | 'do';
export type EraserMode = 'precision' | 'stroke' | 'big' | 'crop' | 'freehand';
type ToolbarMenuMode = 'collapsed' | 'circle' | 'bar';

interface ShapeToolbarProps {
  activeTool: 'pen' | 'eraser' | 'lasso' | 'select';
  setActiveTool: (tool: 'pen' | 'eraser' | 'lasso' | 'select') => void;
  eraserMode: EraserMode;
  setEraserMode: (mode: EraserMode) => void;
  canvasMode: 'writing' | 'drawing';
  setCanvasMode: (mode: 'writing' | 'drawing') => void;
  strokeColor: string;
  setStrokeColor: (color: string) => void;
  strokeWidth: number;
  setStrokeWidth: (width: number) => void;
  snapToGrid: boolean;
  setSnapToGrid: (snap: boolean) => void;
  canUndo: boolean;
  canRedo: boolean;
  onUndo: () => void;
  onRedo: () => void;
  onClear: () => void;
  onRecognize: () => void;
  onWebSearch: () => void;
  onVisualize: () => void;
  onDoInstruction?: () => void;
  onCropAnalyze?: (tool: AnalysisToolKind) => void;
  pendingCropTool?: AnalysisToolKind | null;
  onSaveCanvas: () => void;
  onUploadFile?: (file: File) => void;
  hasSelection: boolean;
}

const COLOR_PALETTE = [
  { name: 'Default', value: '#D6C8DF' },
  { name: 'Sky', value: '#38BDF8' },
  { name: 'Emerald', value: '#34D399' },
  { name: 'Pink', value: '#F472B6' },
  { name: 'Amber', value: '#FBBF24' },
  { name: 'Red', value: '#F87171' },
  { name: 'White', value: '#FFFFFF' }
];

const MARKER_SIZES = [
  { label: 'Fine', value: 2, sizeClass: 'w-2 h-2' },
  { label: 'Medium', value: 5, sizeClass: 'w-3.5 h-3.5' },
  { label: 'Bold', value: 10, sizeClass: 'w-5 h-5' },
  { label: 'Highlighter', value: 20, sizeClass: 'w-6 h-6 opacity-70' }
];

const GEAR_ICON_PATH =
  'M480-480ZM370-80l-16-128q-13-5-24.5-12T307-235l-119 50L78-375l103-78q-1-7-1-13.5v-27q0-6.5 1-13.5L78-585l110-190 119 50q11-8 23-15t24-12l16-128h220l16 128q13 5 24.5 12t22.5 15l119-50 110 190-74 56q-22-11-45-18.5T714-558l63-48-39-68-99 42q-22-23-48.5-38.5T533-694l-13-106h-79l-14 106q-31 8-57.5 23.5T321-633l-99-41-39 68 86 64q-5 15-7 30t-2 32q0 16 2 31t7 30l-86 65 39 68 99-42q17 17 36.5 30.5T400-275q1 57 23.5 107T484-80H370Zm41-279q6-20 14.5-38.5T445-433q-11-8-17-20.5t-6-26.5q0-25 17.5-42.5T482-540q14 0 27 6.5t21 17.5q17-11 35-19.5t38-13.5q-18-32-50-51.5T482-620q-59 0-99.5 41T342-480q0 38 18.5 70.5T411-359Zm269 199 120-120-120-120-28 28 72 72H560v40h163l-71 72 28 28Zm-141.5 21.5Q480-197 480-280t58.5-141.5Q597-480 680-480t141.5 58.5Q880-363 880-280t-58.5 141.5Q763-80 680-80t-141.5-58.5Z';

const WHEEL_SIZE = 204;
const WHEEL_CENTER = WHEEL_SIZE / 2;
const WHEEL_INNER_R = 25;
const WHEEL_OUTER_R = 99;

const polarToCartesian = (cx: number, cy: number, r: number, angleDeg: number) => {
  const rad = ((angleDeg - 90) * Math.PI) / 180;
  return {
    x: cx + r * Math.cos(rad),
    y: cy + r * Math.sin(rad),
  };
};

const describeAnnularSector = (
  cx: number,
  cy: number,
  innerR: number,
  outerR: number,
  startDeg: number,
  endDeg: number
): string => {
  const oStart = polarToCartesian(cx, cy, outerR, startDeg);
  const oEnd = polarToCartesian(cx, cy, outerR, endDeg);
  const iEnd = polarToCartesian(cx, cy, innerR, endDeg);
  const iStart = polarToCartesian(cx, cy, innerR, startDeg);
  const largeArc = endDeg - startDeg > 180 ? 1 : 0;
  return [
    `M ${oStart.x.toFixed(2)} ${oStart.y.toFixed(2)}`,
    `A ${outerR} ${outerR} 0 ${largeArc} 1 ${oEnd.x.toFixed(2)} ${oEnd.y.toFixed(2)}`,
    `L ${iEnd.x.toFixed(2)} ${iEnd.y.toFixed(2)}`,
    `A ${innerR} ${innerR} 0 ${largeArc} 0 ${iStart.x.toFixed(2)} ${iStart.y.toFixed(2)}`,
    'Z',
  ].join(' ');
};

export const ShapeToolbar: React.FC<ShapeToolbarProps> = ({
  activeTool,
  setActiveTool,
  eraserMode,
  setEraserMode,
  canvasMode,
  setCanvasMode,
  strokeColor,
  setStrokeColor,
  strokeWidth,
  setStrokeWidth,
  snapToGrid,
  setSnapToGrid,
  canUndo,
  canRedo,
  onUndo,
  onRedo,
  onClear,
  onRecognize,
  onWebSearch,
  onVisualize,
  onDoInstruction,
  onCropAnalyze,
  pendingCropTool,
  onSaveCanvas,
  onUploadFile,
  hasSelection: _hasSelection,
}) => {
  const [menuMode, setMenuMode] = useState<ToolbarMenuMode>('collapsed');
  const [coords, setCoords] = useState<{ left: number; top: number } | null>(null);
  const [boardSize, setBoardSize] = useState<{ width: number; height: number }>({ width: 1200, height: 800 });
  const [_isDragging, setIsDragging] = useState(false);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const clickTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prevMenuModeRef = useRef<ToolbarMenuMode>('collapsed');
  const restingGearCoordsRef = useRef<{ left: number; top: number } | null>(null);
  const movedWhileOpenRef = useRef(false);
  const dragStartRef = useRef<{
    startX: number;
    startY: number;
    initialLeft: number;
    initialTop: number;
    hasMoved: boolean;
  } | null>(null);

  const [showPenPopover, setShowPenPopover] = useState(false);
  const [showEraserPopover, setShowEraserPopover] = useState(false);
  const [showAnalysisPopover, setShowAnalysisPopover] = useState(false);
  const [hoveredSector, setHoveredSector] = useState<string | null>(null);
  const popoverTimeoutRef = useRef<any>(null);
  const eraserTimeoutRef = useRef<any>(null);
  const analysisTimeoutRef = useRef<any>(null);
  const analysisOpenedAtRef = useRef<number>(0);
  const analysisContainerRef = useRef<HTMLDivElement>(null);
  const penContainerRef = useRef<HTMLDivElement>(null);
  const eraserContainerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    return () => {
      if (clickTimerRef.current) clearTimeout(clickTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!showAnalysisPopover && !showPenPopover && !showEraserPopover) return;
    const handleOutside = (e: PointerEvent) => {
      const target = e.target as Node;
      if (showAnalysisPopover && analysisContainerRef.current && !analysisContainerRef.current.contains(target)) {
        setShowAnalysisPopover(false);
      }
      if (showPenPopover && penContainerRef.current && !penContainerRef.current.contains(target)) {
        setShowPenPopover(false);
      }
      if (showEraserPopover && eraserContainerRef.current && !eraserContainerRef.current.contains(target)) {
        setShowEraserPopover(false);
      }
    };
    window.addEventListener('pointerdown', handleOutside);
    return () => window.removeEventListener('pointerdown', handleOutside);
  }, [showAnalysisPopover, showPenPopover, showEraserPopover]);

  const getBoardRect = (): DOMRect => {
    const el = toolbarRef.current;
    const board = (el?.closest('[data-canvas-board="true"]') as HTMLElement | null) || el?.parentElement;
    if (board) return board.getBoundingClientRect();
    return new DOMRect(0, 0, window.innerWidth, window.innerHeight);
  };

  const clampCoords = (rawLeft: number, rawTop: number, toolbarW: number, toolbarH: number, boardW: number, boardH: number) => {
    const pad = 8;
    const maxLeft = Math.max(pad, boardW - toolbarW - pad);
    const maxTop = Math.max(pad, boardH - toolbarH - pad);
    return {
      left: Math.round(Math.max(pad, Math.min(maxLeft, rawLeft))),
      top: Math.round(Math.max(pad, Math.min(maxTop, rawTop))),
    };
  };

  useLayoutEffect(() => {
    const el = toolbarRef.current;
    if (!el) return;
    const boardRect = getBoardRect();
    const toolbarRect = el.getBoundingClientRect();
    const prevMode = prevMenuModeRef.current;
    prevMenuModeRef.current = menuMode;
    setBoardSize({ width: boardRect.width, height: boardRect.height });

    setCoords((prev) => {
      let targetLeft = prev ? prev.left : (boardRect.width - toolbarRect.width) / 2;
      let targetTop = prev ? prev.top : 16;

      if (!prev && menuMode === 'collapsed') {
        const init = clampCoords(targetLeft, targetTop, toolbarRect.width, toolbarRect.height, boardRect.width, boardRect.height);
        restingGearCoordsRef.current = init;
        return init;
      }

      if (prev && prevMode !== menuMode) {
        if (prevMode === 'collapsed' && menuMode === 'circle') {
          restingGearCoordsRef.current = prev;
          movedWhileOpenRef.current = false;
          targetLeft = prev.left + 22 - WHEEL_CENTER;
          targetTop = prev.top + 22 - WHEEL_CENTER;
        } else if (prevMode === 'collapsed' && menuMode === 'bar') {
          restingGearCoordsRef.current = prev;
          movedWhileOpenRef.current = false;
          targetLeft = prev.left + 22 - toolbarRect.width / 2;
          targetTop = prev.top;
        } else if (menuMode === 'collapsed') {
          // Restore exact collapsed spot if user didn't drag the open wheel/bar
          if (restingGearCoordsRef.current && !movedWhileOpenRef.current) {
            targetLeft = restingGearCoordsRef.current.left;
            targetTop = restingGearCoordsRef.current.top;
          } else if (prevMode === 'circle') {
            targetLeft = prev.left + WHEEL_CENTER - 22;
            targetTop = prev.top + WHEEL_CENTER - 22;
          } else {
            targetLeft = prev.left;
            targetTop = prev.top;
          }
          movedWhileOpenRef.current = false;
        } else if (prevMode === 'circle' && menuMode === 'bar') {
          targetLeft = prev.left + WHEEL_CENTER - toolbarRect.width / 2;
          targetTop = prev.top + WHEEL_CENTER - 22;
        } else if (prevMode === 'bar' && menuMode === 'circle') {
          targetLeft = prev.left + 22 - WHEEL_CENTER;
          targetTop = prev.top + 22 - WHEEL_CENTER;
        }
      }

      const next = clampCoords(targetLeft, targetTop, toolbarRect.width, toolbarRect.height, boardRect.width, boardRect.height);
      if (menuMode === 'collapsed') {
        restingGearCoordsRef.current = next;
      }
      if (prev && prev.left === next.left && prev.top === next.top) return prev;
      return next;
    });
  }, [menuMode, pendingCropTool]);

  useEffect(() => {
    const handleResize = () => {
      const el = toolbarRef.current;
      if (!el) return;
      const boardRect = getBoardRect();
      const toolbarRect = el.getBoundingClientRect();
      setBoardSize({ width: boardRect.width, height: boardRect.height });
      setCoords((prev) => {
        if (!prev) return prev;
        return clampCoords(prev.left, prev.top, toolbarRect.width, toolbarRect.height, boardRect.width, boardRect.height);
      });
    };
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, []);

  const handlePointerDown = (e: React.PointerEvent) => {
    e.stopPropagation();
    try {
      (e.target as HTMLElement).setPointerCapture(e.pointerId);
    } catch { }

    const el = toolbarRef.current;
    const boardRect = getBoardRect();
    const elRect = el?.getBoundingClientRect();
    const fallbackLeft = elRect ? elRect.left - boardRect.left : 16;
    const fallbackTop = elRect ? elRect.top - boardRect.top : 16;

    dragStartRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      initialLeft: coords?.left ?? fallbackLeft,
      initialTop: coords?.top ?? fallbackTop,
      hasMoved: false,
    };
    setIsDragging(true);
  };

  const handlePointerMove = (e: React.PointerEvent) => {
    if (!dragStartRef.current || !toolbarRef.current) return;
    const dx = e.clientX - dragStartRef.current.startX;
    const dy = e.clientY - dragStartRef.current.startY;
    // Ignore tiny click/stylus micro-tremor so clicking never drifts the menu
    if (!dragStartRef.current.hasMoved) {
      if (Math.abs(dx) <= 5 && Math.abs(dy) <= 5) return;
      dragStartRef.current.hasMoved = true;
    }

    const boardRect = getBoardRect();
    const toolbarRect = toolbarRef.current.getBoundingClientRect();
    const clamped = clampCoords(
      dragStartRef.current.initialLeft + dx,
      dragStartRef.current.initialTop + dy,
      toolbarRect.width,
      toolbarRect.height,
      boardRect.width,
      boardRect.height
    );
    if (menuMode === 'collapsed') {
      restingGearCoordsRef.current = clamped;
    } else {
      movedWhileOpenRef.current = true;
    }
    setCoords(clamped);
  };

  const handlePointerUp = (e: React.PointerEvent) => {
    e.stopPropagation();
    try {
      (e.target as HTMLElement).releasePointerCapture(e.pointerId);
    } catch { }
    setIsDragging(false);

    const moved = dragStartRef.current?.hasMoved;
    dragStartRef.current = null;
    if (moved) return;

    // Single tap opens Radial Circle (or collapses if already open);
    // Double tap opens the full Horizontal Bar directly.
    if (clickTimerRef.current) {
      clearTimeout(clickTimerRef.current);
      clickTimerRef.current = null;
      setShowPenPopover(false);
      setShowEraserPopover(false);
      setShowAnalysisPopover(false);
      setMenuMode('bar');
      return;
    }

    clickTimerRef.current = setTimeout(() => {
      clickTimerRef.current = null;
      setShowPenPopover(false);
      setShowEraserPopover(false);
      setShowAnalysisPopover(false);
      setMenuMode((prev) => (prev === 'collapsed' ? 'circle' : 'collapsed'));
    }, 220);
  };

  const handleMouseEnterPen = () => {
    if (popoverTimeoutRef.current) clearTimeout(popoverTimeoutRef.current);
    setShowPenPopover(true);
  };

  const handleMouseLeavePen = () => {
    popoverTimeoutRef.current = setTimeout(() => {
      setShowPenPopover(false);
    }, 300);
  };

  const handleMouseEnterEraser = () => {
    if (eraserTimeoutRef.current) clearTimeout(eraserTimeoutRef.current);
    setShowEraserPopover(true);
  };

  const handleMouseLeaveEraser = () => {
    eraserTimeoutRef.current = setTimeout(() => {
      setShowEraserPopover(false);
    }, 300);
  };

  const handleMouseEnterAnalysis = () => {
    if (analysisTimeoutRef.current) clearTimeout(analysisTimeoutRef.current);
    setShowAnalysisPopover((prev) => {
      if (!prev) analysisOpenedAtRef.current = Date.now();
      return true;
    });
  };

  const handleMouseLeaveAnalysis = () => {
    analysisTimeoutRef.current = setTimeout(() => {
      setShowAnalysisPopover(false);
    }, 350);
  };

  const openPopoversUpward = coords ? coords.top > boardSize.height * 0.55 : false;
  const alignAnalysisLeft = coords ? coords.left < 180 : false;
  const isCompactBoard = boardSize.width < 640;
  const anchorStyle: React.CSSProperties = coords
    ? { left: `${coords.left}px`, top: `${coords.top}px` }
    : { left: '50%', top: '16px', transform: 'translateX(-50%)' };

  const hiddenFileInput = (
    <input
      type="file"
      ref={fileInputRef}
      onChange={(e) => {
        const file = e.target.files?.[0];
        if (file && onUploadFile) {
          onUploadFile(file);
        }
        if (fileInputRef.current) {
          fileInputRef.current.value = '';
        }
      }}
      accept="image/*,.pdf,.ppt,.pptx,.doc,.docx,.txt"
      className="hidden"
    />
  );

  const penPopoverContent = (
    <div
      className="p-3 bg-[var(--card-bg)] backdrop-blur-2xl border border-[var(--border-subtle)] rounded-2xl shadow-2xl min-w-[240px] sm:min-w-[270px] max-w-[calc(100vw-24px)] max-h-[calc(100dvh-120px)] overflow-y-auto space-y-3 animate-fade-in"
      onPointerDown={(e) => e.stopPropagation()}
    >
      <div className="space-y-1">
        <span className="text-[9px] font-extrabold uppercase text-[var(--text-secondary)] tracking-wider">Canvas Mode</span>
        <div className="flex gap-1 p-1 bg-[var(--glass-bg)] rounded-xl border border-[var(--border-subtle)]">
          <button
            type="button"
            onClick={() => setCanvasMode('writing')}
            className={`flex-1 flex items-center justify-center gap-1 py-1 rounded-lg text-xs font-bold transition-all cursor-pointer ${canvasMode === 'writing'
              ? 'bg-[var(--accent-primary)] text-[var(--text-inverse)] shadow-sm'
              : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
              }`}
          >
            <Edit3 size={13} />
            <span>Writing</span>
          </button>
          <button
            type="button"
            onClick={() => setCanvasMode('drawing')}
            className={`flex-1 flex items-center justify-center gap-1 py-1 rounded-lg text-xs font-bold transition-all cursor-pointer ${canvasMode === 'drawing'
              ? 'bg-[var(--accent-primary)] text-[var(--text-inverse)] shadow-sm'
              : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
              }`}
          >
            <Shapes size={13} />
            <span>Drawing</span>
          </button>
        </div>
      </div>

      <div className="space-y-1">
        <span className="text-[9px] font-extrabold uppercase text-[var(--text-secondary)] tracking-wider">Ink Colors</span>
        <div className="flex items-center gap-1.5 p-1.5 bg-[var(--glass-bg)] rounded-xl border border-[var(--border-subtle)] justify-between">
          {COLOR_PALETTE.map((c) => (
            <button
              key={c.name}
              type="button"
              onClick={() => setStrokeColor(c.value)}
              className={`w-5 h-5 rounded-full transition-transform hover:scale-125 cursor-pointer ${strokeColor === c.value ? 'ring-2 ring-offset-2 ring-[var(--accent-primary)] scale-110' : 'opacity-85'
                }`}
              style={{ backgroundColor: c.value }}
              title={`Color: ${c.name}`}
            />
          ))}
        </div>
      </div>

      <div className="space-y-1">
        <span className="text-[9px] font-extrabold uppercase text-[var(--text-secondary)] tracking-wider">Marker Thickness</span>
        <div className="flex items-center gap-1.5 p-1.5 bg-[var(--glass-bg)] rounded-xl border border-[var(--border-subtle)] justify-between">
          {MARKER_SIZES.map((s) => (
            <button
              key={s.label}
              type="button"
              onClick={() => setStrokeWidth(s.value)}
              className={`flex items-center justify-center p-1.5 rounded-lg transition-all cursor-pointer ${strokeWidth === s.value
                ? 'bg-[var(--accent-primary-soft)] text-[var(--accent-primary)] border border-[var(--accent-primary)] font-bold'
                : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                }`}
              title={`Marker Size: ${s.label} (${s.value}px)`}
            >
              <div className={`rounded-full bg-[var(--accent-primary)] ${s.sizeClass}`} />
            </button>
          ))}
        </div>
      </div>
    </div>
  );

  const eraserOptions: Array<{ id: EraserMode; label: string; desc: string; icon: React.ReactNode }> = [
    { id: 'precision', label: 'Rub / Point Eraser', desc: 'Erase only where you rub', icon: <MousePointerClick size={14} /> },
    { id: 'stroke', label: 'Stroke Eraser', desc: 'Erase whole touched stroke', icon: <Eraser size={14} /> },
    { id: 'big', label: 'Big Brush Eraser', desc: 'Wide 48px fast rubber', icon: <Circle size={14} /> },
    { id: 'crop', label: 'Area Crop Eraser', desc: 'Drag a box to erase inside', icon: <Crop size={14} /> },
    { id: 'freehand', label: 'Pencil Loop Eraser', desc: 'Draw a circle/loop to erase', icon: <Lasso size={14} /> },
  ];

  const activeEraserShortLabel: Record<EraserMode, string> = {
    precision: 'Rub',
    stroke: 'Erase',
    big: 'Big',
    crop: 'Crop',
    freehand: 'Loop',
  };

  const eraserPopoverContent = (
    <div
      className="p-2 bg-[var(--card-bg)] backdrop-blur-2xl border border-[var(--border-subtle)] rounded-2xl shadow-2xl min-w-[225px] sm:min-w-[245px] max-w-[calc(100vw-24px)] max-h-[calc(100dvh-120px)] overflow-y-auto space-y-1 animate-fade-in"
      onPointerDown={(e) => e.stopPropagation()}
    >
      <div className="px-2 py-1 border-b border-[var(--border-subtle)] mb-1 flex items-center justify-between">
        <span className="text-[9px] font-extrabold uppercase text-[var(--text-secondary)] tracking-wider">Eraser Modes</span>
        <span className="text-[8px] font-mono text-rose-400 font-bold">{activeEraserShortLabel[eraserMode]}</span>
      </div>
      {eraserOptions.map((opt) => {
        const isSelected = activeTool === 'eraser' && eraserMode === opt.id;
        return (
          <button
            key={opt.id}
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              setEraserMode(opt.id);
              setActiveTool('eraser');
              setShowEraserPopover(false);
            }}
            className={`w-full flex items-center gap-2.5 px-2.5 py-2 rounded-xl text-left transition-all cursor-pointer ${
              isSelected
                ? 'bg-rose-500/20 text-rose-300 border border-rose-500/40 font-bold'
                : 'text-[var(--text-primary)] hover:bg-[var(--accent-primary-soft)]/50 border border-transparent'
            }`}
          >
            <span className={isSelected ? 'text-rose-400 shrink-0' : 'text-[var(--text-secondary)] shrink-0'}>
              {opt.icon}
            </span>
            <div className="min-w-0">
              <div className="text-xs font-bold leading-tight">{opt.label}</div>
              <div className="text-[9px] font-normal text-[var(--text-secondary)]">{opt.desc}</div>
            </div>
          </button>
        );
      })}
    </div>
  );

  const analysisPopoverContent = (
    <div
      className="p-2 bg-[var(--card-bg)] backdrop-blur-2xl border border-[var(--border-subtle)] rounded-2xl shadow-2xl min-w-[235px] sm:min-w-[260px] max-w-[calc(100vw-24px)] max-h-[calc(100dvh-120px)] overflow-y-auto space-y-1 animate-fade-in"
      onPointerDown={(e) => e.stopPropagation()}
    >
      <div className="px-2 py-1 border-b border-[var(--border-subtle)] mb-1 flex items-center justify-between gap-2">
        <span className="text-[9px] font-extrabold uppercase text-[var(--text-secondary)] tracking-wider">AI Analysis Tools</span>
        <span className="text-[8px] font-mono text-[var(--text-secondary)] opacity-80">Name = Page • Crop = Area</span>
      </div>

      {([
        {
          id: 'plot' as const,
          title: 'Math Assist',
          desc: 'Solve, prompt & plot (2D / 3D)',
          icon: BarChart2,
          onFullPage: onRecognize,
        },
        {
          id: 'visualize' as const,
          title: 'Visualize AI',
          desc: 'Conceptual breakdown card',
          icon: Sparkles,
          onFullPage: onVisualize,
        },
        {
          id: 'web_search' as const,
          title: 'Web Search',
          desc: 'Grounded web search',
          icon: Globe,
          onFullPage: onWebSearch,
        },
        {
          id: 'do' as const,
          title: 'Do',
          desc: 'Type in English what AI should do',
          icon: Wand2,
          onFullPage: () => onDoInstruction?.(),
        },
      ]).map((item) => {
        const Icon = item.icon;
        const isCroppingThis = pendingCropTool === item.id;
        return (
          <div
            key={item.id}
            className="flex items-center gap-1 rounded-xl hover:bg-[var(--accent-primary-soft)]/50 transition-all"
          >
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                setShowAnalysisPopover(false);
                item.onFullPage();
              }}
              className="flex-1 flex items-center gap-2.5 px-2.5 py-2 rounded-xl text-xs font-bold text-[var(--text-primary)] hover:text-[var(--accent-primary)] transition-all cursor-pointer text-left"
              title={`Scan entire canvas with ${item.title}`}
            >
              <Icon size={14} className="text-[var(--accent-primary)] shrink-0" />
              <div className="min-w-0">
                <div className="font-bold">{item.title}</div>
                <div className="text-[9px] font-normal text-[var(--text-secondary)]">{item.desc}</div>
              </div>
            </button>
            {onCropAnalyze && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setShowAnalysisPopover(false);
                  onCropAnalyze(item.id);
                }}
                className={`mr-1.5 p-1.5 rounded-lg border transition-all cursor-pointer shrink-0 ${
                  isCroppingThis
                    ? 'bg-amber-500/25 text-amber-300 border-amber-400'
                    : 'bg-[var(--input-bg)]/80 text-[var(--text-secondary)] hover:text-[var(--accent-primary)] border-[var(--border-subtle)] hover:border-[var(--accent-primary)]'
                }`}
                title={`Crop & select a particular area for ${item.title}`}
              >
                <Crop size={13} />
              </button>
            )}
          </div>
        );
      })}
    </div>
  );

  // ============================================================================
  // 1. COLLAPSED MODE: Single tap -> Circle Wheel • Double tap -> Horizontal Bar
  // ============================================================================
  if (menuMode === 'collapsed') {
    return (
      <div
        ref={toolbarRef}
        style={anchorStyle}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        className="absolute pointer-events-auto touch-none w-11 h-11 bg-[var(--card-bg)] backdrop-blur-xl border border-[var(--border-subtle)] hover:border-[var(--accent-primary)] rounded-full shadow-2xl z-50 flex items-center justify-center cursor-grab active:cursor-grabbing select-none group"
        title="Click: Circle Menu • Double-click: Bar Toolbar • Drag: Move"
      >
        {hiddenFileInput}
        <svg xmlns="http://www.w3.org/2000/svg" height="22px" viewBox="0 -960 960 960" width="22px" fill="currentColor" className="text-[var(--text-secondary)] group-hover:text-[var(--accent-primary)] transition-colors group-hover:scale-110">
          <path d={GEAR_ICON_PATH} />
        </svg>
      </div>
    );
  }

  // ============================================================================
  // 2. RADIAL CIRCLE WHEEL MODE (Opened on Single Click)
  // ============================================================================
  if (menuMode === 'circle') {
    const radialItems: Array<{
      id: string;
      label: string;
      icon: React.ReactNode;
      active?: boolean;
      disabled?: boolean;
      danger?: boolean;
      accent?: boolean;
      onClick: () => void;
    }> = [
      {
        id: 'pen',
        label: canvasMode === 'writing' ? 'Write' : 'Draw',
        icon: (
          <div className="relative flex items-center justify-center">
            <PenTool size={13} />
            <span className="absolute -bottom-0.5 -right-1 w-1.5 h-1.5 rounded-full border border-black" style={{ backgroundColor: strokeColor }} />
          </div>
        ),
        active: activeTool === 'pen',
        onClick: () => {
          setActiveTool('pen');
          setShowEraserPopover(false);
          setShowAnalysisPopover(false);
          setShowPenPopover((prev) => !prev);
        },
      },
      {
        id: 'eraser',
        label: activeTool === 'eraser' ? activeEraserShortLabel[eraserMode] : 'Erase',
        icon: <Eraser size={13} />,
        active: activeTool === 'eraser' || showEraserPopover,
        onClick: () => {
          setActiveTool('eraser');
          setShowPenPopover(false);
          setShowAnalysisPopover(false);
          setShowEraserPopover((prev) => !prev);
        },
      },
      {
        id: 'lasso',
        label: 'Lasso',
        icon: <Move size={13} />,
        active: activeTool === 'lasso',
        onClick: () => {
          setShowPenPopover(false);
          setShowEraserPopover(false);
          setShowAnalysisPopover(false);
          setActiveTool('lasso');
        },
      },
      {
        id: 'grid',
        label: 'Grid',
        icon: <Grid size={13} />,
        active: snapToGrid,
        onClick: () => {
          setSnapToGrid(!snapToGrid);
        },
      },
      {
        id: 'undo',
        label: 'Undo',
        icon: <Undo2 size={13} />,
        disabled: !canUndo,
        onClick: () => {
          if (canUndo) onUndo();
        },
      },
      {
        id: 'redo',
        label: 'Redo',
        icon: <Redo2 size={13} />,
        disabled: !canRedo,
        onClick: () => {
          if (canRedo) onRedo();
        },
      },
      {
        id: 'analysis',
        label: pendingCropTool ? 'Crop' : 'AI',
        icon: pendingCropTool ? <Crop size={13} /> : <Sparkles size={13} />,
        active: showAnalysisPopover || Boolean(pendingCropTool),
        accent: true,
        onClick: () => {
          setShowPenPopover(false);
          setShowEraserPopover(false);
          setShowAnalysisPopover((prev) => !prev);
        },
      },
      {
        id: 'upload',
        label: 'File',
        icon: <Upload size={13} />,
        onClick: () => {
          setShowPenPopover(false);
          setShowEraserPopover(false);
          setShowAnalysisPopover(false);
          fileInputRef.current?.click();
        },
      },
      {
        id: 'save',
        label: 'Save',
        icon: (
          <svg xmlns="http://www.w3.org/2000/svg" height="13px" viewBox="0 -960 960 960" width="13px" fill="currentColor">
            <path d="m720-120 160-160-56-56-64 64v-167h-80v167l-64-64-56 56 160 160ZM560 0v-80h320V0H560ZM240-160q-33 0-56.5-23.5T160-240v-560q0-33 23.5-56.5T240-880h280l240 240v121h-80v-81H480v-200H240v560h240v80H240Zm0-80v-560 560Z" />
          </svg>
        ),
        onClick: () => {
          setShowPenPopover(false);
          setShowEraserPopover(false);
          setShowAnalysisPopover(false);
          onSaveCanvas();
        },
      },
      {
        id: 'clear',
        label: 'Clear',
        icon: <Trash2 size={13} />,
        danger: true,
        onClick: () => {
          setShowPenPopover(false);
          setShowEraserPopover(false);
          setShowAnalysisPopover(false);
          onClear();
        },
      },
    ];

    const sliceDeg = 360 / radialItems.length;
    const labelRadius = (WHEEL_INNER_R + WHEEL_OUTER_R) / 2 + 2;
    const wheelPopoverRight = coords ? coords.left < boardSize.width * 0.55 : true;

    return (
      <div
        ref={toolbarRef}
        style={{ ...anchorStyle, width: `${WHEEL_SIZE}px`, height: `${WHEEL_SIZE}px` }}
        className="absolute pointer-events-none z-50 select-none animate-fade-in overflow-visible"
      >
        {hiddenFileInput}

        {/* Outer Glass Circular Wheel */}
        <div className="relative pointer-events-auto w-full h-full rounded-full bg-[var(--glass-bg)]/95 backdrop-blur-2xl border border-[var(--border-subtle)] shadow-2xl">
          <svg
            viewBox={`0 0 ${WHEEL_SIZE} ${WHEEL_SIZE}`}
            className="w-full h-full rounded-full"
          >
            {radialItems.map((item, idx) => {
              const startDeg = idx * sliceDeg - sliceDeg / 2;
              const endDeg = startDeg + sliceDeg;
              const pathD = describeAnnularSector(
                WHEEL_CENTER,
                WHEEL_CENTER,
                WHEEL_INNER_R,
                WHEEL_OUTER_R,
                startDeg,
                endDeg
              );
              const isHover = hoveredSector === item.id;
              let fill = 'transparent';
              if (item.active) {
                fill = 'rgba(139, 92, 246, 0.28)';
              } else if (item.danger && isHover) {
                fill = 'rgba(244, 63, 94, 0.22)';
              } else if (item.accent && isHover) {
                fill = 'rgba(56, 189, 248, 0.22)';
              } else if (isHover && !item.disabled) {
                fill = 'rgba(255, 255, 255, 0.1)';
              }

              return (
                <path
                  key={item.id}
                  d={pathD}
                  fill={fill}
                  stroke="var(--border-subtle)"
                  strokeWidth={1.1}
                  className={item.disabled ? 'opacity-40 cursor-not-allowed' : 'cursor-pointer transition-colors'}
                  onMouseEnter={() => setHoveredSector(item.id)}
                  onMouseLeave={() => setHoveredSector((prev) => (prev === item.id ? null : prev))}
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation();
                    item.onClick();
                  }}
                />
              );
            })}
          </svg>

          {/* Icon + Label Overlays centered cleanly inside each radial wedge */}
          {radialItems.map((item, idx) => {
            const midDeg = idx * sliceDeg;
            const pos = polarToCartesian(WHEEL_CENTER, WHEEL_CENTER, labelRadius, midDeg);
            return (
              <div
                key={`lbl-${item.id}`}
                style={{ left: `${pos.x}px`, top: `${pos.y}px` }}
                className={`absolute -translate-x-1/2 -translate-y-1/2 pointer-events-none flex flex-col items-center justify-center gap-0.5 ${
                  item.disabled
                    ? 'opacity-35 text-[var(--text-secondary)]'
                    : item.active
                      ? 'text-[var(--accent-primary)] font-extrabold'
                      : item.danger
                        ? 'text-rose-400'
                        : item.accent
                          ? 'text-[var(--accent-primary)]'
                          : 'text-[var(--text-primary)]'
                }`}
              >
                {item.icon}
                <span className="text-[8px] font-bold leading-none tracking-tight">{item.label}</span>
              </div>
            );
          })}

          {/* Center Draggable Gear Hub (Click = Close, Double-Click = Open Bar) */}
          <button
            type="button"
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            style={{
              left: `${WHEEL_CENTER - 20}px`,
              top: `${WHEEL_CENTER - 20}px`,
              width: '40px',
              height: '40px',
            }}
            className="absolute touch-none rounded-full bg-[var(--card-bg)] border-2 border-[var(--accent-primary)]/60 hover:border-[var(--accent-primary)] shadow-xl flex items-center justify-center cursor-grab active:cursor-grabbing text-[var(--accent-primary)] transition-transform hover:scale-105"
            title="Drag: Move • Click: Close • Double-click: Switch to Bar"
          >
            <svg xmlns="http://www.w3.org/2000/svg" height="18px" viewBox="0 -960 960 960" width="18px" fill="currentColor">
              <path d={GEAR_ICON_PATH} />
            </svg>
          </button>

          {/* Quick Switch Pill to Bar View */}
          <button
            type="button"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              setShowPenPopover(false);
              setShowEraserPopover(false);
              setShowAnalysisPopover(false);
              setMenuMode('bar');
            }}
            className="absolute -bottom-2.5 left-1/2 -translate-x-1/2 px-2 py-0.5 rounded-full bg-[var(--card-bg)] border border-[var(--border-subtle)] hover:border-[var(--accent-primary)] text-[8px] font-bold text-[var(--text-secondary)] hover:text-[var(--accent-primary)] shadow-md flex items-center gap-1 cursor-pointer"
            title="Switch to Horizontal Bar Toolbar (or double-click gear)"
          >
            <Columns3 size={9} />
            <span>Bar</span>
          </button>
        </div>

        {/* Pen Sub-Popover from Circle */}
        {showPenPopover && (
          <div
            ref={penContainerRef}
            className={`absolute pointer-events-auto z-[120] ${
              isCompactBoard
                ? `left-1/2 -translate-x-1/2 ${openPopoversUpward ? 'bottom-full mb-3' : 'top-full mt-4'}`
                : `${wheelPopoverRight ? 'left-full ml-3' : 'right-full mr-3'} ${openPopoversUpward ? 'bottom-0' : 'top-0'}`
            }`}
          >
            {penPopoverContent}
          </div>
        )}

        {/* Eraser Modes Sub-Popover from Circle */}
        {showEraserPopover && (
          <div
            ref={eraserContainerRef}
            className={`absolute pointer-events-auto z-[120] ${
              isCompactBoard
                ? `left-1/2 -translate-x-1/2 ${openPopoversUpward ? 'bottom-full mb-3' : 'top-full mt-4'}`
                : `${wheelPopoverRight ? 'left-full ml-3' : 'right-full mr-3'} ${openPopoversUpward ? 'bottom-0' : 'top-0'}`
            }`}
          >
            {eraserPopoverContent}
          </div>
        )}

        {/* Analysis Sub-Popover from Circle */}
        {showAnalysisPopover && (
          <div
            ref={analysisContainerRef}
            className={`absolute pointer-events-auto z-[120] ${
              isCompactBoard
                ? `left-1/2 -translate-x-1/2 ${openPopoversUpward ? 'bottom-full mb-3' : 'top-full mt-4'}`
                : `${wheelPopoverRight ? 'left-full ml-3' : 'right-full mr-3'} ${openPopoversUpward ? 'bottom-0' : 'top-0'}`
            }`}
          >
            {analysisPopoverContent}
          </div>
        )}
      </div>
    );
  }

  // ============================================================================
  // 3. HORIZONTAL BAR MODE (Opened on Double-Tap or Bar Switch)
  // ============================================================================
  return (
    <div
      ref={toolbarRef}
      style={anchorStyle}
      className="absolute pointer-events-auto w-fit max-w-[calc(100%-16px)] inline-flex flex-wrap sm:flex-nowrap items-center gap-1 sm:gap-1.5 p-1 sm:p-1.5 bg-[var(--glass-bg)] backdrop-blur-xl border border-[var(--border-subtle)] rounded-2xl shadow-2xl z-50 justify-center select-none animate-fade-in overflow-visible"
    >
      {hiddenFileInput}

      {/* Drag Handle (Click = Collapse, Drag = Move) */}
      <div
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        className="p-1 text-[var(--text-secondary)] hover:text-[var(--accent-primary)] cursor-grab active:cursor-grabbing hover:bg-[var(--accent-primary-soft)] rounded-xl transition-colors flex items-center justify-center"
        title="Drag toolbar to move • Click to collapse"
      >
        <svg xmlns="http://www.w3.org/2000/svg" height="18px" viewBox="0 -960 960 960" width="18px" fill="currentColor">
          <path d={GEAR_ICON_PATH} />
        </svg>
      </div>

      {/* Quick Switch to Circle Wheel */}
      <button
        type="button"
        onClick={() => {
          setShowPenPopover(false);
          setShowEraserPopover(false);
          setShowAnalysisPopover(false);
          setMenuMode('circle');
        }}
        className="p-1 text-[var(--text-secondary)] hover:text-[var(--accent-primary)] hover:bg-[var(--accent-primary-soft)] rounded-xl transition-colors cursor-pointer"
        title="Switch to Radial Circle Wheel"
      >
        <CircleDot size={14} />
      </button>

      <div className="h-5 w-[1px] bg-[var(--border-subtle)] mx-0.5" />

      {/* 1. Pen Tool Button with Hover Popover */}
      <div
        ref={penContainerRef}
        className="relative"
        onMouseEnter={handleMouseEnterPen}
        onMouseLeave={handleMouseLeavePen}
      >
        <button
          onClick={() => {
            setActiveTool('pen');
            setShowPenPopover(!showPenPopover);
          }}
          className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl transition-all cursor-pointer ${activeTool === 'pen'
            ? 'bg-[var(--accent-primary-soft)] text-[var(--accent-primary)] border border-[var(--accent-primary)] font-bold shadow-sm'
            : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--accent-primary-soft)]'
            }`}
          title="Pen tool (Hover or click to customize colors, marker size & writing/drawing mode)"
        >
          <div className="relative flex items-center justify-center">
            <PenTool size={15} />
            <span
              className="absolute -bottom-0.5 -right-0.5 w-2 h-2 rounded-full border border-black"
              style={{ backgroundColor: strokeColor }}
            />
          </div>
          <span className="text-xs font-bold capitalize">{canvasMode}</span>
          <ChevronDown size={12} className={`transition-transform duration-200 ${showPenPopover ? 'rotate-180' : ''}`} />
        </button>

        {showPenPopover && (
          <div
            className={`absolute ${openPopoversUpward ? 'bottom-full mb-2' : 'top-full mt-2'} left-0 z-50`}
            onMouseEnter={handleMouseEnterPen}
            onMouseLeave={handleMouseLeavePen}
          >
            {penPopoverContent}
          </div>
        )}
      </div>

      {/* 2. Tools (Eraser with Mode Selector / Lasso) */}
      <div className="flex items-center gap-1">
        <div
          ref={eraserContainerRef}
          className="relative"
          onMouseEnter={handleMouseEnterEraser}
          onMouseLeave={handleMouseLeaveEraser}
        >
          <button
            type="button"
            onClick={() => {
              setActiveTool('eraser');
              setShowEraserPopover((prev) => !prev);
            }}
            className={`flex items-center gap-1 px-2 py-1.5 rounded-xl transition-all cursor-pointer ${activeTool === 'eraser'
              ? 'bg-rose-500/20 text-rose-300 border border-rose-500/40 font-bold'
              : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--accent-primary-soft)]'
              }`}
            title="Eraser tool & modes (Point Rub, Stroke, Big Brush, Area Crop, Pencil Loop)"
          >
            <Eraser size={15} />
            {activeTool === 'eraser' && (
              <span className="text-[10px] font-bold">{activeEraserShortLabel[eraserMode]}</span>
            )}
            <ChevronDown size={11} className={`transition-transform duration-200 ${showEraserPopover ? 'rotate-180' : ''}`} />
          </button>

          {showEraserPopover && (
            <div
              className={`absolute ${openPopoversUpward ? 'bottom-full mb-2' : 'top-full mt-2'} left-0 z-50`}
              onMouseEnter={handleMouseEnterEraser}
              onMouseLeave={handleMouseLeaveEraser}
            >
              {eraserPopoverContent}
            </div>
          )}
        </div>

        <button
          onClick={() => setActiveTool('lasso')}
          className={`p-1.5 rounded-xl transition-all cursor-pointer ${activeTool === 'lasso'
            ? 'bg-[var(--accent-primary-soft)] text-[var(--accent-primary)] border border-[var(--accent-primary)] font-bold'
            : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--accent-primary-soft)]'
            }`}
          title="Lasso select"
        >
          <Move size={15} />
        </button>
      </div>

      <div className="h-5 w-[1px] bg-[var(--border-subtle)] mx-0.5" />

      {/* Grid snap & Undo/Redo */}
      <button
        onClick={() => setSnapToGrid(!snapToGrid)}
        className={`p-1.5 rounded-xl transition-all cursor-pointer ${snapToGrid
          ? 'bg-[var(--accent-primary-soft)] text-[var(--accent-primary)] border border-[var(--accent-primary)] font-bold'
          : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--accent-primary-soft)]'
          }`}
        title="Snap to Grid"
      >
        <Grid size={15} />
      </button>

      <button
        onClick={onUndo}
        disabled={!canUndo}
        className={`p-1.5 rounded-xl transition-all ${canUndo
          ? 'text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--accent-primary-soft)] cursor-pointer'
          : 'opacity-40 cursor-not-allowed text-[var(--text-secondary)]'
          }`}
        title="Undo"
      >
        <Undo2 size={15} />
      </button>

      <button
        onClick={onRedo}
        disabled={!canRedo}
        className={`p-1.5 rounded-xl transition-all ${canRedo
          ? 'text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--accent-primary-soft)] cursor-pointer'
          : 'opacity-40 cursor-not-allowed text-[var(--text-secondary)]'
          }`}
        title="Redo"
      >
        <Redo2 size={15} />
      </button>

      <div className="h-5 w-[1px] bg-[var(--border-subtle)] mx-0.5" />

      {/* 3. AI ANALYSIS BUTTON WITH HOVER POPOVER */}
      <div
        ref={analysisContainerRef}
        className="relative"
        onMouseEnter={handleMouseEnterAnalysis}
        onMouseLeave={handleMouseLeaveAnalysis}
      >
        <button
          type="button"
          onClick={() => {
            if (showAnalysisPopover && Date.now() - analysisOpenedAtRef.current < 250) {
              return;
            }
            setShowAnalysisPopover((prev) => !prev);
          }}
          className={`flex items-center gap-1.5 px-3 py-1.5 border rounded-xl text-xs font-bold transition-all shadow-sm hover:scale-105 active:scale-95 cursor-pointer ${
            pendingCropTool
              ? 'bg-amber-500/20 text-amber-300 border-amber-400/60 animate-pulse'
              : 'bg-[var(--accent-primary-soft)] text-[var(--accent-primary)] border-[var(--border-subtle)] hover:border-[var(--accent-primary)]'
          }`}
          title="AI Analysis Tools (Click tool = Full page • Crop icon = Select area)"
        >
          {pendingCropTool ? <Crop size={14} /> : <Sparkles size={14} />}
          <span>{pendingCropTool ? 'Cropping...' : 'Analysis'}</span>
          <ChevronDown size={12} className={`transition-transform duration-200 ${showAnalysisPopover ? 'rotate-180' : ''}`} />
        </button>

        {showAnalysisPopover && (
          <div
            className={`absolute ${openPopoversUpward ? 'bottom-full pb-2' : 'top-full pt-2'} ${alignAnalysisLeft ? 'left-0' : 'right-0'} z-[120] pointer-events-auto`}
            onMouseEnter={handleMouseEnterAnalysis}
            onMouseLeave={handleMouseLeaveAnalysis}
            onPointerDown={(e) => e.stopPropagation()}
          >
            {analysisPopoverContent}
          </div>
        )}
      </div>

      <div className="h-5 w-[1px] bg-[var(--border-subtle)] mx-0.5" />

      {/* 4. UPLOAD IMAGE / DOCUMENT BUTTON */}
      <button
        onClick={() => fileInputRef.current?.click()}
        className="p-1.5 text-sky-400 hover:text-sky-300 hover:bg-sky-500/15 border border-[var(--border-subtle)] hover:border-sky-500/50 rounded-xl transition-all cursor-pointer shadow-sm hover:scale-105 active:scale-95 flex items-center justify-center"
        title="Upload Image, PDF, PPT, Word or Document to Canvas"
      >
        <Upload size={15} />
      </button>

      {/* 5. SAVE CANVAS BUTTON */}
      <button
        onClick={onSaveCanvas}
        className="p-1.5 text-[var(--accent-primary)] hover:bg-[var(--accent-primary-soft)] border border-[var(--border-subtle)] hover:border-[var(--accent-primary)] rounded-xl transition-all cursor-pointer shadow-sm hover:scale-105 active:scale-95 flex items-center justify-center"
        title="Save Canvas to History"
      >
        <svg xmlns="http://www.w3.org/2000/svg" height="18px" viewBox="0 -960 960 960" width="18px" fill="currentColor">
          <path d="m720-120 160-160-56-56-64 64v-167h-80v167l-64-64-56 56 160 160ZM560 0v-80h320V0H560ZM240-160q-33 0-56.5-23.5T160-240v-560q0-33 23.5-56.5T240-880h280l240 240v121h-80v-81H480v-200H240v560h240v80H240Zm0-80v-560 560Z" />
        </svg>
      </button>

      {/* Clear Canvas */}
      <button
        onClick={onClear}
        className="p-1.5 text-rose-400 hover:text-rose-300 hover:bg-rose-500/10 rounded-xl transition-all cursor-pointer ml-0.5"
        title="Clear canvas"
      >
        <Trash2 size={15} />
      </button>
    </div>
  );
};

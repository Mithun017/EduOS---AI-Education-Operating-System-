import React, { useRef, useState, useEffect, useMemo, useCallback } from 'react';
import { getStroke } from 'perfect-freehand';
import * as math from 'mathjs';
import { X, GripHorizontal, Minus, Plus, Edit3, Crop, Wand2, Send } from 'lucide-react';
import mammoth from 'mammoth';
import { useEduOSStore } from '../../store/store';
import { ShapeToolbar, type AnalysisToolKind, type EraserMode } from './ShapeToolbar';
import { FormulaConfirmDialog } from './FormulaConfirmDialog';
import { SaveCanvasModal } from './SaveCanvasModal';
import { SecondBrainGraphModal } from './SecondBrainGraphModal';
import { DocumentCanvasModal } from './DocumentCanvasModal';
import type { DocumentAnnotationData } from './DocumentCanvasModal';
import { fetchCanvasSession, saveCanvasObjects, createSavedCanvasHistory, recognizeFormula, searchWebForSelection, visualizeConceptForSelection, askAboutCanvas, sendCanvasHeartbeat } from '../../lib/api';
import type { CanvasObject, RecognizeFormulaResult, CanvasDrawingElement } from '../../lib/api';
import { MathGraphRenderer, normalizeMathExpr } from './MathGraphRenderer';

interface Point {
  x: number;
  y: number;
  pressure?: number;
}

const sanitizeAiText = (raw?: string | null): string => {
  if (!raw) return '';
  let s = String(raw).trim();
  if (!s) return '';

  // Rescue accidentally leaked JSON wrapper like {"answer": "..."} or truncated {"answer": "...
  if (s.startsWith('{') && s.includes('"answer"')) {
    try {
      const parsed = JSON.parse(s);
      if (parsed && typeof parsed.answer === 'string') {
        s = parsed.answer;
      }
    } catch {
      const m = s.match(/"answer"\s*:\s*"((?:\\.|[^"\\])*)(?:"|$)/);
      if (m && m[1]) {
        s = m[1];
      }
    }
  }

  s = s.replace(/```(?:json|latex|markdown|text)?\s*/gi, '').replace(/```/g, '');
  if (s.includes('\\n') || s.includes('\\t') || s.includes('\\"')) {
    s = s
      .replace(/\\r\\n/g, '\n')
      .replace(/\\n/g, '\n')
      .replace(/\\t/g, '  ')
      .replace(/\\"/g, '"')
      .replace(/\\'/g, "'");
  }
  s = s.replace(/^\s*[*-]\s+/gm, '• ');
  s = s.replace(/^\s{0,3}#{1,6}\s+/gm, '');
  s = s.replace(/\*\*([^*]+?)\*\*/g, '$1').replace(/\*\*/g, '');
  s = s.replace(/__([^_\n]+?)__/g, '$1');
  s = s.replace(/(?<!\S)\*([^*\n]+?)\*(?!\S)/g, '$1');
  s = s.replace(/`([^`\n]+?)`/g, '$1').replace(/`/g, '');
  s = s.replace(/(?:^\*+|\*+$)/gm, '');
  s = s.replace(/\n{3,}/g, '\n\n');
  return s.trim();
};

const buildPlotCardFromExpression = (
  rawExpr: string,
  displayTitle: string,
  x: number,
  y: number,
  orderIndex: number,
  preferredMode?: '2d' | '3d'
): CanvasObject | null => {
  const cleaned = rawExpr.trim();
  if (!cleaned) return null;

  const { expr: mathExpr, usesY, lhs } = normalizeMathExpr(cleaned);
  if (!mathExpr) return null;

  const allowedLhs = !cleaned.includes('=') || lhs === 'y' || lhs === 'z' || lhs === 'f(x)' || lhs === 'g(x)' || lhs === 'h(x)' || lhs === 'f(x,y)' || lhs === 'f(x, y)';
  if (!allowedLhs) return null;

  const series: number[] = [];
  const labels: string[] = [];
  for (let vx = -8; vx <= 8; vx += 0.5) {
    try {
      const result = math.evaluate(mathExpr, { x: vx, y: 0 });
      if (typeof result === 'number' && Number.isFinite(result)) {
        series.push(Number(result.toFixed(4)));
        labels.push(vx.toString());
      }
    } catch {
      // Skip domain errors
    }
  }

  if (series.length < 2 && !usesY && preferredMode !== '3d') return null;

  return {
    id: `obj-${crypto.randomUUID()}`,
    type: 'formula',
    geometry_json: JSON.stringify({
      formula_text: sanitizeAiText(displayTitle) || cleaned,
      math_expr: cleaned,
      graph_mode: preferredMode || (usesY ? '3d' : '2d'),
      chart_type: 'line',
      labels,
      series,
      x,
      y,
      w: 540,
      h: 400,
    }),
    order_index: orderIndex,
  };
};

const buildMathSolutionCard = (
  heading: string,
  answerText: string,
  boardSummary: string | null,
  keyPoints: string[],
  plottableExpression: string | null,
  plotTitle: string | null,
  x: number,
  y: number,
  orderIndex: number
): CanvasObject => {
  const safeY = Math.max(96, y);
  return {
    id: `obj-${crypto.randomUUID()}`,
    type: 'formula',
    geometry_json: JSON.stringify({
      card_type: 'ocr_note',
      content_type: 'math_solution',
      title: heading,
      transcription: answerText,
      board_summary: boardSummary,
      key_points: keyPoints,
      plottable_expression: plottableExpression,
      plot_title: plotTitle,
      x,
      y: safeY,
      w: 540,
      h: 410,
    }),
    order_index: orderIndex,
  };
};

const scaleSvgPathD = (d: string, scale: number, ox: number, oy: number): string => {
  const tokens = d.match(/[a-zA-Z]|-?\d*\.?\d+(?:e[-+]?\d+)?/gi);
  if (!tokens) return d;
  const out: string[] = [];
  let cmd = '';
  let pairIdx = 0;
  let expectArcFlagCount = 0;

  for (const tok of tokens) {
    if (/^[a-zA-Z]$/.test(tok)) {
      cmd = tok;
      pairIdx = 0;
      expectArcFlagCount = 0;
      out.push(tok);
      continue;
    }
    const num = Number(tok);
    if (!Number.isFinite(num)) {
      out.push(tok);
      continue;
    }
    const isRel = cmd === cmd.toLowerCase();
    const up = cmd.toUpperCase();
    if (up === 'H') {
      out.push((isRel ? num * scale : ox + num * scale).toFixed(1));
    } else if (up === 'V') {
      out.push((isRel ? num * scale : oy + num * scale).toFixed(1));
    } else if (up === 'A') {
      const mod = expectArcFlagCount % 7;
      if (mod === 0 || mod === 1) {
        out.push((num * scale).toFixed(1));
      } else if (mod >= 2 && mod <= 4) {
        out.push(String(num));
      } else if (mod === 5) {
        out.push((isRel ? num * scale : ox + num * scale).toFixed(1));
      } else {
        out.push((isRel ? num * scale : oy + num * scale).toFixed(1));
      }
      expectArcFlagCount += 1;
    } else {
      const isX = pairIdx % 2 === 0;
      const val = isRel ? num * scale : (isX ? ox + num * scale : oy + num * scale);
      out.push(val.toFixed(1));
      pairIdx += 1;
    }
  }
  return out.join(' ');
};

const convertDrawingElementsToCanvasObjects = (
  elements: CanvasDrawingElement[],
  targetBox: { x: number; y: number; w: number; h: number },
  startOrderIndex: number,
  drawColor: string
): CanvasObject[] => {
  if (!elements.length) return [];
  const baseW = 600;
  const baseH = 340;
  const scale = Math.max(0.5, Math.min(1.65, Math.min(targetBox.w / baseW, targetBox.h / baseH)));
  const ox = targetBox.x;
  const oy = targetBox.y;

  const built: CanvasObject[] = [];
  elements.forEach((el, idx) => {
    const color = el.color || drawColor;
    const width = el.kind === 'logic_gate' ? 3 : 2.5;
    const styleJson = JSON.stringify({ color, width, source: 'ai' });

    if (el.kind === 'logic_gate') {
      built.push({
        id: `obj-${crypto.randomUUID()}`,
        type: 'shape',
        recognized_as: 'logic_gate',
        geometry_json: JSON.stringify({
          gate: (el.gate || el.label || 'AND').toUpperCase(),
          x: Math.round(ox + (el.x ?? 110) * scale),
          y: Math.round(oy + (el.y ?? 90) * scale),
          w: Math.round((el.w ?? 150) * scale),
          h: Math.round((el.h ?? 95) * scale),
          inputs: el.inputs || ['A', 'B'],
          output: el.output || 'C',
          label: el.label || el.gate || 'AND',
        }),
        style_json: styleJson,
        order_index: startOrderIndex + idx,
      });
    } else if (el.kind === 'rect') {
      built.push({
        id: `obj-${crypto.randomUUID()}`,
        type: 'shape',
        recognized_as: 'rectangle',
        geometry_json: JSON.stringify({
          x: Math.round(ox + (el.x ?? 60) * scale),
          y: Math.round(oy + (el.y ?? 60) * scale),
          w: Math.max(20, Math.round((el.w ?? 120) * scale)),
          h: Math.max(20, Math.round((el.h ?? 80) * scale)),
          label: el.label || undefined,
        }),
        style_json: styleJson,
        order_index: startOrderIndex + idx,
      });
    } else if (el.kind === 'circle') {
      built.push({
        id: `obj-${crypto.randomUUID()}`,
        type: 'shape',
        recognized_as: 'circle',
        geometry_json: JSON.stringify({
          cx: Math.round(ox + (el.cx ?? 100) * scale),
          cy: Math.round(oy + (el.cy ?? 100) * scale),
          r: Math.max(3, Math.round((el.r ?? 24) * scale)),
          label: el.label || undefined,
        }),
        style_json: styleJson,
        order_index: startOrderIndex + idx,
      });
    } else if (el.kind === 'line' || el.kind === 'arrow') {
      built.push({
        id: `obj-${crypto.randomUUID()}`,
        type: 'shape',
        recognized_as: el.kind,
        geometry_json: JSON.stringify({
          x1: Math.round(ox + (el.x1 ?? 40) * scale),
          y1: Math.round(oy + (el.y1 ?? 100) * scale),
          x2: Math.round(ox + (el.x2 ?? 180) * scale),
          y2: Math.round(oy + (el.y2 ?? 100) * scale),
          dashed: Boolean(el.dashed),
          label: el.label || undefined,
        }),
        style_json: styleJson,
        order_index: startOrderIndex + idx,
      });
    } else if (el.kind === 'path' && el.d) {
      built.push({
        id: `obj-${crypto.randomUUID()}`,
        type: 'shape',
        recognized_as: 'path',
        geometry_json: JSON.stringify({
          d: scaleSvgPathD(el.d, scale, ox, oy),
          x: Math.round(ox),
          y: Math.round(oy),
          w: Math.round(targetBox.w),
          h: Math.round(targetBox.h),
        }),
        style_json: styleJson,
        order_index: startOrderIndex + idx,
      });
    } else if (el.kind === 'text' && (el.text || el.label)) {
      const fontSize = Math.max(11, Math.min(28, Math.round((el.fontSize ?? 15) * scale)));
      const textVal = sanitizeAiText(el.text || el.label || '');
      if (textVal) {
        built.push({
          id: `obj-${crypto.randomUUID()}`,
          type: 'text',
          geometry_json: JSON.stringify({
            x: Math.round(ox + (el.x ?? 40) * scale),
            y: Math.round(oy + (el.y ?? 40) * scale),
            text: textVal,
            fontSize,
            align: el.align || 'left',
            w: Math.max(80, textVal.length * fontSize * 0.6),
            h: fontSize + 10,
          }),
          style_json: styleJson,
          order_index: startOrderIndex + idx,
        });
      }
    }
  });
  return built;
};

interface DrawingCanvasProps {
  conversationId?: string | null;
}

export const DrawingCanvas: React.FC<DrawingCanvasProps> = ({ conversationId = null }) => {
  const {
    user,
    selectedTopic,
    mockMode,
    saveCanvasToHistory,
    savedCanvasHistory,
    activeCanvasSessionToLoad,
    loadCanvasSession,
    viewMode,
    // Real-Time Classroom Room State
    roomId,
    roomCode,
    roomSecret,
    roomRole,
    studentDisplayName,
    isTeacherConnected,
    isLiveConnected,
    lastSeq,
    setConnectedStudents,
    setIsTeacherConnected,
    setIsLiveConnected,
    setLastSeq,
    addRoomChatMessage,
    setRoomChatMessages,
    setRoomWsSend,
    setRoomSession,
    setCaptureCanvasSnapshot,
    pendingBoardObject,
    queueBoardObject
  } = useEduOSStore();

  const wsRef = useRef<WebSocket | null>(null);
  const reconnectAttemptsRef = useRef(0);
  const reconnectTimerRef = useRef<any>(null);
  const canvasRef = useRef<SVGSVGElement>(null);
  const [saveNotification, setSaveNotification] = useState(false);
  const [sessionCompletedNotice, setSessionCompletedNotice] = useState<string | null>(null);

  // Live in-progress stroke preview streamed from teacher to students
  const [remoteLiveStroke, setRemoteLiveStroke] = useState<{ points: Point[]; color: string; width: number } | null>(null);
  const lastLiveStreamTimeRef = useRef<number>(0);
  const strokesSinceHeartbeatRef = useRef<number>(0);

  // Canvas session and objects
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [objects, setObjects] = useState<CanvasObject[]>([]);
  const [history, setHistory] = useState<CanvasObject[][]>([]);
  const [historyIndex, setHistoryIndex] = useState(-1);

  // Active drawing state & customization options
  const [activeTool, setActiveTool] = useState<'pen' | 'eraser' | 'lasso' | 'select'>('pen');
  const [eraserMode, setEraserMode] = useState<EraserMode>('stroke');
  const [eraserHoverPt, setEraserHoverPt] = useState<Point | null>(null);
  const [eraseCropStart, setEraseCropStart] = useState<Point | null>(null);
  const [eraseCropEnd, setEraseCropEnd] = useState<Point | null>(null);
  const [eraseLoopPoints, setEraseLoopPoints] = useState<Point[]>([]);
  const eraseDirtyRef = useRef(false);
  const [canvasMode, setCanvasMode] = useState<'writing' | 'drawing'>('writing');
  const [strokeColor, setStrokeColor] = useState<string>('#D6C8DF');
  const [strokeWidth, setStrokeWidth] = useState<number>(4);
  const [isDrawing, setIsDrawing] = useState(false);
  const [currentPoints, setCurrentPoints] = useState<Point[]>([]);
  const [snapToGrid, setSnapToGrid] = useState(false);

  // Floating Card Dragging State & Card-Attached Annotations
  const [draggingCardId, setDraggingCardId] = useState<string | null>(null);
  const [dragOffset, setDragOffset] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const dragCardPrevPosRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const dragAttachedIdsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    if (!pendingBoardObject) return;
    const base = objectsRef.current || [];
    const nextObj: CanvasObject = {
      ...pendingBoardObject,
      order_index: base.length,
    };
    pushToHistory([...base, nextObj]);
    queueBoardObject(null);
  }, [pendingBoardObject]);

  // Vertical Infinite Page Scroll, Responsive Horizontal Fit & 2-Finger Touch State
  const [scrollY, setScrollY] = useState<number>(0);
  const scrollYRef = useRef<number>(0);
  const [viewportHeight, setViewportHeight] = useState<number>(640);
  const [viewportWidth, setViewportWidth] = useState<number>(1200);
  const scrollAnimRef = useRef<number | null>(null);
  const activeTouchPointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const isTwoFingerScrollingRef = useRef<boolean>(false);
  const lastTwoFingerYRef = useRef<number | null>(null);
  const scrollbarTrackRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const svgEl = canvasRef.current;
    if (!svgEl) return;
    const updateDimensions = () => {
      const rect = svgEl.getBoundingClientRect();
      if (rect.height > 0) setViewportHeight(rect.height);
      if (rect.width > 0) setViewportWidth(rect.width);
    };
    updateDimensions();
    if (typeof ResizeObserver !== 'undefined') {
      const observer = new ResizeObserver(updateDimensions);
      observer.observe(svgEl);
      return () => observer.disconnect();
    }
    window.addEventListener('resize', updateDimensions);
    return () => window.removeEventListener('resize', updateDimensions);
  }, []);

  const contentBounds = useMemo(() => {
    let maxY = 0;
    let maxX = 0;
    for (const obj of objects) {
      try {
        const g = JSON.parse(obj.geometry_json);
        if (obj.type === 'stroke' && Array.isArray(g)) {
          for (const p of g) {
            if (p && typeof p.y === 'number' && p.y > maxY) maxY = p.y;
            if (p && typeof p.x === 'number' && p.x + 12 > maxX) maxX = p.x + 12;
          }
        } else if (obj.type === 'shape') {
          if (obj.recognized_as === 'circle' && typeof g.cy === 'number') {
            maxY = Math.max(maxY, g.cy + (g.r || 0));
            maxX = Math.max(maxX, (g.cx || 0) + (g.r || 0) + (g.label ? 36 : 8));
          } else if (obj.recognized_as === 'logic_gate' && typeof g.y === 'number') {
            const gw = g.w || 150;
            const outLead = Math.max(40, Math.round(gw * 0.3));
            maxY = Math.max(maxY, g.y + (g.h || 0) + 16);
            maxX = Math.max(maxX, (g.x || 0) + gw + outLead + 56);
          } else if (obj.recognized_as === 'rectangle' && typeof g.y === 'number') {
            maxY = Math.max(maxY, g.y + (g.h || 0));
            maxX = Math.max(maxX, (g.x || 0) + (g.w || 0) + 16);
          } else if (typeof g.y1 === 'number' || typeof g.y2 === 'number') {
            maxY = Math.max(maxY, g.y1 || 0, g.y2 || 0);
            maxX = Math.max(maxX, g.x1 || 0, g.x2 || 0);
          } else if (obj.recognized_as === 'path' && typeof g.x === 'number') {
            maxY = Math.max(maxY, (g.y || 0) + (g.h || 150));
            maxX = Math.max(maxX, (g.x || 0) + (g.w || 200));
          }
        } else if (obj.type === 'text' && typeof g.y === 'number') {
          maxY = Math.max(maxY, g.y + (g.h || 32));
          maxX = Math.max(maxX, (g.x || 0) + (g.align === 'center' ? (g.w || 80) * 0.5 : (g.w || 120)) + 16);
        } else if (obj.type === 'formula' && typeof g.y === 'number') {
          maxY = Math.max(maxY, g.y + (g.h || 380));
          maxX = Math.max(maxX, (g.x || 0) + Math.min(Math.max(g.w || 540, 300), 680));
        }
      } catch {
        // ignore malformed object geometry
      }
    }
    return { maxX, maxY };
  }, [objects]);

  const canvasScale = useMemo(() => {
    if (!viewportWidth || contentBounds.maxX <= viewportWidth - 20) return 1;
    return Math.max(0.45, Math.min(1, (viewportWidth - 20) / contentBounds.maxX));
  }, [viewportWidth, contentBounds.maxX]);

  const canvasScaleRef = useRef<number>(1);
  useEffect(() => {
    canvasScaleRef.current = canvasScale;
  }, [canvasScale]);

  const virtualCanvasHeight = Math.max(
    viewportHeight * 1.5,
    contentBounds.maxY * canvasScale + viewportHeight * 0.6,
    scrollY + viewportHeight
  );
  const maxScrollY = Math.max(1, Math.round(virtualCanvasHeight - viewportHeight));

  const setClampedScrollY = useCallback((nextY: number, allowBeyondCurrentMax = false) => {
    const upperBound = allowBeyondCurrentMax ? Math.max(maxScrollY, nextY) : maxScrollY;
    const clamped = Math.max(0, Math.min(upperBound, Math.round(nextY)));
    scrollYRef.current = clamped;
    setScrollY(clamped);
  }, [maxScrollY]);

  const smoothScrollTo = useCallback((targetY: number) => {
    if (scrollAnimRef.current !== null) {
      cancelAnimationFrame(scrollAnimRef.current);
      scrollAnimRef.current = null;
    }
    const startY = scrollYRef.current;
    const endY = Math.max(0, Math.round(targetY));
    if (Math.abs(endY - startY) < 2) {
      setClampedScrollY(endY, true);
      return;
    }
    const durationMs = 240;
    const startTime = performance.now();
    const step = (now: number) => {
      const t = Math.min(1, (now - startTime) / durationMs);
      const eased = 1 - Math.pow(1 - t, 3);
      const val = startY + (endY - startY) * eased;
      setClampedScrollY(val, true);
      if (t < 1) {
        scrollAnimRef.current = requestAnimationFrame(step);
      } else {
        scrollAnimRef.current = null;
      }
    };
    scrollAnimRef.current = requestAnimationFrame(step);
  }, [setClampedScrollY]);

  const getCardBoundsForObject = (obj: CanvasObject): { x: number; y: number; w: number; h: number } | null => {
    if (obj.type !== 'formula' && obj.type !== 'image' && obj.type !== 'document') return null;
    try {
      const geom = JSON.parse(obj.geometry_json);
      if (geom.is_minimized) return null;
      const maxVpW = Math.max(300, (viewportWidth || 1200) - 30);
      if (obj.type === 'formula') {
        const w = Math.min(Math.max(geom.w || 540, 300), maxVpW);
        const h = Math.max(geom.h || 420, 380);
        return { x: geom.x ?? 120, y: geom.y ?? 60, w, h };
      }
      if (obj.type === 'image') {
        const isMax = !!geom.is_maximized;
        const w = Math.min(geom.w || (isMax ? 800 : 500), maxVpW);
        const h = (geom.h || (isMax ? 540 : 350)) + 38;
        return { x: geom.x ?? 80, y: geom.y ?? 60, w, h };
      }
      const isMax = !!geom.is_maximized;
      const w = Math.min(geom.w || (isMax ? 880 : 580), maxVpW);
      const h = geom.h || (isMax ? 620 : 420);
      return { x: geom.x ?? 80, y: geom.y ?? 60, w, h };
    } catch {
      return null;
    }
  };

  const findCardAtPoint = (pt: Point, candidateObjs: CanvasObject[]): string | null => {
    for (let i = candidateObjs.length - 1; i >= 0; i--) {
      const card = candidateObjs[i];
      const b = getCardBoundsForObject(card);
      if (!b) continue;
      if (pt.x >= b.x && pt.x <= b.x + b.w && pt.y >= b.y && pt.y <= b.y + b.h) {
        return card.id;
      }
    }
    return null;
  };

  const getAnnotationAnchor = (obj: CanvasObject): Point | null => {
    try {
      const g = JSON.parse(obj.geometry_json);
      if (obj.type === 'stroke' && Array.isArray(g) && g.length > 0) {
        let sx = 0, sy = 0, cnt = 0;
        for (const p of g) {
          if (p && typeof p.x === 'number' && typeof p.y === 'number') {
            sx += p.x;
            sy += p.y;
            cnt += 1;
          }
        }
        return cnt > 0 ? { x: sx / cnt, y: sy / cnt } : null;
      }
      if (obj.type === 'shape') {
        if (obj.recognized_as === 'circle' && g.cx !== undefined) return { x: g.cx, y: g.cy };
        if ((obj.recognized_as === 'rectangle' || obj.recognized_as === 'logic_gate') && g.x !== undefined) {
          return { x: g.x + (g.w || 0) / 2, y: g.y + (g.h || 0) / 2 };
        }
        if ((obj.recognized_as === 'line' || obj.recognized_as === 'arrow') && g.x1 !== undefined) {
          return { x: (g.x1 + g.x2) / 2, y: (g.y1 + g.y2) / 2 };
        }
        if (obj.recognized_as === 'path' && g.x !== undefined) {
          return { x: g.x + (g.w || 100) / 2, y: g.y + (g.h || 80) / 2 };
        }
      }
      if (obj.type === 'text' && g.x !== undefined && g.y !== undefined) {
        return { x: g.x, y: g.y };
      }
    } catch { }
    return null;
  };

  const shiftAnnotationByDelta = (obj: CanvasObject, dx: number, dy: number): CanvasObject => {
    if (dx === 0 && dy === 0) return obj;
    try {
      const g = JSON.parse(obj.geometry_json);
      if (obj.type === 'stroke' && Array.isArray(g)) {
        const shifted = g.map((p: Point) =>
          p && typeof p.x === 'number' && typeof p.y === 'number'
            ? { ...p, x: Math.round((p.x + dx) * 10) / 10, y: Math.round((p.y + dy) * 10) / 10 }
            : p
        );
        return { ...obj, geometry_json: JSON.stringify(shifted) };
      }
      if (obj.type === 'shape') {
        if (obj.recognized_as === 'circle' && g.cx !== undefined) {
          return { ...obj, geometry_json: JSON.stringify({ ...g, cx: g.cx + dx, cy: g.cy + dy }) };
        }
        if ((obj.recognized_as === 'rectangle' || obj.recognized_as === 'logic_gate') && g.x !== undefined) {
          return { ...obj, geometry_json: JSON.stringify({ ...g, x: g.x + dx, y: g.y + dy }) };
        }
        if ((obj.recognized_as === 'line' || obj.recognized_as === 'arrow') && g.x1 !== undefined) {
          return {
            ...obj,
            geometry_json: JSON.stringify({ ...g, x1: g.x1 + dx, y1: g.y1 + dy, x2: g.x2 + dx, y2: g.y2 + dy }),
          };
        }
        if (obj.recognized_as === 'path' && typeof g.d === 'string') {
          return {
            ...obj,
            geometry_json: JSON.stringify({
              ...g,
              x: (g.x ?? 0) + dx,
              y: (g.y ?? 0) + dy,
              d: scaleSvgPathD(g.d, 1, dx, dy),
            }),
          };
        }
      }
      if (obj.type === 'text' && g.x !== undefined && g.y !== undefined) {
        return { ...obj, geometry_json: JSON.stringify({ ...g, x: g.x + dx, y: g.y + dy }) };
      }
    } catch { }
    return obj;
  };

  const handleCardDragStart = (e: React.PointerEvent, objId: string, currentX: number, currentY: number) => {
    e.stopPropagation();
    canvasRef.current?.setPointerCapture(e.pointerId);
    const scale = canvasScaleRef.current || 1;
    const allObjs = objectsRef.current || objects;
    const targetCard = allObjs.find((o) => o.id === objId);
    const cardBox = targetCard ? getCardBoundsForObject(targetCard) : null;
    const attached = new Set<string>();

    for (const o of allObjs) {
      if (o.id === objId || o.type === 'formula' || o.type === 'image' || o.type === 'document') continue;
      let explicitCardId: string | null = null;
      try {
        const st = o.style_json ? JSON.parse(o.style_json) : null;
        if (st?.cardId) explicitCardId = st.cardId;
      } catch { }
      if (explicitCardId === objId) {
        attached.add(o.id);
      } else if (!explicitCardId && cardBox && targetCard && o.order_index >= targetCard.order_index) {
        const anchor = getAnnotationAnchor(o);
        if (anchor && anchor.x >= cardBox.x && anchor.x <= cardBox.x + cardBox.w && anchor.y >= cardBox.y && anchor.y <= cardBox.y + cardBox.h) {
          attached.add(o.id);
        }
      }
    }

    dragAttachedIdsRef.current = attached;
    dragCardPrevPosRef.current = { x: Math.round(currentX), y: Math.round(currentY) };
    setDraggingCardId(objId);
    setDragOffset({
      x: e.clientX / scale - currentX,
      y: e.clientY / scale - currentY
    });
  };

  // Selection/Lasso & Crop Analysis state
  const [lassoStart, setLassoStart] = useState<Point | null>(null);
  const [lassoEnd, setLassoEnd] = useState<Point | null>(null);
  const [selectedObjectIds, setSelectedObjectIds] = useState<Set<string>>(new Set());
  const [pendingCropTool, setPendingCropTool] = useState<AnalysisToolKind | null>(null);
  const [cropStart, setCropStart] = useState<Point | null>(null);
  const [cropEnd, setCropEnd] = useState<Point | null>(null);

  // Dialog state
  const [isConfirmOpen, setIsConfirmOpen] = useState(false);
  const [recognizedFormulaText, setRecognizedFormulaText] = useState('');
  const [ocrMetadata, setOcrMetadata] = useState<RecognizeFormulaResult | null>(null);
  const [isRecognizing, setIsRecognizing] = useState(false);
  const [analysisError, setAnalysisError] = useState<string | null>(null);
  const [isGraphicalViewOpen, setIsGraphicalViewOpen] = useState(false);
  const [activeDocumentModal, setActiveDocumentModal] = useState<DocumentAnnotationData | null>(null);
  const [doPromptState, setDoPromptState] = useState<{
    overrideObjs?: CanvasObject[];
    cropBounds?: { minX: number; minY: number; maxX: number; maxY: number };
    drawBounds?: { minX: number; minY: number; maxX: number; maxY: number };
  } | null>(null);
  const [pendingDrawAreaForDo, setPendingDrawAreaForDo] = useState<{
    promptText: string;
    overrideObjs?: CanvasObject[];
    cropBounds?: { minX: number; minY: number; maxX: number; maxY: number };
  } | null>(null);
  const [doInstructionInput, setDoInstructionInput] = useState('');

  // Auto-save debounce timer & sequential flush queue
  const saveTimerRef = useRef<any>(null);
  const saveRetryTimerRef = useRef<any>(null);
  const saveInFlightRef = useRef(false);
  const pendingSaveObjectsRef = useRef<CanvasObject[] | null>(null);

  // 1. Fetch Canvas Session on mount/topic change (with LocalStorage fallback for offline/instant loads)
  useEffect(() => {
    const activeTopicId = selectedTopic?.id || 'dynamic-ai-scope';
    const storageKey = `eduos-canvas-${user?.email || 'anon'}-${activeTopicId}`;
    const localSaved = localStorage.getItem(storageKey);

    if (localSaved) {
      try {
        const parsed = JSON.parse(localSaved);
        if (Array.isArray(parsed)) {
          objectsRef.current = parsed;
          setObjects(parsed);
          setHistory([parsed]);
          setHistoryIndex(0);
        }
      } catch (e) {
        console.warn("Failed to parse local canvas storage", e);
      }
    } else {
      objectsRef.current = [];
      setObjects([]);
      setHistory([[]]);
      setHistoryIndex(0);
    }

    if (!user) return;

    let cancelled = false;

    const initSession = async () => {
      const maxAttempts = 4;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        if (cancelled) return;
        try {
          const session = await fetchCanvasSession(
            user.token,
            activeTopicId,
            conversationId
          );
          if (cancelled) return;
          sessionIdRef.current = session.id;
          setSessionId(session.id);

          if (pendingSaveObjectsRef.current) {
            void flushSaveQueue(user.token, session.id).catch(() => {});
          } else {
            const serverObjs = Array.isArray(session.objects) ? session.objects : [];
            objectsRef.current = serverObjs;
            setObjects(serverObjs);
            setHistory([serverObjs]);
            setHistoryIndex(0);
            localStorage.setItem(storageKey, JSON.stringify(serverObjs));
          }
          return;
        } catch (err: any) {
          const status = err?.status;
          const isTransientStartup = !status || status === 410 || status === 502 || status === 503 || status === 504;
          if (isTransientStartup && attempt < maxAttempts && !cancelled) {
            await new Promise((resolve) => setTimeout(resolve, 1000 * attempt));
            continue;
          }
          if (!cancelled) {
            console.warn("Backend canvas session unavailable, using local session:", err);
            const fallbackId = `session-${activeTopicId}`;
            sessionIdRef.current = fallbackId;
            setSessionId(fallbackId);
          }
          return;
        }
      }
    };

    initSession();

    return () => {
      cancelled = true;
    };
  }, [user?.token, user?.email, selectedTopic?.id, conversationId]);

  const objectsRef = useRef<CanvasObject[]>([]);
  const lastSeqRef = useRef<number>(0);
  const roomRoleRef = useRef<string>(roomRole);
  const sessionIdRef = useRef<string | null>(sessionId);
  const userRef = useRef(user);
  const topicIdRef = useRef<string>(selectedTopic?.id || 'dynamic-ai-scope');
  const mockModeRef = useRef<boolean>(mockMode);

  useEffect(() => {
    sessionIdRef.current = sessionId;
  }, [sessionId]);

  useEffect(() => {
    userRef.current = user;
  }, [user]);

  useEffect(() => {
    topicIdRef.current = selectedTopic?.id || 'dynamic-ai-scope';
  }, [selectedTopic?.id]);

  useEffect(() => {
    mockModeRef.current = mockMode;
  }, [mockMode]);

  useEffect(() => {
    objectsRef.current = objects;
  }, [objects]);

  useEffect(() => {
    roomRoleRef.current = roomRole;
  }, [roomRole]);

  useEffect(() => {
    lastSeqRef.current = lastSeq;
  }, [lastSeq]);

  useEffect(() => {
    if (!pendingCropTool) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setPendingCropTool(null);
        setCropStart(null);
        setCropEnd(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [pendingCropTool]);

  // Real-Time Classroom WebSocket Collaboration Lifecycle
  useEffect(() => {
    if (!roomId || (roomRole === 'student' && (!user || user.role !== 'student' || !user.token))) {
      if (wsRef.current) {
        wsRef.current.close(1000, 'Room cleared');
        wsRef.current = null;
      }
      setIsLiveConnected(false);
      return;
    }

    let isDisposed = false;

    const connectWebSocket = () => {
      if (isDisposed) return;
      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      let wsHost = window.location.host;
      if (window.location.port === '5173' || window.location.port === '3000') {
        wsHost = `${window.location.hostname}:8000`;
      }
      const wsUrl = `${protocol}//${wsHost}/ws/classroom/${roomId}`;

      console.log(`Connecting to Classroom WebSocket: ${wsUrl}`);
      const ws = new WebSocket(wsUrl);
      wsRef.current = ws;

      setRoomWsSend((msg: any) => {
        if (msg && msg.type === 'complete_session') {
          const currentCanvasObjects = objectsRef.current || [];
          if (msg.save_requested && currentCanvasObjects.length > 0) {
            const created = saveCanvasToHistory(currentCanvasObjects, msg.title || 'Classroom Session');
            if (created && userRef.current?.token && !mockModeRef.current) {
              void createSavedCanvasHistory(userRef.current.token, {
                id: created.id,
                title: created.title,
                topic_id: topicIdRef.current,
                objects: currentCanvasObjects,
              }).catch(() => {});
            }
            setSaveNotification(true);
            setTimeout(() => setSaveNotification(false), 3000);
          }
          if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
            wsRef.current.send(JSON.stringify({
              type: 'complete_session',
              title: msg.title || 'Classroom Session',
              canvas_objects: currentCanvasObjects
            }));
          }
          return;
        }

        if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
          wsRef.current.send(JSON.stringify(msg));
        }
      });

      ws.onopen = () => {
        console.log("Classroom WebSocket Open. Sending Auth/Join frame...");
        reconnectAttemptsRef.current = 0;

        if (roomRoleRef.current === 'teacher') {
          ws.send(JSON.stringify({
            type: 'auth',
            token: user?.token || '',
            secret: roomSecret || undefined,
            room_code: roomCode || undefined,
            display_name: user?.roomNumber || user?.fullName || 'Educator',
            teacher_email: user?.activeTeacherEmail,
            teacher_name: user?.activeTeacherName,
          }));
          if (objectsRef.current.length > 0) {
            ws.send(JSON.stringify({
              type: 'canvas_update',
              canvas_objects: objectsRef.current
            }));
          }
        } else {
          ws.send(JSON.stringify({
            type: 'join',
            secret: roomSecret,
            token: user?.token || '',
            display_name: user?.fullName || studentDisplayName || 'Student'
          }));
        }
      };

      ws.onmessage = (event) => {
        try {
          const data = JSON.parse(event.data);
          const msgType = data.type;

          if (msgType === 'auth_success' || msgType === 'join_success') {
            setIsLiveConnected(true);
            setIsTeacherConnected(true);
            if (msgType === 'auth_success' && (data.secret_token || data.room_code)) {
              setRoomSession({
                roomId,
                roomCode: data.room_code || roomCode,
                roomSecret: data.secret_token || roomSecret,
                roomRole: 'teacher',
              });
            }
            if (Array.isArray(data.chat_history)) {
              setRoomChatMessages(
                data.chat_history.filter((m: any) => m && (m.text || m.file_attachment))
              );
            }
          } else if (msgType === 'canvas_sync') {
            if (Array.isArray(data.canvas_objects)) {
              setObjects(data.canvas_objects);
              objectsRef.current = data.canvas_objects;
              setHistory([data.canvas_objects]);
              setHistoryIndex(0);
              const newSeq = data.seq || 0;
              setLastSeq(newSeq);
              lastSeqRef.current = newSeq;
              setRemoteLiveStroke(null);
            }
          } else if (msgType === 'stroke_preview') {
            if (Array.isArray(data.stroke_points)) {
              setRemoteLiveStroke({
                points: data.stroke_points,
                color: data.color || '#D6C8DF',
                width: data.width || 4
              });
            }
          } else if (msgType === 'canvas_update') {
            setRemoteLiveStroke(null);
            if (Array.isArray(data.canvas_objects)) {
              setObjects(data.canvas_objects);
              objectsRef.current = data.canvas_objects;
              const newSeq = data.seq || (lastSeqRef.current + 1);
              setLastSeq(newSeq);
              lastSeqRef.current = newSeq;
            }
          } else if (msgType === 'canvas_clear') {
            setObjects([]);
            objectsRef.current = [];
            setRemoteLiveStroke(null);
            if (data.seq) {
              setLastSeq(data.seq);
              lastSeqRef.current = data.seq;
            }
          } else if (msgType === 'session_completed') {
            const completedTitle = data.title || 'Live Classroom Session';
            const completedObjects = Array.isArray(data.canvas_objects) ? data.canvas_objects : objects;
            const created = saveCanvasToHistory(completedObjects, completedTitle);
            if (created && userRef.current?.token && !mockModeRef.current) {
              void createSavedCanvasHistory(userRef.current.token, {
                id: created.id,
                title: created.title,
                topic_id: topicIdRef.current,
                objects: completedObjects,
              }).catch(() => {});
            }
            setSessionCompletedNotice(completedTitle);
            localStorage.removeItem('eduos_student_name');

            // Reset canvas to open fresh whiteboard
            setObjects([]);
            setHistory([[]]);
            setHistoryIndex(0);
            setSelectedObjectIds(new Set());
            objectsRef.current = [];
            triggerAutoSave([]);
          } else if (msgType === 'presence_update') {
            setConnectedStudents(data.connected_students || [], data.teacher_connected ?? true);
          } else if (msgType === 'teacher_disconnected') {
            setIsTeacherConnected(false);
          } else if (msgType === 'chat_message') {
            const msgText = typeof data.text === 'string' ? data.text : '';
            if (msgText.trim() || data.file_attachment) {
              addRoomChatMessage({
                id: data.id || `msg-${Date.now()}`,
                sender_role: data.sender_role,
                sender_name: data.sender_name,
                text: msgText,
                message_kind: data.message_kind || 'message',
                timestamp: data.timestamp,
                file_attachment: data.file_attachment
              });
            }
          }
        } catch (e) {
          console.error("Error parsing WebSocket frame", e);
        }
      };

      ws.onclose = (event) => {
        console.warn(`Classroom WebSocket closed (code=${event.code}).`);
        setIsLiveConnected(false);
        setRoomWsSend(null);

        if (isDisposed) return;

        // Server closed/ended session (4000) or rejected secret (4003): clear room instead of resurrecting it
        if (event.code === 4000 || event.code === 4003) {
          setRoomSession({ roomId: null });
          return;
        }

        // Auto-reconnect with exponential backoff (max 5 attempts)
        if (reconnectAttemptsRef.current < 5) {
          const timeout = Math.pow(2, reconnectAttemptsRef.current) * 1000;
          reconnectAttemptsRef.current += 1;
          console.log(`Reconnecting in ${timeout}ms (Attempt ${reconnectAttemptsRef.current})...`);
          reconnectTimerRef.current = setTimeout(connectWebSocket, timeout);
        }
      };

      ws.onerror = (err) => {
        console.error("WebSocket error:", err);
      };
    };

    connectWebSocket();

    return () => {
      isDisposed = true;
      if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
      if (wsRef.current) {
        wsRef.current.close(1000, 'Effect cleanup');
        wsRef.current = null;
      }
      setIsLiveConnected(false);
      setRoomWsSend(null);
    };
  }, [roomId, roomSecret, roomRole, studentDisplayName, user]);

  // Canvas time-spent telemetry heartbeat (tracks active duration & drawing strokes every 30s)
  useEffect(() => {
    const activeToken = userRef.current?.token || user?.token;
    if (!activeToken) return;
    let lastTick = Date.now();
    const activeTopicId = selectedTopic?.id || 'dynamic-ai-scope';
    const interval = setInterval(() => {
      if (document.visibilityState === 'hidden') {
        lastTick = Date.now();
        return;
      }
      const latestUser = userRef.current;
      if (!latestUser?.token) return;
      const elapsedSec = Math.max(1, Math.round((Date.now() - lastTick) / 1000));
      lastTick = Date.now();
      const strokesCount = strokesSinceHeartbeatRef.current;
      strokesSinceHeartbeatRef.current = 0;
      void sendCanvasHeartbeat(latestUser.token, {
        topic_id: activeTopicId,
        duration_seconds: Math.min(elapsedSec, 120),
        object_count: objectsRef.current?.length || 0,
        strokes_added: strokesCount,
        role: latestUser.role || roomRole || viewMode,
        room_number: latestUser.roomNumber || (latestUser.role === 'room' ? latestUser.fullName : roomCode || undefined),
        teacher_email: latestUser.activeTeacherEmail || (latestUser.role === 'teacher' ? latestUser.email : undefined),
      });
    }, 30000);

    return () => {
      clearInterval(interval);
      const latestUser = userRef.current;
      if (!latestUser?.token) return;
      const elapsedSec = Math.round((Date.now() - lastTick) / 1000);
      if (elapsedSec >= 3) {
        const strokesCount = strokesSinceHeartbeatRef.current;
        strokesSinceHeartbeatRef.current = 0;
        void sendCanvasHeartbeat(latestUser.token, {
          topic_id: activeTopicId,
          duration_seconds: Math.min(elapsedSec, 120),
          object_count: objectsRef.current?.length || 0,
          strokes_added: strokesCount,
          role: latestUser.role || roomRole || viewMode,
          room_number: latestUser.roomNumber || (latestUser.role === 'room' ? latestUser.fullName : roomCode || undefined),
          teacher_email: latestUser.activeTeacherEmail || (latestUser.role === 'teacher' ? latestUser.email : undefined),
        });
      }
    };
  }, [selectedTopic?.id, user?.email, user?.role, user?.roomNumber, user?.activeTeacherEmail, roomRole, viewMode, roomCode]);

  // 2. Auto-save objects to backend & LocalStorage on changes (serialized to prevent save races)
  const flushSaveQueue = async (token: string, targetSessionId: string, options?: { keepalive?: boolean }) => {
    if (saveInFlightRef.current && !options?.keepalive) return;
    saveInFlightRef.current = true;
    try {
      while (pendingSaveObjectsRef.current) {
        const snapshot = pendingSaveObjectsRef.current;
        pendingSaveObjectsRef.current = null;
        await saveCanvasObjects(token, targetSessionId, snapshot, options);
      }
    } finally {
      saveInFlightRef.current = false;
    }
  };

  const triggerAutoSave = (updatedObjects: CanvasObject[]) => {
    const activeTopicId = selectedTopic?.id || 'dynamic-ai-scope';
    const currentUser = userRef.current || user;
    const storageKey = `eduos-canvas-${currentUser?.email || 'anon'}-${activeTopicId}`;
    localStorage.setItem(storageKey, JSON.stringify(updatedObjects));

    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current);
    }
    if (saveRetryTimerRef.current) {
      clearTimeout(saveRetryTimerRef.current);
      saveRetryTimerRef.current = null;
    }

    pendingSaveObjectsRef.current = updatedObjects;

    const targetToken = currentUser?.token;
    const targetSessionId = sessionIdRef.current || sessionId;
    if (!targetToken || !targetSessionId || mockModeRef.current || mockMode) return;

    saveTimerRef.current = setTimeout(async () => {
      try {
        await flushSaveQueue(targetToken, targetSessionId);
      } catch (err) {
        console.warn("Auto-save delayed (saved locally), retrying shortly:", err);
        saveRetryTimerRef.current = setTimeout(async () => {
          try {
            pendingSaveObjectsRef.current = objectsRef.current || updatedObjects;
            await flushSaveQueue(targetToken, targetSessionId);
          } catch {
            // Persisted safely in localStorage; next edit will sync to backend
          }
        }, 2500);
      }
    }, 750); // 750ms debounce + keepalive unload flush prevents DB connection bursts while keeping saves safe
  };

  // Flush pending canvas edits on tab hide, pagehide, reload, or unmount
  useEffect(() => {
    const flushPendingWithKeepalive = () => {
      if (!pendingSaveObjectsRef.current) return;
      const targetToken = userRef.current?.token;
      const targetSessionId = sessionIdRef.current;
      if (!targetToken || !targetSessionId || mockModeRef.current) return;
      if (saveTimerRef.current) {
        clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
      void flushSaveQueue(targetToken, targetSessionId, { keepalive: true }).catch(() => {});
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        flushPendingWithKeepalive();
      }
    };

    window.addEventListener('pagehide', flushPendingWithKeepalive);
    window.addEventListener('beforeunload', flushPendingWithKeepalive);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      window.removeEventListener('pagehide', flushPendingWithKeepalive);
      window.removeEventListener('beforeunload', flushPendingWithKeepalive);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      flushPendingWithKeepalive();
    };
  }, []);

  // Push new state to undo/redo history
  const pushToHistory = (newObjects: CanvasObject[]) => {
    if (newObjects.length > objectsRef.current.length) {
      strokesSinceHeartbeatRef.current += newObjects.length - objectsRef.current.length;
    }
    objectsRef.current = newObjects;
    const updatedHistory = history.slice(0, historyIndex + 1);
    setHistory([...updatedHistory, newObjects]);
    setHistoryIndex(updatedHistory.length);
    setObjects(newObjects);
    triggerAutoSave(newObjects);

    // Broadcast WebSocket update to room if Teacher
    if ((viewMode === 'teacher' || roomRoleRef.current === 'teacher') && wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({
        type: 'canvas_update',
        canvas_objects: newObjects
      }));
    }
  };

  // Undo/Redo handlers
  const handleUndo = () => {
    if (roomRole === 'student') return;
    if (historyIndex > 0) {
      const prevIndex = historyIndex - 1;
      setHistoryIndex(prevIndex);
      setObjects(history[prevIndex]);
      triggerAutoSave(history[prevIndex]);

      if (roomRole === 'teacher' && isLiveConnected && wsRef.current?.readyState === WebSocket.OPEN) {
        wsRef.current.send(JSON.stringify({
          type: 'canvas_update',
          canvas_objects: history[prevIndex]
        }));
      }
    }
  };

  const handleRedo = () => {
    if (roomRole === 'student') return;
    if (historyIndex < history.length - 1) {
      const nextIndex = historyIndex + 1;
      setHistoryIndex(nextIndex);
      setObjects(history[nextIndex]);
      triggerAutoSave(history[nextIndex]);

      if (roomRole === 'teacher' && isLiveConnected && wsRef.current?.readyState === WebSocket.OPEN) {
        wsRef.current.send(JSON.stringify({
          type: 'canvas_update',
          canvas_objects: history[nextIndex]
        }));
      }
    }
  };

  const handleClear = () => {
    if (roomRole === 'student') return;
    if (objects.length > 0) {
      pushToHistory([]);
      setSelectedObjectIds(new Set());

      if (roomRole === 'teacher' && isLiveConnected && wsRef.current?.readyState === WebSocket.OPEN) {
        wsRef.current.send(JSON.stringify({
          type: 'canvas_clear'
        }));
      }
    }
  };

  // Conversion of points to SVG path outline using perfect-freehand
  const getSvgPathFromStroke = (stroke: number[][]) => {
    if (!stroke.length) return '';
    const d = stroke.reduce(
      (acc, [x, y], i) => {
        if (i === 0) return `M ${x} ${y}`;
        return `${acc} L ${x} ${y}`;
      },
      ''
    );
    return d + ' Z';
  };

  // 3. Heuristic Shape Snapping
  const recognizeShape = (rawPoints: Point[]): { recognized_as: string | null; geometry: any } => {
    if (rawPoints.length < 8) return { recognized_as: null, geometry: rawPoints };

    const xs = rawPoints.map(p => p.x);
    const ys = rawPoints.map(p => p.y);
    const minX = Math.min(...xs);
    const maxX = Math.max(...xs);
    const minY = Math.min(...ys);
    const maxY = Math.max(...ys);

    const width = maxX - minX;
    const height = maxY - minY;
    const cx = (minX + maxX) / 2;
    const cy = (minY + maxY) / 2;

    const start = rawPoints[0];
    const end = rawPoints[rawPoints.length - 1];
    const distStartEnd = Math.hypot(end.x - start.x, end.y - start.y);

    // Circle Heuristic: points are closed, and distances to centroid are roughly uniform
    const distances = rawPoints.map(p => Math.hypot(p.x - cx, p.y - cy));
    const avgRadius = distances.reduce((a, b) => a + b, 0) / distances.length;
    const variance = distances.reduce((a, b) => a + Math.pow(b - avgRadius, 2), 0) / distances.length;
    const stdDev = Math.sqrt(variance);

    const isClosed = distStartEnd < avgRadius * 0.8;
    if (isClosed && stdDev / avgRadius < 0.16) {
      return {
        recognized_as: 'circle',
        geometry: { cx, cy, r: avgRadius }
      };
    }

    // Rectangle Heuristic: closed and bounding box coverage is high
    if (isClosed && width > 15 && height > 15) {
      // Check if points lie near the border of the bounding box
      return {
        recognized_as: 'rectangle',
        geometry: { x: minX, y: minY, w: width, h: height }
      };
    }

    // Line/Arrow Heuristic: open stroke, straight-ish path
    const maxLineDeviation = rawPoints.reduce((maxDev, p) => {
      // Distance from p to line segment start -> end
      const num = Math.abs((end.y - start.y) * p.x - (end.x - start.x) * p.y + end.x * start.y - end.y * start.x);
      const den = Math.hypot(end.y - start.y, end.x - start.x);
      const dev = den === 0 ? 0 : num / den;
      return Math.max(maxDev, dev);
    }, 0);

    if (!isClosed && maxLineDeviation < 15) {
      // Simplify check: if user ended with a directional flare, snap to arrow
      const flarePoints = rawPoints.slice(-4);
      let isArrow = false;
      if (flarePoints.length >= 3) {
        const flareDist = Math.hypot(end.x - flarePoints[0].x, end.y - flarePoints[0].y);
        if (flareDist > 8 && flareDist < 40) {
          isArrow = true;
        }
      }

      if (isArrow) {
        return {
          recognized_as: 'arrow',
          geometry: { x1: start.x, y1: start.y, x2: end.x, y2: end.y }
        };
      }

      return {
        recognized_as: 'line',
        geometry: { x1: start.x, y1: start.y, x2: end.x, y2: end.y }
      };
    }

    return { recognized_as: null, geometry: rawPoints };
  };

  // Pointer event coordinate translation (accounts for vertical scrollY & responsive canvasScale)
  const getCoordinatesFromEvent = (e: React.PointerEvent<SVGSVGElement>): Point => {
    if (!canvasRef.current) return { x: 0, y: 0 };
    const rect = canvasRef.current.getBoundingClientRect();
    const scale = canvasScaleRef.current || 1;
    let x = (e.clientX - rect.left) / scale;
    let y = (e.clientY - rect.top + scrollYRef.current) / scale;

    if (snapToGrid) {
      x = Math.round(x / 20) * 20;
      y = Math.round(y / 20) * 20;
    }

    return { x, y, pressure: e.pressure };
  };

  // Pointer event handlers
  const handlePointerDown = (e: React.PointerEvent<SVGSVGElement>) => {
    if (e.pointerType === 'touch') {
      activeTouchPointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (activeTouchPointersRef.current.size >= 2) {
        // Enter 2-finger vertical scroll gesture and cancel any accidental 1-finger ink stroke
        const pts = Array.from(activeTouchPointersRef.current.values());
        const avgY = pts.reduce((sum, p) => sum + p.y, 0) / pts.length;
        isTwoFingerScrollingRef.current = true;
        lastTwoFingerYRef.current = avgY;
        setIsDrawing(false);
        setCurrentPoints([]);
        e.preventDefault();
        return;
      }
    }

    // STUDENT READ-ONLY UX GUARD (after 2-finger scroll check so students can still gesture-scroll)
    if (roomRole === 'student') return;

    e.preventDefault();
    canvasRef.current?.setPointerCapture(e.pointerId);

    const coord = getCoordinatesFromEvent(e);

    if (pendingCropTool || pendingDrawAreaForDo) {
      setCropStart(coord);
      setCropEnd(coord);
      return;
    }

    if (activeTool === 'lasso') {
      setLassoStart(coord);
      setLassoEnd(coord);
      setSelectedObjectIds(new Set());
    } else if (activeTool === 'eraser') {
      setIsDrawing(true);
      if (eraserMode === 'crop') {
        setEraseCropStart(coord);
        setEraseCropEnd(coord);
      } else if (eraserMode === 'freehand') {
        setEraseLoopPoints([coord]);
      } else {
        eraseDirtyRef.current = false;
        eraseAtPoint(coord);
      }
    } else if (activeTool === 'pen') {
      setIsDrawing(true);
      setCurrentPoints([coord]);
    }
  };

  const handlePointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    if (!canvasRef.current) return;

    if (e.pointerType === 'touch' && activeTouchPointersRef.current.has(e.pointerId)) {
      activeTouchPointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (isTwoFingerScrollingRef.current && activeTouchPointersRef.current.size >= 2) {
        const pts = Array.from(activeTouchPointersRef.current.values());
        const avgY = pts.reduce((sum, p) => sum + p.y, 0) / pts.length;
        if (lastTwoFingerYRef.current !== null) {
          const deltaY = lastTwoFingerYRef.current - avgY;
          if (Math.abs(deltaY) > 0.5) {
            setClampedScrollY(scrollYRef.current + deltaY);
          }
        }
        lastTwoFingerYRef.current = avgY;
        return;
      }
    }

    if (draggingCardId) {
      const scale = canvasScaleRef.current || 1;
      const newX = Math.max(10, Math.round(e.clientX / scale - dragOffset.x));
      const newY = Math.max(10, Math.round(e.clientY / scale - dragOffset.y));
      const dx = newX - dragCardPrevPosRef.current.x;
      const dy = newY - dragCardPrevPosRef.current.y;
      dragCardPrevPosRef.current = { x: newX, y: newY };
      const attachedIds = dragAttachedIdsRef.current;

      setObjects(prev => {
        const updated = prev.map(o => {
          if (o.id === draggingCardId) {
            const geom = JSON.parse(o.geometry_json);
            return {
              ...o,
              geometry_json: JSON.stringify({ ...geom, x: newX, y: newY })
            };
          }
          if (attachedIds.has(o.id)) {
            return shiftAnnotationByDelta(o, dx, dy);
          }
          return o;
        });
        objectsRef.current = updated;
        return updated;
      });
      return;
    }

    const coord = getCoordinatesFromEvent(e);
    if (activeTool === 'eraser' && !pendingCropTool && !pendingDrawAreaForDo) {
      setEraserHoverPt(coord);
    } else if (eraserHoverPt) {
      setEraserHoverPt(null);
    }

    if ((pendingCropTool || pendingDrawAreaForDo) && cropStart) {
      setCropEnd(coord);
      return;
    }

    if (activeTool === 'lasso' && lassoStart) {
      setLassoEnd(coord);
      // Select objects inside the selection marquee box
      const minX = Math.min(lassoStart.x, coord.x);
      const maxX = Math.max(lassoStart.x, coord.x);
      const minY = Math.min(lassoStart.y, coord.y);
      const maxY = Math.max(lassoStart.y, coord.y);

      const newlySelected = new Set<string>();
      objects.forEach(obj => {
        try {
          const parsed = JSON.parse(obj.geometry_json);
          if (obj.type === 'stroke' && Array.isArray(parsed)) {
            const pointsInside = parsed.filter((p: Point) => p && typeof p.x === 'number' && p.x >= minX && p.x <= maxX && p.y >= minY && p.y <= maxY);
            if (pointsInside.length > parsed.length * 0.3) {
              newlySelected.add(obj.id);
            }
          } else if (obj.type === 'shape') {
            if (obj.recognized_as === 'circle' && parsed.cx !== undefined) {
              if (parsed.cx >= minX && parsed.cx <= maxX && parsed.cy >= minY && parsed.cy <= maxY) {
                newlySelected.add(obj.id);
              }
            } else if (obj.recognized_as === 'rectangle' && parsed.x !== undefined) {
              const rx = parsed.x + (parsed.w || 0) / 2;
              const ry = parsed.y + (parsed.h || 0) / 2;
              if (rx >= minX && rx <= maxX && ry >= minY && ry <= maxY) {
                newlySelected.add(obj.id);
              }
            } else if ((obj.recognized_as === 'line' || obj.recognized_as === 'arrow') && parsed.x1 !== undefined) {
              const lx = (parsed.x1 + parsed.x2) / 2;
              const ly = (parsed.y1 + parsed.y2) / 2;
              if (lx >= minX && lx <= maxX && ly >= minY && ly <= maxY) {
                newlySelected.add(obj.id);
              }
            }
          }
        } catch (e) {
          // ignore parse error
        }
      });
      setSelectedObjectIds(newlySelected);
    } else if (isDrawing) {
      if (activeTool === 'pen') {
        const nextPoints = [...currentPoints, coord];
        setCurrentPoints(nextPoints);

        // Stream in-progress stroke preview over WebSocket (throttled ~30ms)
        const now = Date.now();
        if (roomRoleRef.current === 'teacher' && wsRef.current?.readyState === WebSocket.OPEN && now - lastLiveStreamTimeRef.current > 30) {
          lastLiveStreamTimeRef.current = now;
          wsRef.current.send(JSON.stringify({
            type: 'stroke_preview',
            stroke_points: nextPoints,
            color: strokeColor,
            width: strokeWidth
          }));
        }
      } else if (activeTool === 'eraser') {
        if (eraserMode === 'crop' && eraseCropStart) {
          setEraseCropEnd(coord);
        } else if (eraserMode === 'freehand') {
          setEraseLoopPoints((prev) => [...prev, coord]);
        } else {
          eraseAtPoint(coord);
        }
      }
    }
  };

  const handlePointerUp = (e: React.PointerEvent<SVGSVGElement>) => {
    if (e.pointerType === 'touch') {
      activeTouchPointersRef.current.delete(e.pointerId);
      if (activeTouchPointersRef.current.size < 2 && isTwoFingerScrollingRef.current) {
        isTwoFingerScrollingRef.current = false;
        lastTwoFingerYRef.current = null;
        return;
      }
    }

    try {
      canvasRef.current?.releasePointerCapture(e.pointerId);
    } catch {
      // ignore if capture was not set (e.g. touch scroll)
    }

    if (draggingCardId) {
      setDraggingCardId(null);
      dragAttachedIdsRef.current = new Set();
      pushToHistory(objectsRef.current || objects);
      return;
    }

    if (pendingDrawAreaForDo && cropStart) {
      const endPt = cropEnd || getCoordinatesFromEvent(e);
      const minX = Math.min(cropStart.x, endPt.x);
      const maxX = Math.max(cropStart.x, endPt.x);
      const minY = Math.min(cropStart.y, endPt.y);
      const maxY = Math.max(cropStart.y, endPt.y);
      const savedDraft = pendingDrawAreaForDo;

      setCropStart(null);
      setCropEnd(null);
      setPendingDrawAreaForDo(null);

      if (maxX - minX >= 30 && maxY - minY >= 30) {
        setDoInstructionInput(savedDraft.promptText);
        setDoPromptState({
          overrideObjs: savedDraft.overrideObjs,
          cropBounds: savedDraft.cropBounds,
          drawBounds: { minX, minY, maxX, maxY },
        });
      } else {
        setDoInstructionInput(savedDraft.promptText);
        setDoPromptState({
          overrideObjs: savedDraft.overrideObjs,
          cropBounds: savedDraft.cropBounds,
        });
      }
      return;
    }

    if (pendingCropTool && cropStart) {
      const endPt = cropEnd || getCoordinatesFromEvent(e);
      const minX = Math.min(cropStart.x, endPt.x);
      const maxX = Math.max(cropStart.x, endPt.x);
      const minY = Math.min(cropStart.y, endPt.y);
      const maxY = Math.max(cropStart.y, endPt.y);
      const toolToRun = pendingCropTool;

      setCropStart(null);
      setCropEnd(null);
      setPendingCropTool(null);

      if (maxX - minX >= 10 && maxY - minY >= 10) {
        void executeCroppedAnalysis(toolToRun, { minX, minY, maxX, maxY });
      }
      return;
    }

    if (activeTool === 'lasso') {
      setLassoStart(null);
      setLassoEnd(null);
    } else if (isDrawing) {
      setIsDrawing(false);

      if (activeTool === 'eraser') {
        if (eraserMode === 'crop' && eraseCropStart) {
          const endPt = eraseCropEnd || getCoordinatesFromEvent(e);
          const minX = Math.min(eraseCropStart.x, endPt.x);
          const maxX = Math.max(eraseCropStart.x, endPt.x);
          const minY = Math.min(eraseCropStart.y, endPt.y);
          const maxY = Math.max(eraseCropStart.y, endPt.y);
          setEraseCropStart(null);
          setEraseCropEnd(null);
          if (maxX - minX >= 6 && maxY - minY >= 6) {
            eraseInsideRect(minX, minY, maxX, maxY);
          }
        } else if (eraserMode === 'freehand') {
          const loopPts = eraseLoopPoints;
          setEraseLoopPoints([]);
          if (loopPts.length >= 3) {
            eraseInsidePolygon(loopPts);
          }
        } else if (eraseDirtyRef.current) {
          eraseDirtyRef.current = false;
          pushToHistory(objectsRef.current || objects);
        }
      } else if (activeTool === 'pen' && currentPoints.length > 1) {
        let objectType: 'stroke' | 'shape' = 'stroke';
        let geomData: any = currentPoints;
        let shapeName: string | null = null;

        if (canvasMode === 'drawing') {
          // Drawing Mode: Smart Auto-Shape Recognition
          const { recognized_as, geometry } = recognizeShape(currentPoints);
          if (recognized_as) {
            objectType = 'shape';
            geomData = geometry;
            shapeName = recognized_as;
          } else {
            // Default in Drawing mode: snap straight line connecting start and end
            const start = currentPoints[0];
            const end = currentPoints[currentPoints.length - 1];
            objectType = 'shape';
            geomData = { x1: start.x, y1: start.y, x2: end.x, y2: end.y };
            shapeName = 'line';
          }
        } else {
          // Writing Mode: Preserve exact raw freehand stroke
          objectType = 'stroke';
          geomData = currentPoints;
          shapeName = null;
        }

        const midPt = currentPoints[Math.floor(currentPoints.length / 2)] || currentPoints[0];
        const attachedCardId =
          findCardAtPoint(currentPoints[0], objects) ||
          findCardAtPoint(midPt, objects);

        const newObj: CanvasObject = {
          id: `obj-${crypto.randomUUID()}`,
          type: objectType,
          geometry_json: JSON.stringify(geomData),
          style_json: JSON.stringify({
            color: strokeColor,
            width: strokeWidth,
            ...(attachedCardId ? { cardId: attachedCardId } : {}),
          }),
          recognized_as: shapeName,
          order_index: objects.length
        };

        pushToHistory([...objects, newObj]);

        // Auto-scroll down ~half a page when writing reaches the bottom of the visible canvas
        const strokeMaxY = currentPoints.reduce((m, p) => (p.y > m ? p.y : m), 0) * (canvasScaleRef.current || 1);
        const vpH = canvasRef.current?.getBoundingClientRect().height || viewportHeight;
        const visibleBottom = scrollYRef.current + vpH;
        const bottomTriggerThreshold = Math.max(70, vpH * 0.14);
        if (strokeMaxY >= visibleBottom - bottomTriggerThreshold) {
          smoothScrollTo(scrollYRef.current + Math.round(vpH * 0.5));
        }
      }
      setCurrentPoints([]);
    }
  };

  const handlePointerCancel = (e: React.PointerEvent<SVGSVGElement>) => {
    if (e.pointerType === 'touch') {
      activeTouchPointersRef.current.delete(e.pointerId);
      if (activeTouchPointersRef.current.size < 2) {
        isTwoFingerScrollingRef.current = false;
        lastTwoFingerYRef.current = null;
      }
    }
    setIsDrawing(false);
    setCurrentPoints([]);
    setEraseCropStart(null);
    setEraseCropEnd(null);
    setEraseLoopPoints([]);
    eraseDirtyRef.current = false;
  };

  // Geometric helpers for Rub, Stroke, Big Brush, Area Crop & Freehand Loop Erasers
  const pointInPolygon = (pt: Point, poly: Point[]): boolean => {
    let inside = false;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const xi = poly[i].x, yi = poly[i].y;
      const xj = poly[j].x, yj = poly[j].y;
      const intersect = ((yi > pt.y) !== (yj > pt.y)) &&
        (pt.x < ((xj - xi) * (pt.y - yi)) / ((yj - yi) || 1e-9) + xi);
      if (intersect) inside = !inside;
    }
    return inside;
  };

  const splitStrokeByPredicate = (
    rawPoints: Point[],
    shouldErasePoint: (p: Point) => boolean
  ): Point[][] => {
    const segments: Point[][] = [];
    let current: Point[] = [];
    for (const p of rawPoints) {
      if (shouldErasePoint(p)) {
        if (current.length >= 2) segments.push(current);
        current = [];
      } else {
        current.push(p);
      }
    }
    if (current.length >= 2) segments.push(current);
    return segments;
  };

  const applyEraserFilter = (
    sourceObjs: CanvasObject[],
    shouldErasePoint: (p: Point) => boolean,
    wholeStrokeErase: boolean,
    shouldEraseShapeOrText: (obj: CanvasObject, geom: any) => boolean
  ): { nextObjects: CanvasObject[]; changed: boolean } => {
    let changed = false;
    const nextObjects: CanvasObject[] = [];

    for (const obj of sourceObjs) {
      if (obj.type === 'stroke') {
        const rawPoints: Point[] = JSON.parse(obj.geometry_json);
        if (wholeStrokeErase) {
          if (rawPoints.some(shouldErasePoint)) {
            changed = true;
            continue;
          }
          nextObjects.push(obj);
        } else {
          const anyErased = rawPoints.some(shouldErasePoint);
          if (!anyErased) {
            nextObjects.push(obj);
            continue;
          }
          changed = true;
          const segments = splitStrokeByPredicate(rawPoints, shouldErasePoint);
          segments.forEach((seg, segIdx) => {
            nextObjects.push({
              ...obj,
              id: segIdx === 0 ? obj.id : `obj-${crypto.randomUUID()}`,
              geometry_json: JSON.stringify(seg),
            });
          });
        }
      } else {
        try {
          const geom = JSON.parse(obj.geometry_json);
          if (shouldEraseShapeOrText(obj, geom)) {
            changed = true;
            continue;
          }
        } catch { }
        nextObjects.push(obj);
      }
    }

    return { nextObjects, changed };
  };

  const eraseWithPointTest = (point: Point, eraseRadius: number, wholeStroke: boolean) => {
    const source = objectsRef.current || objects;
    const hitPt = (p: Point) => Math.hypot(p.x - point.x, p.y - point.y) < eraseRadius;
    const { nextObjects, changed } = applyEraserFilter(
      source,
      hitPt,
      wholeStroke,
      (obj, geom) => {
        if (obj.type === 'shape') {
          if (obj.recognized_as === 'circle') {
            return Math.hypot(geom.cx - point.x, geom.cy - point.y) <= Math.max(eraseRadius, geom.r || 0);
          }
          if (obj.recognized_as === 'rectangle' || obj.recognized_as === 'logic_gate') {
            const pad = 12;
            return (
              point.x >= (geom.x || 0) - pad &&
              point.x <= (geom.x || 0) + (geom.w || 0) + pad &&
              point.y >= (geom.y || 0) - pad &&
              point.y <= (geom.y || 0) + (geom.h || 0) + pad
            );
          }
          if (obj.recognized_as === 'line' || obj.recognized_as === 'arrow') {
            const lx = (geom.x1 + geom.x2) / 2;
            const ly = (geom.y1 + geom.y2) / 2;
            return Math.hypot(lx - point.x, ly - point.y) <= Math.max(eraseRadius, Math.hypot(geom.x2 - geom.x1, geom.y2 - geom.y1) * 0.45);
          }
          if (obj.recognized_as === 'path') {
            return Math.hypot((geom.x || 0) + (geom.w || 120) / 2 - point.x, (geom.y || 0) + (geom.h || 100) / 2 - point.y) <= Math.max(45, eraseRadius);
          }
        } else if (obj.type === 'text') {
          const tw = geom.w || 120;
          const th = geom.h || 24;
          return point.x >= (geom.x || 0) - 8 && point.x <= (geom.x || 0) + tw && point.y >= (geom.y || 0) - th && point.y <= (geom.y || 0) + 12;
        } else if (obj.type === 'formula' && wholeStroke) {
          const gx = geom.x || 150;
          const gy = geom.y || 150;
          return Math.hypot(gx + 150 - point.x, gy + 100 - point.y) <= 150;
        }
        return false;
      }
    );

    if (changed) {
      objectsRef.current = nextObjects;
      setObjects(nextObjects);
      eraseDirtyRef.current = true;
    }
  };

  const eraseAtPoint = (point: Point) => {
    if (eraserMode === 'precision') {
      eraseWithPointTest(point, 13, false);
    } else if (eraserMode === 'big') {
      eraseWithPointTest(point, 48, false);
    } else {
      eraseWithPointTest(point, 16, true);
    }
  };

  const eraseInsideRect = (minX: number, minY: number, maxX: number, maxY: number) => {
    const source = objectsRef.current || objects;
    const hitPt = (p: Point) => p.x >= minX && p.x <= maxX && p.y >= minY && p.y <= maxY;
    const { nextObjects, changed } = applyEraserFilter(
      source,
      hitPt,
      false,
      (obj, geom) => {
        if (obj.type === 'shape') {
          if (obj.recognized_as === 'circle') {
            return geom.cx + (geom.r || 0) >= minX && geom.cx - (geom.r || 0) <= maxX && geom.cy + (geom.r || 0) >= minY && geom.cy - (geom.r || 0) <= maxY;
          }
          if (obj.recognized_as === 'rectangle' || obj.recognized_as === 'logic_gate') {
            return (geom.x || 0) + (geom.w || 0) >= minX && (geom.x || 0) <= maxX && (geom.y || 0) + (geom.h || 0) >= minY && (geom.y || 0) <= maxY;
          }
          if (obj.recognized_as === 'line' || obj.recognized_as === 'arrow') {
            return (hitPt({ x: geom.x1, y: geom.y1 }) || hitPt({ x: geom.x2, y: geom.y2 }));
          }
          if (obj.recognized_as === 'path') {
            return hitPt({ x: (geom.x || 0) + (geom.w || 120) / 2, y: (geom.y || 0) + (geom.h || 100) / 2 });
          }
        } else if (obj.type === 'text') {
          return (geom.x || 0) + (geom.w || 120) >= minX && (geom.x || 0) <= maxX && (geom.y || 0) >= minY && (geom.y || 0) - (geom.h || 24) <= maxY;
        }
        return false;
      }
    );
    if (changed) {
      pushToHistory(nextObjects);
    }
  };

  const eraseInsidePolygon = (poly: Point[]) => {
    const source = objectsRef.current || objects;
    const hitPt = (p: Point) => pointInPolygon(p, poly);
    const { nextObjects, changed } = applyEraserFilter(
      source,
      hitPt,
      false,
      (obj, geom) => {
        if (obj.type === 'shape') {
          if (obj.recognized_as === 'circle') return hitPt({ x: geom.cx, y: geom.cy });
          if (obj.recognized_as === 'rectangle' || obj.recognized_as === 'logic_gate') {
            return hitPt({ x: (geom.x || 0) + (geom.w || 0) / 2, y: (geom.y || 0) + (geom.h || 0) / 2 });
          }
          if (obj.recognized_as === 'line' || obj.recognized_as === 'arrow') {
            return hitPt({ x: (geom.x1 + geom.x2) / 2, y: (geom.y1 + geom.y2) / 2 });
          }
          if (obj.recognized_as === 'path') {
            return hitPt({ x: (geom.x || 0) + (geom.w || 120) / 2, y: (geom.y || 0) + (geom.h || 100) / 2 });
          }
        } else if (obj.type === 'text') {
          return hitPt({ x: (geom.x || 0) + (geom.w || 80) / 2, y: (geom.y || 0) - 8 });
        }
        return false;
      }
    );
    if (changed) {
      pushToHistory(nextObjects);
    }
  };

  const getObjectsInBounds = (bounds: { minX: number; minY: number; maxX: number; maxY: number }): CanvasObject[] => {
    // Forgiving padding catches small edge strokes like integral limits (0, 1), exponents, or minus signs
    const hitPad = 28;
    const minX = bounds.minX - hitPad;
    const minY = bounds.minY - hitPad;
    const maxX = bounds.maxX + hitPad;
    const maxY = bounds.maxY + hitPad;
    return objects.filter((obj) => {
      try {
        const g = JSON.parse(obj.geometry_json);
        if (obj.type === 'stroke' && Array.isArray(g)) {
          return g.some((p: Point) => p && p.x >= minX && p.x <= maxX && p.y >= minY && p.y <= maxY);
        }
        if (obj.type === 'shape') {
          if (obj.recognized_as === 'circle' && g.cx !== undefined && g.r !== undefined) {
            return g.cx + g.r >= minX && g.cx - g.r <= maxX && g.cy + g.r >= minY && g.cy - g.r <= maxY;
          }
          if (obj.recognized_as === 'rectangle' || obj.recognized_as === 'logic_gate') {
            return g.x + (g.w || 0) >= minX && g.x <= maxX && g.y + (g.h || 0) >= minY && g.y <= maxY;
          }
          if ((obj.recognized_as === 'line' || obj.recognized_as === 'arrow') && g.x1 !== undefined) {
            const sx1 = Math.min(g.x1, g.x2);
            const sx2 = Math.max(g.x1, g.x2);
            const sy1 = Math.min(g.y1, g.y2);
            const sy2 = Math.max(g.y1, g.y2);
            return sx2 >= minX && sx1 <= maxX && sy2 >= minY && sy1 <= maxY;
          }
          if (obj.recognized_as === 'path' && g.x !== undefined) {
            return g.x + (g.w || 200) >= minX && g.x <= maxX && g.y + (g.h || 150) >= minY && g.y <= maxY;
          }
        }
        if ((obj.type === 'text' || obj.type === 'formula') && g.x !== undefined && g.y !== undefined) {
          const w = g.w || 280;
          const h = g.h || 80;
          return g.x + w >= minX && g.x <= maxX && g.y + h >= minY && g.y <= maxY;
        }
      } catch { }
      return false;
    });
  };

  const getCanvasImageBase64 = async (
    overrideObjs?: CanvasObject[],
    cropBounds?: { minX: number; minY: number; maxX: number; maxY: number }
  ): Promise<string | undefined> => {
    try {
      const activeObjs = overrideObjs
        ? overrideObjs
        : objects.filter(o => o.type === 'stroke' || o.type === 'shape' || o.type === 'text' || o.type === 'formula');

      if (!cropBounds && activeObjs.length === 0 && objects.length === 0) return undefined;

      const targetObjs = activeObjs.length > 0 ? activeObjs : (cropBounds ? [] : objects);

      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      let hasValidPoints = false;

      if (cropBounds) {
        minX = cropBounds.minX;
        minY = cropBounds.minY;
        maxX = cropBounds.maxX;
        maxY = cropBounds.maxY;
        hasValidPoints = true;
      }
      targetObjs.forEach(obj => {
        if (obj.type === 'stroke') {
          try {
            const pts: Point[] = JSON.parse(obj.geometry_json);
            if (Array.isArray(pts) && pts.length > 0) {
              pts.forEach(p => {
                if (p.x !== undefined && p.y !== undefined) {
                  minX = Math.min(minX, p.x);
                  maxX = Math.max(maxX, p.x);
                  minY = Math.min(minY, p.y);
                  maxY = Math.max(maxY, p.y);
                  hasValidPoints = true;
                }
              });
            }
          } catch { }
        } else if (obj.type === 'shape') {
          try {
            const g = JSON.parse(obj.geometry_json);
            if (g.x !== undefined && g.w !== undefined) {
              minX = Math.min(minX, g.x);
              maxX = Math.max(maxX, g.x + g.w);
              minY = Math.min(minY, g.y);
              maxY = Math.max(maxY, g.y + g.h);
              hasValidPoints = true;
            } else if (g.cx !== undefined && g.r !== undefined) {
              minX = Math.min(minX, g.cx - g.r);
              maxX = Math.max(maxX, g.cx + g.r);
              minY = Math.min(minY, g.cy - g.r);
              maxY = Math.max(maxY, g.cy + g.r);
              hasValidPoints = true;
            } else if (g.x1 !== undefined) {
              minX = Math.min(minX, g.x1, g.x2);
              maxX = Math.max(maxX, g.x1, g.x2);
              minY = Math.min(minY, g.y1, g.y2);
              maxY = Math.max(maxY, g.y1, g.y2);
              hasValidPoints = true;
            }
          } catch { }
        } else if (obj.type === 'text' || obj.type === 'formula') {
          try {
            const g = JSON.parse(obj.geometry_json);
            if (g.x !== undefined && g.y !== undefined) {
              const w = g.w || 280;
              const h = g.h || 80;
              minX = Math.min(minX, g.x);
              maxX = Math.max(maxX, g.x + w);
              minY = Math.min(minY, g.y);
              maxY = Math.max(maxY, g.y + h);
              hasValidPoints = true;
            }
          } catch { }
        }
      });

      const padding = cropBounds ? 40 : 48;
      const contentW = hasValidPoints ? Math.max(240, (maxX - minX) + padding * 2) : 800;
      const contentH = hasValidPoints ? Math.max(180, (maxY - minY) + padding * 2) : 600;
      const offsetX = hasValidPoints ? minX - padding : 0;
      const offsetY = hasValidPoints ? minY - padding : 0;

      // High-res PNG up to 1536px so small limits (0, 1), exponents & subscripts stay crisp
      const maxDim = 1536;
      const scale = Math.min(2.0, maxDim / Math.max(contentW, contentH));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(360, Math.round(contentW * scale));
      canvas.height = Math.max(240, Math.round(contentH * scale));
      const ctx = canvas.getContext('2d');
      if (!ctx) return undefined;

      // Clean high-contrast white background for sharp VLM handwriting OCR
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.save();
      ctx.scale(scale, scale);

      targetObjs.forEach(obj => {
        const style = obj.style_json ? (() => { try { return JSON.parse(obj.style_json); } catch { return {}; } })() : {};
        const strokeSize = Math.max(3, Math.min(style.width || 4, 14));

        if (obj.type === 'stroke') {
          try {
            const pts: Point[] = JSON.parse(obj.geometry_json);
            if (Array.isArray(pts) && pts.length > 0) {
              const outline = getStroke(pts.map(p => [p.x - offsetX, p.y - offsetY]), {
                size: strokeSize + 1,
                thinning: 0.3,
                smoothing: 0.45,
                streamline: 0.45
              });
              if (outline.length > 0) {
                ctx.fillStyle = '#0F172A';
                ctx.beginPath();
                outline.forEach(([ox, oy], idx) => {
                  if (idx === 0) ctx.moveTo(ox, oy);
                  else ctx.lineTo(ox, oy);
                });
                ctx.closePath();
                ctx.fill();
              } else {
                ctx.beginPath();
                ctx.strokeStyle = '#0F172A';
                ctx.lineWidth = strokeSize;
                ctx.lineCap = 'round';
                ctx.lineJoin = 'round';
                pts.forEach((p, idx) => {
                  const drawX = p.x - offsetX;
                  const drawY = p.y - offsetY;
                  if (idx === 0) ctx.moveTo(drawX, drawY);
                  else ctx.lineTo(drawX, drawY);
                });
                ctx.stroke();
              }
            }
          } catch { }
        } else if (obj.type === 'shape') {
          try {
            const g = JSON.parse(obj.geometry_json);
            ctx.strokeStyle = '#0F172A';
            ctx.lineWidth = Math.max(4, strokeSize);
            ctx.lineCap = 'round';
            if (obj.recognized_as === 'rectangle' || obj.recognized_as === 'logic_gate') {
              ctx.strokeRect(g.x - offsetX, g.y - offsetY, g.w, g.h);
              if (g.label) {
                ctx.fillStyle = '#0F172A';
                ctx.font = 'bold 16px sans-serif';
                ctx.fillText(String(g.label), (g.x - offsetX) + (g.w || 80) * 0.35, (g.y - offsetY) + (g.h || 60) * 0.55);
              }
            } else if (obj.recognized_as === 'circle') {
              ctx.beginPath();
              ctx.arc(g.cx - offsetX, g.cy - offsetY, g.r, 0, 2 * Math.PI);
              ctx.stroke();
            } else if (obj.recognized_as === 'line' || obj.recognized_as === 'arrow') {
              const x1 = g.x1 - offsetX;
              const y1 = g.y1 - offsetY;
              const x2 = g.x2 - offsetX;
              const y2 = g.y2 - offsetY;
              ctx.beginPath();
              ctx.moveTo(x1, y1);
              ctx.lineTo(x2, y2);
              ctx.stroke();
              if (obj.recognized_as === 'arrow') {
                const angle = Math.atan2(y2 - y1, x2 - x1);
                const headLen = 14;
                ctx.beginPath();
                ctx.moveTo(x2, y2);
                ctx.lineTo(x2 - headLen * Math.cos(angle - Math.PI / 6), y2 - headLen * Math.sin(angle - Math.PI / 6));
                ctx.moveTo(x2, y2);
                ctx.lineTo(x2 - headLen * Math.cos(angle + Math.PI / 6), y2 - headLen * Math.sin(angle + Math.PI / 6));
                ctx.stroke();
              }
            }
          } catch { }
        } else if (obj.type === 'text' || obj.type === 'formula') {
          try {
            const g = JSON.parse(obj.geometry_json);
            const label = g.text || g.title || g.latex || '';
            if (label && g.x !== undefined && g.y !== undefined) {
              ctx.fillStyle = '#0F172A';
              ctx.font = 'bold 20px sans-serif';
              ctx.fillText(String(label).slice(0, 80), g.x - offsetX, g.y - offsetY + 24);
            }
          } catch { }
        }
      });

      ctx.restore();
      const dataUrl = canvas.toDataURL('image/png');
      return dataUrl.split(',')[1];
    } catch (e) {
      console.warn("Could not capture direct vector canvas base64 image:", e);
      return undefined;
    }
  };

  useEffect(() => {
    setCaptureCanvasSnapshot(async () => {
      const current = objectsRef.current || [];
      const imageBase64 = current.length > 0 ? await getCanvasImageBase64() : undefined;
      return {
        imageBase64,
        objectsJson: JSON.stringify(current),
        objectCount: current.length,
      };
    });
    return () => {
      setCaptureCanvasSnapshot(null);
    };
  }, [objects, selectedObjectIds, setCaptureCanvasSnapshot]);

  const mathAssistCtxRef = useRef<{
    overrideObjs?: CanvasObject[];
    cropBounds?: { minX: number; minY: number; maxX: number; maxY: number };
  }>({});

  // 4. Math Assist Recognition Handshake (supports full page or cropped area)
  const handleRecognizeFormula = async (
    overrideObjs?: CanvasObject[],
    cropBounds?: { minX: number; minY: number; maxX: number; maxY: number }
  ) => {
    const currentObjs = objectsRef.current || objects;
    const strokeObjects = overrideObjs
      ? overrideObjs
      : currentObjs.filter(obj => obj.type === 'stroke' || obj.type === 'shape' || obj.type === 'text');

    if (!cropBounds && strokeObjects.length === 0 && currentObjs.length === 0) {
      setAnalysisError("Write or draw on the whiteboard first before running Math Assist.");
      setTimeout(() => setAnalysisError(null), 4000);
      return;
    }
    mathAssistCtxRef.current = { overrideObjs, cropBounds };
    setAnalysisError(null);
    setIsRecognizing(true);

    if (mockMode) {
      setTimeout(() => {
        setOcrMetadata({ formula_text: "y = x", content_type: "math_equation", plottable_expression: "x" });
        setRecognizedFormulaText("y = x");
        setIsRecognizing(false);
        setIsConfirmOpen(true);
      }, 800);
      return;
    }

    try {
      const base64Img = await getCanvasImageBase64(overrideObjs, cropBounds);
      const payloadObjs = strokeObjects.length > 0 ? strokeObjects : (cropBounds ? [] : currentObjs);
      const result = await recognizeFormula(
        user?.token || "",
        sessionId || "local-board",
        JSON.stringify(payloadObjs),
        base64Img,
        "auto"
      );
      setOcrMetadata(result);
      setRecognizedFormulaText(result.formula_text || result.transcription || "");
      setIsConfirmOpen(true);
    } catch (err: any) {
      console.error("Math Assist recognition failed:", err);
      setAnalysisError(err?.message || "Math Assist failed. Please check the backend connection.");
      setTimeout(() => setAnalysisError(null), 5000);
    } finally {
      setIsRecognizing(false);
    }
  };

  const runWebSearchWithText = async (queryTopic: string, base64Img?: string, strokesJson?: string) => {
    setAnalysisError(null);
    setIsRecognizing(true);
    try {
      const data = await searchWebForSelection(user?.token || '', queryTopic, base64Img, strokesJson);

      const currentObjs = objectsRef.current || objects;
      const newCardObj: CanvasObject = {
        id: `obj-${crypto.randomUUID()}`,
        type: 'formula',
        geometry_json: JSON.stringify({
          card_type: 'web_search',
          title: sanitizeAiText(data.title) || `Web Search: ${sanitizeAiText(data.recognized_text) || queryTopic}`,
          query: sanitizeAiText(data.recognized_text) || queryTopic,
          summary: sanitizeAiText(data.summary) || `Real-time web search results and grounded AI analysis for '${queryTopic}'.`,
          key_points: (data.key_points || []).map((pt: string) => sanitizeAiText(pt)).filter(Boolean).length > 0
            ? (data.key_points || []).map((pt: string) => sanitizeAiText(pt)).filter(Boolean)
            : [
              `Recognized Query: "${sanitizeAiText(data.recognized_text) || queryTopic}"`,
              `Grounded AI Synthesis: Analyzed top web sources for ${sanitizeAiText(data.recognized_text) || queryTopic}.`,
              `Key Takeaways: Structured research notes & live references.`
            ],
          sources: data.sources || [
            { title: "Authoritative Reference", url: "https://wikipedia.org" }
          ],
          x: 120,
          y: 60,
          w: 560,
          h: 400
        }),
        order_index: currentObjs.length
      };

      pushToHistory([...currentObjs, newCardObj]);
      setSelectedObjectIds(new Set());
    } catch (err: any) {
      console.error("Web search failed:", err);
      setAnalysisError(err?.message || "Web Search failed. Please check your connection.");
      setTimeout(() => setAnalysisError(null), 5000);
    } finally {
      setIsRecognizing(false);
    }
  };

  // 5. OCR & Web Search Handshake (supports full page or cropped area)
  const handleWebSearch = async (
    overrideObjs?: CanvasObject[],
    cropBounds?: { minX: number; minY: number; maxX: number; maxY: number }
  ) => {
    const currentObjs = objectsRef.current || objects;
    const strokeObjects = overrideObjs
      ? overrideObjs
      : currentObjs.filter(obj => obj.type === 'stroke' || obj.type === 'shape' || obj.type === 'text');

    const fallbackTopic = selectedTopic?.name || "Whiteboard Topic";
    const base64Img = (cropBounds || strokeObjects.length > 0 || currentObjs.length > 0)
      ? await getCanvasImageBase64(overrideObjs, cropBounds)
      : undefined;
    const strokesJson = strokeObjects.length > 0 ? JSON.stringify(strokeObjects) : undefined;
    await runWebSearchWithText(fallbackTopic, base64Img, strokesJson);
  };

  const runVisualizeWithText = async (queryTopic: string, base64Img?: string, strokesJson?: string) => {
    setAnalysisError(null);
    setIsRecognizing(true);
    try {
      const data = await visualizeConceptForSelection(user?.token || '', queryTopic, base64Img, strokesJson);

      const currentObjs = objectsRef.current || objects;
      const newCardObj: CanvasObject = {
        id: `obj-${crypto.randomUUID()}`,
        type: 'formula',
        geometry_json: JSON.stringify({
          card_type: 'visualizer',
          recognized_text: sanitizeAiText(data.recognized_text) || queryTopic,
          concept_title: sanitizeAiText(data.concept_title) || queryTopic,
          definition: sanitizeAiText(data.definition),
          real_world_analogy: sanitizeAiText(data.real_world_analogy),
          components: (data.components || []).map((c: any) => ({
            name: sanitizeAiText(c?.name),
            role: sanitizeAiText(c?.role),
          })),
          x: 140,
          y: 70,
          w: 540,
          h: 400
        }),
        order_index: currentObjs.length
      };

      pushToHistory([...currentObjs, newCardObj]);
      setSelectedObjectIds(new Set());
    } catch (err: any) {
      console.error("Concept visualization failed:", err);
      setAnalysisError(err?.message || "Visualize AI failed. Please check your connection.");
      setTimeout(() => setAnalysisError(null), 5000);
    } finally {
      setIsRecognizing(false);
    }
  };

  // 6. Visualize AI Handshake (supports full page or cropped area)
  const handleVisualize = async (
    overrideObjs?: CanvasObject[],
    cropBounds?: { minX: number; minY: number; maxX: number; maxY: number }
  ) => {
    const currentObjs = objectsRef.current || objects;
    const strokeObjects = overrideObjs
      ? overrideObjs
      : currentObjs.filter(obj => obj.type === 'stroke' || obj.type === 'shape' || obj.type === 'text');

    const fallbackTopic = selectedTopic?.name || "Whiteboard Concept";
    const base64Img = (cropBounds || strokeObjects.length > 0 || currentObjs.length > 0)
      ? await getCanvasImageBase64(overrideObjs, cropBounds)
      : undefined;
    const strokesJson = strokeObjects.length > 0 ? JSON.stringify(strokeObjects) : undefined;
    await runVisualizeWithText(fallbackTopic, base64Img, strokesJson);
  };

  const handleOpenDoPrompt = (
    overrideObjs?: CanvasObject[],
    cropBounds?: { minX: number; minY: number; maxX: number; maxY: number }
  ) => {
    setDoInstructionInput('');
    setDoPromptState({ overrideObjs, cropBounds });
  };

  const resolveAiDrawBox = (
    currentObjs: CanvasObject[],
    cropBounds?: { minX: number; minY: number; maxX: number; maxY: number },
    drawBounds?: { minX: number; minY: number; maxX: number; maxY: number },
    croppedObjs?: CanvasObject[]
  ): { x: number; y: number; w: number; h: number } => {
    const vpWidth = canvasRef.current?.getBoundingClientRect().width || (typeof window !== 'undefined' ? window.innerWidth : 1200);
    if (drawBounds) {
      return {
        x: Math.max(24, Math.round(drawBounds.minX)),
        y: Math.max(24, Math.round(drawBounds.minY)),
        w: Math.max(260, Math.round(drawBounds.maxX - drawBounds.minX)),
        h: Math.max(180, Math.round(drawBounds.maxY - drawBounds.minY)),
      };
    }
    if (cropBounds) {
      const cw = cropBounds.maxX - cropBounds.minX;
      const ch = cropBounds.maxY - cropBounds.minY;
      if ((!croppedObjs || croppedObjs.length === 0) && cw >= 180 && ch >= 120) {
        return {
          x: Math.max(24, Math.round(cropBounds.minX)),
          y: Math.max(24, Math.round(cropBounds.minY)),
          w: Math.round(cw),
          h: Math.round(ch),
        };
      }
      const rightX = Math.round(cropBounds.maxX + 48);
      if (rightX + 520 < vpWidth) {
        return { x: rightX, y: Math.max(96, Math.round(cropBounds.minY)), w: 560, h: 360 };
      }
      return {
        x: Math.max(40, Math.round(cropBounds.minX)),
        y: Math.max(96, Math.round(cropBounds.maxY + 36)),
        w: 580,
        h: 360,
      };
    }

    const scale = canvasScaleRef.current || 1;
    const logicalVpWidth = Math.max(480, Math.round((canvasRef.current?.getBoundingClientRect().width || viewportWidth) / scale));
    const minRowY = Math.max(96, Math.round(scrollYRef.current / scale + 96));

    const isAiGeneratedObject = (o: CanvasObject): boolean => {
      try {
        const st = o.style_json ? JSON.parse(o.style_json) : null;
        if (st?.source === 'ai') return true;
        if (o.type === 'formula') {
          const g = JSON.parse(o.geometry_json);
          return g?.card_type === 'ocr_note' || g?.card_type === 'web_search' || g?.card_type === 'visualizer';
        }
      } catch { }
      return false;
    };

    const getObjectBox = (o: CanvasObject): { x1: number; y1: number; x2: number; y2: number } | null => {
      try {
        const g = JSON.parse(o.geometry_json);
        if (o.type === 'stroke' && Array.isArray(g) && g.length > 0) {
          let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
          for (const p of g) {
            if (p && typeof p.x === 'number' && typeof p.y === 'number') {
              x1 = Math.min(x1, p.x);
              y1 = Math.min(y1, p.y);
              x2 = Math.max(x2, p.x);
              y2 = Math.max(y2, p.y);
            }
          }
          return Number.isFinite(x1) ? { x1, y1, x2, y2 } : null;
        }
        if (o.type === 'shape') {
          if (o.recognized_as === 'circle' && g.cx !== undefined) {
            const r = g.r || 12;
            return { x1: g.cx - r - 18, y1: g.cy - r - 18, x2: g.cx + r + 18, y2: g.cy + r + 18 };
          }
          if (o.recognized_as === 'logic_gate' && g.x !== undefined) {
            const gw = g.w || 150;
            const gh = g.h || 95;
            const lead = Math.max(40, Math.round(gw * 0.3)) + 36;
            return { x1: g.x - lead, y1: g.y - 12, x2: g.x + gw + lead, y2: g.y + gh + 16 };
          }
          if (o.recognized_as === 'rectangle' && g.x !== undefined) {
            return { x1: g.x, y1: g.y, x2: g.x + (g.w || 80), y2: g.y + (g.h || 60) };
          }
          if ((o.recognized_as === 'line' || o.recognized_as === 'arrow') && g.x1 !== undefined) {
            return {
              x1: Math.min(g.x1, g.x2) - 8,
              y1: Math.min(g.y1, g.y2) - 16,
              x2: Math.max(g.x1, g.x2) + 8,
              y2: Math.max(g.y1, g.y2) + 16,
            };
          }
          if (o.recognized_as === 'path' && g.x !== undefined) {
            return { x1: g.x, y1: g.y, x2: g.x + (g.w || 200), y2: g.y + (g.h || 150) };
          }
        }
        if (o.type === 'text' && g.x !== undefined && g.y !== undefined) {
          const fs = g.fontSize || 15;
          const tw = g.w || Math.max(80, String(g.text || '').length * fs * 0.6);
          const x1 = g.align === 'center' ? g.x - tw / 2 : g.align === 'right' ? g.x - tw : g.x;
          return { x1, y1: g.y - fs - 4, x2: x1 + tw, y2: g.y + 10 };
        }
        if (o.type === 'formula' && g.x !== undefined && g.y !== undefined) {
          return { x1: g.x, y1: g.y, x2: g.x + (g.w || 520), y2: g.y + (g.h || 340) };
        }
      } catch { }
      return null;
    };

    const obstacles: Array<{ x1: number; y1: number; x2: number; y2: number }> = [];
    for (const o of currentObjs) {
      const box = getObjectBox(o);
      if (box) obstacles.push(box);
    }
    // Always reserve top-left AI DO RESULT card footprint unless user drew inside explicit custom box
    const topLeftCardBox = {
      x1: 24,
      y1: Math.max(16, Math.round((scrollYRef.current + 16) / scale)),
      x2: 24 + 430,
      y2: Math.max(16, Math.round((scrollYRef.current + 16) / scale)) + 330,
    };
    obstacles.push(topLeftCardBox);

    const findColliders = (cand: { x: number; y: number; w: number; h: number }, pad = 24) =>
      obstacles.filter(
        (b) =>
          cand.x < b.x2 + pad &&
          cand.x + cand.w + pad > b.x1 &&
          cand.y < b.y2 + pad &&
          cand.y + cand.h + pad > b.y1
      );

    const desiredW = Math.max(430, Math.min(580, Math.round(logicalVpWidth - 510)));
    const desiredH = 330;
    const minRightLane = logicalVpWidth >= 920 ? 480 : 40;

    // Scan clean horizontal/vertical slots until zero collision with any stroke, generated text, or card
    let candX = minRightLane;
    let candY = logicalVpWidth >= 920 ? minRowY : topLeftCardBox.y2 + 32;
    for (let attempt = 0; attempt < 24; attempt++) {
      const hits = findColliders({ x: candX, y: candY, w: desiredW, h: desiredH });
      if (hits.length === 0) {
        return { x: candX, y: candY, w: desiredW, h: desiredH };
      }
      const nextRightX = Math.max(...hits.map((h) => h.x2)) + 32;
      if (nextRightX + desiredW <= logicalVpWidth - 20) {
        candX = Math.round(nextRightX);
      } else {
        candX = minRightLane;
        candY = Math.round(Math.max(...hits.map((h) => h.y2)) + 32);
      }
    }
    // Keep non-overlapping guarantee even if many items exist
    const maxObsBottom = obstacles.reduce((m, b) => Math.max(m, b.y2), minRowY);
    void isAiGeneratedObject;
    return { x: minRightLane, y: Math.round(maxObsBottom + 32), w: desiredW, h: desiredH };
  };

  const handleRunDoInstruction = async (
    rawInstruction: string,
    explicitContext?: {
      overrideObjs?: CanvasObject[];
      cropBounds?: { minX: number; minY: number; maxX: number; maxY: number };
      drawBounds?: { minX: number; minY: number; maxX: number; maxY: number };
    }
  ) => {
    const instruction = rawInstruction.trim();
    const activeCtx = explicitContext || doPromptState;
    if (!instruction || !activeCtx) return;
    const { overrideObjs, cropBounds, drawBounds } = activeCtx;
    setDoPromptState(null);
    setDoInstructionInput('');
    setAnalysisError(null);
    setIsRecognizing(true);

    try {
      const currentObjs = objectsRef.current || objects;
      // When analyzing the full board (not an explicit crop), inspect user strokes/content first (skip AI result cards)
      const isUserBoardContent = (o: CanvasObject): boolean => {
        try {
          const st = o.style_json ? JSON.parse(o.style_json) : null;
          if (st?.source === 'ai') return false;
          if (o.type === 'formula') {
            const g = JSON.parse(o.geometry_json);
            if (g?.card_type === 'ocr_note' || g?.card_type === 'web_search' || g?.card_type === 'visualizer') {
              return false;
            }
          }
        } catch { }
        return o.type === 'stroke' || o.type === 'shape' || o.type === 'text' || o.type === 'formula';
      };

      const nonCardAiObjs = currentObjs.filter((o) => o.type === 'stroke' || o.type === 'shape' || o.type === 'text');
      const userBoardObjs = overrideObjs
        ? overrideObjs
        : (() => {
            const pureUser = currentObjs.filter(isUserBoardContent);
            return pureUser.length > 0 ? pureUser : nonCardAiObjs;
          })();
      const strokeObjects = userBoardObjs;

      const hasContent = Boolean(cropBounds || strokeObjects.length > 0);
      const base64Img = hasContent ? await getCanvasImageBase64(overrideObjs || userBoardObjs, cropBounds) : undefined;
      const strokesJson = strokeObjects.length > 0 ? JSON.stringify(strokeObjects) : undefined;

      const data = await askAboutCanvas(user?.token || '', {
        question: instruction,
        role: viewMode === 'student' ? 'student' : 'teacher',
        topic_name: selectedTopic?.name || 'Whiteboard',
        image_base64: base64Img,
        strokes_json: strokesJson,
        room_number: user?.roomNumber || (user?.role === 'room' ? user.fullName : roomCode || undefined),
        teacher_email: user?.activeTeacherEmail || (user?.role === 'teacher' ? user.email : undefined),
      });

      const cleanAnswer = sanitizeAiText(data.answer);
      const cleanBoardSummary = sanitizeAiText(data.board_summary);
      const cleanKeyPoints = (data.key_points || []).map((p) => sanitizeAiText(p)).filter(Boolean);
      const cleanFollowUps = (data.follow_up_suggestions || []).map((f) => sanitizeAiText(f)).filter(Boolean);
      const plotExpr = data.plottable_expression?.trim() || null;
      const plotTitle = sanitizeAiText(data.plot_title) || (plotExpr ? `y = ${plotExpr}` : null);
      const rawDrawings = Array.isArray(data.drawing_elements) ? data.drawing_elements : [];

      let workingObjs = [...currentObjs];
      let drawnCanvasObjects: CanvasObject[] = [];
      let drawBox: { x: number; y: number; w: number; h: number } | null = null;

      if (rawDrawings.length > 0) {
        drawBox = resolveAiDrawBox(currentObjs, cropBounds, drawBounds, overrideObjs);
        const aiStrokeColor = strokeColor === '#0F172A' ? '#0284C7' : '#38BDF8';
        drawnCanvasObjects = convertDrawingElementsToCanvasObjects(
          rawDrawings,
          drawBox,
          workingObjs.length,
          aiStrokeColor
        );

        for (let i = 0; i < drawnCanvasObjects.length; i++) {
          workingObjs = [...workingObjs, drawnCanvasObjects[i]];
          objectsRef.current = workingObjs;
          setObjects(workingObjs);
          await new Promise((res) => setTimeout(res, 65));
        }
      }

      // Always open the AI Do Result card neatly in the top-left of the current viewport
      const scale = canvasScaleRef.current || 1;
      const targetX = 24;
      const targetY = Math.max(96, Math.round((scrollYRef.current + 96) / scale));
      const cardW = drawnCanvasObjects.length > 0 ? 430 : 520;
      const cardH = drawnCanvasObjects.length > 0 ? 330 : 390;

      const newDoCard: CanvasObject = {
        id: `obj-${crypto.randomUUID()}`,
        type: 'formula',
        geometry_json: JSON.stringify({
          card_type: 'ocr_note',
          content_type: 'ai_do',
          title: drawnCanvasObjects.length > 0 && data.drawing_title
            ? `${instruction} — ${sanitizeAiText(data.drawing_title)}`
            : instruction,
          transcription: cleanAnswer,
          board_summary: cleanBoardSummary || null,
          key_points: cleanKeyPoints,
          follow_up_suggestions: cleanFollowUps,
          plottable_expression: plotExpr,
          plot_title: plotTitle,
          summary: cleanKeyPoints.length === 0 ? cleanBoardSummary || undefined : undefined,
          x: targetX,
          y: targetY,
          w: cardW,
          h: cardH,
        }),
        order_index: workingObjs.length,
      };

      const nextObjects: CanvasObject[] = [...workingObjs, newDoCard];
      if (plotExpr) {
        const plotCard = buildPlotCardFromExpression(
          plotExpr,
          plotTitle || `y = ${plotExpr}`,
          targetX + cardW + 24,
          targetY,
          nextObjects.length
        );
        if (plotCard) {
          nextObjects.push(plotCard);
        }
      }

      pushToHistory(nextObjects);
      setSelectedObjectIds(new Set());
    } catch (err: any) {
      console.error('AI Do instruction failed:', err);
      setAnalysisError(err?.message || 'AI Do action failed. Please check your connection.');
      setTimeout(() => setAnalysisError(null), 5000);
    } finally {
      setIsRecognizing(false);
    }
  };

  const executeCroppedAnalysis = async (
    tool: AnalysisToolKind,
    cropBounds: { minX: number; minY: number; maxX: number; maxY: number }
  ) => {
    const croppedObjs = getObjectsInBounds(cropBounds);
    if (tool === 'plot') {
      await handleRecognizeFormula(croppedObjs, cropBounds);
    } else if (tool === 'visualize') {
      await handleVisualize(croppedObjs, cropBounds);
    } else if (tool === 'do') {
      handleOpenDoPrompt(croppedObjs, cropBounds);
    } else {
      await handleWebSearch(croppedObjs, cropBounds);
    }
  };

  // 7. Confirm Math Assist Flow (Plots 2D/3D curves, runs Solve & Print on Board, or creates Note Card)
  const handleMathAssistPrompt = async (finalFormula: string, promptText: string) => {
    setIsConfirmOpen(false);
    const trimmedFormula = finalFormula.trim();
    const trimmedPrompt = promptText.trim();
    if (!trimmedPrompt) return;

    const { overrideObjs, cropBounds } = mathAssistCtxRef.current || {};
    setAnalysisError(null);
    setIsRecognizing(true);

    try {
      const currentObjs = objectsRef.current || objects;
      const targetObjs = overrideObjs || currentObjs.filter((o) => o.type === 'stroke' || o.type === 'shape' || o.type === 'text');
      const hasBoard = Boolean(cropBounds || targetObjs.length > 0);
      const base64Img = hasBoard ? await getCanvasImageBase64(overrideObjs, cropBounds) : undefined;
      const strokesJson = targetObjs.length > 0 ? JSON.stringify(targetObjs) : undefined;

      const structuredPrompt = [
        `Math Assist request: ${trimmedPrompt}.`,
        'CRITICAL: Inspect the attached whiteboard image FIRST as ground truth for every tiny handwritten mark—especially integral limits (e.g. lower bound 0 and upper bound 1 on ∫₀¹), summation bounds, limits, exponents, subscripts, minus signs, and differentials (dx).',
        trimmedFormula ? `OCR text hint (verify carefully against the image; fix any missed bounds/subscripts): "${trimmedFormula}"` : '',
        'Return a clear, properly defined step-by-step mathematical solution formatted across clean lines:',
        'Given: <exact problem/expression including any limits or bounds>',
        'Step 1: <first rule / substitution>',
        'Step 2: <evaluation / simplification / applying limits if definite>',
        'Answer: <exact final simplified numeric or symbolic answer>',
        'Use clean plain text and Unicode math symbols only (no markdown **, *, #, or backticks).',
      ].filter(Boolean).join('\n');

      const data = await askAboutCanvas(user?.token || '', {
        question: structuredPrompt,
        role: viewMode === 'student' ? 'student' : 'teacher',
        topic_name: selectedTopic?.name || 'Mathematics',
        image_base64: base64Img,
        strokes_json: strokesJson,
        room_number: user?.roomNumber || (user?.role === 'room' ? user.fullName : roomCode || undefined),
        teacher_email: user?.activeTeacherEmail || (user?.role === 'teacher' ? user.email : undefined),
      });

      const cleanAnswer = sanitizeAiText(data.answer) || 'Unable to compute solution from selection.';
      const cleanSummary = sanitizeAiText(data.board_summary) || null;
      const cleanKeys = (data.key_points || []).map((p) => sanitizeAiText(p)).filter(Boolean);
      const drawBox = resolveAiDrawBox(currentObjs, cropBounds, undefined, overrideObjs);
      const displayProblem = cleanSummary || trimmedFormula || 'Solved Problem';
      const solutionCard = buildMathSolutionCard(
        displayProblem,
        cleanAnswer,
        cleanSummary,
        cleanKeys,
        data.plottable_expression?.trim() || null,
        sanitizeAiText(data.plot_title) || trimmedFormula || null,
        drawBox.x,
        drawBox.y,
        currentObjs.length
      );

      let nextObjects = [...currentObjs, solutionCard];
      const wants3D = /\b3d\b|\bz\s*=|\bx,\s*y\b/i.test(`${trimmedPrompt} ${trimmedFormula}`);
      const plotExpr = data.plottable_expression?.trim() || (buildPlotCardFromExpression(trimmedFormula, trimmedFormula, 0, 0, 0) ? trimmedFormula : null);
      if (plotExpr && (wants3D || /\b(plot|graph|curve|3d|surface)\b/i.test(trimmedPrompt))) {
        const plotCard = buildPlotCardFromExpression(
          plotExpr,
          sanitizeAiText(data.plot_title) || trimmedFormula || `y = ${plotExpr}`,
          drawBox.x + 564,
          Math.max(96, drawBox.y),
          nextObjects.length,
          wants3D ? '3d' : undefined
        );
        if (plotCard) {
          nextObjects = [...nextObjects, plotCard];
        }
      }

      pushToHistory(nextObjects);
      setSelectedObjectIds(new Set());
    } catch (err: any) {
      console.error('Math Assist solve failed:', err);
      setAnalysisError(err?.message || 'Math Assist failed. Please check the backend connection.');
      setTimeout(() => setAnalysisError(null), 5000);
    } finally {
      setIsRecognizing(false);
    }
  };

  const handleConfirmFormula = (finalFormula: string, preferredMode?: '2d' | '3d') => {
    setIsConfirmOpen(false);
    const trimmed = finalFormula.trim();
    if (!trimmed) return;

    try {
      const candidateExpr = ocrMetadata?.plottable_expression || trimmed;
      const { cropBounds, overrideObjs } = mathAssistCtxRef.current || {};
      const placementBox = resolveAiDrawBox(objects, cropBounds, undefined, overrideObjs);
      const newGraphObj = buildPlotCardFromExpression(
        candidateExpr,
        trimmed,
        placementBox.x || 150,
        placementBox.y || 80,
        objects.length,
        preferredMode
      );
      if (newGraphObj) {
        pushToHistory([...objects, newGraphObj]);
        setSelectedObjectIds(new Set());
        return;
      }

      // Non-plottable equation (like A = B) or handwritten text/diagram: place clean Smart Board Note Card
      const ocrNoteObj: CanvasObject = {
        id: `obj-${crypto.randomUUID()}`,
        type: 'formula',
        geometry_json: JSON.stringify({
          card_type: 'ocr_note',
          title: sanitizeAiText(trimmed),
          content_type: ocrMetadata?.content_type || 'handwritten_text',
          transcription: sanitizeAiText(ocrMetadata?.transcription || trimmed),
          latex: ocrMetadata?.latex || null,
          summary: sanitizeAiText(ocrMetadata?.summary) || `Recognized whiteboard content: "${sanitizeAiText(trimmed)}".`,
          concepts: (ocrMetadata?.concepts || []).map((c: string) => sanitizeAiText(c)).filter(Boolean),
          x: 150,
          y: 80,
          w: 500,
          h: 320
        }),
        order_index: objects.length
      };
      pushToHistory([...objects, ocrNoteObj]);
      setSelectedObjectIds(new Set());
    } catch (err) {
      console.error("Error confirming formula output:", err);
    }
  };

  const removeObject = (id: string) => {
    const remaining = objects.filter(o => o.id !== id);
    pushToHistory(remaining);
  };

  const toggleCardMinimize = (id: string) => {
    const updated = objects.map(o => {
      if (o.id !== id) return o;
      try {
        const geom = JSON.parse(o.geometry_json);
        const isMinimized = !geom.is_minimized;
        return {
          ...o,
          geometry_json: JSON.stringify({
            ...geom,
            is_minimized: isMinimized
          })
        };
      } catch {
        return o;
      }
    });
    pushToHistory(updated);
  };

  const toggleCardMaximize = (id: string) => {
    const updated = objects.map(o => {
      if (o.id !== id) return o;
      try {
        const geom = JSON.parse(o.geometry_json);
        const isMaximized = !geom.is_maximized;
        const origW = geom.orig_w || geom.w || 560;
        const origH = geom.orig_h || geom.h || 420;
        const maxViewportW = typeof window !== 'undefined' ? Math.max(320, window.innerWidth - 80) : 860;
        const targetW = isMaximized ? Math.min(880, maxViewportW) : origW;
        const targetH = isMaximized ? 620 : origH;

        return {
          ...o,
          geometry_json: JSON.stringify({
            ...geom,
            is_minimized: false,
            is_maximized: isMaximized,
            orig_w: origW,
            orig_h: origH,
            w: targetW,
            h: targetH
          })
        };
      } catch {
        return o;
      }
    });
    pushToHistory(updated);
  };

  // Upload file (Image, PDF, PPT, Word, Text) directly onto Canvas board
  const handleUploadFileToCanvas = async (file: File) => {
    const isImage = file.type.startsWith('image/') || /\.(png|jpe?g|webp|svg|gif|bmp|ico)$/i.test(file.name);
    const isPdf = file.type === 'application/pdf' || /\.pdf$/i.test(file.name);
    const isDocx = /\.docx$/i.test(file.name) || file.type.includes('wordprocessingml');
    const isWord = /\.doc$/i.test(file.name) || file.type.includes('msword') || isDocx;
    const isPpt = /\.(ppt|pptx)$/i.test(file.name) || file.type.includes('presentation') || file.type.includes('powerpoint');
    const isText = file.type.startsWith('text/') || /\.(txt|md|csv|json|py|js|ts|html)$/i.test(file.name);

    if (isImage) {
      const reader = new FileReader();
      reader.onload = (e) => {
        const dataUrl = e.target?.result as string;
        const img = new Image();
        img.onload = () => {
          let w = img.width || 500;
          let h = img.height || 350;
          const maxW = 540;
          if (w > maxW) {
            h = Math.round((h * maxW) / w);
            w = maxW;
          }
          const newImageObj: CanvasObject = {
            id: `img-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
            type: 'image',
            geometry_json: JSON.stringify({
              x: 80,
              y: 60,
              w,
              h,
              src: dataUrl,
              name: file.name,
              size: file.size,
              file_type: file.type || 'image/png',
              is_minimized: false,
              is_maximized: false
            }),
            order_index: objects.length
          };
          pushToHistory([...objects, newImageObj]);
          setActiveDocumentModal({
            id: newImageObj.id,
            name: file.name,
            fileType: file.type || 'image/png',
            src: dataUrl
          });
        };
        img.src = dataUrl;
      };
      reader.readAsDataURL(file);
    } else if (isDocx) {
      try {
        const arrayBuffer = await file.arrayBuffer();
        const htmlRes = await mammoth.convertToHtml({ arrayBuffer });
        const rawTextRes = await mammoth.extractRawText({ arrayBuffer });
        const htmlContent = htmlRes.value;
        const textContent = rawTextRes.value;

        const newDocObj: CanvasObject = {
          id: `doc-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
          type: 'document',
          geometry_json: JSON.stringify({
            x: 80,
            y: 60,
            w: 600,
            h: 460,
            html_content: htmlContent,
            text_content: textContent,
            name: file.name,
            size: file.size,
            file_type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
            is_minimized: false,
            is_maximized: false
          }),
          order_index: objects.length
        };
        pushToHistory([...objects, newDocObj]);
        setActiveDocumentModal({
          id: newDocObj.id,
          name: file.name,
          fileType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          htmlContent,
          textContent
        });
      } catch (err) {
        console.error("Failed to parse docx with mammoth:", err);
        // Fallback to reading as text
        const reader = new FileReader();
        reader.onload = (e) => {
          const textContent = e.target?.result as string;
          const newDocObj: CanvasObject = {
            id: `doc-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
            type: 'document',
            geometry_json: JSON.stringify({
              x: 80,
              y: 60,
              w: 560,
              h: 420,
              text_content: textContent || `Word Document: ${file.name}`,
              name: file.name,
              size: file.size,
              file_type: file.type || 'application/msword',
              is_minimized: false,
              is_maximized: false
            }),
            order_index: objects.length
          };
          pushToHistory([...objects, newDocObj]);
          setActiveDocumentModal({
            id: newDocObj.id,
            name: file.name,
            fileType: file.type || 'application/msword',
            textContent: textContent || `Word Document: ${file.name}`
          });
        };
        reader.readAsText(file);
      }
    } else if (isPdf) {
      const reader = new FileReader();
      reader.onload = (e) => {
        const dataUrl = e.target?.result as string;
        const newDocObj: CanvasObject = {
          id: `doc-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
          type: 'document',
          geometry_json: JSON.stringify({
            x: 80,
            y: 60,
            w: 580,
            h: 440,
            src: dataUrl,
            name: file.name,
            size: file.size,
            file_type: 'application/pdf',
            is_minimized: false,
            is_maximized: false
          }),
          order_index: objects.length
        };
        pushToHistory([...objects, newDocObj]);
        setActiveDocumentModal({
          id: newDocObj.id,
          name: file.name,
          fileType: 'application/pdf',
          src: dataUrl
        });
      };
      reader.readAsDataURL(file);
    } else if (isText) {
      const reader = new FileReader();
      reader.onload = (e) => {
        const textContent = e.target?.result as string;
        const newDocObj: CanvasObject = {
          id: `doc-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
          type: 'document',
          geometry_json: JSON.stringify({
            x: 80,
            y: 60,
            w: 540,
            h: 380,
            text_content: textContent,
            name: file.name,
            size: file.size,
            file_type: file.type || 'text/plain',
            is_minimized: false,
            is_maximized: false
          }),
          order_index: objects.length
        };
        pushToHistory([...objects, newDocObj]);
        setActiveDocumentModal({
          id: newDocObj.id,
          name: file.name,
          fileType: file.type || 'text/plain',
          textContent
        });
      };
      reader.readAsText(file);
    } else if (isWord || isPpt) {
      // Word (.doc) or PowerPoint (.ppt / .pptx)
      const reader = new FileReader();
      reader.onload = (e) => {
        const dataUrl = e.target?.result as string;
        const newDocObj: CanvasObject = {
          id: `doc-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
          type: 'document',
          geometry_json: JSON.stringify({
            x: 80,
            y: 60,
            w: 560,
            h: 400,
            src: dataUrl,
            name: file.name,
            size: file.size,
            file_type: file.type || (isPpt ? 'application/vnd.ms-powerpoint' : 'application/msword'),
            is_minimized: false,
            is_maximized: false
          }),
          order_index: objects.length
        };
        pushToHistory([...objects, newDocObj]);
        setActiveDocumentModal({
          id: newDocObj.id,
          name: file.name,
          fileType: file.type || (isPpt ? 'application/vnd.ms-powerpoint' : 'application/msword'),
          src: dataUrl
        });
      };
      reader.readAsDataURL(file);
    } else {
      // Generic document
      const reader = new FileReader();
      reader.onload = (e) => {
        const dataUrl = e.target?.result as string;
        const newDocObj: CanvasObject = {
          id: `doc-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
          type: 'document',
          geometry_json: JSON.stringify({
            x: 80,
            y: 60,
            w: 540,
            h: 380,
            src: dataUrl,
            name: file.name,
            size: file.size,
            file_type: file.type || 'application/octet-stream',
            is_minimized: false,
            is_maximized: false
          }),
          order_index: objects.length
        };
        pushToHistory([...objects, newDocObj]);
        setActiveDocumentModal({
          id: newDocObj.id,
          name: file.name,
          fileType: file.type || 'application/octet-stream',
          src: dataUrl
        });
      };
      reader.readAsDataURL(file);
    }
  };

  // Export Canvas along with all underlying uploaded files and handwritten markings to PNG
  const handleExportCanvasWithMarkings = (title: string = 'Annotated_Whiteboard_Note') => {
    if (!canvasRef.current) return;
    try {
      const svgElement = canvasRef.current;
      const rect = svgElement.getBoundingClientRect();
      const width = rect.width || 1200;
      const height = rect.height || 800;

      const svgString = new XMLSerializer().serializeToString(svgElement);
      const svgBlob = new Blob([svgString], { type: 'image/svg+xml;charset=utf-8' });
      const url = URL.createObjectURL(svgBlob);

      const img = new Image();
      img.onload = () => {
        const canvas = document.createElement('canvas');
        canvas.width = width * 2;
        canvas.height = height * 2;
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.scale(2, 2);
          const isLight = document.documentElement.getAttribute('data-theme') === 'light';
          ctx.fillStyle = isLight ? '#F8FAFC' : '#061A1E';
          ctx.fillRect(0, 0, width, height);
          ctx.drawImage(img, 0, 0, width, height);

          const pngUrl = canvas.toDataURL('image/png');
          const downloadLink = document.createElement('a');
          downloadLink.href = pngUrl;
          downloadLink.download = `${title.trim().replace(/\s+/g, '_')}_annotated.png`;
          document.body.appendChild(downloadLink);
          downloadLink.click();
          document.body.removeChild(downloadLink);
          URL.revokeObjectURL(url);
          setIsSaveModalOpen(false);
          setSaveNotification(true);
          setTimeout(() => setSaveNotification(false), 2500);
        }
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        alert("Failed to rasterize canvas for export.");
      };
      img.src = url;
    } catch (e) {
      console.error("Canvas export failed:", e);
    }
  };

  // Save Modal State
  const [isSaveModalOpen, setIsSaveModalOpen] = useState(false);

  // Handle manual Save Canvas to History via custom Save modal
  const handleSaveCanvas = () => {
    setIsSaveModalOpen(true);
  };

  const handleConfirmSaveModal = (title: string) => {
    setIsSaveModalOpen(false);
    const createdSession = saveCanvasToHistory(objects, title);
    if (createdSession && user?.token && !mockMode) {
      void createSavedCanvasHistory(user.token, {
        id: createdSession.id,
        title: createdSession.title,
        topic_id: selectedTopic?.id || 'dynamic-ai-scope',
        objects,
      }).catch((err) => {
        console.warn("Failed to persist saved canvas history to Supabase:", err);
      });
    }
    setSaveNotification(true);
    setTimeout(() => setSaveNotification(false), 2500);

    // If Teacher in a live room session, broadcast completion event so all students save it to their history too!
    if (roomRoleRef.current === 'teacher' && wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({
        type: 'complete_session',
        title: title,
        canvas_objects: objects
      }));
    }

    // Immediately reset active whiteboard and sync cleared active board
    setObjects([]);
    setHistory([[]]);
    setHistoryIndex(0);
    setSelectedObjectIds(new Set());
    objectsRef.current = [];
    triggerAutoSave([]);
  };

  // Listen for canvas load requests from Left History Sidebar
  useEffect(() => {
    if (activeCanvasSessionToLoad) {
      const loadedObjs = Array.isArray(activeCanvasSessionToLoad.objects)
        ? activeCanvasSessionToLoad.objects
        : [];
      objectsRef.current = loadedObjs;
      setObjects(loadedObjs);
      setHistory([loadedObjs]);
      setHistoryIndex(0);
      setSelectedObjectIds(new Set());
      triggerAutoSave(loadedObjs);
      loadCanvasSession(null); // Reset session loader trigger
    }
  }, [activeCanvasSessionToLoad, loadCanvasSession]);

  return (
    <div
      data-canvas-board="true"
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault();
        const file = e.dataTransfer.files?.[0];
        if (file) handleUploadFileToCanvas(file);
      }}
      className="relative flex flex-col h-full bg-[var(--glass-bg)] backdrop-blur-md rounded-2xl border border-[var(--border-subtle)] overflow-hidden shadow-2xl"
    >
      {/* Student Read-Only Live Badge */}
      {roomRole === 'student' && isLiveConnected && (
        <div className="absolute top-4 left-4 z-40 px-3 py-1.5 bg-sky-500/20 backdrop-blur-md text-sky-300 font-bold text-xs rounded-xl border border-sky-500/30 flex items-center gap-2 shadow-lg select-none">
          <span className="w-2 h-2 rounded-full bg-sky-400 animate-ping" />
          <span>🔒 Read-Only Student View (Live)</span>
        </div>
      )}

      {/* Teacher Disconnected Alert Banner (For Students Only) */}
      {roomRole === 'student' && roomId && !isTeacherConnected && (
        <div className="absolute top-16 left-1/2 transform -translate-x-1/2 z-50 px-4 py-2 bg-amber-500/90 text-slate-950 font-bold text-xs rounded-xl shadow-2xl border border-amber-400 flex items-center gap-2 animate-pulse select-none">
          <span>⚠️ Teacher disconnected or reconnecting... Canvas updates paused.</span>
        </div>
      )}

      {/* Save Notification Toast */}
      {saveNotification && (
        <div className="absolute top-16 left-1/2 transform -translate-x-1/2 z-50 px-4 py-2 bg-emerald-500 text-white font-bold text-xs rounded-xl shadow-xl border border-emerald-400/50 flex items-center gap-2 animate-bounce">
          <span>✓ Canvas Session Saved to History!</span>
        </div>
      )}

      {/* Analysis Error / Hint Notice */}
      {analysisError && (
        <div className="absolute top-20 left-1/2 transform -translate-x-1/2 z-50 px-4 py-2 bg-rose-500/90 text-white font-bold text-xs rounded-xl shadow-xl border border-rose-300/40 flex items-center gap-2">
          <span>{analysisError}</span>
          <button
            type="button"
            onClick={() => setAnalysisError(null)}
            className="ml-1 px-1.5 py-0.5 rounded bg-black/25 hover:bg-black/40 cursor-pointer"
          >
            ✕
          </button>
        </div>
      )}

      {/* Session Completed Notice Banner */}
      {sessionCompletedNotice && (
        <div className="absolute top-16 left-1/2 transform -translate-x-1/2 z-50 px-5 py-3 bg-emerald-600/95 text-white font-bold text-xs rounded-2xl shadow-2xl border border-emerald-300 flex items-center justify-between gap-3 animate-fade-in select-none">
          <div className="flex items-center gap-2">
            <span className="text-base">🎉</span>
            <span>Classroom Session Completed & Saved to your History: <strong>"{sessionCompletedNotice}"</strong></span>
          </div>
          <button
            onClick={() => setSessionCompletedNotice(null)}
            className="p-1 hover:bg-white/20 rounded-lg transition-colors cursor-pointer"
          >
            ✕
          </button>
        </div>
      )}

      {/* Top Floating Toolbar (Hidden for Students in Read-Only Live View) */}
      {(viewMode === 'teacher' || roomRole !== 'student') && (
        <div className="absolute inset-0 z-50 pointer-events-none overflow-visible">
          <ShapeToolbar
              activeTool={activeTool}
              setActiveTool={setActiveTool}
              eraserMode={eraserMode}
              setEraserMode={setEraserMode}
              canvasMode={canvasMode}
              setCanvasMode={setCanvasMode}
              strokeColor={strokeColor}
              setStrokeColor={setStrokeColor}
              strokeWidth={strokeWidth}
              setStrokeWidth={setStrokeWidth}
              snapToGrid={snapToGrid}
              setSnapToGrid={setSnapToGrid}
              canUndo={historyIndex > 0}
              canRedo={historyIndex < history.length - 1}
              onUndo={handleUndo}
              onRedo={handleRedo}
              onClear={handleClear}
              onRecognize={() => handleRecognizeFormula()}
              onWebSearch={() => handleWebSearch()}
              onVisualize={() => handleVisualize()}
              onDoInstruction={() => handleOpenDoPrompt()}
              onCropAnalyze={(tool) => {
                setPendingCropTool(tool);
                setCropStart(null);
                setCropEnd(null);
              }}
              pendingCropTool={pendingCropTool}
              onSaveCanvas={handleSaveCanvas}
              onUploadFile={handleUploadFileToCanvas}
              hasSelection={selectedObjectIds.size > 0}
            />
        </div>
      )}

      {/* Region Crop Selection Hint Banner */}
      {(pendingCropTool || pendingDrawAreaForDo) && (
        <div className={`absolute top-20 left-1/2 -translate-x-1/2 z-50 px-4 py-2 rounded-xl backdrop-blur-md text-xs font-bold flex items-center gap-3 shadow-xl animate-fade-in border ${pendingDrawAreaForDo ? 'bg-sky-500/20 border-sky-400/50 text-sky-100' : 'bg-amber-500/20 border-amber-400/50 text-amber-200'}`}>
          <Crop size={14} className={`${pendingDrawAreaForDo ? 'text-sky-300' : 'text-amber-300'} shrink-0`} />
          <span>
            {pendingDrawAreaForDo ? (
              <>Drag a box on the canvas where AI should draw your diagram</>
            ) : (
              <>
                Drag to crop an area for{' '}
                <strong className="text-white">
                  {pendingCropTool === 'plot'
                    ? 'Math Assist'
                    : pendingCropTool === 'visualize'
                      ? 'Visualize AI'
                      : pendingCropTool === 'do'
                        ? 'Do (Custom AI)'
                        : 'Web Search'}
                </strong>
              </>
            )}
          </span>
          <button
            type="button"
            onClick={() => {
              if (pendingDrawAreaForDo) {
                const draft = pendingDrawAreaForDo;
                setPendingDrawAreaForDo(null);
                setDoInstructionInput(draft.promptText);
                setDoPromptState({ overrideObjs: draft.overrideObjs, cropBounds: draft.cropBounds });
              }
              setPendingCropTool(null);
              setCropStart(null);
              setCropEnd(null);
            }}
            className="px-2 py-0.5 rounded-lg bg-black/30 hover:bg-black/50 text-[11px] text-white border border-white/20 cursor-pointer"
          >
            Cancel
          </button>
        </div>
      )}

      {isRecognizing && (
        <div className="absolute inset-0 bg-black/40 backdrop-blur-xs flex items-center justify-center z-50">
          <div className="flex items-center gap-3 px-6 py-3 bg-[var(--card-bg)] border border-[var(--border-subtle)] rounded-2xl shadow-xl">
            <div className="w-5 h-5 rounded-full border-2 border-[var(--accent-primary)] border-t-transparent animate-spin" />
            <span className="text-sm font-semibold text-[var(--text-primary)]">Analyzing Handwriting...</span>
          </div>
        </div>
      )}

      {/* SVG Canvas Board */}
      <svg
        ref={canvasRef}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerCancel}
        onPointerLeave={() => setEraserHoverPt(null)}
        onWheel={(e) => {
          if (e.ctrlKey) return;
          if (Math.abs(e.deltaY) > 0) {
            setClampedScrollY(scrollYRef.current + e.deltaY);
          }
        }}
        className="flex-1 w-full min-h-[400px] cursor-crosshair select-none bg-transparent"
        style={{ touchAction: 'none' }}
      >
        {/* Snapping Grid background (scrolls with canvas) */}
        {snapToGrid && (
          <defs>
            <pattern
              id="grid"
              width="20"
              height="20"
              patternUnits="userSpaceOnUse"
              patternTransform={`translate(0, ${-scrollY}) scale(${canvasScale})`}
            >
              <path d="M 20 0 L 0 0 0 20" fill="none" stroke="var(--border-subtle)" strokeWidth="0.5" />
            </pattern>
          </defs>
        )}
        {snapToGrid && <rect width="100%" height="100%" fill="url(#grid)" />}

        {/* Vertically Scrolled & Horizontally Responsive Whiteboard Content Layer */}
        <g transform={`translate(0, ${-scrollY}) scale(${canvasScale})`}>
        {/* Render Cards/Images/Docs first, then Ink/Shapes/Text ON TOP so users can always write directly over any card */}
        {[
          ...objects.filter((o) => o.type === 'formula' || o.type === 'image' || o.type === 'document'),
          ...objects.filter((o) => o.type !== 'formula' && o.type !== 'image' && o.type !== 'document'),
        ].map((obj) => {
          const style = obj.style_json ? JSON.parse(obj.style_json) : { color: '#38BDF8', width: 3 };
          const isSelected = selectedObjectIds.has(obj.id);
          const isCanvasDrawToolActive =
            activeTool === 'pen' ||
            activeTool === 'eraser' ||
            activeTool === 'lasso' ||
            Boolean(pendingCropTool) ||
            Boolean(pendingDrawAreaForDo);

          if (obj.type === 'stroke') {
            const rawPoints: Point[] = JSON.parse(obj.geometry_json);
            if (!rawPoints.length) return null;
            const pointsArray = rawPoints.map(p => [p.x, p.y]);
            const strokeOutline = getStroke(pointsArray, {
              size: style.width || 4,
              thinning: 0.5,
              smoothing: 0.5,
              streamline: 0.5
            });
            const d = getSvgPathFromStroke(strokeOutline);
            return (
              <path
                key={obj.id}
                d={d}
                fill={style.color}
                opacity={isSelected ? 0.6 : 0.85}
                className="transition-opacity duration-150"
              />
            );
          } else if (obj.type === 'shape') {
            const geom = JSON.parse(obj.geometry_json);
            if (obj.recognized_as === 'circle') {
              return (
                <g key={obj.id}>
                  <circle
                    cx={geom.cx}
                    cy={geom.cy}
                    r={geom.r}
                    fill={geom.r <= 6 ? style.color : 'none'}
                    stroke={style.color}
                    strokeWidth={style.width}
                    strokeDasharray={isSelected ? "5 5" : undefined}
                  />
                  {geom.label && (
                    <text
                      x={geom.cx + (geom.r <= 8 ? -18 : 0)}
                      y={geom.r <= 8 ? geom.cy - 10 : geom.cy + 5}
                      textAnchor="middle"
                      fill={style.color}
                      fontSize={13}
                      fontWeight="700"
                    >
                      {geom.label}
                    </text>
                  )}
                </g>
              );
            } else if (obj.recognized_as === 'rectangle') {
              return (
                <g key={obj.id}>
                  <rect
                    x={geom.x}
                    y={geom.y}
                    width={geom.w}
                    height={geom.h}
                    fill="none"
                    stroke={style.color}
                    strokeWidth={style.width}
                    strokeDasharray={isSelected ? "5 5" : undefined}
                    rx={4}
                  />
                  {geom.label && (
                    <text
                      x={geom.x + geom.w / 2}
                      y={geom.y + geom.h / 2 + 5}
                      textAnchor="middle"
                      fill={style.color}
                      fontSize={13}
                      fontWeight="600"
                    >
                      {geom.label}
                    </text>
                  )}
                </g>
              );
            } else if (obj.recognized_as === 'line') {
              return (
                <g key={obj.id}>
                  <line
                    x1={geom.x1}
                    y1={geom.y1}
                    x2={geom.x2}
                    y2={geom.y2}
                    stroke={style.color}
                    strokeWidth={style.width}
                    strokeDasharray={isSelected ? "5 5" : (geom.dashed ? "6 4" : undefined)}
                    strokeLinecap="round"
                  />
                  {geom.label && (
                    <text
                      x={(geom.x1 + geom.x2) / 2}
                      y={(geom.y1 + geom.y2) / 2 - 8}
                      textAnchor="middle"
                      fill={style.color}
                      fontSize={12}
                      fontWeight="600"
                    >
                      {geom.label}
                    </text>
                  )}
                </g>
              );
            } else if (obj.recognized_as === 'arrow') {
              const angle = Math.atan2(geom.y2 - geom.y1, geom.x2 - geom.x1);
              const headLen = 12;
              const arrowX1 = geom.x2 - headLen * Math.cos(angle - Math.PI / 6);
              const arrowY1 = geom.y2 - headLen * Math.sin(angle - Math.PI / 6);
              const arrowX2 = geom.x2 - headLen * Math.cos(angle + Math.PI / 6);
              const arrowY2 = geom.y2 - headLen * Math.sin(angle + Math.PI / 6);
              return (
                <g key={obj.id} stroke={style.color} strokeWidth={style.width} strokeLinecap="round">
                  <line x1={geom.x1} y1={geom.y1} x2={geom.x2} y2={geom.y2} strokeDasharray={isSelected ? "5 5" : undefined} />
                  <line x1={geom.x2} y1={geom.y2} x2={arrowX1} y2={arrowY1} />
                  <line x1={geom.x2} y1={geom.y2} x2={arrowX2} y2={arrowY2} />
                  {geom.label && (
                    <text
                      x={(geom.x1 + geom.x2) / 2}
                      y={(geom.y1 + geom.y2) / 2 - 10}
                      textAnchor="middle"
                      fill={style.color}
                      stroke="none"
                      fontSize={12}
                      fontWeight="600"
                    >
                      {geom.label}
                    </text>
                  )}
                </g>
              );
            } else if (obj.recognized_as === 'path' && geom.d) {
              return (
                <path
                  key={obj.id}
                  d={geom.d}
                  fill="none"
                  stroke={style.color}
                  strokeWidth={style.width}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeDasharray={isSelected ? "5 5" : undefined}
                />
              );
            } else if (obj.recognized_as === 'logic_gate') {
              const gx = geom.x || 120;
              const gy = geom.y || 90;
              const gw = geom.w || 150;
              const gh = geom.h || 95;
              const gateType = String(geom.gate || 'AND').toUpperCase();
              const hasBubble = gateType === 'NOT' || gateType === 'NAND' || gateType === 'NOR' || gateType === 'XNOR';
              const bubbleR = 7;
              const bodyW = hasBubble ? gw - bubbleR * 2 - 2 : gw;
              const midY = gy + gh / 2;
              const inputs: string[] = Array.isArray(geom.inputs) && geom.inputs.length > 0
                ? geom.inputs
                : gateType === 'NOT' || gateType === 'BUFFER'
                  ? ['A']
                  : ['A', 'B'];
              const leadLen = Math.max(36, Math.round(gw * 0.28));
              const outLeadLen = Math.max(40, Math.round(gw * 0.3));
              const inLeftX = gx - leadLen;
              const outRightX = gx + gw + outLeadLen;

              let gatePath = '';
              if (gateType === 'NOT' || gateType === 'BUFFER') {
                gatePath = `M ${gx} ${gy} L ${gx + bodyW} ${midY} L ${gx} ${gy + gh} Z`;
              } else if (gateType === 'AND' || gateType === 'NAND') {
                const flatEnd = gx + bodyW * 0.52;
                const arcRx = bodyW * 0.48;
                const arcRy = gh / 2;
                gatePath = `M ${gx} ${gy} L ${flatEnd} ${gy} A ${arcRx} ${arcRy} 0 0 1 ${flatEnd} ${gy + gh} L ${gx} ${gy + gh} Z`;
              } else {
                // OR, NOR, XOR, XNOR
                const backShift = gateType === 'XOR' || gateType === 'XNOR' ? 12 : 0;
                const bX = gx + backShift;
                const tipX = gx + bodyW;
                const curveMid = bX + (tipX - bX) * 0.22;
                const tipCtrlX = bX + (tipX - bX) * 0.68;
                gatePath = `M ${bX} ${gy} Q ${curveMid} ${midY} ${bX} ${gy + gh} Q ${tipCtrlX} ${gy + gh} ${tipX} ${midY} Q ${tipCtrlX} ${gy} ${bX} ${gy} Z`;
              }

              const xorArc = (gateType === 'XOR' || gateType === 'XNOR')
                ? `M ${gx} ${gy} Q ${gx + gw * 0.14} ${midY} ${gx} ${gy + gh}`
                : null;

              const inputPositions = inputs.length === 1
                ? [midY]
                : inputs.map((_, i) => gy + gh * ((i + 1) / (inputs.length + 1)));

              return (
                <g key={obj.id} stroke={style.color} strokeWidth={style.width || 2.8} strokeLinecap="round" strokeLinejoin="round">
                  {/* Input wires & realistic terminal pads */}
                  {inputPositions.map((iy, idx) => {
                    const wireEndX = (gateType === 'OR' || gateType === 'NOR' || gateType === 'XOR' || gateType === 'XNOR')
                      ? gx + Math.round(gw * 0.12)
                      : gx;
                    return (
                      <g key={idx}>
                        <line x1={inLeftX} y1={iy} x2={wireEndX} y2={iy} />
                        <circle cx={inLeftX} cy={iy} r={5.5} fill="var(--canvas-bg, #0B2527)" stroke={style.color} strokeWidth={2.2} />
                        <circle cx={inLeftX} cy={iy} r={2.2} fill={style.color} stroke="none" />
                        <text
                          x={inLeftX - 13}
                          y={iy + 5}
                          textAnchor="end"
                          fill={style.color}
                          stroke="none"
                          fontSize={15}
                          fontWeight="800"
                        >
                          {inputs[idx]}
                        </text>
                      </g>
                    );
                  })}

                  {/* XOR / XNOR extra back curve */}
                  {xorArc && <path d={xorArc} fill="none" />}

                  {/* Gate body */}
                  <path
                    d={gatePath}
                    fill="rgba(56, 189, 248, 0.14)"
                    strokeDasharray={isSelected ? "5 5" : undefined}
                  />

                  {/* Output inversion bubble */}
                  {hasBubble && (
                    <circle
                      cx={gx + bodyW + bubbleR + 1}
                      cy={midY}
                      r={bubbleR}
                      fill="var(--canvas-bg, #0B2527)"
                    />
                  )}

                  {/* Output wire & terminal ring */}
                  <line x1={hasBubble ? gx + bodyW + bubbleR * 2 + 2 : gx + bodyW} y1={midY} x2={outRightX} y2={midY} />
                  <circle cx={outRightX} cy={midY} r={5.5} fill="var(--canvas-bg, #0B2527)" stroke={style.color} strokeWidth={2.2} />
                  {geom.output && (
                    <text
                      x={outRightX + 13}
                      y={midY + 5}
                      textAnchor="start"
                      fill={style.color}
                      stroke="none"
                      fontSize={15}
                      fontWeight="800"
                    >
                      {geom.output}
                    </text>
                  )}

                  {/* Gate Name Label */}
                  <text
                    x={gx + bodyW * (gateType === 'NOT' ? 0.34 : 0.48)}
                    y={midY + 5}
                    textAnchor="middle"
                    fill={style.color}
                    stroke="none"
                    fontSize={14}
                    fontWeight="800"
                  >
                    {geom.label || gateType}
                  </text>
                </g>
              );
            }
          } else if (obj.type === 'text') {
            const geom = JSON.parse(obj.geometry_json);
            if (!geom.text) return null;
            const anchor = geom.align === 'center' ? 'middle' : geom.align === 'right' ? 'end' : 'start';
            return (
              <text
                key={obj.id}
                x={geom.x || 40}
                y={geom.y || 40}
                textAnchor={anchor}
                fill={style.color}
                fontSize={geom.fontSize || 15}
                fontWeight="700"
                opacity={isSelected ? 0.65 : 0.95}
              >
                {geom.text}
              </text>
            );
          } else if (obj.type === 'formula') {
            const geom = JSON.parse(obj.geometry_json);
            const maxViewportWidth = typeof window !== 'undefined' ? Math.max(300, window.innerWidth - 30) : 680;
            const cardWidth = Math.min(Math.max(geom.w || 540, 300), maxViewportWidth);
            const cardHeight = Math.max(geom.h || 420, 380);

            const removeCard = () => {
              const remaining = objects.filter(o => o.id !== obj.id);
              pushToHistory(remaining);
            };

            if (geom.card_type === 'web_search') {
              return (
                <g key={obj.id} transform={`translate(${geom.x}, ${geom.y})`}>
                  <rect
                    width={cardWidth}
                    height={cardHeight}
                    fill="var(--glass-bg)"
                    rx={20}
                    stroke="var(--accent-primary)"
                    strokeWidth={2}
                    className="shadow-2xl"
                  />
                  <foreignObject
                    width={cardWidth}
                    height={cardHeight}
                    className="p-4"
                    style={{ pointerEvents: isCanvasDrawToolActive ? 'none' : 'auto', touchAction: isCanvasDrawToolActive ? 'none' : 'auto' }}
                  >
                    <div className="flex flex-col h-full justify-between select-none text-[var(--text-primary)]">
                      <div
                        onPointerDown={(e) => handleCardDragStart(e, obj.id, geom.x || 120, geom.y || 60)}
                        className={`flex items-center justify-between border-b border-[var(--border-subtle)] pb-2.5 mb-2.5 cursor-grab active:cursor-grabbing hover:bg-[var(--accent-primary-soft)]/40 p-1.5 rounded-xl transition-colors ${isDrawing ? 'pointer-events-none' : 'pointer-events-auto'}`}
                        title="Click & Drag header to move floating component anywhere on canvas"
                      >
                        <span className="text-xs font-extrabold text-[var(--accent-primary)] tracking-wider uppercase flex items-center gap-1.5">
                          <GripHorizontal className="w-4 h-4 opacity-70" />
                          🌐 GROUNDED WEB RESEARCH
                        </span>
                        <div className="flex items-center gap-2">
                          <button
                            onClick={(e) => {
                              e.stopPropagation();
                              removeCard();
                            }}
                            onPointerDown={(e) => e.stopPropagation()}
                            className="p-1 rounded-lg border border-[var(--border-subtle)] text-[var(--text-secondary)] hover:text-rose-500 hover:border-rose-500 hover:bg-rose-500/10 transition-all cursor-pointer shadow-sm"
                            title="Close Component (X)"
                          >
                            <X size={16} />
                          </button>
                        </div>
                      </div>
                      <div className="flex-1 w-full min-h-0 overflow-y-auto space-y-3 text-xs pr-1">
                        <h4 className="font-bold text-base text-[var(--text-primary)]">{geom.title}</h4>
                        <p className="text-[var(--text-secondary)] leading-relaxed text-xs">{geom.summary}</p>
                        {geom.key_points && (
                          <div className="space-y-1 pt-1">
                            <span className="text-[10px] font-bold uppercase text-[var(--accent-primary)] block">Key Takeaways</span>
                            <ul className="list-disc pl-4 space-y-1 text-xs text-[var(--text-primary)]">
                              {geom.key_points.map((pt: string, i: number) => (
                                <li key={i}>{pt}</li>
                              ))}
                            </ul>
                          </div>
                        )}
                        {geom.sources && geom.sources.length > 0 && (
                          <div className="pt-2 border-t border-[var(--border-subtle)]">
                            <span className="text-[9px] font-bold uppercase text-[var(--text-secondary)] block mb-1">Web Sources</span>
                            <div className="flex flex-wrap gap-1.5">
                              {geom.sources.map((s: any, idx: number) => {
                                const isYouTube = s.is_video || s.title?.toLowerCase().includes('youtube') || s.url?.toLowerCase().includes('youtube');
                                const targetUrl = (s.url && s.url.startsWith('http'))
                                  ? s.url
                                  : (isYouTube
                                    ? `https://www.youtube.com/results?search_query=${encodeURIComponent(s.title || geom.query || 'math')}`
                                    : `https://www.google.com/search?q=${encodeURIComponent(s.title || geom.query || 'math')}`);

                                return (
                                  <a
                                    key={idx}
                                    href={targetUrl}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    onPointerDown={(e) => e.stopPropagation()}
                                    onMouseDown={(e) => e.stopPropagation()}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      window.open(targetUrl, '_blank', 'noopener,noreferrer');
                                    }}
                                    className={`text-[10px] px-2.5 py-1 rounded-lg border font-semibold truncate max-w-[260px] cursor-pointer pointer-events-auto transition-all flex items-center gap-1.5 shadow-sm active:scale-95 ${isYouTube
                                        ? 'bg-rose-500/15 text-rose-400 border-rose-500/30 hover:bg-rose-500/25 hover:border-rose-400'
                                        : 'bg-[var(--card-bg)] text-[var(--accent-primary)] border-[var(--border-subtle)] hover:bg-[var(--accent-primary-soft)]'
                                      }`}
                                    title={`Open ${s.title}: ${targetUrl}`}
                                  >
                                    <span className="shrink-0">{isYouTube ? '▶️' : '🔗'}</span>
                                    <span className="truncate">{s.title}</span>
                                  </a>
                                );
                              })}
                            </div>
                          </div>
                        )}
                      </div>
                    </div>
                  </foreignObject>
                </g>
              );
            } else if (geom.card_type === 'visualizer') {
              return (
                <g key={obj.id} transform={`translate(${geom.x}, ${geom.y})`}>
                  <rect
                    width={cardWidth}
                    height={cardHeight}
                    fill="var(--glass-bg)"
                    rx={20}
                    stroke="var(--accent-primary)"
                    strokeWidth={2}
                    className="shadow-2xl"
                  />
                  <foreignObject
                    width={cardWidth}
                    height={cardHeight}
                    className="p-4"
                    style={{ pointerEvents: isCanvasDrawToolActive ? 'none' : 'auto', touchAction: isCanvasDrawToolActive ? 'none' : 'auto' }}
                  >
                    <div className="flex flex-col h-full justify-between select-none text-[var(--text-primary)]">
                      {/* Header */}
                      <div
                        onPointerDown={(e) => handleCardDragStart(e, obj.id, geom.x || 140, geom.y || 70)}
                        className={`flex items-center justify-between border-b border-[var(--border-subtle)] pb-2.5 mb-2.5 cursor-grab active:cursor-grabbing hover:bg-[var(--accent-primary-soft)]/40 p-1.5 rounded-xl transition-colors ${isDrawing ? 'pointer-events-none' : 'pointer-events-auto'}`}
                        title="Click & Drag header to move floating component anywhere on canvas"
                      >
                        <div className="flex items-center gap-2">
                          <GripHorizontal className="w-4 h-4 opacity-70 text-[var(--accent-primary)]" />
                          <span className="text-xs font-extrabold text-[var(--accent-primary)] tracking-wider uppercase flex items-center gap-1.5">
                            ✨ CONCEPT VISUALIZER
                          </span>
                        </div>
                        <div className="flex items-center gap-2">
                          <button
                            onClick={(e) => {
                              e.stopPropagation();
                              removeCard();
                            }}
                            onPointerDown={(e) => e.stopPropagation()}
                            className="p-1 rounded-lg border border-[var(--border-subtle)] text-[var(--text-secondary)] hover:text-rose-500 hover:border-rose-500 hover:bg-rose-500/10 transition-all cursor-pointer shadow-sm"
                            title="Close Component (X)"
                          >
                            <X size={16} />
                          </button>
                        </div>
                      </div>

                      {/* Content Body */}
                      <div className="flex-1 w-full min-h-0 overflow-y-auto space-y-3 text-xs pr-1">
                        {geom.recognized_text && (
                          <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-[var(--card-bg)] border border-[var(--border-subtle)] text-[10px] font-mono text-[var(--accent-primary)]">
                            <span>Board:</span>
                            <span className="font-bold text-[var(--text-primary)]">{geom.recognized_text}</span>
                          </div>
                        )}
                        {/* Concept Title & Definition */}
                        <div className="space-y-1">
                          <h3 className="font-extrabold text-base text-[var(--text-primary)] tracking-tight">
                            {geom.concept_title}
                          </h3>
                          <p className="text-[var(--text-secondary)] leading-relaxed text-xs">
                            {geom.definition}
                          </p>
                        </div>

                        {/* Relatable Analogy */}
                        {geom.real_world_analogy && (
                          <div className="p-3 rounded-xl bg-[var(--accent-primary-soft)] border border-[var(--accent-primary)]/20 text-xs font-medium text-[var(--text-primary)] leading-relaxed">
                            💡 <span className="italic">{geom.real_world_analogy}</span>
                          </div>
                        )}

                        {/* 3-Part Structural Building Blocks */}
                        {geom.components && geom.components.length > 0 && (
                          <div className="space-y-1.5 pt-1">
                            <span className="text-[10px] font-bold uppercase tracking-wider text-[var(--accent-primary)] block">
                              Core Building Blocks
                            </span>
                            <div className="grid grid-cols-3 gap-2">
                              {geom.components.map((c: any, idx: number) => (
                                <div
                                  key={idx}
                                  className="p-2.5 rounded-xl bg-[var(--card-bg)] border border-[var(--border-subtle)] space-y-1 relative overflow-hidden group hover:border-[var(--accent-primary)]/50 transition-colors"
                                >
                                  <div className="flex items-center gap-1.5">
                                    <span className="w-4 h-4 rounded-full bg-[var(--accent-primary-soft)] text-[var(--accent-primary)] text-[10px] font-black flex items-center justify-center shrink-0">
                                      {idx + 1}
                                    </span>
                                    <div className="text-[11px] font-bold text-[var(--text-primary)] truncate">
                                      {c.name}
                                    </div>
                                  </div>
                                  <div className="text-[10px] text-[var(--text-secondary)] leading-snug line-clamp-3">
                                    {c.role}
                                  </div>
                                </div>
                              ))}
                            </div>
                          </div>
                        )}
                      </div>
                    </div>
                  </foreignObject>
                </g>
              );
            } else if (geom.card_type === 'ocr_note') {
              return (
                <g key={obj.id} transform={`translate(${geom.x}, ${geom.y})`}>
                  <rect
                    width={cardWidth}
                    height={cardHeight}
                    fill="var(--glass-bg)"
                    rx={20}
                    stroke="var(--accent-primary)"
                    strokeWidth={2}
                    className="shadow-2xl"
                  />
                  <foreignObject
                    width={cardWidth}
                    height={cardHeight}
                    className="p-4"
                    style={{ pointerEvents: isCanvasDrawToolActive ? 'none' : 'auto', touchAction: isCanvasDrawToolActive ? 'none' : 'auto' }}
                  >
                    <div className="flex flex-col h-full justify-between select-none text-[var(--text-primary)]">
                      <div
                        onPointerDown={(e) => handleCardDragStart(e, obj.id, geom.x || 150, geom.y || 80)}
                        className={`flex items-center justify-between border-b border-[var(--border-subtle)] pb-2.5 mb-2.5 cursor-grab active:cursor-grabbing hover:bg-[var(--accent-primary-soft)]/40 p-1.5 rounded-xl transition-colors ${isDrawing ? 'pointer-events-none' : 'pointer-events-auto'}`}
                      >
                        <div className="flex items-center gap-2">
                          <GripHorizontal className="w-4 h-4 opacity-70 text-[var(--accent-primary)]" />
                          <span className="text-xs font-extrabold text-[var(--accent-primary)] tracking-wider uppercase">
                            {geom.content_type === 'math_solution'
                              ? '🧮 MATH ASSIST SOLUTION'
                              : geom.content_type === 'ai_do'
                                ? '✨ AI DO RESULT'
                                : '✍️ SMART BOARD NOTE'}
                          </span>
                        </div>
                        <div className="flex items-center gap-2">
                          <span className="text-[10px] font-mono font-bold text-[var(--accent-primary)] bg-[var(--accent-primary-soft)] px-2 py-0.5 rounded-lg border border-[var(--border-subtle)]">
                            {geom.content_type === 'math_solution'
                              ? 'drag to move'
                              : geom.content_type === 'ai_do'
                                ? 'custom prompt'
                                : (geom.content_type || 'recognized')}
                          </span>
                          <button
                            onClick={(e) => {
                              e.stopPropagation();
                              removeCard();
                            }}
                            onPointerDown={(e) => e.stopPropagation()}
                            className="p-1 rounded-lg border border-[var(--border-subtle)] text-[var(--text-secondary)] hover:text-rose-500 hover:border-rose-500 hover:bg-rose-500/10 transition-all cursor-pointer shadow-sm"
                          >
                            <X size={16} />
                          </button>
                        </div>
                      </div>

                      <div className="flex-1 w-full min-h-0 overflow-y-auto space-y-2.5 text-xs pr-1">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <h3 className={`font-extrabold text-sm text-[var(--text-primary)] ${geom.content_type === 'ai_do' ? '' : 'font-mono text-base'}`}>
                            {sanitizeAiText(geom.title)}
                          </h3>
                          {geom.board_summary && (
                            <span className="text-[10px] px-2 py-0.5 rounded-lg bg-[var(--accent-primary-soft)] text-[var(--accent-primary)] font-semibold">
                              📌 {sanitizeAiText(geom.board_summary)}
                            </span>
                          )}
                        </div>
                        {geom.transcription && geom.transcription !== geom.title && (
                          geom.content_type === 'math_solution' ? (
                            <div className="space-y-2">
                              {sanitizeAiText(geom.transcription)
                                .split(/\r?\n/)
                                .map((l: string) => l.trim())
                                .filter(Boolean)
                                .map((line: string, idx: number) => {
                                  const isAnswer = /^(final\s*)?answer\s*[:=]|^result\s*[:=]/i.test(line);
                                  const isGiven = /^given\s*[:=]/i.test(line);
                                  const isStep = /^step\s*\d+\s*[:=]/i.test(line);
                                  return (
                                    <div
                                      key={idx}
                                      className={`px-3 py-2 rounded-xl border text-[13px] leading-relaxed select-text ${
                                        isAnswer
                                          ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-400 font-bold'
                                          : isGiven
                                            ? 'bg-[var(--accent-primary-soft)] border-[var(--accent-primary)]/40 text-[var(--text-primary)] font-semibold'
                                            : isStep
                                              ? 'bg-[var(--card-bg)] border-[var(--border-subtle)] text-[var(--text-primary)]'
                                              : 'bg-[var(--card-bg)]/70 border-[var(--border-subtle)] text-[var(--text-primary)]'
                                      }`}
                                    >
                                      {line}
                                    </div>
                                  );
                                })}
                            </div>
                          ) : (
                            <div className="text-[var(--text-primary)] whitespace-pre-wrap leading-relaxed bg-[var(--card-bg)] p-3 rounded-xl border border-[var(--border-subtle)] text-[12px]">
                              {sanitizeAiText(geom.transcription)}
                            </div>
                          )
                        )}
                        {geom.latex && (
                          <div className="text-[11px] font-mono text-[var(--accent-primary)] bg-[var(--accent-primary-soft)] px-2.5 py-1.5 rounded-lg">
                            LaTeX: {geom.latex}
                          </div>
                        )}
                        {Array.isArray(geom.key_points) && geom.key_points.length > 0 && (
                          <div className="bg-[var(--card-bg)]/60 border border-[var(--border-subtle)] rounded-xl p-2.5 space-y-1">
                            <span className="text-[10px] font-bold uppercase tracking-wider text-[var(--accent-primary)] block">
                              Key Takeaways
                            </span>
                            <ul className="space-y-1 text-[11px] text-[var(--text-secondary)]">
                              {geom.key_points.map((pt: string, idx: number) => (
                                <li key={idx} className="flex items-start gap-1.5">
                                  <span className="text-[var(--accent-primary)] font-bold shrink-0">•</span>
                                  <span>{sanitizeAiText(pt)}</span>
                                </li>
                              ))}
                            </ul>
                          </div>
                        )}
                        {geom.summary && !(Array.isArray(geom.key_points) && geom.key_points.length > 0) && (
                          <p className="text-[var(--text-secondary)] leading-relaxed">{sanitizeAiText(geom.summary)}</p>
                        )}
                        {Array.isArray(geom.follow_up_suggestions) && geom.follow_up_suggestions.length > 0 && (
                          <div className="flex flex-wrap gap-1.5 pt-0.5">
                            {geom.follow_up_suggestions.map((suggestion: string, idx: number) => (
                              <button
                                key={idx}
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  void handleRunDoInstruction(sanitizeAiText(suggestion), {});
                                }}
                                onPointerDown={(e) => e.stopPropagation()}
                                className="px-2 py-1 rounded-lg bg-[var(--input-bg)] border border-[var(--border-subtle)] hover:border-[var(--accent-primary)] text-[10px] font-semibold text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer transition-all"
                              >
                                ↳ {sanitizeAiText(suggestion)}
                              </button>
                            ))}
                          </div>
                        )}
                      </div>

                      <div className={`flex items-center gap-2 pt-2 border-t border-[var(--border-subtle)] ${isDrawing ? 'pointer-events-none' : 'pointer-events-auto'}`}>
                        {geom.plottable_expression && (
                          <button
                            onClick={(e) => {
                              e.stopPropagation();
                              const plotCard = buildPlotCardFromExpression(
                                geom.plottable_expression,
                                geom.plot_title || `y = ${geom.plottable_expression}`,
                                (geom.x || 120) + 560,
                                geom.y || 70,
                                objects.length
                              );
                              if (plotCard) {
                                pushToHistory([...objects, plotCard]);
                              }
                            }}
                            onPointerDown={(e) => e.stopPropagation()}
                            className="py-1.5 px-3 rounded-xl bg-emerald-500/15 text-emerald-400 border border-emerald-500/30 font-bold text-xs hover:bg-emerald-500/25 cursor-pointer shrink-0"
                          >
                            📐 Math Plot (2D/3D)
                          </button>
                        )}
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            runVisualizeWithText(sanitizeAiText(geom.board_summary || geom.title));
                          }}
                          onPointerDown={(e) => e.stopPropagation()}
                          className="flex-1 py-1.5 px-3 rounded-xl bg-[var(--accent-primary-soft)] text-[var(--accent-primary)] font-bold text-xs hover:opacity-90 cursor-pointer"
                        >
                          ✨ Visualize Concept
                        </button>
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            runWebSearchWithText(sanitizeAiText(geom.board_summary || geom.title));
                          }}
                          onPointerDown={(e) => e.stopPropagation()}
                          className="flex-1 py-1.5 px-3 rounded-xl bg-sky-500/15 text-sky-400 border border-sky-500/30 font-bold text-xs hover:bg-sky-500/25 cursor-pointer"
                        >
                          🌐 Web Search
                        </button>
                      </div>
                    </div>
                  </foreignObject>
                </g>
              );
            }

            // Render Math Plotted Graph as an embedded element
            return (
              <g key={obj.id} transform={`translate(${geom.x}, ${geom.y})`}>
                <rect
                  width={cardWidth}
                  height={cardHeight}
                  fill="var(--glass-bg)"
                  rx={20}
                  stroke="var(--glass-border)"
                  strokeWidth={2}
                  className="shadow-2xl"
                />
                <foreignObject
                  width={cardWidth}
                  height={cardHeight}
                  className="p-4"
                  style={{ pointerEvents: isCanvasDrawToolActive ? 'none' : 'auto', touchAction: isCanvasDrawToolActive ? 'none' : 'auto' }}
                >
                  <div className="flex flex-col h-full justify-between select-none">
                    <div
                      onPointerDown={(e) => handleCardDragStart(e, obj.id, geom.x || 150, geom.y || 80)}
                      className={`flex items-center justify-between border-b border-[var(--border-subtle)] pb-2 mb-2 cursor-grab active:cursor-grabbing hover:bg-[var(--accent-primary-soft)]/40 p-1.5 rounded-xl transition-colors ${isDrawing ? 'pointer-events-none' : 'pointer-events-auto'}`}
                      title="Click & Drag header to move floating component anywhere on canvas"
                    >
                      <span className="text-xs font-extrabold text-[var(--accent-primary)] font-mono tracking-wider uppercase flex items-center gap-1.5">
                        <GripHorizontal className="w-4 h-4 opacity-70" />
                        📐 MATH GRAPH (2D / 3D)
                      </span>
                      <div className="flex items-center gap-2">
                        <span className="text-xs font-bold text-[var(--text-primary)] font-mono bg-[var(--accent-primary-soft)] px-3 py-1 rounded-lg border border-[var(--border-subtle)] shadow-sm">
                          {geom.formula_text}
                        </span>
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            removeCard();
                          }}
                          onPointerDown={(e) => e.stopPropagation()}
                          className="p-1 rounded-lg border border-[var(--border-subtle)] text-[var(--text-secondary)] hover:text-rose-500 hover:border-rose-500 hover:bg-rose-500/10 transition-all cursor-pointer shadow-sm"
                          title="Close Component (X)"
                        >
                          <X size={16} />
                        </button>
                      </div>
                    </div>
                    <div className="flex-1 w-full min-h-0 overflow-hidden">
                      <MathGraphRenderer data={geom} />
                    </div>
                  </div>
                </foreignObject>
              </g>
            );
          } else if (obj.type === 'image') {
            const geom = JSON.parse(obj.geometry_json);
            const isMinimized = !!geom.is_minimized;
            const isMaximized = !!geom.is_maximized;

            const maxViewportWidth = typeof window !== 'undefined' ? Math.max(300, window.innerWidth - 30) : 680;
            const imgWidth = Math.min(geom.w || (isMaximized ? 800 : 500), maxViewportWidth);
            const imgHeight = geom.h || (isMaximized ? 540 : 350);
            const headerHeight = 38;
            const totalHeight = isMinimized ? headerHeight : (imgHeight + headerHeight);

            return (
              <g key={obj.id} transform={`translate(${geom.x || 80}, ${geom.y || 60})`}>
                <rect
                  width={imgWidth}
                  height={totalHeight}
                  fill="var(--glass-bg)"
                  rx={isMinimized ? 12 : 16}
                  stroke="var(--border-subtle)"
                  strokeWidth={1.5}
                  className="shadow-2xl"
                />
                <foreignObject width={imgWidth} height={headerHeight}>
                  <div
                    onPointerDown={(e) => handleCardDragStart(e, obj.id, geom.x || 80, geom.y || 60)}
                    className="flex items-center justify-between px-3 py-1.5 bg-[var(--accent-primary-soft)]/80 rounded-t-2xl border-b border-[var(--border-subtle)] cursor-grab active:cursor-grabbing text-xs select-none backdrop-blur-md h-[38px]"
                    title="Click & Drag header to move image anywhere on canvas"
                  >
                    <span className="font-bold text-[11px] text-[var(--text-primary)] flex items-center gap-1.5 truncate max-w-[55%]">
                      <GripHorizontal size={14} className="opacity-70 shrink-0" />
                      <span className="truncate">📷 {geom.name || 'Uploaded Image'}</span>
                      {geom.strokes && geom.strokes.length > 0 && (
                        <span className="text-[9px] font-mono text-[var(--accent-primary)] bg-[var(--card-bg)] px-1.5 py-0.5 rounded border border-[var(--border-subtle)] shrink-0">
                          ✎ {geom.strokes.length}
                        </span>
                      )}
                    </span>

                    {/* Window Controls: [-] Minimize, [+] Maximize, [X] Close */}
                    <div className="flex items-center gap-1.5 shrink-0">
                      <span className="text-[9px] font-mono text-[var(--text-secondary)] bg-[var(--card-bg)] px-2 py-0.5 rounded border border-[var(--border-subtle)]">
                        {Math.round(imgWidth)}×{Math.round(imgHeight)}
                      </span>

                      {/* Annotate / Open Full Canvas Button */}
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          setActiveDocumentModal({
                            id: obj.id,
                            name: geom.name || 'Uploaded Image',
                            fileType: geom.file_type || 'image/png',
                            src: geom.src,
                            initialStrokes: geom.strokes || []
                          });
                        }}
                        onPointerDown={(e) => e.stopPropagation()}
                        className="flex items-center gap-1 px-2 py-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--accent-primary-soft)] text-[var(--accent-primary)] hover:bg-[var(--accent-primary)] hover:text-[var(--text-inverse)] transition-all cursor-pointer shadow-sm hover:scale-105 active:scale-95 text-[10px] font-bold"
                        title="Open in Dedicated Annotation Canvas (Draw, Mark & Save)"
                      >
                        <Edit3 size={11} />
                        <span className="hidden sm:inline">Annotate</span>
                      </button>

                      {/* Minimize Button (-) */}
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          toggleCardMinimize(obj.id);
                        }}
                        onPointerDown={(e) => e.stopPropagation()}
                        className={`p-1 rounded-lg border border-[var(--border-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition-all cursor-pointer shadow-sm hover:scale-105 active:scale-95 flex items-center justify-center ${isMinimized ? 'bg-[var(--accent-primary)] text-[var(--text-inverse)]' : 'bg-[var(--card-bg)] hover:bg-[var(--accent-primary-soft)]'
                          }`}
                        title={isMinimized ? "Restore Image Height" : "Minimize Image (-)"}
                      >
                        <Minus size={13} />
                      </button>

                      {/* Maximize Button (+) */}
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          toggleCardMaximize(obj.id);
                        }}
                        onPointerDown={(e) => e.stopPropagation()}
                        className={`p-1 rounded-lg border border-[var(--border-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition-all cursor-pointer shadow-sm hover:scale-105 active:scale-95 flex items-center justify-center ${isMaximized ? 'bg-[var(--accent-primary)] text-[var(--text-inverse)]' : 'bg-[var(--card-bg)] hover:bg-[var(--accent-primary-soft)]'
                          }`}
                        title={isMaximized ? "Restore Normal Size" : "Maximize Image (+)"}
                      >
                        <Plus size={13} />
                      </button>

                      {/* Close Button (X) */}
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          removeObject(obj.id);
                        }}
                        onPointerDown={(e) => e.stopPropagation()}
                        className="p-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--card-bg)] hover:bg-rose-500/20 text-[var(--text-secondary)] hover:text-rose-400 hover:border-rose-500/40 transition-colors cursor-pointer shadow-sm hover:scale-105 active:scale-95 flex items-center justify-center"
                        title="Remove Image (X)"
                      >
                        <X size={13} />
                      </button>
                    </div>
                  </div>
                </foreignObject>
                {!isMinimized && (
                  <image
                    href={geom.src}
                    x={0}
                    y={headerHeight}
                    width={imgWidth}
                    height={imgHeight}
                    preserveAspectRatio="xMidYMid meet"
                    className="rounded-b-2xl pointer-events-none"
                  />
                )}
              </g>
            );
          } else if (obj.type === 'document') {
            const geom = JSON.parse(obj.geometry_json);
            const isMinimized = !!geom.is_minimized;
            const isMaximized = !!geom.is_maximized;

            const maxViewportWidth = typeof window !== 'undefined' ? Math.max(300, window.innerWidth - 30) : 680;
            const docWidth = Math.min(geom.w || (isMaximized ? 880 : 580), maxViewportWidth);
            const headerHeight = 42;
            const docHeight = isMinimized ? headerHeight : (geom.h || (isMaximized ? 620 : 420));

            const isPdf = geom.name?.toLowerCase().endsWith('.pdf') || geom.file_type?.includes('pdf');
            const isPpt = geom.name?.toLowerCase().includes('.ppt') || geom.file_type?.includes('presentation');
            const isWord = geom.name?.toLowerCase().includes('.doc') || geom.file_type?.includes('word');

            const badgeColor = isPdf
              ? 'bg-rose-500/20 text-rose-400 border-rose-500/40'
              : isPpt
                ? 'bg-amber-500/20 text-amber-400 border-amber-500/40'
                : isWord
                  ? 'bg-blue-500/20 text-blue-400 border-blue-500/40'
                  : 'bg-emerald-500/20 text-emerald-400 border-emerald-500/40';

            const badgeLabel = isPdf ? 'PDF' : isPpt ? 'PPT' : isWord ? 'DOCX' : 'DOC';

            return (
              <g key={obj.id} transform={`translate(${geom.x || 80}, ${geom.y || 60})`}>
                <rect
                  width={docWidth}
                  height={docHeight}
                  fill="var(--glass-bg)"
                  rx={isMinimized ? 12 : 18}
                  stroke="var(--border-subtle)"
                  strokeWidth={1.5}
                  className="shadow-2xl"
                />
                <foreignObject
                  width={docWidth}
                  height={docHeight}
                  className="p-0"
                  style={{ pointerEvents: isCanvasDrawToolActive ? 'none' : 'auto', touchAction: isCanvasDrawToolActive ? 'none' : 'auto' }}
                >
                  <div className={`flex flex-col h-full justify-between select-none text-[var(--text-primary)] ${isMinimized ? 'rounded-xl' : 'rounded-2xl'} overflow-hidden`}>
                    {/* Document Header Bar */}
                    <div
                      onPointerDown={(e) => handleCardDragStart(e, obj.id, geom.x || 80, geom.y || 60)}
                      className={`flex items-center justify-between px-3 py-2 bg-[var(--accent-primary-soft)]/90 border-b border-[var(--border-subtle)] cursor-grab active:cursor-grabbing text-xs select-none backdrop-blur-md h-[42px] ${isDrawing ? 'pointer-events-none' : 'pointer-events-auto'}`}
                      title="Drag header to move document anywhere on canvas"
                    >
                      <div className="flex items-center gap-2 truncate max-w-[55%]">
                        <GripHorizontal size={14} className="opacity-70 shrink-0" />
                        <span className={`px-1.5 py-0.5 rounded font-mono text-[9px] font-bold uppercase border ${badgeColor}`}>
                          {badgeLabel}
                        </span>
                        <span className="font-bold text-xs truncate text-[var(--text-primary)]">
                          {geom.name || 'Uploaded Document'}
                        </span>
                        {geom.strokes && geom.strokes.length > 0 && (
                          <span className="text-[9px] font-mono text-[var(--accent-primary)] bg-[var(--card-bg)] px-1.5 py-0.5 rounded border border-[var(--border-subtle)] shrink-0">
                            ✎ {geom.strokes.length}
                          </span>
                        )}
                      </div>

                      {/* Window Controls: [Annotate], [-] Minimize, [+] Maximize, [X] Close */}
                      <div className="flex items-center gap-1.5 shrink-0">
                        {/* Annotate / Open Full Canvas Button */}
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            setActiveDocumentModal({
                              id: obj.id,
                              name: geom.name || 'Uploaded Document',
                              fileType: geom.file_type || 'application/pdf',
                              src: geom.src,
                              htmlContent: geom.html_content,
                              textContent: geom.text_content,
                              initialStrokes: geom.strokes || []
                            });
                          }}
                          onPointerDown={(e) => e.stopPropagation()}
                          className="flex items-center gap-1 px-2 py-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--accent-primary-soft)] text-[var(--accent-primary)] hover:bg-[var(--accent-primary)] hover:text-[var(--text-inverse)] transition-all cursor-pointer shadow-sm hover:scale-105 active:scale-95 text-[10px] font-bold"
                          title="Open in Dedicated Annotation Canvas (Draw, Mark & Save)"
                        >
                          <Edit3 size={11} />
                          <span className="hidden sm:inline">Annotate</span>
                        </button>

                        {/* Minimize Button (-) */}
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            toggleCardMinimize(obj.id);
                          }}
                          onPointerDown={(e) => e.stopPropagation()}
                          className={`p-1 rounded-lg border border-[var(--border-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition-all cursor-pointer shadow-sm hover:scale-105 active:scale-95 flex items-center justify-center ${isMinimized ? 'bg-[var(--accent-primary)] text-[var(--text-inverse)]' : 'bg-[var(--card-bg)] hover:bg-[var(--accent-primary-soft)]'
                            }`}
                          title={isMinimized ? "Restore Document Height" : "Minimize Document (-)"}
                        >
                          <Minus size={13} />
                        </button>

                        {/* Maximize Button (+) */}
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            toggleCardMaximize(obj.id);
                          }}
                          onPointerDown={(e) => e.stopPropagation()}
                          className={`p-1 rounded-lg border border-[var(--border-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition-all cursor-pointer shadow-sm hover:scale-105 active:scale-95 flex items-center justify-center ${isMaximized ? 'bg-[var(--accent-primary)] text-[var(--text-inverse)]' : 'bg-[var(--card-bg)] hover:bg-[var(--accent-primary-soft)]'
                            }`}
                          title={isMaximized ? "Restore Normal Size" : "Maximize Document (+)"}
                        >
                          <Plus size={13} />
                        </button>

                        {/* Close Button (X) */}
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            removeObject(obj.id);
                          }}
                          onPointerDown={(e) => e.stopPropagation()}
                          className="p-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--card-bg)] hover:bg-rose-500/20 text-[var(--text-secondary)] hover:text-rose-400 hover:border-rose-500/40 transition-colors cursor-pointer shadow-sm hover:scale-105 active:scale-95 flex items-center justify-center"
                          title="Remove Document (X)"
                        >
                          <X size={13} />
                        </button>
                      </div>
                    </div>

                    {/* Document Content (Hidden if minimized) */}
                    {!isMinimized && (
                      <div className="flex-1 p-4 overflow-y-auto space-y-2.5 text-xs bg-[var(--card-bg)]/75">
                        {geom.html_content ? (
                          <div
                            className="w-full h-full text-xs text-[var(--text-primary)] leading-relaxed select-text word-doc-container"
                            dangerouslySetInnerHTML={{ __html: geom.html_content }}
                          />
                        ) : geom.src && isPdf ? (
                          <iframe
                            src={`${geom.src}#toolbar=0&navpanes=0&view=FitH`}
                            className="w-full h-full min-h-[300px] rounded-xl border border-[var(--border-subtle)] pointer-events-auto bg-white dark:bg-[#00272B]"
                            title={geom.name}
                          />
                        ) : geom.text_content ? (
                          <pre className="font-sans whitespace-pre-wrap leading-relaxed text-xs text-[var(--text-primary)]">
                            {geom.text_content}
                          </pre>
                        ) : (
                          <div className="h-full flex flex-col items-center justify-center p-6 text-center space-y-2 border border-dashed border-[var(--border-subtle)] rounded-xl">
                            <div className={`w-12 h-12 rounded-2xl flex items-center justify-center border font-bold text-sm ${badgeColor}`}>
                              {badgeLabel}
                            </div>
                            <h4 className="font-bold text-sm text-[var(--text-primary)]">{geom.name}</h4>
                            <p className="text-[10px] text-[var(--text-secondary)]">
                              Document loaded on Canvas. You can mark, highlight, and write notes directly over this document.
                            </p>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                </foreignObject>
              </g>
            );
          }
          return null;
        })}

        {/* Current Hand-drawing Path (Teacher local) */}
        {activeTool === 'pen' && currentPoints.length > 0 && (
          <path
            d={getSvgPathFromStroke(
              getStroke(
                currentPoints.map(p => [p.x, p.y]),
                { size: strokeWidth, thinning: 0.5, smoothing: 0.5, streamline: 0.5 }
              )
            )}
            fill={strokeColor}
            opacity={strokeWidth > 15 ? 0.5 : 0.9}
          />
        )}

        {/* Remote Live Hand-drawing Stroke (Streamed from Teacher to Students in real time) */}
        {remoteLiveStroke && remoteLiveStroke.points.length > 0 && (
          <path
            d={getSvgPathFromStroke(
              getStroke(
                remoteLiveStroke.points.map(p => [p.x, p.y]),
                { size: remoteLiveStroke.width || 4, thinning: 0.5, smoothing: 0.5, streamline: 0.5 }
              )
            )}
            fill={remoteLiveStroke.color || '#D6C8DF'}
            opacity={0.9}
          />
        )}

        {/* Selection/Lasso dotted border box */}
        {activeTool === 'lasso' && lassoStart && lassoEnd && (
          <rect
            x={Math.min(lassoStart.x, lassoEnd.x)}
            y={Math.min(lassoStart.y, lassoEnd.y)}
            width={Math.abs(lassoStart.x - lassoEnd.x)}
            height={Math.abs(lassoStart.y - lassoEnd.y)}
            fill="rgba(56, 189, 248, 0.05)"
            stroke="#38BDF8"
            strokeWidth={1.5}
            strokeDasharray="4 4"
          />
        )}

        {/* Active Crop / Draw Target Selection Rectangle for AI Analysis Tools */}
        {(pendingCropTool || pendingDrawAreaForDo) && cropStart && cropEnd && (
          <rect
            x={Math.min(cropStart.x, cropEnd.x)}
            y={Math.min(cropStart.y, cropEnd.y)}
            width={Math.abs(cropStart.x - cropEnd.x)}
            height={Math.abs(cropStart.y - cropEnd.y)}
            fill={pendingDrawAreaForDo ? 'rgba(56, 189, 248, 0.12)' : 'rgba(251, 191, 36, 0.12)'}
            stroke={pendingDrawAreaForDo ? '#38BDF8' : '#FBBF24'}
            strokeWidth={2}
            strokeDasharray="6 4"
          />
        )}

        {/* Eraser Area Crop Box Preview */}
        {activeTool === 'eraser' && eraserMode === 'crop' && eraseCropStart && eraseCropEnd && (
          <rect
            x={Math.min(eraseCropStart.x, eraseCropEnd.x)}
            y={Math.min(eraseCropStart.y, eraseCropEnd.y)}
            width={Math.abs(eraseCropStart.x - eraseCropEnd.x)}
            height={Math.abs(eraseCropStart.y - eraseCropEnd.y)}
            fill="rgba(244, 63, 94, 0.14)"
            stroke="#FB7185"
            strokeWidth={2}
            strokeDasharray="6 4"
          />
        )}

        {/* Eraser Pencil Loop Freehand Selection Preview */}
        {activeTool === 'eraser' && eraserMode === 'freehand' && eraseLoopPoints.length > 1 && (
          <polygon
            points={eraseLoopPoints.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ')}
            fill="rgba(244, 63, 94, 0.14)"
            stroke="#FB7185"
            strokeWidth={2}
            strokeDasharray="5 4"
            strokeLinejoin="round"
          />
        )}

        {/* Eraser Brush Cursor Ring (Point Rub, Stroke, Big Brush) */}
        {activeTool === 'eraser' &&
          eraserHoverPt &&
          (eraserMode === 'precision' || eraserMode === 'stroke' || eraserMode === 'big') && (
            <circle
              cx={eraserHoverPt.x}
              cy={eraserHoverPt.y}
              r={eraserMode === 'big' ? 48 : eraserMode === 'precision' ? 13 : 16}
              fill="rgba(244, 63, 94, 0.08)"
              stroke="#FB7185"
              strokeWidth={1.5}
              strokeDasharray={eraserMode === 'stroke' ? '3 3' : undefined}
              pointerEvents="none"
            />
          )}
        </g>
      </svg>

      {/* Interactive Vertical Canvas Scrollbar (drag thumb or click track to scroll up/down) */}
      <div
        ref={scrollbarTrackRef}
        onPointerDown={(e) => {
          e.stopPropagation();
          const track = scrollbarTrackRef.current;
          if (!track) return;
          const rect = track.getBoundingClientRect();
          const ratio = Math.max(0, Math.min(1, (e.clientY - rect.top) / Math.max(1, rect.height)));
          setClampedScrollY(ratio * maxScrollY);
        }}
        className="absolute right-1.5 top-16 bottom-16 w-3 rounded-full bg-[var(--glass-bg)]/45 hover:bg-[var(--glass-bg)]/80 border border-[var(--border-subtle)]/60 z-20 flex flex-col cursor-pointer transition-colors"
        title="Scroll canvas up/down (or use 2-finger gesture / mouse wheel)"
      >
        {(() => {
          const thumbFraction = Math.max(0.14, Math.min(0.85, viewportHeight / Math.max(1, virtualCanvasHeight)));
          const thumbTopPct = (scrollY / Math.max(1, maxScrollY)) * (1 - thumbFraction) * 100;
          const thumbHeightPct = thumbFraction * 100;
          return (
            <div
              onPointerDown={(e) => {
                e.stopPropagation();
                const track = scrollbarTrackRef.current;
                if (!track) return;
                const startClientY = e.clientY;
                const startScroll = scrollYRef.current;
                const trackHeight = track.getBoundingClientRect().height;
                const scrollableTrackPx = Math.max(1, trackHeight * (1 - thumbFraction));
                const onMove = (ev: PointerEvent) => {
                  const dy = ev.clientY - startClientY;
                  const nextScroll = startScroll + (dy / scrollableTrackPx) * maxScrollY;
                  setClampedScrollY(nextScroll);
                };
                const onUp = () => {
                  window.removeEventListener('pointermove', onMove);
                  window.removeEventListener('pointerup', onUp);
                };
                window.addEventListener('pointermove', onMove);
                window.addEventListener('pointerup', onUp);
              }}
              style={{
                top: `${thumbTopPct}%`,
                height: `${thumbHeightPct}%`,
              }}
              className="absolute left-0.5 right-0.5 rounded-full bg-[var(--accent-primary)]/70 hover:bg-[var(--accent-primary)] active:bg-[var(--accent-primary)] shadow-sm transition-colors cursor-grab active:cursor-grabbing"
            />
          );
        })()}
      </div>

      {/* AI Do Custom English Instruction Prompt Modal */}
      {doPromptState && (
        <div className="fixed inset-0 z-[99999] flex items-center justify-center p-4 bg-black/65 backdrop-blur-sm animate-fade-in">
          <div className="w-full max-w-md bg-[var(--card-bg)] border border-[var(--border-subtle)] rounded-2xl shadow-2xl overflow-hidden glass-panel">
            <div className="px-4 py-3 border-b border-[var(--border-subtle)] flex items-center justify-between bg-[var(--accent-primary-soft)]/30">
              <div className="flex items-center gap-2">
                <Wand2 size={16} className="text-[var(--accent-primary)]" />
                <div>
                  <h4 className="text-xs font-extrabold text-[var(--text-primary)]">
                    Do — Custom AI Action
                  </h4>
                  <p className="text-[10px] text-[var(--text-secondary)]">
                    {doPromptState.cropBounds
                      ? 'Applying to selected area — type in English what AI should do'
                      : 'Applying to whiteboard page — type in English what AI should do'}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setDoPromptState(null)}
                className="p-1 rounded-lg text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
              >
                <X size={16} />
              </button>
            </div>

            <form
              onSubmit={(e) => {
                e.preventDefault();
                void handleRunDoInstruction(doInstructionInput);
              }}
              className="p-4 space-y-3"
            >
              <textarea
                autoFocus
                rows={3}
                value={doInstructionInput}
                onChange={(e) => setDoInstructionInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault();
                    void handleRunDoInstruction(doInstructionInput);
                  }
                }}
                placeholder="Type in English what AI should do (e.g. Plot a parabolic graph, Solve step by step, Explain simply, Check for mistakes)..."
                className="w-full px-3 py-2 bg-[var(--input-bg)] border border-[var(--border-subtle)] focus:border-[var(--accent-primary)] rounded-xl text-xs text-[var(--text-primary)] placeholder-[var(--text-secondary)] focus:outline-none resize-none"
              />

              <div className="flex items-center justify-between gap-2 px-1">
                <button
                  type="button"
                  onClick={() => {
                    const currentDraft = doInstructionInput;
                    const prevState = doPromptState;
                    setDoPromptState(null);
                    setPendingDrawAreaForDo({
                      promptText: currentDraft,
                      overrideObjs: prevState?.overrideObjs,
                      cropBounds: prevState?.cropBounds,
                    });
                  }}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-[var(--accent-primary-soft)] border border-[var(--accent-primary)]/30 text-[10px] font-bold text-[var(--accent-primary)] hover:opacity-90 cursor-pointer"
                  title="Drag a custom area on the canvas where AI should draw its output"
                >
                  <Crop size={12} />
                  <span>
                    {doPromptState.drawBounds
                      ? `Target Area: ${Math.round(doPromptState.drawBounds.maxX - doPromptState.drawBounds.minX)}×${Math.round(doPromptState.drawBounds.maxY - doPromptState.drawBounds.minY)} (Change)`
                      : 'Pick Draw Area on Board'}
                  </span>
                </button>
                {doPromptState.drawBounds && (
                  <button
                    type="button"
                    onClick={() => setDoPromptState({ ...doPromptState, drawBounds: undefined })}
                    className="text-[10px] text-[var(--text-secondary)] hover:text-rose-400 cursor-pointer"
                  >
                    Reset area
                  </button>
                )}
              </div>

              <div className="flex flex-wrap gap-1.5">
                {[
                  'Draw logic gate circuit diagram',
                  'Solve step by step',
                  'Explain simply',
                  'Plot a parabolic graph',
                  'Summarize into bullet notes',
                  'Find & fix mistakes',
                ].map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    onClick={() => setDoInstructionInput(preset)}
                    className="px-2 py-1 rounded-lg bg-[var(--input-bg)] border border-[var(--border-subtle)] hover:border-[var(--accent-primary)] text-[10px] font-semibold text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer transition-all"
                  >
                    {preset}
                  </button>
                ))}
              </div>

              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setDoPromptState(null)}
                  className="px-3 py-1.5 rounded-xl border border-[var(--border-subtle)] text-xs font-bold text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={!doInstructionInput.trim()}
                  className="flex items-center gap-1.5 px-4 py-1.5 rounded-xl bg-[var(--accent-primary)] text-[var(--text-inverse)] text-xs font-bold shadow cursor-pointer disabled:opacity-40"
                >
                  <Send size={12} />
                  <span>Run AI</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Math Assist Modal */}
      <FormulaConfirmDialog
        isOpen={isConfirmOpen}
        onClose={() => setIsConfirmOpen(false)}
        recognizedText={recognizedFormulaText}
        ocrMetadata={ocrMetadata}
        onConfirm={handleConfirmFormula}
        onMathPrompt={handleMathAssistPrompt}
        onVisualizeText={(text) => {
          setIsConfirmOpen(false);
          runVisualizeWithText(text);
        }}
        onWebSearchText={(text) => {
          setIsConfirmOpen(false);
          runWebSearchWithText(text);
        }}
      />

      {/* Custom Glassmorphic Save Session Modal */}
      <SaveCanvasModal
        isOpen={isSaveModalOpen}
        onClose={() => setIsSaveModalOpen(false)}
        onSave={handleConfirmSaveModal}
        onExportImage={handleExportCanvasWithMarkings}
        defaultTitle={selectedTopic ? `${selectedTopic.name} Note` : `Whiteboard Session #${savedCanvasHistory.length + 1}`}
        objectCount={objects.length}
      />

      {/* Second Brain Knowledge Graph Modal */}
      <SecondBrainGraphModal
        isOpen={isGraphicalViewOpen}
        onClose={() => setIsGraphicalViewOpen(false)}
      />

      {/* Dedicated Document Annotation Canvas Modal */}
      <DocumentCanvasModal
        isOpen={!!activeDocumentModal}
        onClose={() => setActiveDocumentModal(null)}
        documentData={activeDocumentModal}
        onSaveToMainCanvas={(updatedDocObj) => {
          setObjects(prev => {
            const existingIndex = prev.findIndex(o => o.id === updatedDocObj.id);
            let nextObjects: CanvasObject[];
            if (existingIndex >= 0) {
              const existing = prev[existingIndex];
              try {
                const existingGeom = JSON.parse(existing.geometry_json);
                const updatedGeom = JSON.parse(updatedDocObj.geometry_json);
                updatedDocObj = {
                  ...updatedDocObj,
                  geometry_json: JSON.stringify({
                    ...updatedGeom,
                    x: existingGeom.x ?? updatedGeom.x,
                    y: existingGeom.y ?? updatedGeom.y,
                    w: existingGeom.w ?? updatedGeom.w,
                    h: existingGeom.h ?? updatedGeom.h,
                    is_minimized: existingGeom.is_minimized ?? false,
                    is_maximized: existingGeom.is_maximized ?? false
                  })
                };
              } catch { }
              nextObjects = [...prev];
              nextObjects[existingIndex] = updatedDocObj;
            } else {
              nextObjects = [...prev, updatedDocObj];
            }
            pushToHistory(nextObjects);
            return nextObjects;
          });
        }}
      />
    </div>
  );
};

import React, { useMemo, useState, useRef } from 'react';
import * as math from 'mathjs';
import { ZoomIn, ZoomOut, RotateCcw, Box, Compass } from 'lucide-react';

export interface MathGraphData {
  formula_text: string;
  math_expr?: string;
  graph_mode?: '2d' | '3d';
  labels?: string[];
  series?: Array<{ name?: string; data: number[] }> | number[];
}

interface MathGraphRendererProps {
  data: MathGraphData;
  onUpdateExpr?: (newFormulaText: string, mode: '2d' | '3d') => void;
}

export const normalizeMathExpr = (raw: string): { expr: string; usesY: boolean; lhs: string } => {
  let candidate = (raw || '').trim();
  let lhs = 'y';
  if (candidate.includes('=')) {
    const parts = candidate.split('=');
    const left = parts[0].trim().toLowerCase();
    lhs = left;
    candidate = parts[parts.length - 1].trim();
  }
  const normalized = candidate
    .replace(/²/g, '^2')
    .replace(/³/g, '^3')
    .replace(/×/g, '*')
    .replace(/÷/g, '/')
    .replace(/−/g, '-')
    .replace(/π/g, 'pi')
    .replace(/√\s*\(/g, 'sqrt(')
    .replace(/\b(\d+)([a-zA-Z(])/g, '$1*$2')
    .replace(/(\))(\d|[a-zA-Z(])/g, '$1*$2')
    .trim();

  const strippedFuncs = normalized.replace(
    /\b(sin|cos|tan|asin|acos|atan|sinh|cosh|tanh|sqrt|abs|log|log10|exp|floor|ceil|pi)\b/gi,
    ''
  );
  const usesY = /\by\b/i.test(strippedFuncs) || lhs.includes('z') || lhs.includes('x,y') || lhs.includes('x, y');
  return { expr: normalized, usesY, lhs };
};

const formatTick = (v: number): string => {
  if (Math.abs(v) < 1e-9) return '0';
  if (Math.abs(v) >= 100 || Math.abs(v) < 0.01) return v.toExponential(1);
  return Number(v.toFixed(2)).toString();
};

const niceStep = (range: number, targetTicks = 5): number => {
  if (range <= 0 || !Number.isFinite(range)) return 1;
  const rough = range / targetTicks;
  const pow10 = Math.pow(10, Math.floor(Math.log10(rough)));
  const frac = rough / pow10;
  let niceFrac = 1;
  if (frac <= 1.2) niceFrac = 1;
  else if (frac <= 2.5) niceFrac = 2;
  else if (frac <= 5.5) niceFrac = 5;
  else niceFrac = 10;
  return niceFrac * pow10;
};

export const MathGraphRenderer: React.FC<MathGraphRendererProps> = ({ data }) => {
  const parsedInfo = useMemo(
    () => normalizeMathExpr(data.math_expr || data.formula_text || ''),
    [data.math_expr, data.formula_text]
  );

  const [mode, setMode] = useState<'2d' | '3d'>(
    data.graph_mode === '3d' || parsedInfo.usesY ? '3d' : '2d'
  );
  const [domainRange, setDomainRange] = useState<number>(8);
  const [symmetricY, setSymmetricY] = useState<boolean>(true);
  const [hoverPoint, setHoverPoint] = useState<{ x: number; y: number; sx: number; sy: number } | null>(null);

  // 3D rotation angles (degrees)
  const [yaw, setYaw] = useState<number>(-38);
  const [pitch, setPitch] = useState<number>(26);
  const dragRef = useRef<{ active: boolean; x: number; y: number; yaw: number; pitch: number }>({
    active: false,
    x: 0,
    y: 0,
    yaw: -38,
    pitch: 26,
  });

  const compiledExpr = useMemo(() => {
    if (!parsedInfo.expr) return null;
    try {
      return math.compile(parsedInfo.expr);
    } catch {
      return null;
    }
  }, [parsedInfo.expr]);

  // ---------------- 2D SAMPLING ----------------
  const sample2D = useMemo(() => {
    const pts: Array<{ x: number; y: number | null }> = [];
    const sampleCount = 140;
    if (compiledExpr) {
      for (let i = 0; i <= sampleCount; i++) {
        const vx = -domainRange + (2 * domainRange * i) / sampleCount;
        try {
          const val = compiledExpr.evaluate({ x: vx, y: 0 });
          if (typeof val === 'number' && Number.isFinite(val) && Math.abs(val) < 1e5) {
            pts.push({ x: vx, y: val });
          } else {
            pts.push({ x: vx, y: null });
          }
        } catch {
          pts.push({ x: vx, y: null });
        }
      }
    } else if (Array.isArray(data.labels) && data.series) {
      const rawSeries = Array.isArray(data.series) && typeof data.series[0] === 'number'
        ? (data.series as number[])
        : ((data.series as Array<{ data: number[] }>)[0]?.data ?? []);
      data.labels.forEach((lbl, idx) => {
        const vx = Number(lbl);
        const vy = Number(rawSeries[idx]);
        if (Number.isFinite(vx) && Number.isFinite(vy)) {
          pts.push({ x: vx, y: vy });
        }
      });
    }

    const validY = pts.map((p) => p.y).filter((v): v is number => v !== null);
    let rawMinY = validY.length ? Math.min(...validY) : -domainRange;
    let rawMaxY = validY.length ? Math.max(...validY) : domainRange;

    // Ensure negative (-y) AND positive (+y) regions + (0,0) origin remain visible
    let yMin = Math.min(rawMinY, 0);
    let yMax = Math.max(rawMaxY, 0);
    if (yMax - yMin < 1e-4) {
      yMin -= 4;
      yMax += 4;
    }
    const span = yMax - yMin;
    yMin -= span * 0.14;
    yMax += span * 0.14;

    if (symmetricY) {
      const absBound = Math.max(Math.abs(yMin), Math.abs(yMax), 2);
      yMin = -absBound;
      yMax = absBound;
    } else {
      yMin = Math.min(yMin, -Math.max(1.5, span * 0.22));
      yMax = Math.max(yMax, Math.max(1.5, span * 0.22));
    }

    // Approximate x-intercepts (roots) and y(0)
    const roots: number[] = [];
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1];
      const b = pts[i];
      if (a.y !== null && b.y !== null) {
        if (Math.abs(a.y) < 1e-3 && (roots.length === 0 || Math.abs(a.x - roots[roots.length - 1]) > 0.35)) {
          roots.push(Number(a.x.toFixed(2)));
        } else if ((a.y < 0 && b.y > 0) || (a.y > 0 && b.y < 0)) {
          const rx = a.x - (a.y * (b.x - a.x)) / (b.y - a.y);
          if (Math.abs(rx) <= domainRange && (roots.length === 0 || Math.abs(rx - roots[roots.length - 1]) > 0.35)) {
            roots.push(Number(rx.toFixed(2)));
          }
        }
      }
    }

    let yZero: number | null = null;
    if (compiledExpr) {
      try {
        const y0 = compiledExpr.evaluate({ x: 0, y: 0 });
        if (typeof y0 === 'number' && Number.isFinite(y0)) yZero = Number(y0.toFixed(3));
      } catch {
        yZero = null;
      }
    }

    return {
      pts,
      xMin: -domainRange,
      xMax: domainRange,
      yMin,
      yMax,
      minVal: validY.length ? Number(rawMinY.toFixed(3)) : null,
      maxVal: validY.length ? Number(rawMaxY.toFixed(3)) : null,
      yZero,
      roots: roots.slice(0, 4),
    };
  }, [compiledExpr, data.labels, data.series, domainRange, symmetricY]);

  // ---------------- 3D SAMPLING ----------------
  const sample3D = useMemo(() => {
    if (mode !== '3d') return null;
    const gridN = 16;
    const grid: Array<Array<{ x: number; y: number; z: number } | null>> = [];
    let zMin = Infinity;
    let zMax = -Infinity;

    for (let i = 0; i <= gridN; i++) {
      const row: Array<{ x: number; y: number; z: number } | null> = [];
      const vx = -domainRange + (2 * domainRange * i) / gridN;
      for (let j = 0; j <= gridN; j++) {
        const vy = -domainRange + (2 * domainRange * j) / gridN;
        let vz: number | null = null;
        if (compiledExpr) {
          try {
            const val = compiledExpr.evaluate({ x: vx, y: vy });
            if (typeof val === 'number' && Number.isFinite(val) && Math.abs(val) < 1e4) {
              vz = val;
            }
          } catch {
            vz = null;
          }
        }
        if (vz !== null) {
          zMin = Math.min(zMin, vz);
          zMax = Math.max(zMax, vz);
          row.push({ x: vx, y: vy, z: vz });
        } else {
          row.push(null);
        }
      }
      grid.push(row);
    }

    if (!Number.isFinite(zMin) || !Number.isFinite(zMax)) {
      zMin = -domainRange;
      zMax = domainRange;
    }
    const zAbs = Math.max(Math.abs(zMin), Math.abs(zMax), 1);

    const yawRad = (yaw * Math.PI) / 180;
    const pitchRad = (pitch * Math.PI) / 180;
    const cosY = Math.cos(yawRad);
    const sinY = Math.sin(yawRad);
    const cosP = Math.cos(pitchRad);
    const sinP = Math.sin(pitchRad);

    const cx = 190;
    const cy = 122;
    const scale3D = 76;

    const project = (wx: number, wy: number, wz: number) => {
      // Normalize coordinates to [-1, 1]
      const nx = wx / domainRange;
      const ny = wy / domainRange;
      const nz = wz / zAbs;

      // Rotate around Z (azimuth), then tilt (pitch) so Z points up
      const rx = nx * cosY - ny * sinY;
      const ry = nx * sinY + ny * cosY;
      const rz = nz;

      const py = ry * cosP - rz * sinP;
      const pz = ry * sinP + rz * cosP;
      const depth = py;
      const persp = 3.6 / (3.6 - depth * 0.75);
      return {
        sx: cx + rx * scale3D * persp,
        sy: cy - pz * scale3D * persp,
        depth,
        nz,
      };
    };

    // Build quads sorted back-to-front
    const quads: Array<{ points: string; fill: string; depth: number }> = [];
    for (let i = 0; i < gridN; i++) {
      for (let j = 0; j < gridN; j++) {
        const p00 = grid[i][j];
        const p10 = grid[i + 1][j];
        const p11 = grid[i + 1][j + 1];
        const p01 = grid[i][j + 1];
        if (!p00 || !p10 || !p11 || !p01) continue;

        const q00 = project(p00.x, p00.y, p00.z);
        const q10 = project(p10.x, p10.y, p10.z);
        const q11 = project(p11.x, p11.y, p11.z);
        const q01 = project(p01.x, p01.y, p01.z);
        const avgDepth = (q00.depth + q10.depth + q11.depth + q01.depth) / 4;
        const avgNormZ = ((q00.nz + q10.nz + q11.nz + q01.nz) / 4 + 1) / 2; // 0..1

        const hue = Math.round(255 - avgNormZ * 105); // 255 indigo -> 150 emerald/cyan
        const light = Math.round(34 + avgNormZ * 24);
        quads.push({
          points: `${q00.sx.toFixed(1)},${q00.sy.toFixed(1)} ${q10.sx.toFixed(1)},${q10.sy.toFixed(1)} ${q11.sx.toFixed(1)},${q11.sy.toFixed(1)} ${q01.sx.toFixed(1)},${q01.sy.toFixed(1)}`,
          fill: `hsla(${hue}, 78%, ${light}%, 0.78)`,
          depth: avgDepth,
        });
      }
    }
    quads.sort((a, b) => a.depth - b.depth);

    const origin = project(0, 0, 0);
    const axisExt = domainRange * 1.15;
    const zExt = zAbs * 1.15;
    const xNeg = project(-axisExt, 0, 0);
    const xPos = project(axisExt, 0, 0);
    const yNeg = project(0, -axisExt, 0);
    const yPos = project(0, axisExt, 0);
    const zNeg = project(0, 0, -zExt);
    const zPos = project(0, 0, zExt);

    // Subtle z=0 reference floor grid lines
    const floorLines: Array<{ x1: number; y1: number; x2: number; y2: number }> = [];
    for (let k = -4; k <= 4; k++) {
      const coord = (k / 4) * domainRange;
      const a = project(coord, -domainRange, 0);
      const b = project(coord, domainRange, 0);
      floorLines.push({ x1: a.sx, y1: a.sy, x2: b.sx, y2: b.sy });
      const c = project(-domainRange, coord, 0);
      const d = project(domainRange, coord, 0);
      floorLines.push({ x1: c.sx, y1: c.sy, x2: d.sx, y2: d.sy });
    }

    return {
      quads,
      floorLines,
      origin,
      axes: [
        { neg: xNeg, pos: xPos, negLabel: `-x`, posLabel: `+x`, color: '#38bdf8' },
        { neg: yNeg, pos: yPos, negLabel: `-y`, posLabel: `+y`, color: '#34d399' },
        { neg: zNeg, pos: zPos, negLabel: `-z`, posLabel: `+z`, color: '#c084fc' },
      ],
      zMin: Number(zMin.toFixed(3)),
      zMax: Number(zMax.toFixed(3)),
    };
  }, [mode, compiledExpr, domainRange, yaw, pitch]);

  // 2D SVG Geometry
  const W = 380;
  const H = 232;
  const padL = 38;
  const padR = 22;
  const padT = 18;
  const padB = 26;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const toSvgX = (wx: number) =>
    padL + ((wx - sample2D.xMin) / (sample2D.xMax - sample2D.xMin || 1)) * plotW;
  const toSvgY = (wy: number) =>
    padT + plotH - ((wy - sample2D.yMin) / (sample2D.yMax - sample2D.yMin || 1)) * plotH;

  const originX = toSvgX(0);
  const originY = toSvgY(0);

  const xStep = niceStep(sample2D.xMax - sample2D.xMin, 6);
  const xTicks: number[] = [];
  for (let t = Math.ceil(sample2D.xMin / xStep) * xStep; t <= sample2D.xMax + 1e-9; t += xStep) {
    xTicks.push(Number(t.toFixed(4)));
  }

  const yStep = niceStep(sample2D.yMax - sample2D.yMin, 5);
  const yTicks: number[] = [];
  for (let t = Math.ceil(sample2D.yMin / yStep) * yStep; t <= sample2D.yMax + 1e-9; t += yStep) {
    yTicks.push(Number(t.toFixed(4)));
  }

  const curvePath = useMemo(() => {
    const ySpan = sample2D.yMax - sample2D.yMin || 1;
    let d = '';
    let prevY: number | null = null;
    for (const p of sample2D.pts) {
      if (p.y === null) {
        prevY = null;
        continue;
      }
      const sx = toSvgX(p.x);
      const sy = toSvgY(p.y);
      const clampedSy = Math.max(padT - 8, Math.min(padT + plotH + 8, sy));
      const jumped = prevY !== null && Math.abs(p.y - prevY) > ySpan * 2.2;
      d += `${prevY === null || jumped ? 'M' : ' L'} ${sx.toFixed(2)} ${clampedSy.toFixed(2)}`;
      prevY = p.y;
    }
    return d.trim();
  }, [sample2D]);

  const handle2DMouseMove = (e: React.MouseEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const scaleX = W / (rect.width || W);
    const scaleY = H / (rect.height || H);
    const svgX = (e.clientX - rect.left) * scaleX;
    const svgY = (e.clientY - rect.top) * scaleY;
    if (svgX < padL || svgX > padL + plotW || svgY < padT || svgY > padT + plotH) {
      setHoverPoint(null);
      return;
    }
    const wx = sample2D.xMin + ((svgX - padL) / plotW) * (sample2D.xMax - sample2D.xMin);
    let wy = sample2D.yMin + ((padT + plotH - svgY) / plotH) * (sample2D.yMax - sample2D.yMin);
    if (compiledExpr) {
      try {
        const evalY = compiledExpr.evaluate({ x: wx, y: 0 });
        if (typeof evalY === 'number' && Number.isFinite(evalY)) {
          wy = evalY;
        }
      } catch {
        // Keep cursor Y
      }
    }
    const snapSy = Math.max(padT, Math.min(padT + plotH, toSvgY(wy)));
    setHoverPoint({ x: wx, y: wy, sx: svgX, sy: snapSy });
  };

  return (
    <div className="flex flex-col h-full gap-2 text-[var(--text-primary)] select-none">
      {/* Compact Interactive Controls */}
      <div className="flex flex-wrap items-center justify-between gap-1.5 text-[10px]">
        <div className="flex items-center gap-1 bg-[var(--input-bg)] p-0.5 rounded-lg border border-[var(--border-subtle)]">
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              setMode('2d');
            }}
            onPointerDown={(e) => e.stopPropagation()}
            className={`px-2 py-0.5 rounded-md font-bold cursor-pointer transition-all ${
              mode === '2d'
                ? 'bg-[var(--accent-primary)] text-[var(--text-inverse)] shadow'
                : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
            }`}
          >
            2D (x, y)
          </button>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              setMode('3d');
            }}
            onPointerDown={(e) => e.stopPropagation()}
            className={`px-2 py-0.5 rounded-md font-bold cursor-pointer flex items-center gap-1 transition-all ${
              mode === '3d'
                ? 'bg-[var(--accent-primary)] text-[var(--text-inverse)] shadow'
                : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
            }`}
          >
            <Box size={11} />
            <span>3D (x, y, z)</span>
          </button>
        </div>

        <div className="flex items-center gap-1">
          {mode === '2d' ? (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                setSymmetricY((v) => !v);
              }}
              onPointerDown={(e) => e.stopPropagation()}
              className={`px-2 py-0.5 rounded-md border text-[10px] font-semibold cursor-pointer ${
                symmetricY
                  ? 'bg-[var(--accent-primary-soft)] text-[var(--accent-primary)] border-[var(--accent-primary)]/40'
                  : 'border-[var(--border-subtle)] text-[var(--text-secondary)]'
              }`}
              title="Toggle symmetric -y/+y scaling"
            >
              ±Axes
            </button>
          ) : (
            <>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setYaw(-38);
                  setPitch(26);
                }}
                onPointerDown={(e) => e.stopPropagation()}
                className="px-1.5 py-0.5 rounded-md border border-[var(--border-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer flex items-center gap-0.5"
                title="Isometric 3D view"
              >
                <Compass size={10} />
                <span>Iso</span>
              </button>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setYaw(0);
                  setPitch(88);
                }}
                onPointerDown={(e) => e.stopPropagation()}
                className="px-1.5 py-0.5 rounded-md border border-[var(--border-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
                title="Top-down XY view"
              >
                Top
              </button>
            </>
          )}

          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              setDomainRange((r) => Math.max(2, Math.round(r / 2)));
            }}
            onPointerDown={(e) => e.stopPropagation()}
            className="p-1 rounded-md border border-[var(--border-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
            title="Zoom in axes"
          >
            <ZoomIn size={11} />
          </button>
          <span className="font-mono text-[10px] text-[var(--text-secondary)] px-1">
            ±{domainRange}
          </span>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              setDomainRange((r) => Math.min(40, r * 2));
            }}
            onPointerDown={(e) => e.stopPropagation()}
            className="p-1 rounded-md border border-[var(--border-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
            title="Zoom out axes"
          >
            <ZoomOut size={11} />
          </button>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              setDomainRange(8);
              setYaw(-38);
              setPitch(26);
              setSymmetricY(true);
            }}
            onPointerDown={(e) => e.stopPropagation()}
            className="p-1 rounded-md border border-[var(--border-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
            title="Reset axes & view"
          >
            <RotateCcw size={11} />
          </button>
        </div>
      </div>

      {/* Interactive Plot Area */}
      <div className="flex-1 min-h-0 bg-[var(--card-bg)] rounded-xl border border-[var(--border-subtle)] p-1.5 relative overflow-hidden">
        {mode === '2d' ? (
          <svg
            viewBox={`0 0 ${W} ${H}`}
            className="w-full h-full select-none"
            onMouseMove={handle2DMouseMove}
            onMouseLeave={() => setHoverPoint(null)}
            onPointerDown={(e) => e.stopPropagation()}
          >
            <defs>
              <clipPath id="math-plot-clip">
                <rect x={padL} y={padT} width={plotW} height={plotH} />
              </clipPath>
            </defs>

            {/* Grid Lines */}
            {xTicks.map((t) => {
              const sx = toSvgX(t);
              if (sx < padL || sx > padL + plotW) return null;
              return (
                <g key={`xg-${t}`}>
                  <line
                    x1={sx}
                    y1={padT}
                    x2={sx}
                    y2={padT + plotH}
                    stroke="var(--border-subtle)"
                    strokeWidth={0.8}
                    strokeDasharray="3 3"
                  />
                  {Math.abs(t) > 1e-9 && (
                    <text
                      x={sx}
                      y={padT + plotH + 14}
                      textAnchor="middle"
                      fontSize="9"
                      fill="var(--text-secondary)"
                      fontFamily="monospace"
                    >
                      {formatTick(t)}
                    </text>
                  )}
                </g>
              );
            })}

            {yTicks.map((t) => {
              const sy = toSvgY(t);
              if (sy < padT || sy > padT + plotH) return null;
              return (
                <g key={`yg-${t}`}>
                  <line
                    x1={padL}
                    y1={sy}
                    x2={padL + plotW}
                    y2={sy}
                    stroke="var(--border-subtle)"
                    strokeWidth={0.8}
                    strokeDasharray="3 3"
                  />
                  {Math.abs(t) > 1e-9 && (
                    <text
                      x={padL - 5}
                      y={sy + 3}
                      textAnchor="end"
                      fontSize="9"
                      fill="var(--text-secondary)"
                      fontFamily="monospace"
                    >
                      {formatTick(t)}
                    </text>
                  )}
                </g>
              );
            })}

            {/* Full 4-Quadrant Cartesian Axes (-x, +x, -y, +y) */}
            {/* Horizontal X Axis */}
            <line
              x1={padL - 6}
              y1={originY}
              x2={padL + plotW + 8}
              y2={originY}
              stroke="#38bdf8"
              strokeWidth={1.6}
            />
            <polygon points={`${padL + plotW + 10},${originY} ${padL + plotW + 3},${originY - 3.5} ${padL + plotW + 3},${originY + 3.5}`} fill="#38bdf8" />
            <polygon points={`${padL - 8},${originY} ${padL - 1},${originY - 3.5} ${padL - 1},${originY + 3.5}`} fill="#38bdf8" />
            <text x={padL + plotW + 11} y={originY - 6} fontSize="10" fontWeight="800" fill="#38bdf8">+x</text>
            <text x={padL - 2} y={originY - 6} textAnchor="end" fontSize="10" fontWeight="800" fill="#38bdf8">-x</text>

            {/* Vertical Y Axis */}
            <line
              x1={originX}
              y1={padT - 8}
              x2={originX}
              y2={padT + plotH + 8}
              stroke="#34d399"
              strokeWidth={1.6}
            />
            <polygon points={`${originX},${padT - 10} ${originX - 3.5},${padT - 3} ${originX + 3.5},${padT - 3}`} fill="#34d399" />
            <polygon points={`${originX},${padT + plotH + 10} ${originX - 3.5},${padT + plotH + 3} ${originX + 3.5},${padT + plotH + 3}`} fill="#34d399" />
            <text x={originX + 6} y={padT - 2} fontSize="10" fontWeight="800" fill="#34d399">+y</text>
            <text x={originX + 6} y={padT + plotH + 11} fontSize="10" fontWeight="800" fill="#34d399">-y</text>

            {/* Origin (0, 0) */}
            <circle cx={originX} cy={originY} r={3} fill="var(--text-primary)" />
            <text x={originX + 5} y={originY + 12} fontSize="9" fontFamily="monospace" fill="var(--text-secondary)">
              0
            </text>

            {/* Plotted Function Curve */}
            <path
              d={curvePath}
              fill="none"
              stroke="var(--accent-primary)"
              strokeWidth={2.5}
              strokeLinecap="round"
              strokeLinejoin="round"
              clipPath="url(#math-plot-clip)"
            />

            {/* Root markers (y = 0 crossings) */}
            {sample2D.roots.map((rx) => (
              <circle
                key={`root-${rx}`}
                cx={toSvgX(rx)}
                cy={originY}
                r={3.5}
                fill="#f59e0b"
                stroke="var(--card-bg)"
                strokeWidth={1}
              />
            ))}

            {/* Hover crosshair */}
            {hoverPoint && (
              <g pointerEvents="none">
                <line x1={hoverPoint.sx} y1={padT} x2={hoverPoint.sx} y2={padT + plotH} stroke="var(--text-secondary)" strokeWidth={0.8} strokeDasharray="2 2" />
                <line x1={padL} y1={hoverPoint.sy} x2={padL + plotW} y2={hoverPoint.sy} stroke="var(--text-secondary)" strokeWidth={0.8} strokeDasharray="2 2" />
                <circle cx={hoverPoint.sx} cy={hoverPoint.sy} r={4.5} fill="var(--accent-primary)" stroke="#fff" strokeWidth={1.5} />
              </g>
            )}
          </svg>
        ) : (
          <svg
            viewBox={`0 0 ${W} ${H}`}
            className="w-full h-full cursor-grab active:cursor-grabbing select-none"
            onPointerDown={(e) => {
              e.stopPropagation();
              dragRef.current = { active: true, x: e.clientX, y: e.clientY, yaw, pitch };
            }}
            onPointerMove={(e) => {
              if (!dragRef.current.active) return;
              const dx = e.clientX - dragRef.current.x;
              const dy = e.clientY - dragRef.current.y;
              setYaw(dragRef.current.yaw + dx * 0.6);
              setPitch(Math.max(-85, Math.min(88, dragRef.current.pitch + dy * 0.5)));
            }}
            onPointerUp={() => {
              dragRef.current.active = false;
            }}
            onPointerLeave={() => {
              dragRef.current.active = false;
            }}
          >
            {/* z = 0 Reference Grid Plane */}
            {sample3D?.floorLines.map((l, idx) => (
              <line
                key={`fl-${idx}`}
                x1={l.x1}
                y1={l.y1}
                x2={l.x2}
                y2={l.y2}
                stroke="var(--border-subtle)"
                strokeWidth={0.7}
                opacity={0.45}
              />
            ))}

            {/* 3D Surface Mesh Quads */}
            {sample3D?.quads.map((q, idx) => (
              <polygon
                key={`q-${idx}`}
                points={q.points}
                fill={q.fill}
                stroke="rgba(255,255,255,0.2)"
                strokeWidth={0.55}
              />
            ))}

            {/* Full 3D Axes (+x, -x, +y, -y, +z, -z) */}
            {sample3D?.axes.map((ax, idx) => (
              <g key={`ax3-${idx}`}>
                <line
                  x1={ax.neg.sx}
                  y1={ax.neg.sy}
                  x2={ax.pos.sx}
                  y2={ax.pos.sy}
                  stroke={ax.color}
                  strokeWidth={1.6}
                />
                <circle cx={ax.pos.sx} cy={ax.pos.sy} r={2.8} fill={ax.color} />
                <text x={ax.pos.sx + 5} y={ax.pos.sy + 3} fontSize="10" fontWeight="800" fill={ax.color}>
                  {ax.posLabel}
                </text>
                <text x={ax.neg.sx - 6} y={ax.neg.sy + 3} textAnchor="end" fontSize="10" fontWeight="700" fill={ax.color} opacity={0.85}>
                  {ax.negLabel}
                </text>
              </g>
            ))}

            {sample3D && (
              <circle cx={sample3D.origin.sx} cy={sample3D.origin.sy} r={3} fill="#fff" />
            )}

            <text x={10} y={H - 8} fontSize="9" fill="var(--text-secondary)" fontFamily="monospace">
              Drag to rotate 3D • Yaw {Math.round(yaw)}° Pitch {Math.round(pitch)}°
            </text>
          </svg>
        )}

        {mode === '2d' && hoverPoint && (
          <div className="absolute top-2 right-2 px-2 py-0.5 rounded-md bg-black/75 text-white text-[10px] font-mono pointer-events-none border border-white/15">
            x: {hoverPoint.x.toFixed(2)}, y: {hoverPoint.y.toFixed(2)}
          </div>
        )}
      </div>

      {/* Coordinate Summary Strip */}
      <div className="flex flex-wrap items-center justify-between gap-2 text-[10px] font-mono text-[var(--text-secondary)] px-1">
        {mode === '2d' ? (
          <>
            <span>
              y(0): <strong className="text-[var(--text-primary)]">{sample2D.yZero ?? 'undef'}</strong>
            </span>
            <span>
              range y: <strong className="text-[var(--text-primary)]">[{sample2D.minVal ?? '—'}, {sample2D.maxVal ?? '—'}]</strong>
            </span>
            <span>
              roots: <strong className="text-amber-400">{sample2D.roots.length > 0 ? sample2D.roots.join(', ') : 'none in view'}</strong>
            </span>
          </>
        ) : (
          <>
            <span>
              axes: <strong className="text-sky-400">±x</strong> <strong className="text-emerald-400">±y</strong> <strong className="text-purple-400">±z</strong>
            </span>
            <span>
              z range: <strong className="text-[var(--text-primary)]">[{sample3D?.zMin ?? '—'}, {sample3D?.zMax ?? '—'}]</strong>
            </span>
          </>
        )}
      </div>
    </div>
  );
};

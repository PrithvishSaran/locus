import { useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ChartNode } from "../../shared/ui-spec";
import { tryEvaluate, type Env } from "../../shared/expr";
import { niceTicks, tickLabel } from "./format";

const H = 236;
const PAD = { top: 12, right: 56, bottom: 30, left: 48 };
const SERIES = (i: number) => `var(--series-${(i % 8) + 1})`;

interface Series {
  name: string;
  points: { x: number | string; y: number | null }[];
}

/** Turns the spec (data arrays, [x,y] pairs or formulas of x) into plain series. */
function resolve(n: ChartNode, env: Env): { series: Series[]; categories: (string | number)[]; numericX: boolean } {
  const fromRange = n.xRange && n.series.some((s) => s.expr);
  let xs: (string | number)[] = n.x ?? [];
  if (fromRange) {
    const { from, to } = n.xRange!;
    const steps = Math.max(2, n.xRange!.steps ?? 50);
    xs = Array.from({ length: steps }, (_, i) => Math.round((from + ((to - from) * i) / (steps - 1)) * 1e6) / 1e6);
  }
  const series: Series[] = (n.series ?? []).filter((s) => s && s.name !== undefined).map((s) => {
    if (s.expr) {
      return {
        name: s.name,
        points: xs.map((x) => {
          const r = tryEvaluate(s.expr!, { ...env, x: Number(x) });
          return { x, y: r.ok && typeof r.value === "number" && Number.isFinite(r.value) ? r.value : null };
        }),
      };
    }
    const data = s.data ?? [];
    const isPair = (d: unknown): d is [number, number] => Array.isArray(d);
    if (data.some(isPair)) return { name: s.name, points: data.filter(isPair).map(([x, y]) => ({ x, y })) };
    return { name: s.name, points: data.map((y, i) => ({ x: xs[i] ?? i + 1, y: typeof y === "number" ? y : null })) };
  });
  const numericX = n.kind === "scatter" || (!!fromRange && n.kind !== "bar");
  const categories = numericX ? [] : xs.length ? xs : (series[0]?.points.map((p) => p.x) ?? []);
  return { series, categories, numericX };
}

export function Chart({ node, env }: { node: ChartNode; env: Env }) {
  const wrap = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(560);
  const [hover, setHover] = useState<number | null>(null);
  const [table, setTable] = useState(false);
  // The figure is rendered in every state, so the ref exists on mount; measure before the first paint, then follow resizes.
  useLayoutEffect(() => {
    const el = wrap.current;
    if (!el) return;
    const measure = (w: number) => setWidth(Math.max(240, Math.floor(w)));
    measure(el.clientWidth);
    const ro = new ResizeObserver(([e]) => measure(e.contentRect.width));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const { series, categories, numericX } = useMemo(() => resolve(node, env), [node, env]);
  const unit = node.unit ? ` ${node.unit}` : "";
  const multi = series.length > 1;

  if (!series.length)
    return (
      <figure className="s-chart" ref={wrap}>
        <p className="s-chart--empty">Waiting for data…</p>
      </figure>
    );

  return (
    <figure className="s-chart" ref={wrap}>
      <figcaption className="s-chart__head">
        {node.title && <span className="s-chart__title">{node.title}</span>}
        <button type="button" className="ghost small" onClick={() => setTable((t) => !t)} aria-pressed={table}>
          {table ? "Show chart" : "Show data"}
        </button>
      </figcaption>
      {multi && node.kind !== "pie" && (
        <ul className="s-legend">
          {series.map((s, i) => (
            <li key={s.name + i}>
              <i style={{ background: SERIES(i) }} />
              {s.name}
            </li>
          ))}
        </ul>
      )}
      {table ? (
        <DataTable series={series} categories={categories} numericX={numericX} xLabel={node.xLabel} unit={node.unit} />
      ) : node.kind === "pie" ? (
        <Pie series={series[0]} width={width} unit={unit} />
      ) : (
        <Plot node={node} series={series} categories={categories} numericX={numericX} width={width} hover={hover} setHover={setHover} unit={unit} />
      )}
      {(node.source || node.yLabel) && (
        <p className="s-chart__note">
          {node.yLabel && <span>{node.yLabel}. </span>}
          {node.source && <span>Source: {node.source}</span>}
        </p>
      )}
    </figure>
  );
}

function Plot(props: {
  node: ChartNode;
  series: Series[];
  categories: (string | number)[];
  numericX: boolean;
  width: number;
  hover: number | null;
  setHover: (i: number | null) => void;
  unit: string;
}) {
  const { node, series, categories, numericX, width, hover, setHover, unit } = props;
  const kind = node.kind;
  const stacked = !!node.stacked && kind === "bar";
  const bottom = node.xLabel ? PAD.bottom + 16 : PAD.bottom;
  const tickY = H - bottom + 20;
  const innerW = width - PAD.left - PAD.right;
  const innerH = H - PAD.top - bottom;
  const n = numericX ? Math.max(...series.map((s) => s.points.length)) : categories.length;

  const ys: number[] = [];
  if (stacked)
    for (let i = 0; i < n; i++) {
      let pos = 0;
      let neg = 0;
      for (const s of series) {
        const y = s.points[i]?.y ?? 0;
        if (y >= 0) pos += y;
        else neg += y;
      }
      ys.push(pos, neg);
    }
  else for (const s of series) for (const p of s.points) if (p.y !== null) ys.push(p.y);
  const yMin = Math.min(0, ...ys);
  const yMax = Math.max(0, ...ys);
  const ticks = niceTicks(yMin, yMax);
  const lo = ticks[0];
  const hi = ticks[ticks.length - 1];
  const yScale = (v: number) => PAD.top + innerH - ((v - lo) / (hi - lo || 1)) * innerH;
  const maxAbs = Math.max(Math.abs(lo), Math.abs(hi));

  const xsNum = numericX ? series.flatMap((s) => s.points.map((p) => Number(p.x))) : [];
  const xTicks = numericX ? niceTicks(Math.min(...xsNum), Math.max(...xsNum), Math.max(2, Math.floor(innerW / 90))) : [];
  const xMin = xTicks[0] ?? 0;
  const xMax = xTicks[xTicks.length - 1] ?? 1;
  const xNum = (v: number) => PAD.left + ((v - xMin) / (xMax - xMin || 1)) * innerW;
  const band = innerW / Math.max(1, n);
  const xCat = (i: number) => PAD.left + band * (i + 0.5);
  const xAt = (s: Series, i: number) => (numericX ? xNum(Number(s.points[i].x)) : xCat(i));

  const labelEvery = Math.max(1, Math.ceil((n * 64) / innerW));
  const baseline = yScale(0);

  const onMove = (e: React.PointerEvent<SVGRectElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const x = ((e.clientX - rect.left) / rect.width) * width;
    if (numericX) {
      const pts = series[0].points;
      let best = 0;
      for (let i = 1; i < pts.length; i++) if (Math.abs(xNum(Number(pts[i].x)) - x) < Math.abs(xNum(Number(pts[best].x)) - x)) best = i;
      setHover(best);
    } else setHover(Math.min(n - 1, Math.max(0, Math.floor((x - PAD.left) / band))));
  };
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowRight") setHover(Math.min(n - 1, (hover ?? -1) + 1));
    else if (e.key === "ArrowLeft") setHover(Math.max(0, (hover ?? n) - 1));
    else if (e.key === "Escape") setHover(null);
    else return;
    e.preventDefault();
  };

  // Direct end labels only when the line ends sit well apart (else the legend carries identity).
  const ends = kind !== "bar" && series.length <= 4 ? series.map((s, i) => ({ i, y: lastY(s) })).filter((e) => e.y !== null) : [];
  const endYs = ends.map((e) => yScale(e.y!)).sort((a, b) => a - b);
  const endLabels = ends.length > 0 && endYs.every((y, i) => i === 0 || y - endYs[i - 1] > 14);

  const hoverX = hover !== null ? (numericX ? xNum(Number(series[0].points[hover]?.x ?? 0)) : xCat(hover)) : null;
  const xValue = hover !== null ? (numericX ? series[0].points[hover]?.x : categories[hover]) : null;

  return (
    <div className="s-plot">
      <svg width={width} height={H} role="img" aria-label={node.title ?? `${kind} chart`} tabIndex={0} onKeyDown={onKey} onBlur={() => setHover(null)}>
        {ticks.map((t) => (
          <g key={t}>
            <line className={t === 0 ? "axis" : "grid"} x1={PAD.left} x2={width - PAD.right} y1={yScale(t)} y2={yScale(t)} />
            <text className="tick" x={PAD.left - 8} y={yScale(t)} dy="0.32em" textAnchor="end">
              {tickLabel(t, maxAbs)}
            </text>
          </g>
        ))}
        {numericX
          ? xTicks.map((t) => (
              <text key={t} className="tick" x={xNum(t)} y={tickY} textAnchor="middle">
                {tickLabel(t, Math.max(Math.abs(xMin), Math.abs(xMax)))}
              </text>
            ))
          : categories.map((c, i) =>
              i % labelEvery === 0 ? (
                <text key={i} className="tick" x={xCat(i)} y={tickY} textAnchor="middle">
                  {String(c).length > 12 ? `${String(c).slice(0, 11)}…` : String(c)}
                </text>
              ) : null,
            )}
        {node.xLabel && (
          <text className="tick" x={PAD.left + innerW / 2} y={H - 6} textAnchor="middle">
            {node.xLabel}
          </text>
        )}

        {kind === "bar" &&
          (() => {
            const groups = stacked ? 1 : series.length;
            const gap = 2;
            const thick = Math.min(24, (band * 0.72 - gap * (groups - 1)) / groups);
            const total = thick * groups + gap * (groups - 1);
            const out: React.ReactNode[] = [];
            for (let i = 0; i < n; i++) {
              let pos = 0;
              let neg = 0;
              series.forEach((s, si) => {
                const y = s.points[i]?.y;
                if (y === null || y === undefined) return;
                const x0 = stacked ? xCat(i) - thick / 2 : xCat(i) - total / 2 + si * (thick + gap);
                let from = 0;
                if (stacked) {
                  from = y >= 0 ? pos : neg;
                  if (y >= 0) pos += y;
                  else neg += y;
                }
                const yA = yScale(from);
                const yB = yScale(from + y);
                const top = Math.min(yA, yB);
                const h = Math.max(1, Math.abs(yB - yA) - (stacked && si > 0 ? gap : 0));
                const isEnd = !stacked || si === series.length - 1;
                out.push(<path key={`${i}-${si}`} d={barPath(x0, top, thick, h, y >= 0, isEnd ? 4 : 0)} fill={SERIES(si)} opacity={hover === null || hover === i ? 1 : 0.45} />);
              });
            }
            return out;
          })()}

        {(kind === "line" || kind === "area") &&
          series.map((s, si) => {
            const pts = s.points.map((p, i) => (p.y === null ? null : ([xAt(s, i), yScale(p.y)] as const)));
            const d = linePath(pts);
            const valid = pts.filter((p): p is readonly [number, number] => p !== null);
            const lastPt = valid[valid.length - 1];
            return (
              <g key={si}>
                {kind === "area" && valid.length > 1 && (
                  <path d={`${d} L ${valid[valid.length - 1][0]} ${baseline} L ${valid[0][0]} ${baseline} Z`} fill={SERIES(si)} opacity={0.1} />
                )}
                <path d={d} fill="none" stroke={SERIES(si)} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
                {lastPt && <circle cx={lastPt[0]} cy={lastPt[1]} r={4} fill={SERIES(si)} className="ring" />}
                {endLabels && lastPt && (
                  <text className="end-label" x={lastPt[0] + 8} y={lastPt[1]} dy="0.32em">
                    {series.length > 1 ? s.name : formatShort(lastY(s)!, unit)}
                  </text>
                )}
              </g>
            );
          })}

        {kind === "scatter" &&
          series.slice(0, 3).map((s, si) =>
            s.points.map((p, i) => (p.y === null ? null : <circle key={`${si}-${i}`} cx={xNum(Number(p.x))} cy={yScale(p.y)} r={4} fill={SERIES(si)} className="ring" />)),
          )}

        {hoverX !== null && kind !== "bar" && kind !== "scatter" && <line className="crosshair" x1={hoverX} x2={hoverX} y1={PAD.top} y2={PAD.top + innerH} />}
        {hover !== null &&
          (kind === "line" || kind === "area") &&
          series.map((s, si) => {
            const y = s.points[hover]?.y;
            return y === null || y === undefined ? null : <circle key={si} cx={hoverX!} cy={yScale(y)} r={4} fill={SERIES(si)} className="ring" />;
          })}
        <rect x={PAD.left} y={PAD.top} width={innerW} height={innerH} fill="transparent" onPointerMove={onMove} onPointerLeave={() => setHover(null)} />
      </svg>
      {hover !== null && hoverX !== null && (
        <div className="s-tip" style={{ left: Math.min(Math.max(hoverX, 80), width - 80), top: PAD.top }} role="status">
          <strong>{String(xValue ?? "")}</strong>
          {series.map((s, si) => {
            const y = s.points[hover]?.y;
            return (
              <span key={si}>
                <i style={{ background: SERIES(si) }} />
                {s.name}: {y === null || y === undefined ? "—" : formatShort(y, unit)}
              </span>
            );
          })}
        </div>
      )}
    </div>
  );
}

function lastY(s: Series): number | null {
  for (let i = s.points.length - 1; i >= 0; i--) if (s.points[i].y !== null) return s.points[i].y;
  return null;
}

function formatShort(v: number, unit: string) {
  return `${new Intl.NumberFormat(undefined, { maximumFractionDigits: Math.abs(v) < 10 ? 2 : 0, notation: Math.abs(v) >= 100_000 ? "compact" : "standard" }).format(v)}${unit}`;
}

function linePath(pts: (readonly [number, number] | null)[]): string {
  let d = "";
  let pen = false;
  for (const p of pts) {
    if (!p) {
      pen = false;
      continue;
    }
    d += `${pen ? "L" : "M"} ${p[0].toFixed(1)} ${p[1].toFixed(1)} `;
    pen = true;
  }
  return d.trim();
}

/** A bar with a 4px rounded data-end and a square base. */
function barPath(x: number, y: number, w: number, h: number, up: boolean, r: number): string {
  const rr = Math.min(r, w / 2, h);
  if (rr <= 0) return `M ${x} ${y} h ${w} v ${h} h ${-w} Z`;
  if (up) return `M ${x} ${y + h} V ${y + rr} Q ${x} ${y} ${x + rr} ${y} H ${x + w - rr} Q ${x + w} ${y} ${x + w} ${y + rr} V ${y + h} Z`;
  return `M ${x} ${y} H ${x + w} V ${y + h - rr} Q ${x + w} ${y + h} ${x + w - rr} ${y + h} H ${x + rr} Q ${x} ${y + h} ${x} ${y + h - rr} Z`;
}

function Pie({ series, width, unit }: { series: Series; width: number; unit: string }) {
  const [hover, setHover] = useState<number | null>(null);
  const raw = series.points.filter((p) => p.y !== null && p.y > 0) as { x: string | number; y: number }[];
  // Past six parts, the smallest fold into "Other".
  const sorted = [...raw].sort((a, b) => b.y - a.y);
  const slices = sorted.length > 6 ? [...sorted.slice(0, 5), { x: "Other", y: sorted.slice(5).reduce((s, p) => s + p.y, 0) }] : sorted;
  const total = slices.reduce((s, p) => s + p.y, 0) || 1;
  const size = Math.min(200, width * 0.45);
  const r = size / 2;
  let angle = -Math.PI / 2;
  return (
    <div className="s-pie">
      <svg width={size} height={size} viewBox={`${-r} ${-r} ${size} ${size}`} role="img" aria-label={series.name}>
        {slices.map((p, i) => {
          const a0 = angle;
          const a1 = angle + (p.y / total) * Math.PI * 2;
          angle = a1;
          const large = a1 - a0 > Math.PI ? 1 : 0;
          const ro = r - 2;
          const ri = r * 0.58;
          const d =
            slices.length === 1
              ? `M ${ro} 0 A ${ro} ${ro} 0 1 1 ${-ro} 0 A ${ro} ${ro} 0 1 1 ${ro} 0 M ${ri} 0 A ${ri} ${ri} 0 1 0 ${-ri} 0 A ${ri} ${ri} 0 1 0 ${ri} 0 Z`
              : `M ${Math.cos(a0) * ro} ${Math.sin(a0) * ro} A ${ro} ${ro} 0 ${large} 1 ${Math.cos(a1) * ro} ${Math.sin(a1) * ro} L ${Math.cos(a1) * ri} ${Math.sin(a1) * ri} A ${ri} ${ri} 0 ${large} 0 ${Math.cos(a0) * ri} ${Math.sin(a0) * ri} Z`;
          return <path key={i} d={d} fill={SERIES(i)} className="slice" opacity={hover === null || hover === i ? 1 : 0.45} onPointerEnter={() => setHover(i)} onPointerLeave={() => setHover(null)} />;
        })}
      </svg>
      <ul className="s-pie__legend">
        {slices.map((p, i) => (
          <li key={i} className={hover === i ? "on" : ""} onPointerEnter={() => setHover(i)} onPointerLeave={() => setHover(null)}>
            <i style={{ background: SERIES(i) }} />
            <span>{String(p.x)}</span>
            <b>{formatShort(p.y, unit)}</b>
            <em>{Math.round((p.y / total) * 100)}%</em>
          </li>
        ))}
      </ul>
    </div>
  );
}

function DataTable({ series, categories, numericX, xLabel, unit }: { series: Series[]; categories: (string | number)[]; numericX: boolean; xLabel?: string; unit?: string }) {
  const rows = numericX ? series[0].points.map((p) => p.x) : categories;
  return (
    <div className="s-table-wrap">
      <table className="s-table">
        <thead>
          <tr>
            <th>{xLabel ?? ""}</th>
            {series.map((s, i) => (
              <th key={i} className="num">
                {s.name}
                {unit ? ` (${unit})` : ""}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((x, i) => (
            <tr key={i}>
              <td>{String(x)}</td>
              {series.map((s, si) => (
                <td key={si} className="num">
                  {s.points[i]?.y ?? "—"}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

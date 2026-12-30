import type { Value } from "../../shared/expr";

export type Format = "number" | "int" | "fixed1" | "fixed2" | "currency" | "percent";

export function formatValue(v: Value, format: Format | undefined, currency = "USD", unit?: string): string {
  if (typeof v === "boolean") return v ? "Yes" : "No";
  if (typeof v === "string") return unit ? `${v} ${unit}` : v;
  if (!Number.isFinite(v)) return "—";
  let s: string;
  switch (format) {
    case "currency":
      try {
        s = new Intl.NumberFormat(undefined, { style: "currency", currency, maximumFractionDigits: Math.abs(v) >= 1000 ? 0 : 2 }).format(v);
      } catch {
        s = `${v.toFixed(2)} ${currency}`;
      }
      break;
    case "percent":
      s = new Intl.NumberFormat(undefined, { style: "percent", maximumFractionDigits: 1 }).format(v);
      break;
    case "int":
      s = new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 }).format(v);
      break;
    case "fixed1":
      s = new Intl.NumberFormat(undefined, { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(v);
      break;
    case "fixed2":
      s = new Intl.NumberFormat(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(v);
      break;
    default:
      s = new Intl.NumberFormat(undefined, { maximumFractionDigits: Math.abs(v) >= 100 ? 0 : 2 }).format(v);
  }
  return unit ? `${s} ${unit}` : s;
}

/** Axis tick labels: full under 10,000, compact above. */
export function tickLabel(v: number, maxAbs: number): string {
  if (maxAbs >= 10_000) return new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 }).format(v);
  return new Intl.NumberFormat(undefined, { maximumFractionDigits: maxAbs < 10 ? 2 : 0 }).format(v);
}

/** About `count` round ticks covering [min, max]. */
export function niceTicks(min: number, max: number, count = 5): number[] {
  if (min === max) {
    const pad = Math.abs(min) || 1;
    min -= pad;
    max += pad;
  }
  const span = max - min;
  const raw = span / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => span / s <= count) ?? 10 * mag;
  const start = Math.floor(min / step) * step;
  const ticks: number[] = [];
  for (let t = start; t <= max + step * 0.5; t += step) ticks.push(Math.round(t / step) * step);
  if (ticks[ticks.length - 1] < max) ticks.push(ticks[ticks.length - 1] + step);
  return ticks;
}

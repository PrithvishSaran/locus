import { z } from "zod";
import { referencedNames, ExprError, compile } from "./expr";

// The render_ui catalog. Specs are nested trees (children inline, no id references): the OpenUI benchmark traced
// almost every failure of flat id-referenced formats to dangling references, and small models lose that thread first.

const tone = z.enum(["neutral", "info", "success", "warning", "danger"]);
const scalar = z.union([z.string(), z.number()]);
const https = z.string().refine((u) => /^https:\/\//i.test(u), "must be an https:// URL");

export type UiNode =
  | { type: "stack"; children: UiNode[]; gap?: "s" | "m" | "l"; row?: boolean }
  | { type: "grid"; children: UiNode[]; cols?: number }
  | { type: "card"; title?: string; subtitle?: string; children?: UiNode[]; tone?: z.infer<typeof tone> }
  | { type: "tabs"; tabs: { label: string; children: UiNode[] }[] }
  | { type: "divider" }
  | { type: "heading"; text: string; level?: number }
  | { type: "text"; md: string }
  | { type: "callout"; md: string; title?: string; tone?: z.infer<typeof tone> }
  | { type: "badge"; text: string; tone?: z.infer<typeof tone> }
  | { type: "kv"; items: { k: string; v: string | number }[] }
  | { type: "list"; items: string[]; ordered?: boolean }
  | { type: "steps"; items: { title: string; md?: string }[] }
  | { type: "timeline"; items: { time: string; title: string; md?: string }[] }
  | { type: "code"; code: string; lang?: string }
  | { type: "image"; src: string; alt: string; caption?: string }
  | { type: "link"; url: string; label?: string }
  | { type: "stat"; label: string; value: string | number; delta?: string; trend?: "up" | "down" | "flat"; hint?: string }
  | { type: "progress"; label: string; value: number; max?: number }
  | { type: "table"; columns: string[]; rows: (string | number | null)[][]; caption?: string; source?: string }
  | ChartNode
  | {
      type: "compare";
      items: { name: string; tagline?: string; pros?: string[]; cons?: string[]; verdict?: string; highlight?: boolean }[];
    }
  | InputNode
  | {
      type: "metric";
      label: string;
      expr: string;
      format?: "number" | "int" | "fixed1" | "fixed2" | "currency" | "percent";
      currency?: string;
      unit?: string;
      hint?: string;
    }
  | { type: "button"; label: string; action: "prompt" | "link" | "reset"; prompt?: string; url?: string }
  | { type: "choices"; options: string[]; question?: string };

export interface ChartNode {
  type: "chart";
  kind: "bar" | "line" | "area" | "pie" | "scatter";
  title?: string;
  x?: (string | number)[];
  xRange?: { from: number; to: number; steps?: number };
  series: { name: string; data?: (number | null | [number, number])[]; expr?: string }[];
  unit?: string;
  xLabel?: string;
  yLabel?: string;
  stacked?: boolean;
  source?: string;
}

export interface InputNode {
  type: "input";
  id: string;
  label: string;
  kind?: "number" | "slider" | "text" | "select" | "toggle";
  value?: string | number | boolean;
  min?: number;
  max?: number;
  step?: number;
  options?: string[];
  unit?: string;
}

export const COMPONENT_TYPES = [
  "stack", "grid", "card", "tabs", "divider", "heading", "text", "callout", "badge", "kv", "list", "steps", "timeline",
  "code", "image", "link", "stat", "progress", "table", "chart", "compare", "input", "metric", "button", "choices",
] as const;

const node: z.ZodType<UiNode> = z.lazy(() =>
  z.discriminatedUnion("type", [
    z.object({ type: z.literal("stack"), children: z.array(node), gap: z.enum(["s", "m", "l"]).optional(), row: z.boolean().optional() }),
    z.object({ type: z.literal("grid"), children: z.array(node), cols: z.number().int().min(1).max(4).optional() }),
    z.object({
      type: z.literal("card"),
      title: z.string().optional(),
      subtitle: z.string().optional(),
      children: z.array(node).optional(),
      tone: tone.optional(),
    }),
    z.object({ type: z.literal("tabs"), tabs: z.array(z.object({ label: z.string(), children: z.array(node) })).min(1) }),
    z.object({ type: z.literal("divider") }),
    z.object({ type: z.literal("heading"), text: z.string(), level: z.number().int().min(1).max(3).optional() }),
    z.object({ type: z.literal("text"), md: z.string() }),
    z.object({ type: z.literal("callout"), md: z.string(), title: z.string().optional(), tone: tone.optional() }),
    z.object({ type: z.literal("badge"), text: z.string(), tone: tone.optional() }),
    z.object({ type: z.literal("kv"), items: z.array(z.object({ k: z.string(), v: scalar })) }),
    z.object({ type: z.literal("list"), items: z.array(z.string()), ordered: z.boolean().optional() }),
    z.object({ type: z.literal("steps"), items: z.array(z.object({ title: z.string(), md: z.string().optional() })) }),
    z.object({
      type: z.literal("timeline"),
      items: z.array(z.object({ time: z.string(), title: z.string(), md: z.string().optional() })),
    }),
    z.object({ type: z.literal("code"), code: z.string(), lang: z.string().optional() }),
    z.object({ type: z.literal("image"), src: https, alt: z.string(), caption: z.string().optional() }),
    z.object({ type: z.literal("link"), url: https, label: z.string().optional() }),
    z.object({
      type: z.literal("stat"),
      label: z.string(),
      value: scalar,
      delta: z.string().optional(),
      trend: z.enum(["up", "down", "flat"]).optional(),
      hint: z.string().optional(),
    }),
    z.object({ type: z.literal("progress"), label: z.string(), value: z.number(), max: z.number().positive().optional() }),
    z.object({
      type: z.literal("table"),
      columns: z.array(z.string()).min(1).max(12),
      rows: z.array(z.array(z.union([z.string(), z.number(), z.null()]))).max(200),
      caption: z.string().optional(),
      source: z.string().optional(),
    }),
    z.object({
      type: z.literal("chart"),
      kind: z.enum(["bar", "line", "area", "pie", "scatter"]),
      title: z.string().optional(),
      x: z.array(scalar).optional(),
      xRange: z.object({ from: z.number(), to: z.number(), steps: z.number().int().min(2).max(400).optional() }).optional(),
      series: z
        .array(
          z.object({
            name: z.string(),
            data: z.array(z.union([z.number(), z.null(), z.tuple([z.number(), z.number()])])).optional(),
            expr: z.string().optional(),
          }),
        )
        .min(1)
        .max(8),
      unit: z.string().optional(),
      xLabel: z.string().optional(),
      yLabel: z.string().optional(),
      stacked: z.boolean().optional(),
      source: z.string().optional(),
    }),
    z.object({
      type: z.literal("compare"),
      items: z
        .array(
          z.object({
            name: z.string(),
            tagline: z.string().optional(),
            pros: z.array(z.string()).optional(),
            cons: z.array(z.string()).optional(),
            verdict: z.string().optional(),
            highlight: z.boolean().optional(),
          }),
        )
        .min(1)
        .max(6),
    }),
    z.object({
      type: z.literal("input"),
      id: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "must be an identifier like loan_amount"),
      label: z.string(),
      kind: z.enum(["number", "slider", "text", "select", "toggle"]).optional(),
      value: z.union([z.string(), z.number(), z.boolean()]).optional(),
      min: z.number().optional(),
      max: z.number().optional(),
      step: z.number().positive().optional(),
      options: z.array(z.string()).optional(),
      unit: z.string().optional(),
    }),
    z.object({
      type: z.literal("metric"),
      label: z.string(),
      expr: z.string(),
      format: z.enum(["number", "int", "fixed1", "fixed2", "currency", "percent"]).optional(),
      currency: z.string().length(3).optional(),
      unit: z.string().optional(),
      hint: z.string().optional(),
    }),
    z.object({
      type: z.literal("button"),
      label: z.string(),
      action: z.enum(["prompt", "link", "reset"]),
      prompt: z.string().optional(),
      url: https.optional(),
    }),
    z.object({ type: z.literal("choices"), options: z.array(z.string()).min(1).max(8), question: z.string().optional() }),
  ]),
) as z.ZodType<UiNode>;

export type SurfaceCheck = { ok: true; spec: UiNode; count: number } | { ok: false; errors: string[] };

/** Validates a render_ui spec: shape (zod), then semantics (ids, formulas, placeholders). */
export function validateSurface(raw: unknown): SurfaceCheck {
  const unknownTypes: string[] = [];
  walkRaw(raw, "spec", (n, path) => {
    if (!n || typeof n !== "object" || Array.isArray(n)) {
      unknownTypes.push(`${path}: expected a component object`);
      return;
    }
    const t = (n as { type?: unknown }).type;
    if (typeof t !== "string" || !(COMPONENT_TYPES as readonly string[]).includes(t))
      unknownTypes.push(`${path}: unknown component type ${JSON.stringify(t)} (valid: ${COMPONENT_TYPES.join(", ")})`);
  });
  if (unknownTypes.length) return { ok: false, errors: unknownTypes.slice(0, 6) };

  const parsed = node.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      errors: parsed.error.issues.slice(0, 6).map((i) => `spec${i.path.map((p) => (typeof p === "number" ? `[${p}]` : `.${String(p)}`)).join("")}: ${i.message}`),
    };
  }

  const spec = parsed.data;
  const errors: string[] = [];
  const ids = new Set<string>();
  let count = 0;
  walk(spec, (n) => {
    count++;
    if (n.type === "input") {
      if (ids.has(n.id)) errors.push(`duplicate input id '${n.id}'`);
      ids.add(n.id);
      if (n.kind === "select" && !n.options?.length) errors.push(`input '${n.id}': select needs options`);
    }
  });
  const checkExpr = (expr: string, where: string, extra: string[] = []) => {
    try {
      compile(expr);
      for (const name of referencedNames(expr))
        if (!ids.has(name) && !extra.includes(name)) errors.push(`${where}: '${name}' is not an input id (inputs: ${[...ids].join(", ") || "none"})`);
    } catch (e) {
      errors.push(`${where}: ${e instanceof ExprError ? e.message : String(e)} in "${expr}"`);
    }
  };
  walk(spec, (n) => {
    if (n.type === "metric") checkExpr(n.expr, `metric '${n.label}'`);
    if (n.type === "chart") {
      for (const s of n.series) {
        if (s.expr) {
          if (!n.xRange) errors.push(`chart series '${s.name}': expr needs chart.xRange`);
          checkExpr(s.expr, `chart series '${s.name}'`, ["x"]);
        } else if (!s.data) errors.push(`chart series '${s.name}': needs data or expr`);
      }
    }
    if (n.type === "button") {
      if (n.action === "prompt" && !n.prompt) errors.push(`button '${n.label}': action prompt needs prompt text`);
      if (n.action === "link" && !n.url) errors.push(`button '${n.label}': action link needs url`);
      for (const m of (n.prompt ?? "").matchAll(/\{([A-Za-z_][A-Za-z0-9_]*)\}/g))
        if (!ids.has(m[1])) errors.push(`button '${n.label}': placeholder {${m[1]}} is not an input id`);
    }
  });
  if (count > 400) errors.push(`too many components (${count}); keep a surface under 400`);
  return errors.length ? { ok: false, errors: errors.slice(0, 8) } : { ok: true, spec, count };
}

function childrenOf(n: UiNode): UiNode[] {
  if (n.type === "stack" || n.type === "grid") return n.children;
  if (n.type === "card") return n.children ?? [];
  if (n.type === "tabs") return n.tabs.flatMap((t) => t.children);
  return [];
}

export function walk(n: UiNode, fn: (n: UiNode) => void) {
  fn(n);
  for (const c of childrenOf(n)) walk(c, fn);
}

function walkRaw(n: unknown, path: string, fn: (n: unknown, path: string) => void) {
  fn(n, path);
  if (!n || typeof n !== "object") return;
  const o = n as Record<string, unknown>;
  if (Array.isArray(o.children)) o.children.forEach((c, i) => walkRaw(c, `${path}.children[${i}]`, fn));
  if (o.type === "tabs" && Array.isArray(o.tabs))
    o.tabs.forEach((t, i) => {
      const ch = (t as { children?: unknown })?.children;
      if (Array.isArray(ch)) ch.forEach((c, j) => walkRaw(c, `${path}.tabs[${i}].children[${j}]`, fn));
    });
}

/** Catalog reference for the system prompt. Kept beside the schema so the two cannot drift apart. */
export const UI_CATALOG_REFERENCE = `Components (every node is an object with "type"; containers nest children inline):
layout   stack{children,gap?:s|m|l,row?} grid{children,cols?:1-4} card{title?,subtitle?,children?,tone?} tabs{tabs:[{label,children}]} divider{}
content  heading{text,level?:1-3} text{md} callout{md,title?,tone?} badge{text,tone?} kv{items:[{k,v}]} list{items:[md],ordered?}
         steps{items:[{title,md?}]} timeline{items:[{time,title,md?}]} code{code,lang?} image{src:https,alt,caption?} link{url:https,label?}
data     stat{label,value,delta?,trend?:up|down|flat,hint?} progress{label,value,max?} table{columns:[..],rows:[[..]],caption?,source?}
         chart{kind:bar|line|area|pie|scatter,title?,x?:[labels],series:[{name,data:[n]}],unit?,xLabel?,yLabel?,stacked?,source?}
         compare{items:[{name,tagline?,pros?,cons?,verdict?,highlight?}]}
interact input{id,label,kind?:number|slider|text|select|toggle,value?,min?,max?,step?,options?,unit?}
         metric{label,expr,format?:number|int|fixed1|fixed2|currency|percent,currency?,unit?,hint?}
         chart series may use expr over x instead of data: chart{kind:line,xRange:{from,to,steps?},series:[{name,expr:"p*(1+r/100)^x"}]}
         button{label,action:prompt|link|reset,prompt?:"text with {input_id}",url?} choices{options:[..],question?}
tone: neutral|info|success|warning|danger
format percent expects a fraction (0.15 shows as 15%); currency takes an ISO code in currency (default USD).
expr: + - * / % ^ ( ) comparisons && || ! cond?a:b; functions min max abs round(x,d) floor ceil sqrt pow exp log log10 clamp sum avg pmt(rate,n,pv) fv(rate,n,pmt,pv) if(c,a,b); names = input ids (and x in chart series).`;

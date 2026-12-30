import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { api, debouncedSaver } from "../api";
import { tryEvaluate, type Env, type Value } from "../../shared/expr";
import type { InputNode, UiNode } from "../../shared/ui-spec";
import { formatValue } from "./format";
import { Chart } from "./Chart";
import { highlight, renderInline, renderMarkdown } from "../markdown";

interface Ctx {
  env: Env;
  set: (id: string, v: Value) => void;
  reset: () => void;
  prompt: (text: string) => void;
}

const isNode = (n: unknown): n is UiNode => !!n && typeof n === "object" && typeof (n as { type?: unknown }).type === "string";

function collectInputs(n: unknown, out: Record<string, Value> = {}): Record<string, Value> {
  if (!isNode(n)) return out;
  if (n.type === "input" && n.id) out[n.id] = defaultValue(n);
  const kids = (n as { children?: unknown[] }).children;
  if (Array.isArray(kids)) for (const c of kids) collectInputs(c, out);
  if (n.type === "tabs" && Array.isArray(n.tabs)) for (const t of n.tabs) for (const c of t?.children ?? []) collectInputs(c, out);
  return out;
}

function defaultValue(n: InputNode): Value {
  if (n.value !== undefined) return n.value;
  if (n.kind === "toggle") return false;
  if (n.kind === "select") return n.options?.[0] ?? "";
  if (n.kind === "text") return "";
  return n.min ?? 0;
}

/** A render_ui answer: the catalog drawn with the app's own components. Input values persist per surface. */
export function Surface({ surfaceId, title, spec, live, onPrompt }: { surfaceId: string; title?: string; spec: unknown; live: boolean; onPrompt: (t: string) => void }) {
  const specKey = useMemo(() => JSON.stringify(spec ?? null), [spec]);
  const defaults = useMemo(() => collectInputs(JSON.parse(specKey)), [specKey]);
  const [values, setValues] = useState<Record<string, Value>>({});
  const save = useRef(debouncedSaver(surfaceId));
  const loaded = useRef(false);

  useEffect(() => {
    if (live || loaded.current) return;
    loaded.current = true;
    api
      .uiState(surfaceId)
      .then((s) => {
        const v = s.values;
        if (v && typeof v === "object") setValues(v as Record<string, Value>);
      })
      .catch(() => {});
  }, [surfaceId, live]);

  const env = useMemo<Env>(() => ({ ...defaults, ...values }), [defaults, values]);
  const ctx: Ctx = {
    env,
    set: (id, v) =>
      setValues((prev) => {
        const next = { ...prev, [id]: v };
        save.current({ values: next });
        return next;
      }),
    reset: () => {
      setValues({});
      save.current({ values: {} });
    },
    prompt: onPrompt,
  };

  // A root card names itself; a second heading above it would repeat the title.
  const ownTitle = isNode(spec) && spec.type === "card" && !!spec.title;
  return (
    <section className={`surface${live ? " is-live" : ""}`} aria-label={title ?? "Interactive answer"} aria-busy={live}>
      {title && !ownTitle && <h3 className="surface__title">{title}</h3>}
      {isNode(spec) ? <NodeView n={spec} ctx={ctx} /> : <p className="muted">Building the view…</p>}
    </section>
  );
}

function kids(list: unknown, ctx: Ctx): ReactNode {
  return Array.isArray(list) ? list.map((c, i) => (isNode(c) ? <NodeView key={i} n={c} ctx={ctx} /> : null)) : null;
}

const Md = ({ text, inline }: { text?: string; inline?: boolean }) =>
  text ? <span className={inline ? "md-inline" : "md"} dangerouslySetInnerHTML={{ __html: inline ? renderInline(text) : renderMarkdown(text) }} /> : null;

function NodeView({ n, ctx }: { n: UiNode; ctx: Ctx }): ReactNode {
  switch (n.type) {
    case "stack":
      return <div className={`s-stack gap-${n.gap ?? "m"}${n.row ? " row" : ""}`}>{kids(n.children, ctx)}</div>;
    case "grid":
      return (
        <div className="s-grid" style={{ "--cols": Math.min(4, Math.max(1, n.cols ?? 2)) } as React.CSSProperties}>
          {kids(n.children, ctx)}
        </div>
      );
    case "card":
      return (
        <div className={`s-card tone-${n.tone ?? "neutral"}`}>
          {n.title && <h4>{n.title}</h4>}
          {n.subtitle && <p className="s-sub">{n.subtitle}</p>}
          {kids(n.children, ctx)}
        </div>
      );
    case "tabs":
      return <Tabs n={n} ctx={ctx} />;
    case "divider":
      return <hr className="s-divider" />;
    case "heading": {
      const L = n.level === 1 ? "h3" : n.level === 3 ? "h5" : "h4";
      return <L className="s-heading">{n.text}</L>;
    }
    case "text":
      return <Md text={n.md} />;
    case "callout":
      return (
        <div className={`s-callout tone-${n.tone ?? "info"}`} role="note">
          {n.title && <strong>{n.title}</strong>}
          <Md text={n.md} />
        </div>
      );
    case "badge":
      return <span className={`s-badge tone-${n.tone ?? "neutral"}`}>{n.text}</span>;
    case "kv":
      return (
        <dl className="s-kv">
          {(n.items ?? []).map((it, i) => (
            <div key={i}>
              <dt>{it?.k}</dt>
              <dd>{String(it?.v ?? "")}</dd>
            </div>
          ))}
        </dl>
      );
    case "list": {
      const L = n.ordered ? "ol" : "ul";
      return (
        <L className="s-list">
          {(n.items ?? []).map((it, i) => (
            <li key={i}>
              <Md text={String(it)} inline />
            </li>
          ))}
        </L>
      );
    }
    case "steps":
      return (
        <ol className="s-steps">
          {(n.items ?? []).map((it, i) => (
            <li key={i}>
              <strong>{it?.title}</strong>
              <Md text={it?.md} />
            </li>
          ))}
        </ol>
      );
    case "timeline":
      return (
        <ol className="s-timeline">
          {(n.items ?? []).map((it, i) => (
            <li key={i}>
              <time>{it?.time}</time>
              <div>
                <strong>{it?.title}</strong>
                <Md text={it?.md} />
              </div>
            </li>
          ))}
        </ol>
      );
    case "code":
      return (
        <pre className="s-code">
          <code className="hljs" dangerouslySetInnerHTML={{ __html: highlight(n.code ?? "", n.lang) }} />
        </pre>
      );
    case "image":
      return /^https:\/\//i.test(n.src ?? "") ? (
        <figure className="s-image">
          <img src={n.src} alt={n.alt ?? ""} loading="lazy" referrerPolicy="no-referrer" />
          {n.caption && <figcaption>{n.caption}</figcaption>}
        </figure>
      ) : null;
    case "link":
      return /^https:\/\//i.test(n.url ?? "") ? (
        <a className="s-link" href={n.url} target="_blank" rel="noopener noreferrer">
          {n.label ?? n.url}
        </a>
      ) : null;
    case "stat":
      return (
        <div className="s-stat">
          <span className="s-stat__label">{n.label}</span>
          <span className="s-stat__value">{String(n.value ?? "")}</span>
          {n.delta && (
            <span className={`s-stat__delta trend-${n.trend ?? "flat"}`}>
              {n.trend === "up" ? "▲ " : n.trend === "down" ? "▼ " : ""}
              {n.delta}
            </span>
          )}
          {n.hint && <span className="s-stat__hint">{n.hint}</span>}
        </div>
      );
    case "progress": {
      const max = n.max ?? 100;
      const pct = Math.max(0, Math.min(100, ((n.value ?? 0) / max) * 100));
      return (
        <div className="s-progress">
          <span>{n.label}</span>
          <div className="s-meter" role="progressbar" aria-valuemin={0} aria-valuemax={max} aria-valuenow={n.value} aria-label={n.label}>
            <i style={{ width: `${pct}%` }} />
          </div>
          <span className="num">{Math.round(pct)}%</span>
        </div>
      );
    }
    case "table":
      return <SortTable n={n} />;
    case "chart":
      return n.kind && Array.isArray(n.series) ? <Chart node={n} env={ctx.env} /> : null;
    case "compare":
      return (
        <div className="s-compare">
          {(n.items ?? []).map((it, i) => (
            <div key={i} className={`s-option${it?.highlight ? " is-pick" : ""}`}>
              <div className="s-option__head">
                <h4>{it?.name}</h4>
                {it?.highlight && <span className="s-badge tone-success">Recommended</span>}
              </div>
              {it?.tagline && <p className="s-sub">{it.tagline}</p>}
              {!!it?.pros?.length && (
                <ul className="s-pros" aria-label="Pros">
                  {it.pros.map((p, j) => (
                    <li key={j}>
                      <Md text={p} inline />
                    </li>
                  ))}
                </ul>
              )}
              {!!it?.cons?.length && (
                <ul className="s-cons" aria-label="Cons">
                  {it.cons.map((p, j) => (
                    <li key={j}>
                      <Md text={p} inline />
                    </li>
                  ))}
                </ul>
              )}
              {it?.verdict && <p className="s-verdict">{it.verdict}</p>}
            </div>
          ))}
        </div>
      );
    case "input":
      return <Input n={n} ctx={ctx} />;
    case "metric": {
      const r = n.expr ? tryEvaluate(n.expr, ctx.env) : { ok: false as const, error: "no formula" };
      return (
        <div className="s-metric" title={r.ok ? undefined : r.error}>
          <span className="s-metric__label">{n.label}</span>
          <output className="s-metric__value">{r.ok ? formatValue(r.value, n.format, n.currency, n.unit) : "—"}</output>
          {n.hint && <span className="s-stat__hint">{n.hint}</span>}
        </div>
      );
    }
    case "button":
      return (
        <button
          type="button"
          className={n.action === "prompt" ? "primary" : "ghost"}
          onClick={() => {
            if (n.action === "reset") ctx.reset();
            else if (n.action === "link" && n.url && /^https:\/\//i.test(n.url)) window.open(n.url, "_blank", "noopener,noreferrer");
            else if (n.action === "prompt" && n.prompt) ctx.prompt(n.prompt.replace(/\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, id) => String(ctx.env[id] ?? "")));
          }}
        >
          {n.label}
        </button>
      );
    case "choices":
      return (
        <div className="s-choices">
          {n.question && <p>{n.question}</p>}
          <div className="row-wrap">
            {(n.options ?? []).map((o, i) => (
              <button key={i} type="button" className="chip" onClick={() => ctx.prompt(o)}>
                {o}
              </button>
            ))}
          </div>
        </div>
      );
    default:
      return null;
  }
}

function Tabs({ n, ctx }: { n: Extract<UiNode, { type: "tabs" }>; ctx: Ctx }) {
  const [sel, setSel] = useState(0);
  const tabs = (n.tabs ?? []).filter(Boolean);
  const cur = tabs[Math.min(sel, tabs.length - 1)];
  return (
    <div className="s-tabs">
      <div role="tablist">
        {tabs.map((t, i) => (
          <button key={i} role="tab" type="button" aria-selected={i === sel} onClick={() => setSel(i)}>
            {t.label}
          </button>
        ))}
      </div>
      <div role="tabpanel">{cur && kids(cur.children, ctx)}</div>
    </div>
  );
}

function Input({ n, ctx }: { n: InputNode; ctx: Ctx }) {
  const id = `in-${n.id}-${useRef(Math.random().toString(36).slice(2, 7)).current}`;
  const v = ctx.env[n.id];
  const unit = n.unit ? <span className="unit">{n.unit}</span> : null;
  switch (n.kind) {
    case "slider":
      return (
        <label className="s-input" htmlFor={id}>
          <span className="s-input__label">
            {n.label}
            <output className="num">
              {String(v ?? "")}
              {n.unit ? ` ${n.unit}` : ""}
            </output>
          </span>
          <input id={id} type="range" min={n.min ?? 0} max={n.max ?? 100} step={n.step ?? 1} value={Number(v ?? 0)} onChange={(e) => ctx.set(n.id, e.currentTarget.valueAsNumber)} />
        </label>
      );
    case "select":
      return (
        <label className="s-input" htmlFor={id}>
          <span className="s-input__label">{n.label}</span>
          <select id={id} value={String(v ?? "")} onChange={(e) => ctx.set(n.id, e.currentTarget.value)}>
            {(n.options ?? []).map((o) => (
              <option key={o}>{o}</option>
            ))}
          </select>
        </label>
      );
    case "toggle":
      return (
        <label className="s-toggle" htmlFor={id}>
          <input id={id} type="checkbox" role="switch" checked={!!v} onChange={(e) => ctx.set(n.id, e.currentTarget.checked)} />
          <span>{n.label}</span>
        </label>
      );
    case "text":
      return (
        <label className="s-input" htmlFor={id}>
          <span className="s-input__label">{n.label}</span>
          <input id={id} type="text" value={String(v ?? "")} onChange={(e) => ctx.set(n.id, e.currentTarget.value)} />
        </label>
      );
    default:
      return <NumberInput id={id} n={n} value={v} set={(x) => ctx.set(n.id, x)} unit={unit} />;
  }
}

/** Keeps the typed text while it is not a valid number, and says why instead of computing with NaN. */
function NumberInput({ id, n, value, set, unit }: { id: string; n: InputNode; value: Value | undefined; set: (v: number) => void; unit: ReactNode }) {
  const [text, setText] = useState(String(value ?? ""));
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => setText(String(value ?? "")), [value]);
  return (
    <label className="s-input" htmlFor={id}>
      <span className="s-input__label">{n.label}</span>
      <span className="s-input__field">
        <input
          id={id}
          type="number"
          inputMode="decimal"
          min={n.min}
          max={n.max}
          step={n.step ?? "any"}
          value={text}
          aria-invalid={!!err}
          onChange={(e) => {
            const raw = e.currentTarget.value;
            setText(raw);
            const num = e.currentTarget.valueAsNumber;
            if (raw.trim() === "" || !Number.isFinite(num)) return setErr("Enter a number");
            if (n.min !== undefined && num < n.min) return setErr(`At least ${n.min}`);
            if (n.max !== undefined && num > n.max) return setErr(`At most ${n.max}`);
            setErr(null);
            set(num);
          }}
        />
        {unit}
      </span>
      {err && <span className="s-input__err">{err}</span>}
    </label>
  );
}

function SortTable({ n }: { n: Extract<UiNode, { type: "table" }> }) {
  const [sort, setSort] = useState<{ col: number; dir: 1 | -1 } | null>(null);
  const cols = n.columns ?? [];
  const rows = (n.rows ?? []).filter(Array.isArray);
  const numeric = cols.map((_, c) => rows.length > 0 && rows.every((r) => r[c] === null || r[c] === undefined || typeof r[c] === "number" || /^[-+$€£]?\s?[\d,.]+\s?%?$/.test(String(r[c]).trim())));
  const sorted = sort
    ? [...rows].sort((a, b) => {
        const x = a[sort.col];
        const y = b[sort.col];
        const nx = typeof x === "number" ? x : parseFloat(String(x ?? "").replace(/[^\d.-]/g, ""));
        const ny = typeof y === "number" ? y : parseFloat(String(y ?? "").replace(/[^\d.-]/g, ""));
        const c = numeric[sort.col] && Number.isFinite(nx) && Number.isFinite(ny) ? nx - ny : String(x ?? "").localeCompare(String(y ?? ""));
        return c * sort.dir;
      })
    : rows;
  return (
    <div className="s-table-wrap" tabIndex={0}>
      <table className="s-table">
        {n.caption && <caption>{n.caption}</caption>}
        <thead>
          <tr>
            {cols.map((c, i) => (
              <th key={i} className={numeric[i] ? "num" : ""} aria-sort={sort?.col === i ? (sort.dir === 1 ? "ascending" : "descending") : "none"}>
                <button type="button" onClick={() => setSort((s) => (s?.col === i ? (s.dir === 1 ? { col: i, dir: -1 } : null) : { col: i, dir: 1 }))}>
                  {c}
                  <span aria-hidden="true">{sort?.col === i ? (sort.dir === 1 ? " ↑" : " ↓") : ""}</span>
                </button>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {sorted.map((r, i) => (
            <tr key={i}>
              {cols.map((_, c) => (
                <td key={c} className={numeric[c] ? "num" : ""}>
                  {r[c] === null || r[c] === undefined ? "—" : String(r[c])}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {n.source && <p className="s-chart__note">Source: {n.source}</p>}
    </div>
  );
}

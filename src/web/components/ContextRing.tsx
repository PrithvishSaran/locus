import { useCallback, useEffect, useRef, useState } from "react";
import type { ContextPart, ContextView, ConversationSummary } from "../../shared/protocol";
import { compact, refreshStatus, toast, undoCompact } from "../actions";
import { api } from "../api";
import { useStore } from "../store";
import { when } from "./Artifacts";
import { Ring } from "./Sidebar";

export const tokens = (n: number) => (n < 1000 ? String(n) : n < 100_000 ? `${(n / 1000).toFixed(1)}k` : `${Math.round(n / 1000)}k`);
const share = (n: number) => (n > 0 && n < 0.001 ? "<0.1%" : `${(n * 100).toFixed(1)}%`);

const COLORS: Record<ContextPart["id"], string> = {
  user: "var(--series-1)",
  answers: "var(--series-6)",
  thinking: "var(--series-7)",
  results: "var(--series-2)",
  calls: "color-mix(in srgb, var(--series-2) 55%, var(--surface))",
  files: "var(--series-5)",
  summary: "var(--series-3)",
  skills: "var(--series-8)",
  notes: "var(--series-4)",
  tools: "var(--muted)",
  system: "color-mix(in srgb, var(--muted) 60%, var(--surface))",
};
const STEPS = [40, 50, 60, 70, 80];

/** How full the model's window is, always in sight under the message box. A click shows what fills it. */
export function ContextRing({ conversation }: { conversation: ConversationSummary }) {
  const window = useStore((s) => s.status?.model.contextLength ?? 65536);
  const live = useStore((s) => {
    const run = Object.values(s.runs).find((r) => r.conversationId === conversation.id);
    return run && s.tick >= 0 ? (s.drafts[run.assistantMessageId]?.context ?? null) : null;
  });
  const working = useStore((s) => [s.status?.scheduler.current?.label, ...(s.status?.scheduler.queue.map((q) => q.label) ?? [])].includes("Compacting the conversation"));
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const used = live ?? conversation.contextTokens;
  const full = used / window;

  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => !root.current?.contains(e.target as Node) && setOpen(false);
    globalThis.addEventListener("pointerdown", away);
    return () => globalThis.removeEventListener("pointerdown", away);
  }, [open]);

  const label = `Context: ${Math.round(full * 100)}% used, ${tokens(used)} of ${tokens(window)} tokens${working ? ". Summarizing older messages" : ""}`;
  return (
    <div
      className="ctx"
      ref={root}
      onKeyDown={(e) => {
        if (e.key !== "Escape" || !open) return;
        e.stopPropagation();
        setOpen(false);
        root.current?.querySelector<HTMLElement>(".pick")?.focus();
      }}
    >
      <button type="button" className={`pick ctx__ring${full >= 0.85 ? " is-full" : full >= 0.6 ? " is-high" : ""}`} aria-haspopup="dialog" aria-expanded={open} aria-label={label} title={label} onClick={() => setOpen(!open)}>
        <Ring value={full} busy={working} title={label} />
        {full >= 0.5 && <span className="num">{Math.round(full * 100)}%</span>}
      </button>
      {open && <Details id={conversation.id} seen={`${used}:${working}:${conversation.updatedAt}`} working={working} running={live !== null} close={() => setOpen(false)} />}
    </div>
  );
}

function Details({ id, seen, working, running, close }: { id: string; seen: string; working: boolean; running: boolean; close: () => void }) {
  const [v, setV] = useState<ContextView | null>(null);
  const [focus, setFocus] = useState("");
  const box = useRef<HTMLDivElement>(null);
  const load = useCallback(() => void api.context(id).then(setV, (e) => toast((e as Error).message)), [id]);
  useEffect(load, [load, seen]);
  useEffect(() => box.current?.focus(), []);
  if (!v) return <div className="ctx__box" ref={box} tabIndex={-1} role="dialog" aria-label="Context" />;

  const parts = [...v.parts].sort((a, b) => b.tokens - a.tokens);
  const free = Math.max(0, v.window - v.used);
  const busy = working || v.compacting;
  const little = v.used - v.parts.filter((p) => p.id === "system" || p.id === "tools").reduce((n, p) => n + p.tokens, 0) < 1000;
  return (
    <div className="ctx__box" ref={box} tabIndex={-1} role="dialog" aria-label="Context">
      <h2>Context</h2>
      <p className="ctx__sum">
        <span>{Math.round((v.used / v.window) * 100)}% used</span>
        <span className="muted num" title={v.measured ? "Counted by the model server" : "An estimate until the model reads the conversation again"}>
          {v.measured ? "" : "about "}
          {tokens(v.used)} / {tokens(v.window)}
        </span>
      </p>
      <div className="ctx__bar" aria-hidden="true">
        {parts.map((p) => (
          <i key={p.id} style={{ width: `${(p.tokens / v.window) * 100}%`, background: COLORS[p.id] }} />
        ))}
        {!!v.compactAt && <b style={{ left: `${v.compactAt}%` }} />}
      </div>
      <label className="ctx__auto">
        <span>Summarize older messages at</span>
        <select
          value={v.compactAt}
          onChange={(e) =>
            void api.changeSettings({ "agent.compact_at": Number(e.target.value) }).then(
              () => (load(), void refreshStatus()),
              (x) => toast((x as Error).message),
            )
          }
        >
          {[...new Set([...STEPS, ...(v.compactAt ? [v.compactAt] : [])])].sort((a, b) => a - b).map((n) => (
            <option key={n} value={n}>
              {n}% ({tokens((v.window * n) / 100)})
            </option>
          ))}
          <option value={0}>Only when full</option>
        </select>
      </label>
      <p className="ctx__hint muted">Lower keeps answers fast and focused. The full conversation always stays here for you.</p>
      <ul>
        {parts.map((p) => (
          <li key={p.id}>
            <i style={{ background: COLORS[p.id] }} />
            <span>{p.label}</span>
            <span className="muted num">{tokens(p.tokens)}</span>
            <span className="num">{share(p.tokens / v.window)}</span>
          </li>
        ))}
        <li className="is-free">
          <i />
          <span>Free space</span>
          <span className="muted num">{tokens(free)}</span>
          <span className="num">{share(free / v.window)}</span>
        </li>
      </ul>
      {v.last && (
        <p className="ctx__last muted">
          {v.last.auto ? "Summarized by itself" : "Summarized"} {when(v.last.at).toLowerCase().replace(/^([a-z]{3} \d)/, (x) => x[0].toUpperCase() + x.slice(1))}, {tokens(v.last.before)} to about {tokens(v.last.after)}
          {!running && !busy && (
            <button type="button" className="link" onClick={() => void undoCompact().then(load)}>
              Undo
            </button>
          )}
        </p>
      )}
      {v.failed && !busy && <p className="ctx__last tone-error">Summarizing failed: {v.failed}</p>}
      <form
        className="ctx__now"
        onSubmit={(e) => {
          e.preventDefault();
          void compact(focus.trim() || undefined).then((ok) => ok && (setFocus(""), close()));
        }}
      >
        <input value={focus} onChange={(e) => setFocus(e.target.value)} placeholder="Keep above all… (optional)" aria-label="What the summary should keep above all" maxLength={1000} disabled={busy || running || little} />
        <button type="submit" className="primary small" disabled={busy || running || little} title={little ? "There is little to summarize yet" : running ? "Wait for the reply to finish" : undefined}>
          {busy ? "Summarizing…" : "Compact now"}
        </button>
      </form>
    </div>
  );
}

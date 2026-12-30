import { useStore } from "../store";
import { Ring } from "./Sidebar";
import type { Draft } from "../../shared/reducer";

const fmt = (n: number) => n.toLocaleString();
const k = (n: number) => (n >= 10_000 ? `${(n / 1000).toFixed(n >= 100_000 ? 0 : 1)}k` : fmt(n));

export interface Slot {
  mode: "idle" | "read" | "work" | "wait" | "bg" | "off";
  label: string;
  detail: string;
  cached: number;
  filled: number;
}

/**
 * The model has one inference slot. A line at the end of the conversation says what it is doing for this chat: reading the prompt (the part
 * served from cache in the cool tone, newly read tokens filling in amber), thinking or writing at a measured speed,
 * waiting behind background work, or, when idle, how much of the context window the chat fills.
 */
export function useSlot(draft: Draft | undefined, contextTokens: number): Slot {
  const status = useStore((s) => s.status);
  const tps = useStore((s) => s.liveTps);
  useStore((s) => (draft ? s.tick : 0));
  const ctx = status?.model.contextLength ?? 65536;
  const sched = status?.scheduler;
  const bg = sched?.current?.priority === "background" ? sched.current.label : (sched?.queue.find((q) => q.priority === "background")?.label ?? null);

  let label: string;
  let detail = "";
  let cached = 0;
  let filled = 0;
  let mode: Slot["mode"] = "idle";

  const live = draft && (draft.status === "running" || draft.status === "waiting");
  if (status && !status.model.online) {
    mode = "off";
    label = "Model offline";
    detail = status.model.baseUrl;
  } else if (live && draft.status === "waiting") {
    mode = "wait";
    label = draft.interrupt?.kind === "approval" ? "Waiting for your permission" : draft.interrupt?.kind === "form" ? `Waiting for you: ${draft.interrupt.form?.app} asks something` : draft.interrupt?.kind === "plan" ? "Waiting for you to review the plan" : "Waiting for your answer";
  } else if (live && draft.progress?.phase === "queued") {
    mode = "wait";
    label = "Waiting for the model";
    detail = draft.progress.waitingFor ? `busy: ${draft.progress.waitingFor}` : "";
  } else if (live && draft.progress?.phase === "prefill" && draft.progress.total) {
    const p = draft.progress;
    mode = "read";
    cached = (p.cache ?? 0) / p.total!;
    filled = (p.processed ?? 0) / p.total!;
    label = `Reading ${fmt(Math.max(0, (p.processed ?? 0) - (p.cache ?? 0)))} of ${fmt(p.total! - (p.cache ?? 0))} new tokens`;
    detail = p.cache ? `${fmt(p.cache)} from cache` : "nothing cached";
  } else if (live) {
    mode = "work";
    const last = draft.parts[draft.parts.length - 1];
    label = !last ? "Reading the conversation" : last.type === "reasoning" ? "Thinking" : last.type === "tool" ? toolLabel(last.name, last.status) : "Writing";
    detail = tps > 0 ? `${tps.toFixed(1)} tok/s` : "";
    if (draft.usage) detail += `${detail ? ", " : ""}${fmt(draft.usage.completionTokens)} tokens so far`;
  } else if (bg) {
    mode = "bg";
    label = bg;
    detail = "in the background, paused while you type";
  } else {
    label = contextTokens ? `${k(contextTokens)} of ${Math.round(ctx / 1024)}k tokens in context` : status ? `${status.model.model ?? "Model"} ready` : "Connecting…";
    filled = contextTokens / ctx;
    detail = contextTokens && filled > 0.7 ? "older turns will be summarized" : "";
  }

  return { mode, label, detail, cached, filled };
}

/** One quiet line at the end of the conversation while the model works or waits. */
export function SlotText({ mode, label, detail, cached, filled }: Slot) {
  return (
    <div className={`slot__text slot--${mode}`} role="status" aria-live="polite">
      <Ring value={mode === "read" ? (filled - cached) / Math.max(0.001, 1 - cached) : 0} busy={mode === "work" || mode === "bg"} title={label} />
      <span>{label}</span>
      {detail && <span className="muted">{detail}</span>}
    </div>
  );
}

function toolLabel(name: string, status: string) {
  if (status === "streaming") return name === "render_ui" ? "Building a view" : name === "render_app" ? "Building an app" : name.startsWith("artifact") ? "Writing a document" : name === "Edit" || name === "Write" ? "Writing code" : name === "ExitPlanMode" ? "Writing the plan" : name === "python" ? "Writing Python" : "Preparing the next step";
  return name === "Bash" ? "Running a command" : name === "python" ? "Running Python" : name === "project_check" ? "Checking the project" : "Using tools";
}

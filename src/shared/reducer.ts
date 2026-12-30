import type { Part, Progress, RunEvent, Usage, InterruptRequest } from "./protocol";
import { parsePartialJson } from "./partial-json";

const LIVE_OUTPUT_CHARS = 8000;

/** An assistant message being built from run events. The server persists `parts`; the browser renders them live. */
export interface Draft {
  parts: Part[];
  status: "running" | "waiting" | "done" | "error" | "cancelled";
  progress: Progress | null;
  usage: Usage | null;
  /** Tokens in the model's window after its last step. */
  context: number | null;
  interrupt: InterruptRequest | null;
  error: string | null;
  step: number;
}

export function emptyDraft(): Draft {
  return { parts: [], status: "running", progress: null, usage: null, context: null, interrupt: null, error: null, step: 0 };
}

/** Folds one event into the draft. Mutates and returns `d` (callers clone when they need immutability). */
export function applyEvent(d: Draft, ev: RunEvent, now = Date.now()): Draft {
  switch (ev.type) {
    case "RUN_STARTED":
      d.status = "running";
      break;
    case "STEP_STARTED":
      d.step = ev.step;
      break;
    case "REASONING_MESSAGE_START":
      d.parts.push({ type: "reasoning", text: "", startedAt: now });
      d.progress = { phase: "decode" };
      break;
    case "REASONING_MESSAGE_CONTENT": {
      const last = d.parts[d.parts.length - 1];
      if (last?.type === "reasoning" && last.endedAt === undefined) last.text += ev.delta;
      else d.parts.push({ type: "reasoning", text: ev.delta, startedAt: now });
      break;
    }
    case "REASONING_MESSAGE_END": {
      const r = lastOf(d.parts, "reasoning");
      if (r && r.endedAt === undefined) r.endedAt = now;
      break;
    }
    case "TEXT_MESSAGE_START":
      d.parts.push({ type: "text", text: "" });
      d.progress = { phase: "decode" };
      break;
    case "TEXT_MESSAGE_CONTENT": {
      const last = d.parts[d.parts.length - 1];
      if (last?.type === "text") last.text += ev.delta;
      else d.parts.push({ type: "text", text: ev.delta });
      break;
    }
    case "TEXT_MESSAGE_END":
      break;
    case "TOOL_CALL_START":
      d.parts.push({ type: "tool", id: ev.toolCallId, name: ev.toolCallName, argsText: "", status: "streaming", startedAt: now });
      d.progress = { phase: "decode" };
      break;
    case "TOOL_CALL_ARGS": {
      const t = toolPart(d, ev.toolCallId);
      if (t) {
        t.argsText += ev.delta;
        const partial = parsePartialJson(t.argsText);
        if (partial !== undefined) t.args = partial;
      }
      break;
    }
    case "TOOL_CALL_END": {
      const t = toolPart(d, ev.toolCallId);
      if (t) {
        if (ev.args !== undefined) t.args = ev.args;
        t.status = "running";
      }
      break;
    }
    case "TOOL_CALL_RESULT": {
      const t = toolPart(d, ev.toolCallId);
      if (t) {
        t.status = ev.status;
        t.result = ev.result;
        delete t.live;
        delete t.ask;
        t.endedAt = now;
      }
      if (d.interrupt?.toolCallId === ev.toolCallId) resume(d);
      break;
    }
    case "CUSTOM":
      switch (ev.name) {
        case "progress":
          d.progress = ev.value;
          break;
        case "usage":
          d.usage = ev.value;
          break;
        case "context":
          d.context = ev.value.tokens;
          break;
        case "interrupt": {
          d.interrupt = ev.value;
          d.status = "waiting";
          const t = toolPart(d, ev.value.toolCallId);
          if (t) {
            t.status = "waiting";
            t.ask = ev.value;
          }
          break;
        }
        case "notice":
          d.parts.push({ type: "notice", tone: ev.value.tone, text: ev.value.text });
          break;
        case "output": {
          const t = toolPart(d, ev.value.toolCallId);
          if (t) t.live = ((t.live ?? "") + ev.value.delta).slice(-LIVE_OUTPUT_CHARS);
          break;
        }
        case "answered": {
          const t = toolPart(d, ev.value.toolCallId);
          if (t && t.status === "waiting") {
            t.status = "running";
            delete t.ask;
          }
          resume(d);
          break;
        }
        case "steer":
          d.parts.push({ type: "steer", text: ev.value.text });
          break;
        case "permission":
        case "changes":
        case "artifact":
          break;
      }
      break;
    case "RUN_FINISHED":
      d.usage = ev.usage;
      d.status = "done";
      d.progress = null;
      closeOpen(d, now);
      break;
    case "RUN_ERROR":
      d.status = ev.code === "cancelled" ? "cancelled" : "error";
      d.error = ev.code === "cancelled" ? null : ev.message;
      d.progress = null;
      closeOpen(d, now);
      break;
  }
  return d;
}

/** Another call may still be waiting: parallel reads can each need permission. */
function resume(d: Draft) {
  const next = d.parts.find((p): p is Extract<Part, { type: "tool" }> => p.type === "tool" && p.status === "waiting");
  d.interrupt = next?.ask ?? null;
  d.status = next ? "waiting" : "running";
}

function closeOpen(d: Draft, now: number) {
  for (const p of d.parts) {
    if (p.type === "reasoning" && p.endedAt === undefined) p.endedAt = now;
    if (p.type === "tool" && (p.status === "streaming" || p.status === "running" || p.status === "waiting")) {
      p.status = "error";
      p.result = { ...(p.result ?? {}), error: p.result?.error ?? "Interrupted before the tool finished." };
      p.endedAt = now;
      if (p.live && !p.result.detail) p.result.detail = p.live;
      delete p.live;
      delete p.ask;
    }
  }
}

function toolPart(d: Draft, id: string) {
  for (let i = d.parts.length - 1; i >= 0; i--) {
    const p = d.parts[i];
    if (p.type === "tool" && p.id === id) return p;
  }
  return undefined;
}

function lastOf<T extends Part["type"]>(parts: Part[], type: T): Extract<Part, { type: T }> | undefined {
  for (let i = parts.length - 1; i >= 0; i--) if (parts[i].type === type) return parts[i] as Extract<Part, { type: T }>;
  return undefined;
}

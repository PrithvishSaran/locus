import { newId } from "../db";
import { applyEvent, emptyDraft, type Draft } from "../../shared/reducer";
import type { InterruptRequest, RunEvent, WireEvent } from "../../shared/protocol";

/**
 * A run lives on the server, not in the browser tab: its events are kept so a client that reloads or reconnects
 * replays from its last seen sequence number and continues live (SSE Last-Event-ID).
 */
export class Run {
  readonly id = newId("run");
  readonly controller = new AbortController();
  readonly draft: Draft = emptyDraft();
  private events: WireEvent[] = [];
  private listeners = new Set<(e: WireEvent) => void>();
  private answers = new Map<string, { resolve: (a: string) => void; reject: (e: unknown) => void }>();
  finishedAt: number | null = null;
  /** Messages the user sent while the run works; the loop hands them to the model after the current step. */
  readonly steering: string[] = [];
  /** Facts for the model that change mid-run (a permission switch); added to the next tool result. */
  readonly reminders: string[] = [];

  constructor(
    readonly conversationId: string,
    readonly userMessageId: string,
    readonly assistantMessageId: string,
  ) {}

  get signal() {
    return this.controller.signal;
  }

  emit(ev: RunEvent) {
    const w = { ...ev, seq: this.events.length + 1, ts: Date.now() } as WireEvent;
    this.events.push(w);
    applyEvent(this.draft, ev, w.ts);
    for (const l of this.listeners) l(w);
  }

  /** Replays events after `after`, then streams live ones. Returns the unsubscribe function. */
  subscribe(after: number, fn: (e: WireEvent) => void): () => void {
    for (const e of this.events) if (e.seq > after) fn(e);
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  get done() {
    return this.finishedAt !== null;
  }

  get lastSeq() {
    return this.events.length;
  }

  finish() {
    this.finishedAt = Date.now();
    for (const [, a] of this.answers) a.reject(new Error("run ended"));
    this.answers.clear();
  }

  cancel() {
    if (!this.done) this.controller.abort(new Error("cancelled"));
  }

  /** ask_user: emit the question and wait for respond(). */
  waitForAnswer(req: InterruptRequest): Promise<string> {
    return new Promise((resolve, reject) => {
      if (this.signal.aborted) return reject(this.signal.reason);
      this.answers.set(req.toolCallId, { resolve, reject });
      this.signal.addEventListener("abort", () => reject(this.signal.reason), { once: true });
      this.emit({ type: "CUSTOM", name: "interrupt", value: req });
    });
  }

  respond(toolCallId: string, answer: string): boolean {
    const a = this.answers.get(toolCallId);
    if (!a) return false;
    this.answers.delete(toolCallId);
    this.emit({ type: "CUSTOM", name: "answered", value: { toolCallId } });
    a.resolve(answer);
    return true;
  }
}

export class RunRegistry {
  private runs = new Map<string, Run>();

  create(conversationId: string, userMessageId: string, assistantMessageId: string): Run {
    this.gc();
    const r = new Run(conversationId, userMessageId, assistantMessageId);
    this.runs.set(r.id, r);
    return r;
  }

  get(id: string) {
    return this.runs.get(id);
  }

  activeFor(conversationId: string): Run | undefined {
    for (const r of this.runs.values()) if (r.conversationId === conversationId && !r.done) return r;
    return undefined;
  }

  active(): Run[] {
    return [...this.runs.values()].filter((r) => !r.done);
  }

  /** Running, or finished less than `ms` ago. */
  recent(ms: number): Run[] {
    const since = Date.now() - ms;
    return [...this.runs.values()].filter((r) => r.finishedAt === null || r.finishedAt > since);
  }

  /** Finished runs stay replayable for five minutes. */
  private gc() {
    const cutoff = Date.now() - 5 * 60_000;
    for (const [id, r] of this.runs) if (r.finishedAt !== null && r.finishedAt < cutoff) this.runs.delete(id);
  }
}

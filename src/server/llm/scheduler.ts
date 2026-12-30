import type { SchedulerStatus } from "../../shared/protocol";

export type Priority = "interactive" | "background";

export interface Lease {
  /** Aborted when a foreground request preempts this (background) lease. */
  signal: AbortSignal;
  label: string;
  priority: Priority;
  release(): void;
}

export class PreemptedError extends Error {
  constructor() {
    super("preempted by a foreground request");
  }
}

interface Waiter {
  label: string;
  priority: Priority;
  resolve: (l: Lease) => void;
  reject: (e: unknown) => void;
}

const TYPING_HOLD_MS = 4000;

/**
 * Arbitrates the model server's single inference slot (Strata serves one sequence at a time). Interactive calls go
 * first and preempt a running background call. Background calls wait while a run is active (its next step would
 * otherwise lose the slot's KV between tool calls) and while the user is typing (their message is about to arrive).
 */
export class Scheduler {
  private current: { label: string; priority: Priority; since: number; controller: AbortController } | null = null;
  private queue: Waiter[] = [];
  private lastTyping = 0;
  private activeRuns = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  onChange: (() => void) | null = null;

  acquire(priority: Priority, label: string, signal?: AbortSignal): Promise<Lease> {
    return new Promise<Lease>((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason ?? new Error("aborted"));
      const w: Waiter = { label, priority, resolve, reject };
      signal?.addEventListener(
        "abort",
        () => {
          const i = this.queue.indexOf(w);
          if (i >= 0) {
            this.queue.splice(i, 1);
            reject(signal.reason ?? new Error("aborted"));
            this.changed();
          }
        },
        { once: true },
      );
      this.queue.push(w);
      if (priority === "interactive" && this.current?.priority === "background") this.current.controller.abort(new PreemptedError());
      this.pump();
      this.changed();
    });
  }

  /** What the slot is busy with, for "queued behind ..." progress. */
  holder(): string | null {
    return this.current?.label ?? null;
  }

  noteTyping() {
    this.lastTyping = Date.now();
  }

  beginRun() {
    this.activeRuns++;
  }

  endRun() {
    this.activeRuns = Math.max(0, this.activeRuns - 1);
    this.pump();
  }

  status(): SchedulerStatus {
    return {
      busy: !!this.current,
      current: this.current ? { label: this.current.label, priority: this.current.priority, since: this.current.since } : null,
      queue: this.queue.map((w) => ({ label: w.label, priority: w.priority })),
      typingHold: Date.now() - this.lastTyping < TYPING_HOLD_MS,
    };
  }

  private changed() {
    this.onChange?.();
  }

  private pump() {
    if (this.current) return;
    let idx = this.queue.findIndex((w) => w.priority === "interactive");
    if (idx < 0) {
      const holdLeft = TYPING_HOLD_MS - (Date.now() - this.lastTyping);
      if (this.activeRuns > 0) return; // endRun() pumps again
      if (holdLeft > 0) {
        if (!this.timer && this.queue.length)
          this.timer = setTimeout(() => {
            this.timer = null;
            this.pump();
          }, holdLeft + 25);
        return;
      }
      idx = this.queue.findIndex((w) => w.priority === "background");
    }
    if (idx < 0) return;
    const w = this.queue.splice(idx, 1)[0];
    const controller = new AbortController();
    this.current = { label: w.label, priority: w.priority, since: Date.now(), controller };
    let released = false;
    w.resolve({
      signal: controller.signal,
      label: w.label,
      priority: w.priority,
      release: () => {
        if (released) return;
        released = true;
        this.current = null;
        this.pump();
        this.changed();
      },
    });
    this.changed();
  }
}

export interface Job {
  key: string;
  label: string;
  run: (lease: Lease) => Promise<void>;
}

/** Background work on the slot: deduplicated by key (the latest wins) and retried after preemption. */
export class JobQueue {
  private pending = new Map<string, Job>();
  private running = new Set<string>();

  constructor(private scheduler: Scheduler, private log: (msg: string) => void = () => {}) {}

  enqueue(job: Job, delayMs = 250) {
    this.pending.set(job.key, job);
    setTimeout(() => void this.start(job.key, 3), delayMs);
  }

  size() {
    return this.pending.size + this.running.size;
  }

  private async start(key: string, retries: number) {
    if (this.running.has(key)) return; // the running copy re-checks `pending` when it ends
    const job = this.pending.get(key);
    if (!job) return;
    this.pending.delete(key);
    this.running.add(key);
    let lease: Lease | null = null;
    try {
      lease = await this.scheduler.acquire("background", job.label);
      await job.run(lease);
    } catch (e) {
      const preempted = lease?.signal.aborted && lease.signal.reason instanceof PreemptedError;
      if (preempted && retries > 0 && !this.pending.has(key)) {
        this.pending.set(key, job);
        retries--;
      } else if (!preempted) this.log(`background job ${job.label} failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      lease?.release();
      this.running.delete(key);
      if (this.pending.has(key)) setTimeout(() => void this.start(key, retries), 500);
    }
  }
}

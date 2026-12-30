import { execFile, spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { newId } from "../db";
import type { JobView } from "../../shared/protocol";
import { findBash } from "./exe";

const MAX_CAPTURE = 1_000_000;

/** The environment commands get: the user's own, minus anything that looks like a credential, plus no-prompt settings. */
export function shellEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/(^|_)(API_?KEY|KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS?)$/i.test(k) || /^LOCUS_/i.test(k) || /^NODE_OPTIONS$/i.test(k)) continue;
    env[k] = v;
  }
  return {
    ...env,
    PAGER: "cat",
    GIT_PAGER: "cat",
    GIT_EDITOR: "true",
    GIT_TERMINAL_PROMPT: "0",
    PYTHONUTF8: "1",
    PYTHONIOENCODING: "utf-8",
    FORCE_COLOR: "0",
    NO_COLOR: "1",
    NoDefaultCurrentDirectoryInExePath: "1",
  };
}

export function shellAvailable(): boolean {
  return findBash() !== null;
}

function start(command: string, cwd: string, env: Record<string, string> = {}): ChildProcess {
  const bash = findBash();
  if (!bash) throw new Error("no bash found. Install Git for Windows (it includes bash) and restart Locus.");
  return spawn(bash, ["-c", command], { cwd, env: { ...shellEnv(), ...env }, windowsHide: true, detached: process.platform !== "win32", stdio: ["pipe", "pipe", "pipe"] });
}

/** Ends a command and everything it started. */
export function killTree(child: ChildProcess) {
  if (!child.pid || child.exitCode !== null) return;
  if (process.platform === "win32") execFile(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"), ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true }, () => {});
  else
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
}

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const clean = (s: string) => s.replace(ANSI, "").replace(/\r\n/g, "\n").replace(/[^\n]*\r(?!\n)/g, "");

export interface ShellResult {
  output: string;
  exitCode: number | null;
  timedOut: boolean;
  ms: number;
}

export function runShell(command: string, opts: { cwd: string; env?: Record<string, string>; timeoutMs: number; signal?: AbortSignal; input?: string; onOutput?: (delta: string) => void }): Promise<ShellResult> {
  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) return reject(opts.signal.reason);
    const t0 = Date.now();
    const child = start(command, opts.cwd, opts.env);
    let output = "";
    let timedOut = false;
    let settled = false;
    const take = (d: string) => {
      output += d;
      if (output.length > MAX_CAPTURE) output = output.slice(0, 200_000) + "\n[… output dropped …]\n" + output.slice(-600_000);
      opts.onOutput?.(clean(d));
    };
    child.stdout!.setEncoding("utf8").on("data", take);
    child.stderr!.setEncoding("utf8").on("data", take);
    child.stdin!.on("error", () => {});
    child.stdin!.end(opts.input ?? "");
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, opts.timeoutMs);
    const onAbort = () => killTree(child);
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    const done = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      if (opts.signal?.aborted) reject(opts.signal.reason);
      else resolve({ output: clean(output).trimEnd(), exitCode: timedOut ? null : code, timedOut, ms: Date.now() - t0 });
    };
    child.on("error", (e) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", done);
    // A grandchild that keeps the pipes open (a daemon) must not hang the turn after the shell itself exited.
    child.on("exit", (code) => setTimeout(() => done(code), 1500));
  });
}

interface Job extends JobView {
  conversationId: string;
  child: ChildProcess;
  /** How much of the output the model has read. */
  readTo: number;
  announced: boolean;
}

/** Commands left running in the background (dev servers, watchers), per conversation. */
export class Jobs {
  private jobs = new Map<string, Job>();
  /** Called when a command ends by itself. */
  onEnd: (conversationId: string) => void = () => {};

  /** label: how the command is shown, when it differs from what runs. */
  start(conversationId: string, command: string, cwd: string, o: { env?: Record<string, string>; label?: string } = {}): JobView {
    const child = start(command, cwd, o.env);
    child.stdin!.on("error", () => {});
    child.stdin!.end();
    const job: Job = { id: newId("job").slice(0, 10), conversationId, command: o.label ?? command, status: "running", exitCode: null, startedAt: Date.now(), endedAt: null, output: "", child, readTo: 0, announced: false };
    const take = (d: string) => {
      job.output += clean(d);
      if (job.output.length > 400_000) {
        const cut = job.output.length - 300_000;
        job.output = job.output.slice(cut);
        job.readTo = Math.max(0, job.readTo - cut);
      }
    };
    child.stdout!.setEncoding("utf8").on("data", take);
    child.stderr!.setEncoding("utf8").on("data", take);
    child.on("error", (e) => take(`\n${e.message}`));
    child.on("exit", (code) => {
      const byItself = job.status === "running";
      if (byItself) job.status = "exited";
      job.exitCode = code;
      job.endedAt = Date.now();
      if (byItself) this.onEnd(conversationId);
    });
    this.jobs.set(job.id, job);
    return this.view(job);
  }

  private view(j: Job): JobView {
    const { id, command, status, exitCode, startedAt, endedAt, output } = j;
    return { id, command, status, exitCode, startedAt, endedAt, output: output.slice(-60_000) };
  }

  list(conversationId: string): JobView[] {
    return [...this.jobs.values()].filter((j) => j.conversationId === conversationId).map((j) => this.view(j));
  }

  get(id: string, conversationId?: string): JobView | undefined {
    const j = this.jobs.get(id);
    return j && (!conversationId || j.conversationId === conversationId) ? this.view(j) : undefined;
  }

  /** Output the model has not read yet. */
  read(id: string, conversationId: string): { job: JobView; fresh: string } | undefined {
    const j = this.jobs.get(id);
    if (!j || j.conversationId !== conversationId) return undefined;
    const fresh = j.output.slice(j.readTo);
    j.readTo = j.output.length;
    if (j.status !== "running") j.announced = true;
    return { job: this.view(j), fresh };
  }

  /** Whether something ended that the model has not been told about. */
  hasNews(conversationId: string): boolean {
    return [...this.jobs.values()].some((j) => j.conversationId === conversationId && j.status === "exited" && !j.announced);
  }

  /** Jobs that ended since the last call: the model is told once. */
  takeEnded(conversationId: string): JobView[] {
    const out = [...this.jobs.values()].filter((j) => j.conversationId === conversationId && j.status !== "running" && !j.announced);
    for (const j of out) j.announced = true;
    return out.map((j) => this.view(j));
  }

  stop(id: string): boolean {
    const j = this.jobs.get(id);
    if (!j || j.status !== "running") return false;
    j.status = "stopped";
    j.announced = true;
    killTree(j.child);
    return true;
  }

  stopAll(conversationId?: string) {
    for (const j of this.jobs.values()) if (!conversationId || j.conversationId === conversationId) this.stop(j.id);
  }
}

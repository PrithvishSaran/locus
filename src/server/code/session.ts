import fs from "node:fs";
import type { DB } from "../db";
import type { InterruptRequest, PermissionMode } from "../../shared/protocol";
import type { Run } from "../agent/runs";
import type { CodeCtx, ToolCtx, ToolDef, ToolOutput } from "../tools/types";
import { Checkpoints } from "./checkpoints";
import { added, checkable, Diagnostics, showProblems, type Problem } from "./diagnostics";
import { Previews } from "./preview";
import { decide, type Request } from "./permissions";
import { MODE_NOTES } from "./prompt";
import { Jobs, runShell } from "./shell";
import { hashText, readText } from "./text";
import { previewChange } from "./tools";
import { Workspaces, type HookSpec, type Workspace } from "./workspace";

const MAX_CHECK_ROUNDS = 3;
const HOOK_TIMEOUT_MS = 60_000;
/** Files that decide how a web page looks or works. */
const PAGE_FILE = /\.(?:html?|css|scss|sass|less|styl|[jt]sx|vue|svelte|astro|mdx|hbs|ejs|jinja2?|twig)$/i;

/** Which path a file tool's arguments name, for path rules and protections. */
function requestOf(tool: string, args: Record<string, unknown>, ws: Workspace): Request {
  if (tool === "Bash") return { tool, command: String(args.command) };
  const p = args.file_path ?? args.path;
  return { tool, path: typeof p === "string" ? ws.resolve(p).rel : undefined };
}

/** Code mode's long-lived state: projects, checkpoints, background commands and what each conversation has read. */
export class CodeService {
  readonly workspaces: Workspaces;
  readonly checkpoints: Checkpoints;
  readonly jobs = new Jobs();
  readonly diagnostics: Diagnostics;
  readonly preview = new Previews(this.jobs);
  private memory = new Map<string, { reads: Map<string, string>; shown: CodeCtx["shown"]; instructed: Set<string> }>();

  constructor(
    db: DB,
    dataDir: string,
    readonly log: (m: string) => void,
  ) {
    this.workspaces = new Workspaces(db);
    this.checkpoints = new Checkpoints(db, dataDir);
    this.diagnostics = new Diagnostics(log);
  }

  state(conversationId: string) {
    let s = this.memory.get(conversationId);
    if (!s) this.memory.set(conversationId, (s = { reads: new Map(), shown: new Map(), instructed: new Set() }));
    return s;
  }

  /** Files that are no longer as the model last read them, each reported once. Until it reads them again it may not replace them. */
  staleReads(conversationId: string, ws: Workspace): string[] {
    const { reads } = this.state(conversationId);
    const out: string[] = [];
    for (const [rel, hash] of [...reads].slice(-200)) {
      let now: string | null = null;
      try {
        now = hashText(readText(ws.resolve(rel).abs, rel).text);
      } catch {
        // deleted, or no longer a text file
      }
      if (now === hash) continue;
      reads.delete(rel);
      out.push(now === null && !fs.existsSync(`${ws.root}/${rel}`) ? `${rel} (deleted)` : rel);
    }
    return out;
  }

  forget(conversationId: string) {
    this.memory.delete(conversationId);
    this.jobs.stopAll(conversationId);
  }
}

export interface SessionDeps {
  code: CodeService;
  ws: Workspace;
  run: Run;
  permission(): PermissionMode;
  savePermission(mode: PermissionMode): void;
}

/** One run's view of code mode: permission checks, hooks, checkpoints, and the checks that run when the model stops. */
export class CodeSession {
  readonly ctx: CodeCtx;
  /** Files changed or commands run since the last project check. */
  private dirty = false;
  private checkpointed: Promise<void> | null = null;
  private checkRounds = 0;
  private checks = 0;
  private ranCommand = false;
  /** Errors that were there before this run first touched or used a file. */
  private baseline = new Map<string, Problem[]>();
  private beforeEdit: Problem[] | null = null;
  private toldErrors = false;
  /** Page files changed since the model last looked at the preview. */
  private unseen = new Set<string>();
  private toldToLook = false;

  constructor(private d: SessionDeps) {
    const s = d.code.state(d.run.conversationId);
    this.ctx = {
      ws: d.ws,
      jobs: d.code.jobs,
      preview: d.code.preview,
      looked: () => this.unseen.clear(),
      reads: s.reads,
      shown: s.shown,
      instructed: s.instructed,
      skills: d.ws.skills(),
      permission: d.permission,
      setPermission: (mode) => {
        d.savePermission(mode);
        d.run.emit({ type: "CUSTOM", name: "permission", value: { mode } });
      },
      checkpoint: () => (this.checkpointed ??= this.snapshot()),
    };
  }

  private async snapshot() {
    if (!this.d.code.checkpoints.available()) return;
    try {
      await this.d.code.checkpoints.begin(this.d.ws, this.d.run.conversationId, this.d.run.assistantMessageId);
    } catch (e) {
      this.d.code.log(`checkpoint failed: ${(e as Error).message}`);
      this.d.run.emit({ type: "CUSTOM", name: "notice", value: { tone: "warning", text: `Changes in this turn can't be undone from here: ${(e as Error).message}` } });
    }
  }

  /** Rules are read again for every call, so a permission granted or a mode switched mid-run applies at once. */
  private settings() {
    return (this.d.code.workspaces.get(this.d.ws.id) ?? this.d.ws).settings();
  }

  before(ctx: ToolCtx) {
    return async (tool: ToolDef, rawArgs: unknown): Promise<ToolOutput | null> => {
      const args = rawArgs as Record<string, unknown>;
      const ws = this.d.ws;
      if (!["Bash", "Read", "Edit", "Write", "Glob", "Grep"].includes(tool.name) && !(tool.name === "Preview" && args.action === "start")) return null;
      const req = tool.name === "Preview" ? this.previewRequest(args) : requestOf(tool.name, args, ws);
      if (!req) return null;
      const settings = this.settings();
      let decision = decide(req, { mode: this.ctx.permission(), rules: settings.rules, root: ws.root });
      // Using a saved credential always needs a yes, whatever mode or rule would let the call through.
      const secrets = ["Bash", "Edit", "Write"].includes(tool.name) ? ctx.services.vault.uses(args) : [];
      if (secrets.length && decision.behavior !== "deny") decision = { behavior: "ask", reason: `it uses your saved ${secrets.join(", ")}` };
      // A new entry is saved to .claude/launch.json, which is protected in every mode.
      if (tool.name === "Preview" && args.command && decision.behavior !== "deny") decision = { behavior: "ask", reason: "it is saved to .claude/launch.json and started" };
      if (decision.behavior === "deny") return refusal(decision.reason);

      const blocked = await this.hooks(settings.hooks, "PreToolUse", tool.name, args, undefined, ctx.signal);
      if (blocked) return refusal(`a project hook stopped this call: ${blocked}`);

      if (decision.behavior === "ask") {
        const preview = tool.name === "Edit" || tool.name === "Write" ? previewChange(tool.name, args, this.ctx) : null;
        const request: Omit<InterruptRequest, "toolCallId"> = {
          kind: "approval",
          question: tool.name === "Preview" ? "Start this server for the preview?" : tool.name === "Bash" ? "Run this command?" : tool.name === "Read" || tool.name === "Grep" ? `Let the model read ${req.path}?` : `Change ${req.path}?`,
          options: [],
          allowText: true,
          approval: { tool: tool.name, reason: decision.reason, command: req.command, path: req.path, diff: preview?.diff, rule: decision.rule },
        };
        const answer = await ctx.interrupt(request);
        if (answer === "always" && decision.rule) this.d.code.workspaces.addRule(ws.id, decision.rule);
        else if (answer !== "allow") {
          const why = answer.replace(/^deny:?/, "").trim();
          return { content: `The user declined this call${why ? ` and said: ${why}` : "."} Nothing was run or changed.`, error: true, view: { summary: req.command ?? req.path, error: why ? `Declined: ${why}` : "Declined" } };
        }
      }
      if (tool.name === "Edit" || tool.name === "Write" || tool.name === "Bash") this.dirty = this.dirty || tool.name !== "Bash";
      if (tool.name === "Read" && req.path) this.d.code.diagnostics.warm(ws.root, req.path);
      this.beforeEdit = (tool.name === "Edit" || tool.name === "Write") && req.path && checkable(req.path) ? await this.errorsAround(req.path) : null;
      return null;
    };
  }

  /** The command a Preview start would run, judged like any other command. Null when nothing would be started. */
  private previewRequest(args: Record<string, unknown>): Request | null {
    const { preview } = this.d.code;
    try {
      const c = args.command ? preview.parse(String(args.name ?? "web"), String(args.command), Number(args.port ?? 3000)) : preview.pick(this.d.ws, args.name as string | undefined);
      return preview.url(this.d.ws) && !args.command && preview.view(this.d.ws).server?.name === c.name ? null : { tool: "Bash", command: c.command };
    } catch {
      return null; // the tool itself says what is wrong
    }
  }

  /** Errors in the file and in the files of the same language the model has read last: where a changed signature shows. */
  private async errorsAround(rel: string): Promise<Problem[] | null> {
    const others = [...this.ctx.reads.keys()].filter((f) => f !== rel && checkable(f)).slice(-8);
    const now = await this.d.code.diagnostics.errors(this.d.ws.root, [rel, ...others]);
    if (now) for (const f of [rel, ...others]) if (!this.baseline.has(f)) this.baseline.set(f, now.filter((p) => p.file === f));
    return now;
  }

  async after(tool: ToolDef, args: unknown, out: ToolOutput, signal: AbortSignal): Promise<ToolOutput> {
    if (tool.name === "Bash") this.ranCommand = true;
    const said = await this.hooks(this.settings().hooks, "PostToolUse", tool.name, args, out.content, signal);
    if (tool.name === "Edit" || tool.name === "Write") {
      void this.publishChanges();
      const rel = out.view?.path;
      if (rel && !out.error) {
        const eyes = this.d.code.preview;
        eyes.touched(this.d.ws);
        if (PAGE_FILE.test(rel)) this.unseen.add(rel);
        out = await this.withProblems(out, rel);
      }
    }
    return said ? { ...out, content: `${out.content}\n\n<system-reminder>\nA project hook reported after this call:\n${said}\n</system-reminder>` } : out;
  }

  /** Adds the type errors an edit brought in. Older ones are not its business. */
  private async withProblems(out: ToolOutput, rel: string): Promise<ToolOutput> {
    const before = this.beforeEdit;
    this.beforeEdit = null;
    if (!before) return out;
    const now = await this.errorsAround(rel);
    const fresh = now ? added(before, now) : [];
    if (!fresh.length) return out;
    const lines = showProblems(fresh);
    return { ...out, content: `${out.content}\n\nNew errors after this edit:\n${lines.join("\n")}\nFix them, unless your next edit does.`, view: { ...out.view, problems: lines } };
  }

  /** Errors this run brought in that are still there. */
  private async leftErrors(): Promise<Problem[]> {
    if (!this.baseline.size) return [];
    const now = await this.d.code.diagnostics.errors(this.d.ws.root, [...this.baseline.keys()].slice(-40));
    return now ? added([...this.baseline.values()].flat(), now) : [];
  }

  /** Runs matching hooks. Exit code 2 returns the hook's stderr as feedback for the model; other failures are only logged. */
  private async hooks(all: HookSpec[], event: HookSpec["event"], tool: string, input: unknown, result: string | undefined, signal: AbortSignal): Promise<string | null> {
    for (const h of all) {
      if (h.event !== event) continue;
      if (h.matcher && h.matcher !== "*") {
        let hit = false;
        try {
          hit = new RegExp(`^(?:${h.matcher})$`).test(tool);
        } catch {
          this.d.code.log(`hook matcher ${h.matcher} is not a valid pattern`);
        }
        if (!hit) continue;
      }
      const payload = JSON.stringify({ hook_event_name: event, cwd: this.d.ws.root, session_id: this.d.run.conversationId, tool_name: tool || undefined, tool_input: input, tool_response: result });
      const r = await runShell(h.command, { cwd: this.d.ws.root, timeoutMs: HOOK_TIMEOUT_MS, signal, input: payload });
      if (r.exitCode === 2) return r.output.slice(-4000) || "(no message)";
      if (r.exitCode !== 0) this.d.code.log(`hook "${h.command}" ended with ${r.timedOut ? "a timeout" : `code ${r.exitCode}`}`);
    }
    return null;
  }

  /**
   * Called when the model stops. Runs the project's check command if files changed since it last passed, then Stop
   * hooks. Returns feedback to continue with, or null to finish. Bounded, so a check the model cannot fix ends the run.
   */
  async beforeStop(signal: AbortSignal): Promise<string | null> {
    if (this.ctx.permission() === "plan") return null;
    const ws = this.d.code.workspaces.get(this.d.ws.id) ?? this.d.ws;
    if (this.dirty && !this.toldErrors) {
      const left = await this.leftErrors();
      if (left.length) {
        this.toldErrors = true;
        return `<system-reminder>\nYour changes left these type errors:\n${showProblems(left).join("\n")}\nFix them, or say why they stay.\n</system-reminder>`;
      }
    }
    if (this.unseen.size && !this.toldToLook && this.hasPreview()) {
      this.toldToLook = true;
      const running = this.d.code.preview.url(ws);
      return `<system-reminder>\nYou changed ${[...this.unseen].slice(0, 6).join(", ")} and have not looked at the page since. ${running ? "Look at it with Preview (action look)" : "Start it with Preview and look at it"}, check that it is right and has no errors, then finish. If it does not concern a page, just finish.\n</system-reminder>`;
    }
    if (this.dirty && ws.row.check_enabled && ws.row.check_command) {
      this.dirty = false;
      const command = ws.row.check_command;
      const id = `check_${++this.checks}_${this.d.run.id}`;
      this.d.run.emit({ type: "TOOL_CALL_START", toolCallId: id, toolCallName: "project_check" });
      this.d.run.emit({ type: "TOOL_CALL_END", toolCallId: id, args: { command } });
      const r = await runShell(command, { cwd: ws.root, timeoutMs: 600_000, signal, onOutput: (delta) => this.d.run.emit({ type: "CUSTOM", name: "output", value: { toolCallId: id, delta: delta.slice(-4000) } }) });
      const ok = r.exitCode === 0;
      this.d.run.emit({ type: "TOOL_CALL_RESULT", toolCallId: id, status: ok ? "done" : "error", result: { summary: command, detail: r.output.slice(-40_000), exitCode: r.exitCode } });
      if (!ok) {
        if (++this.checkRounds >= MAX_CHECK_ROUNDS) {
          this.d.run.emit({ type: "CUSTOM", name: "notice", value: { tone: "warning", text: `The project check still fails after ${MAX_CHECK_ROUNDS} rounds. It needs your attention.` } });
          return null;
        }
        return `<system-reminder>\nLocus ran the project check after your changes: ${command}\n${r.timedOut ? "It did not finish in 10 minutes." : `Exit code ${r.exitCode}.`}\n${r.output.slice(-8000)}\nFix what your changes broke. If the failure was there before or is unrelated, say so and finish.\n</system-reminder>`;
      }
    }
    if (this.checkRounds < MAX_CHECK_ROUNDS) {
      const said = await this.hooks(this.settings().hooks, "Stop", "", undefined, undefined, signal);
      if (said) {
        this.checkRounds++;
        return `<system-reminder>\nA project hook asks you to continue:\n${said}\n</system-reminder>`;
      }
    }
    return null;
  }

  private hasPreview(): boolean {
    try {
      return !!this.d.code.preview.url(this.d.ws) || !!this.d.code.preview.configs(this.d.ws).length;
    } catch {
      return false;
    }
  }

  /** News for the model since its last step: background commands that ended. */
  news(): string[] {
    // Only a command can have changed them behind the model's back within a run.
    const stale = this.ranCommand ? this.d.code.staleReads(this.d.run.conversationId, this.d.ws) : [];
    this.ranCommand = false;
    return [...(stale.length ? [`Changed on disk since you read them: ${stale.slice(0, 20).join(", ")}. Read them again before relying on their content.`] : []), ...this.ended()];
  }

  private ended(): string[] {
    return this.d.code.jobs.takeEnded(this.d.run.conversationId).map((j) => `Background command ${j.id} (${j.command}) ended with exit code ${j.exitCode}. BashOutput has its output.`);
  }

  async publishChanges() {
    if (!this.checkpointed) return null;
    await this.checkpointed;
    try {
      const stats = await this.d.code.checkpoints.mark(this.d.ws, this.d.run.assistantMessageId);
      if (stats) this.d.run.emit({ type: "CUSTOM", name: "changes", value: stats });
      return stats;
    } catch (e) {
      this.d.code.log(`recording changes failed: ${(e as Error).message}`);
      return null;
    }
  }
}

function refusal(reason: string): ToolOutput {
  return { content: `Not allowed: ${reason}.`, error: true, view: { error: reason } };
}

export const modeNote = (m: PermissionMode) => MODE_NOTES[m];

import { config, DIALECTS } from "../config";
import { json, type DB } from "../db";
import type { SettingValue, SettingView } from "../../shared/protocol";
import type { Workspaces } from "../code/workspace";

interface Def extends Omit<SettingView, "value" | "fixedBy"> {
  env?: string;
  get(): SettingValue;
  /** Checks and applies a value; throws with a reason. */
  set(v: SettingValue): void;
  /** Said on the approval card when this value deserves a second look. */
  warn?(v: SettingValue): string | null;
}

export interface SettingHooks {
  modelUrl(url: string): void;
  memory(on: boolean): void;
  memoryOn(): boolean;
  skillsChanged(): void;
  diagnostics(on: boolean): void;
  diagnosticsOn(): boolean;
}

const str = (v: SettingValue) => (v === null ? "" : String(v).trim());
const isLocal = (u: string) => /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::|\/|$)/i.test(u);
function url(v: SettingValue, what: string): string {
  const s = str(v).replace(/\/+$/, "");
  if (!s) return "";
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    throw new Error(`${what} must be a full address such as http://127.0.0.1:8080/v1`);
  }
  if (!/^https?:$/.test(u.protocol) || u.username) throw new Error(`${what} must be an http or https address without a password in it`);
  return s;
}

/**
 * The settings that can be changed while Locus runs, by the user or, after asking, by the agent. What the agent may do
 * without asking (permission modes, rules, trusted hooks, connector permissions) is deliberately not among them.
 */
export class Settings {
  private defs: Def[];
  /** Off means only Locus's own and the project's skills are used. */
  claudeSkills = true;
  /** Whether the model may keep what a hard task taught it as a skill. */
  learn = true;
  /** Whether a background command that ends may start a turn. */
  wake = true;

  constructor(
    private db: DB,
    private workspaces: Workspaces,
    hooks: SettingHooks,
  ) {
    this.defs = [
      { key: "model.url", label: "Model server address", hint: "OpenAI-compatible, ending in /v1", type: "text", env: "LOCUS_LLM_URL", get: () => config.llm.baseUrl, set: (v) => hooks.modelUrl((config.llm.baseUrl = url(v, "the model address") || "http://127.0.0.1:8080/v1")), warn: (v) => (str(v) && !isLocal(str(v)) ? "Every chat, file and memory the model reads would be sent to this address." : null) },
      { key: "model.name", label: "Model name", hint: "Empty: the first one the server lists", type: "text", env: "LOCUS_LLM_MODEL", get: () => config.llm.model, set: (v) => void (config.llm.model = str(v)) },
      { key: "model.server_type", label: "Kind of model server", hint: "auto, qwen4-strata, qwen-template (llama.cpp, vLLM, SGLang) or openai (LM Studio, Ollama, others)", type: "text", env: "LOCUS_LLM_DIALECT", get: () => config.llm.dialect, set: (v) => void (config.llm.dialect = oneOf(str(v) || "auto", ["auto", ...DIALECTS])) },
      { key: "model.context", label: "Context window in tokens", hint: "0: as the server reports. Set it for Ollama, which does not say", type: "number", env: "LOCUS_CONTEXT", get: () => config.llm.context, set: (v) => void (config.llm.context = Number(v) === 0 && v !== null ? 0 : range(v, 4096, 2_000_000)) },
      { key: "model.launcher", label: "Start command of the model", hint: "Shown when the model is offline. Locus never runs it", type: "text", env: "LOCUS_LAUNCHER", get: () => config.llm.launcher, set: (v) => void (config.llm.launcher = str(v)) },
      { key: "search.searxng_url", label: "SearXNG address", hint: "Your own search server. Empty: DuckDuckGo", type: "text", env: "LOCUS_SEARXNG_URL", get: () => config.search.searxngUrl, set: (v) => void (config.search.searxngUrl = url(v, "the search address")) },
      { key: "memory.enabled", label: "Remember things across chats", hint: "Facts about you, and past conversations word for word", type: "boolean", get: hooks.memoryOn, set: (v) => hooks.memory(v === true) },
      { key: "skills.claude", label: "Use skills from Claude", hint: "Your ~/.claude/skills folder and Claude plugins", type: "boolean", get: () => this.claudeSkills, set: (v) => ((this.claudeSkills = v === true), hooks.skillsChanged()) },
      { key: "skills.learn", label: "Learn skills from hard tasks", hint: "After a task with many steps or failures the model may write down what worked. See and remove them under Plugins", type: "boolean", get: () => this.learn, set: (v) => void (this.learn = v === true) },
      { key: "code.type_errors", label: "Report type errors after each edit", hint: "TypeScript and JavaScript, and Python when Pyright is installed", type: "boolean", get: hooks.diagnosticsOn, set: (v) => hooks.diagnostics(v === true) },
      { key: "agent.wake", label: "Go on when a background command ends", hint: "The model picks up its result without waiting for you", type: "boolean", get: () => this.wake, set: (v) => void (this.wake = v === true) },
      { key: "agent.compact_at", label: "Summarize older messages at", hint: "Percent of the model's window, 30 to 85. 0: only when it would overflow", type: "number", get: () => Math.round(config.agent.compactAt * 100), set: (v) => void (config.agent.compactAt = Number(v) === 0 && v !== null ? 0 : range(v, 30, 85) / 100) },
      { key: "agent.chat_steps", label: "Most tool steps in one chat reply", hint: "3 to 60", type: "number", get: () => config.agent.maxSteps, set: (v) => void (config.agent.maxSteps = range(v, 3, 60)) },
      { key: "agent.code_steps", label: "Most tool steps in one code task", hint: "10 to 500", type: "number", get: () => config.agent.codeMaxSteps, set: (v) => void (config.agent.codeMaxSteps = range(v, 10, 500)) },
    ];
    for (const d of this.defs) {
      if (d.env && process.env[d.env]) continue;
      const r = db.prepare("SELECT value FROM settings WHERE key = ?").get(`config:${d.key}`) as { value: string } | undefined;
      if (!r) continue;
      try {
        d.set(json<SettingValue>(r.value, null));
      } catch {
        // a value an older version accepted: the default stays
      }
    }
  }

  view(workspaceId?: string | null): SettingView[] {
    const fixed = (d: Def) => (d.env && process.env[d.env] ? d.env : undefined);
    const ws = workspaceId ? this.workspaces.get(workspaceId) : undefined;
    return [
      ...this.defs.map((d) => ({ key: d.key, label: d.label, hint: d.hint, type: d.type, value: d.get(), fixedBy: fixed(d) })),
      ...(ws
        ? ([
            { key: "project.name", label: "Project name", hint: ws.root, type: "text", value: ws.row.name },
            { key: "project.check_command", label: "Project check command", hint: "Run after the model changes files, for example npm test", type: "text", value: ws.row.check_command },
            { key: "project.check_enabled", label: "Run the project check", hint: "After every change", type: "boolean", value: !!ws.row.check_enabled },
          ] satisfies SettingView[])
        : []),
    ];
  }

  /** What a change would do, as "label: before → after" lines and warnings. Throws on unknown keys. */
  describe(changes: Record<string, SettingValue>, workspaceId?: string | null): { lines: string[]; warnings: string[] } {
    const now = new Map(this.view(workspaceId).map((s) => [s.key, s]));
    const warnings: string[] = [];
    const lines = Object.entries(changes).map(([key, v]) => {
      const s = now.get(key);
      if (!s) throw new Error(`there is no setting ${key}. Settings: ${[...now.keys()].join(", ")}. What the model may do without asking, trusted hooks and connector permissions can only be changed by the user, in the app.`);
      if (s.fixedBy) throw new Error(`${key} is set by the environment variable ${s.fixedBy} and cannot be changed here`);
      if (v !== null && typeof v !== s.type.replace("text", "string") && !(s.type === "text" && typeof v === "number")) throw new Error(`${key} must be ${s.type === "text" ? "text" : s.type === "number" ? "a number" : "true or false"}`);
      const w = this.defs.find((d) => d.key === key)?.warn?.(v);
      if (w) warnings.push(w);
      if (key === "project.check_command" && v) warnings.push("This command will run by itself after changes, without asking each time.");
      const show = (x: SettingValue) => (x === null || x === "" ? "(empty)" : x === true ? "on" : x === false ? "off" : String(x));
      return `${s.label}: ${show(s.value)} → ${show(v)}`;
    });
    if (!lines.length) throw new Error("name at least one setting to change");
    return { lines, warnings };
  }

  change(changes: Record<string, SettingValue>, workspaceId?: string | null) {
    this.describe(changes, workspaceId);
    for (const [key, v] of Object.entries(changes)) {
      if (key.startsWith("project.")) {
        if (key === "project.name" && !str(v)) throw new Error("the project needs a name");
        this.workspaces.update(workspaceId!, key === "project.name" ? { name: str(v).slice(0, 80) } : key === "project.check_command" ? { checkCommand: str(v).slice(0, 500) } : { checkEnabled: v === true });
        continue;
      }
      const d = this.defs.find((x) => x.key === key)!;
      d.set(v);
      this.db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(`config:${key}`, JSON.stringify(d.get()));
    }
  }
}

function oneOf<T extends string>(v: string, all: T[]): T {
  const hit = all.find((x) => x === v.toLowerCase());
  if (!hit) throw new Error(`choose one of ${all.join(", ")}`);
  return hit;
}

function range(v: SettingValue, min: number, max: number): number {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n) || n < min || n > max) throw new Error(`choose a number from ${min} to ${max}`);
  return n;
}

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { config } from "../config";
import { json, newId, type DB } from "../db";
import type { WorkspaceView } from "../../shared/protocol";
import { readSkills, type Skill } from "../skills/store";
import { isInside, toNative, type Rules } from "./permissions";

export interface WorkspaceRow {
  id: string;
  path: string;
  name: string;
  check_command: string | null;
  check_enabled: number;
  allow: string;
  trusted_hash: string | null;
  created_at: number;
  last_used_at: number;
}

export const IGNORED_DIRS = new Set(["node_modules", ".git", "dist", "build", "out", "target", ".venv", "venv", "__pycache__", ".next", ".nuxt", ".cache", ".turbo", "coverage", ".pytest_cache", ".mypy_cache", ".gradle", "bin", "obj", "vendor"]);

export interface HookSpec {
  event: "PreToolUse" | "PostToolUse" | "Stop";
  matcher: string;
  command: string;
}
interface Settings {
  rules: Rules;
  hooks: HookSpec[];
}

const strings = (x: unknown): string[] => (Array.isArray(x) ? x.filter((v): v is string => typeof v === "string") : []);

/** Settings use Claude Code's shape: {"permissions":{allow,ask,deny},"hooks":{"PreToolUse":[{matcher,hooks:[{type,command}]}]}}. */
function parseSettings(text: string): Settings {
  const s = JSON.parse(text) as { permissions?: Record<string, unknown>; hooks?: Record<string, unknown> };
  const hooks: HookSpec[] = [];
  for (const event of ["PreToolUse", "PostToolUse", "Stop"] as const)
    for (const g of (Array.isArray(s.hooks?.[event]) ? s.hooks![event] : []) as { matcher?: unknown; hooks?: unknown }[])
      for (const h of (Array.isArray(g.hooks) ? g.hooks : []) as { type?: unknown; command?: unknown }[])
        if (typeof h.command === "string" && (h.type ?? "command") === "command") hooks.push({ event, matcher: typeof g.matcher === "string" ? g.matcher : "", command: h.command });
  return { rules: { allow: strings(s.permissions?.allow), ask: strings(s.permissions?.ask), deny: strings(s.permissions?.deny) }, hooks };
}

function readSettings(file: string): (Settings & { hash: string }) | null {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
  const hash = createHash("sha256").update(text).digest("hex");
  try {
    return { ...parseSettings(text), hash };
  } catch (e) {
    throw new Error(`${file} is not valid: ${(e as Error).message}`);
  }
}

/** A folder the user opened for code mode: everything the agent's file tools can reach. */
export class Workspace {
  constructor(readonly row: WorkspaceRow) {}
  get id() {
    return this.row.id;
  }
  get root() {
    return this.row.path;
  }

  /**
   * Resolves a path the model wrote. Links are followed first, so a link inside the project cannot lead out of it.
   * Windows spellings that name the same file differently (streams, trailing dots, 8.3 names) are refused.
   */
  resolve(p: string): { abs: string; rel: string } {
    const native = toNative(p.trim() || ".");
    const abs = path.resolve(this.root, native);
    if (process.platform === "win32" && path.relative(this.root, abs).split(/[\\/]/).some((c) => c !== ".." && (/[. ]$/.test(c) || /[:*?"<>|]/.test(c) || /~\d/.test(c) || /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(c)) && c !== "" && c !== "."))
      throw new Error(`${p} is not a usable file name`);
    let existing = abs;
    const missing: string[] = [];
    while (!fs.existsSync(existing)) {
      const up = path.dirname(existing);
      if (up === existing) break;
      missing.unshift(path.basename(existing));
      existing = up;
    }
    const real = path.join(fs.realpathSync.native(existing), ...missing);
    if (!isInside(this.root, real)) throw new Error(`${p} is outside the project (${this.root}). File tools only work inside it.`);
    const rel = path.relative(this.root, real).split(path.sep).join("/") || ".";
    return { abs: real, rel };
  }

  /** Writes never touch git's own files or Locus's database. */
  assertWritable(abs: string, rel: string) {
    if (rel === "." || /^(?:.*\/)?\.git(?:\/|$)/i.test(rel)) throw new Error("git's internal files cannot be edited; use git commands");
    if (isInside(config.dataDir, abs)) throw new Error("this folder holds Locus's own data and cannot be edited");
  }

  private projectSettings() {
    return readSettings(path.join(this.root, ".locus", "settings.json"));
  }

  /** User settings, project settings and saved approvals. The project's own allow rules and hooks count only once trusted. */
  settings(): Settings {
    const user = readSettings(path.join(config.dataDir, "settings.json"));
    const proj = this.projectSettings();
    const trusted = !!proj && proj.hash === this.row.trusted_hash;
    return {
      rules: {
        deny: [...(user?.rules.deny ?? []), ...(proj?.rules.deny ?? [])],
        ask: [...(user?.rules.ask ?? []), ...(proj?.rules.ask ?? [])],
        allow: [...(user?.rules.allow ?? []), ...(trusted ? proj.rules.allow : []), ...json<string[]>(this.row.allow, [])],
      },
      hooks: [...(user?.hooks ?? []), ...(trusted ? proj.hooks : [])],
    };
  }

  /** CLAUDE.md or AGENTS.md of a folder (the first that exists). */
  instructionFile(dir: string): string | null {
    for (const n of ["CLAUDE.md", "AGENTS.md"]) {
      const f = path.join(dir, n);
      try {
        if (fs.statSync(f).isFile() && isInside(this.root, fs.realpathSync.native(f))) return f;
      } catch {
        // not there
      }
    }
    return null;
  }

  skills(): Skill[] {
    const out = new Map<string, Skill>();
    for (const base of [".claude/skills", ".locus/skills", ".agents/skills"])
      for (const s of readSkills(path.join(this.root, base), "project")) {
        // A link inside the project must not pull in files from outside it.
        if (isInside(this.root, fs.realpathSync.native(s.file)) && !out.has(s.name)) out.set(s.name, s);
      }
    return [...out.values()].slice(0, 40);
  }

  branch(): string | null {
    try {
      const head = fs.readFileSync(path.join(this.root, ".git", "HEAD"), "utf8").trim();
      return /^ref: refs\/heads\/(.+)$/.exec(head)?.[1] ?? head.slice(0, 8);
    } catch {
      return null;
    }
  }

  packageScripts(): Record<string, string> {
    try {
      const p = JSON.parse(fs.readFileSync(path.join(this.root, "package.json"), "utf8")) as { scripts?: Record<string, string> };
      return p.scripts ?? {};
    } catch {
      return {};
    }
  }

  suggestedCheck(): string | null {
    const has = (f: string) => fs.existsSync(path.join(this.root, f));
    const scripts = this.packageScripts();
    const pm = has("pnpm-lock.yaml") ? "pnpm" : has("yarn.lock") ? "yarn" : "npm";
    const parts = ["typecheck", "test"].filter((s) => scripts[s] && !/no test specified/.test(scripts[s])).map((s) => `${pm} run ${s}`);
    if (parts.length) return parts.join(" && ");
    if (has("Cargo.toml")) return "cargo test";
    if (has("go.mod")) return "go test ./...";
    if (has("pyproject.toml") || has("pytest.ini")) return "python -m pytest -q";
    return null;
  }

  /** Two levels of the file tree, for the first prompt. */
  outline(limit = 120): string {
    const lines: string[] = [];
    const walk = (dir: string, depth: number) => {
      let entries: fs.Dirent[] = [];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
      for (const e of entries) {
        if (lines.length >= limit) return;
        if (e.name === ".git") continue;
        const skip = e.isDirectory() && IGNORED_DIRS.has(e.name);
        lines.push(`${"  ".repeat(depth)}${e.name}${e.isDirectory() ? "/" : ""}${skip ? " (not listed)" : ""}`);
        if (e.isDirectory() && !skip && depth < 1) walk(path.join(dir, e.name), depth + 1);
      }
    };
    walk(this.root, 0);
    if (lines.length >= limit) lines.push("… (more; use Glob)");
    return lines.join("\n");
  }

  view(): WorkspaceView {
    const available = fs.existsSync(this.root);
    let proj: ReturnType<typeof readSettings> = null;
    let settingsError: string | null = null;
    try {
      proj = this.projectSettings();
    } catch (e) {
      settingsError = (e as Error).message;
    }
    return {
      id: this.id,
      name: this.row.name,
      path: this.root,
      available,
      branch: this.branch(),
      checkCommand: this.row.check_command,
      checkEnabled: !!this.row.check_enabled,
      suggestedCheck: this.suggestedCheck(),
      allow: json<string[]>(this.row.allow, []),
      settingsFile: settingsError
        ? { hooks: [settingsError], allow: [], trusted: false }
        : proj && (proj.hooks.length || proj.rules.allow.length)
          ? { hooks: proj.hooks.map((h) => `${h.event}${h.matcher ? ` (${h.matcher})` : ""}: ${h.command}`), allow: proj.rules.allow, trusted: proj.hash === this.row.trusted_hash }
          : null,
      skills: this.skills().map(({ name, description }) => ({ name, description })),
      instructions: [this.instructionFile(this.root)].filter((f): f is string => !!f).map((f) => path.basename(f)),
    };
  }

  settingsHash(): string | null {
    return this.projectSettings()?.hash ?? null;
  }
}

export class Workspaces {
  constructor(private db: DB) {}

  list(): Workspace[] {
    return (this.db.prepare("SELECT * FROM workspaces ORDER BY last_used_at DESC").all() as unknown as WorkspaceRow[]).map((r) => new Workspace(r));
  }

  get(id: string): Workspace | undefined {
    const r = this.db.prepare("SELECT * FROM workspaces WHERE id = ?").get(id) as WorkspaceRow | undefined;
    return r && new Workspace(r);
  }

  open(p: string): Workspace {
    if (!path.isAbsolute(p)) throw new Error("give the folder's full path");
    let root: string;
    try {
      root = fs.realpathSync.native(p);
    } catch {
      throw new Error(`there is no folder at ${p}`);
    }
    if (!fs.statSync(root).isDirectory()) throw new Error(`${p} is a file, not a folder`);
    const system = [process.env.SystemRoot, process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env.ProgramData, process.env.APPDATA, "/etc", "/usr", "/bin", "/System"].filter((x): x is string => !!x);
    if (path.parse(root).root === root || isInside(root, os.homedir()) || system.some((s) => isInside(s, root)))
      throw new Error("choose a project folder, not a whole drive, your home folder or a system folder");
    const known = this.list().find((w) => isInside(w.root, root) && isInside(root, w.root));
    if (known) {
      this.touch(known.id);
      return known;
    }
    const id = newId("w");
    const now = Date.now();
    this.db.prepare("INSERT INTO workspaces (id, path, name, created_at, last_used_at) VALUES (?, ?, ?, ?, ?)").run(id, root, path.basename(root), now, now);
    return this.get(id)!;
  }

  touch(id: string) {
    this.db.prepare("UPDATE workspaces SET last_used_at = ? WHERE id = ?").run(Date.now(), id);
  }

  update(id: string, patch: { name?: string; checkCommand?: string | null; checkEnabled?: boolean; allow?: string[]; trust?: boolean }) {
    const w = this.get(id);
    if (!w) return;
    const r = w.row;
    this.db
      .prepare("UPDATE workspaces SET name = ?, check_command = ?, check_enabled = ?, allow = ?, trusted_hash = ? WHERE id = ?")
      .run(
        patch.name ?? r.name,
        patch.checkCommand === undefined ? r.check_command : patch.checkCommand?.trim() || null,
        patch.checkEnabled === undefined ? r.check_enabled : patch.checkEnabled ? 1 : 0,
        patch.allow ? JSON.stringify([...new Set(patch.allow)]) : r.allow,
        patch.trust === undefined ? r.trusted_hash : patch.trust ? w.settingsHash() : null,
        id,
      );
  }

  addRule(id: string, rule: string) {
    const w = this.get(id);
    if (w) this.update(id, { allow: [...json<string[]>(w.row.allow, []), rule] });
  }

  /** Forgets the project in Locus; the folder is not touched. */
  remove(id: string) {
    this.db.prepare("DELETE FROM workspaces WHERE id = ?").run(id);
  }
}

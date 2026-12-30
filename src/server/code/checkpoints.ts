import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { config } from "../config";
import type { DB } from "../db";
import type { ChangeStats, FileChange } from "../../shared/protocol";
import { findExe } from "./exe";
import { IGNORED_DIRS, type Workspace } from "./workspace";
import { isInside } from "./permissions";

const PATCH_LIMIT = 200_000;

interface CheckpointRow {
  message_id: string;
  conversation_id: string;
  workspace_id: string;
  before_tree: string;
  after_tree: string | null;
  undone_at: number | null;
  created_at: number;
}

/**
 * Snapshots of the project before and after each turn, in a git repository kept in Locus's data folder. It never
 * touches the project's own .git, works for folders without one, and also catches files changed by shell commands.
 * Files the project ignores are not covered.
 */
export class Checkpoints {
  private chain = new Map<string, Promise<unknown>>();

  constructor(
    private db: DB,
    private dataDir: string,
  ) {}

  available() {
    return findExe("git") !== null;
  }

  /** git's index is single-writer: operations on one project run one after another. */
  private serial<T>(ws: Workspace, fn: () => Promise<T>): Promise<T> {
    const next = (this.chain.get(ws.id) ?? Promise.resolve()).catch(() => {}).then(fn);
    this.chain.set(ws.id, next);
    return next;
  }

  private dir(ws: Workspace) {
    return path.join(this.dataDir, "checkpoints", ws.id);
  }

  private git(ws: Workspace, args: string[], input?: string): Promise<string> {
    const exe = findExe("git");
    if (!exe) throw new Error("git is not installed, so changes cannot be tracked");
    const env: NodeJS.ProcessEnv = {};
    for (const [k, v] of Object.entries(process.env)) if (!/^GIT_/i.test(k)) env[k] = v;
    // The user's and the machine's git settings (filters, hooks, line-ending rules) must not alter snapshots.
    Object.assign(env, { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: os.devNull === "\\\\.\\nul" ? "NUL" : os.devNull, GIT_LITERAL_PATHSPECS: "1", GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" });
    return new Promise((resolve, reject) => {
      const child = spawn(exe, ["--git-dir", this.dir(ws), "--work-tree", ws.root, ...args], { cwd: ws.root, env, windowsHide: true });
      const out: Buffer[] = [];
      let err = "";
      child.stdout.on("data", (d: Buffer) => out.push(d));
      child.stderr.setEncoding("utf8").on("data", (d: string) => (err += d));
      child.stdin.on("error", () => {});
      child.stdin.end(input ?? "");
      child.on("error", reject);
      child.on("close", (code) => (code === 0 ? resolve(Buffer.concat(out).toString("utf8")) : reject(new Error(`git ${args[0]} failed: ${err.trim().slice(0, 400)}`))));
    });
  }

  private async init(ws: Workspace) {
    const dir = this.dir(ws);
    if (fs.existsSync(path.join(dir, "locus-ready"))) return;
    fs.mkdirSync(dir, { recursive: true });
    await this.git(ws, ["init", "-q"]);
    for (const [k, v] of [["core.autocrlf", "false"], ["core.safecrlf", "false"], ["core.longpaths", "true"], ["core.fsmonitor", "false"], ["core.quotepath", "false"], ["gc.auto", "0"], ["core.bare", "false"]]) await this.git(ws, ["config", k, v]);
    fs.mkdirSync(path.join(dir, "info"), { recursive: true });
    const own = isInside(ws.root, config.dataDir) ? [`/${path.relative(ws.root, config.dataDir).split(path.sep).join("/")}/`] : [];
    fs.writeFileSync(path.join(dir, "info", "exclude"), [...[...IGNORED_DIRS].filter((d) => d !== "bin" && d !== "vendor").map((d) => `${d}/`), ...own, ".env", ".env.*", "*.pem", "*.key"].join("\n") + "\n");
    fs.writeFileSync(path.join(dir, "info", "attributes"), "* -text -filter -ident !diff\n");
    fs.writeFileSync(path.join(dir, "locus-ready"), "1");
  }

  private async tree(ws: Workspace): Promise<string> {
    await this.init(ws);
    await this.git(ws, ["add", "-A", "--ignore-errors", "."]);
    return (await this.git(ws, ["write-tree"])).trim();
  }

  private row(messageId: string): CheckpointRow | undefined {
    return this.db.prepare("SELECT * FROM checkpoints WHERE message_id = ?").get(messageId) as CheckpointRow | undefined;
  }

  /** Records the state before the turn's first change. */
  begin(ws: Workspace, conversationId: string, messageId: string): Promise<void> {
    return this.serial(ws, async () => {
      if (this.row(messageId)) return;
      const tree = await this.tree(ws);
      this.db.prepare("INSERT OR IGNORE INTO checkpoints (message_id, conversation_id, workspace_id, before_tree, created_at) VALUES (?, ?, ?, ?, ?)").run(messageId, conversationId, ws.id, tree, Date.now());
    });
  }

  /** Records the state after the turn (or now, while it runs) and returns what changed. */
  mark(ws: Workspace, messageId: string): Promise<ChangeStats | null> {
    return this.serial(ws, async () => {
      const row = this.row(messageId);
      if (!row) return null;
      const tree = await this.tree(ws);
      this.db.prepare("UPDATE checkpoints SET after_tree = ? WHERE message_id = ?").run(tree, messageId);
      return this.stats(ws, row.before_tree, tree);
    });
  }

  private async stats(ws: Workspace, a: string, b: string): Promise<ChangeStats> {
    if (a === b) return { files: 0, added: 0, removed: 0 };
    const out = await this.git(ws, ["diff-tree", "-r", "--no-renames", "--numstat", "-z", a, b]);
    const rows = out.split("\0").filter(Boolean).map((l) => l.split("\t"));
    return { files: rows.length, added: rows.reduce((n, r) => n + (Number(r[0]) || 0), 0), removed: rows.reduce((n, r) => n + (Number(r[1]) || 0), 0) };
  }

  private async files(ws: Workspace, a: string, b: string): Promise<FileChange[]> {
    if (a === b) return [];
    const status = (await this.git(ws, ["diff-tree", "-r", "--no-renames", "--name-status", "-z", a, b])).split("\0").filter(Boolean);
    const nums = new Map((await this.git(ws, ["diff-tree", "-r", "--no-renames", "--numstat", "-z", a, b])).split("\0").filter(Boolean).map((l) => {
      const [add, del, ...p] = l.split("\t");
      return [p.join("\t"), [add, del]] as const;
    }));
    const files: FileChange[] = [];
    for (let i = 0; i + 1 < status.length; i += 2) {
      const p = status[i + 1];
      const [add, del] = nums.get(p) ?? ["0", "0"];
      const f: FileChange = { path: p, status: status[i] === "A" ? "added" : status[i] === "D" ? "deleted" : "modified", added: Number(add) || 0, removed: Number(del) || 0, patch: null };
      if (add !== "-" && files.length < 200) {
        const patch = await this.git(ws, ["diff-tree", "-p", "--no-renames", "--no-ext-diff", "--no-textconv", a, b, "--", p]);
        if (patch.length <= PATCH_LIMIT) f.patch = patch;
      }
      files.push(f);
    }
    return files;
  }

  /** One turn's changes, or everything since the conversation's first change. */
  changes(ws: Workspace, scope: { messageId: string } | { conversationId: string }): Promise<FileChange[]> {
    return this.serial(ws, async () => {
      if ("messageId" in scope) {
        const r = this.row(scope.messageId);
        return r ? this.files(ws, r.before_tree, r.after_tree ?? (await this.tree(ws))) : [];
      }
      const first = this.db.prepare("SELECT * FROM checkpoints WHERE conversation_id = ? AND workspace_id = ? ORDER BY created_at LIMIT 1").get(scope.conversationId, ws.id) as CheckpointRow | undefined;
      return first ? this.files(ws, first.before_tree, await this.tree(ws)) : [];
    });
  }

  /** Puts back the files a turn changed. Files changed again since then are left alone and reported. */
  undo(ws: Workspace, messageId: string): Promise<{ restored: string[]; skipped: string[] }> {
    return this.serial(ws, async () => {
      const row = this.row(messageId);
      if (!row?.after_tree) throw new Error("this turn has no recorded changes");
      if (row.undone_at) throw new Error("this turn was already undone");
      const names = async (a: string, b: string) => (await this.git(ws, ["diff-tree", "-r", "--no-renames", "--name-only", "-z", a, b])).split("\0").filter(Boolean);
      const changed = await names(row.before_tree, row.after_tree);
      const since = new Set(await names(row.after_tree, await this.tree(ws)));
      const restored = changed.filter((p) => !since.has(p));
      const skipped = changed.filter((p) => since.has(p));
      if (restored.length) await this.git(ws, ["restore", `--source=${row.before_tree}`, "--worktree", "--staged", "--pathspec-from-file=-", "--pathspec-file-nul"], restored.join("\0") + "\0");
      this.db.prepare("UPDATE checkpoints SET undone_at = ? WHERE message_id = ?").run(Date.now(), messageId);
      return { restored, skipped };
    });
  }
}

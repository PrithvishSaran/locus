import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { config } from "../config";
import { findExe } from "./exe";
import { killTree, shellEnv } from "./shell";
import { readText } from "./text";

const START_MS = 15_000;
const ANSWER_MS = 6000;
/** A language server holds the whole project in memory, which the model needs more. */
const IDLE_MS = 5 * 60_000;
const RETRY_MS = 10 * 60_000;

export interface Problem {
  /** Relative to the project, with forward slashes. */
  file: string;
  line: number;
  column: number;
  message: string;
  code: string;
}

interface Lang {
  id: string;
  ext: RegExp;
  languageId(file: string): string;
  /** The program, or null when it is not on this computer. */
  command(): string[] | null;
}

const require = createRequire(import.meta.url);

/**
 * Servers come from Locus or from PATH, never from the project: checking a file must not run the project's code.
 */
const LANGS: Lang[] = [
  {
    id: "typescript",
    ext: /\.[cm]?[jt]sx?$/i,
    languageId: (f) => (/\.tsx$/i.test(f) ? "typescriptreact" : /\.jsx$/i.test(f) ? "javascriptreact" : /\.[cm]?ts$/i.test(f) ? "typescript" : "javascript"),
    command() {
      try {
        const lib = path.dirname(require.resolve(`@typescript/typescript-${process.platform}-${process.arch}/package.json`, { paths: [path.dirname(require.resolve("typescript/package.json"))] }));
        const exe = path.join(lib, "lib", process.platform === "win32" ? "tsc.exe" : "tsc");
        return fs.existsSync(exe) ? [exe, "--lsp", "--stdio"] : null;
      } catch {
        return null;
      }
    },
  },
  {
    id: "python",
    ext: /\.pyi?$/i,
    languageId: () => "python",
    command() {
      for (const name of ["basedpyright", "pyright"]) {
        const exe = findExe(`${name}-langserver`);
        if (exe) return [exe, "--stdio"];
        // npm installs start scripts, not programs, on Windows: the script itself is run instead.
        for (const dir of (process.env.PATH ?? process.env.Path ?? "").split(path.delimiter)) {
          const js = path.join(dir, "node_modules", name, "langserver.index.js");
          if (dir && path.isAbsolute(dir) && fs.existsSync(js)) return [process.execPath, js, "--stdio"];
        }
      }
      return null;
    },
  },
];

const langOf = (file: string) => LANGS.find((l) => l.ext.test(file));
export const checkable = (file: string) => !!langOf(file);

interface RawDiagnostic {
  range: { start: { line: number; character: number } };
  severity?: number;
  code?: string | number;
  message: string;
}
interface Message {
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { message: string };
}

const key = (abs: string) => (process.platform === "win32" ? abs.toLowerCase() : abs);
const uriOf = (abs: string) => pathToFileURL(abs).href;

/** One language server for one project, spoken to over stdio (Language Server Protocol). */
class Server {
  private child: ChildProcess;
  private buf = Buffer.alloc(0);
  private nextId = 0;
  private waiting = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private open = new Map<string, { version: number; text: string }>();
  /** Servers that report by themselves: the latest report of each file. */
  private pushed = new Map<string, { version: number | null; at: number; items: RawDiagnostic[] }>();
  private onPush = new Set<() => void>();
  private pulls = false;
  readonly ready: Promise<void>;
  dead = false;
  usedAt = Date.now();

  constructor(
    private lang: Lang,
    command: string[],
    private root: string,
  ) {
    this.child = spawn(command[0], command.slice(1), { cwd: config.root, env: shellEnv(), windowsHide: true, stdio: ["pipe", "pipe", "ignore"], detached: process.platform !== "win32" });
    this.child.stdin!.on("error", () => {});
    this.child.stdout!.on("data", (d: Buffer) => this.take(d));
    const gone = () => {
      this.dead = true;
      for (const w of this.waiting.values()) w.reject(new Error("the language server ended"));
      this.waiting.clear();
      this.onPush.forEach((f) => f());
    };
    this.child.on("error", gone);
    this.child.on("exit", gone);
    const uri = uriOf(root);
    this.ready = this.request(
      "initialize",
      {
        processId: process.pid,
        rootUri: uri,
        workspaceFolders: [{ uri, name: path.basename(root) }],
        capabilities: { textDocument: { synchronization: {}, publishDiagnostics: { versionSupport: true }, diagnostic: {} }, workspace: { configuration: true, workspaceFolders: true } },
      },
      START_MS,
    ).then((r) => {
      this.pulls = !!(r as { capabilities?: { diagnosticProvider?: unknown } }).capabilities?.diagnosticProvider;
      this.send({ method: "initialized", params: {} });
    });
    this.ready.catch(() => {});
  }

  stop() {
    this.dead = true;
    killTree(this.child);
  }

  private send(m: Message) {
    const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", ...m }));
    this.child.stdin!.write(`Content-Length: ${body.length}\r\n\r\n`);
    this.child.stdin!.write(body);
  }

  private request(method: string, params: Record<string, unknown>, ms = ANSWER_MS): Promise<unknown> {
    if (this.dead) return Promise.reject(new Error("the language server ended"));
    return new Promise((resolve, reject) => {
      const id = ++this.nextId;
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        reject(new Error(`the language server did not answer in ${ms / 1000} s`));
      }, ms);
      this.waiting.set(id, {
        resolve: (v) => (clearTimeout(timer), resolve(v)),
        reject: (e) => (clearTimeout(timer), reject(e)),
      });
      this.send({ id, method, params });
    });
  }

  private take(d: Buffer) {
    this.buf = Buffer.concat([this.buf, d]);
    for (;;) {
      const head = this.buf.indexOf("\r\n\r\n");
      if (head < 0) return;
      const length = Number(/Content-Length: *(\d+)/i.exec(this.buf.subarray(0, head).toString("latin1"))?.[1]);
      if (!Number.isFinite(length)) return this.stop();
      if (this.buf.length < head + 4 + length) return;
      const m = JSON.parse(this.buf.subarray(head + 4, head + 4 + length).toString("utf8")) as Message;
      this.buf = this.buf.subarray(head + 4 + length);
      this.handle(m);
    }
  }

  private handle(m: Message) {
    if (m.method && m.id !== undefined) {
      // Questions from the server: every setting is left at its default.
      const items = (m.params?.items as unknown[] | undefined) ?? [];
      return this.send({ id: m.id, result: m.method === "workspace/configuration" ? items.map(() => null) : null });
    }
    if (m.method === "textDocument/publishDiagnostics") {
      const p = m.params as { uri: string; version?: number; diagnostics: RawDiagnostic[] };
      if (!p.uri.startsWith("file:")) return;
      this.pushed.set(key(fileURLToPath(p.uri)), { version: p.version ?? null, at: Date.now(), items: p.diagnostics });
      this.onPush.forEach((f) => f());
      return;
    }
    if (m.id === undefined) return;
    const w = this.waiting.get(m.id as number);
    this.waiting.delete(m.id as number);
    if (m.error) w?.reject(new Error(m.error.message));
    else w?.resolve(m.result);
  }

  /** Brings the server's copy of a file up to date. False when the file is gone or not text. */
  private sync(abs: string): boolean {
    const k = key(abs);
    const doc = this.open.get(k);
    const uri = uriOf(abs);
    let text: string;
    try {
      text = readText(abs, abs, 1_500_000).text;
    } catch {
      if (doc) this.send({ method: "textDocument/didClose", params: { textDocument: { uri } } });
      this.open.delete(k);
      return false;
    }
    if (!doc) {
      this.open.set(k, { version: 1, text });
      this.send({ method: "workspace/didChangeWatchedFiles", params: { changes: [{ uri, type: 1 }] } });
      this.send({ method: "textDocument/didOpen", params: { textDocument: { uri, languageId: this.lang.languageId(abs), version: 1, text } } });
    } else if (doc.text !== text) {
      doc.text = text;
      this.send({ method: "textDocument/didChange", params: { textDocument: { uri, version: ++doc.version }, contentChanges: [{ text }] } });
    }
    return true;
  }

  /** The errors (not warnings) of some files, as they are on disk now. */
  async errors(files: string[]): Promise<Problem[]> {
    this.usedAt = Date.now();
    await this.ready;
    const asked = Date.now();
    const changed = new Set(files.filter((f) => this.open.get(key(f))?.text === undefined || !this.same(f)));
    const there = files.filter((f) => this.sync(f));
    const raw = this.pulls ? await Promise.all(there.map((f) => this.request("textDocument/diagnostic", { textDocument: { uri: uriOf(f) } }).then((r) => (r as { items?: RawDiagnostic[] }).items ?? []))) : await this.waitForPush(there, changed, asked);
    return there.flatMap((f, i) =>
      raw[i]
        .filter((d) => (d.severity ?? 1) === 1)
        .map((d) => ({
          file: path.relative(this.root, f).split(path.sep).join("/"),
          line: d.range.start.line + 1,
          column: d.range.start.character + 1,
          message: d.message.split("\n").slice(0, 3).join(" ").replace(/\s+/g, " ").slice(0, 300),
          code: d.code === undefined ? "" : this.lang.id === "typescript" ? `TS${d.code}` : String(d.code),
        })),
    );
  }

  private same(abs: string): boolean {
    try {
      return readText(abs, abs, 1_500_000).text === this.open.get(key(abs))?.text;
    } catch {
      return false;
    }
  }

  private waitForPush(files: string[], changed: Set<string>, since: number): Promise<RawDiagnostic[][]> {
    // A changed file must be reported again; the others may be, when the change reaches them, so they get a moment.
    const fresh = (f: string) => {
      const p = this.pushed.get(key(f));
      const doc = this.open.get(key(f));
      if (!p) return false;
      return !changed.has(f) || (p.version !== null ? p.version >= (doc?.version ?? 0) && p.at >= since : p.at >= since);
    };
    return new Promise((resolve, reject) => {
      let settle: ReturnType<typeof setTimeout> | null = null;
      const done = (e?: Error) => {
        clearTimeout(limit);
        if (settle) clearTimeout(settle);
        this.onPush.delete(look);
        if (e) reject(e);
        else resolve(files.map((f) => this.pushed.get(key(f))?.items ?? []));
      };
      const look = () => {
        if (this.dead) return done(new Error("the language server ended"));
        if (!files.every(fresh)) return;
        if (!changed.size) return done();
        if (settle) clearTimeout(settle);
        settle = setTimeout(done, files.length > 1 ? 250 : 0);
      };
      const limit = setTimeout(() => done(new Error("the language server did not report in time")), ANSWER_MS);
      this.onPush.add(look);
      look();
    });
  }
}

/** Counts per problem, ignoring where it is: an edit above an old error moves it without making it new. */
const identity = (p: Problem) => `${p.file}\0${p.code}\0${p.message}`;

/** Problems in `now` that are not already in `before`. */
export function added(before: Problem[], now: Problem[]): Problem[] {
  const left = new Map<string, number>();
  for (const p of before) left.set(identity(p), (left.get(identity(p)) ?? 0) + 1);
  return now.filter((p) => {
    const n = left.get(identity(p)) ?? 0;
    if (n) left.set(identity(p), n - 1);
    return !n;
  });
}

export const showProblems = (list: Problem[], max = 15) => [...list.slice(0, max).map((p) => `${p.file}:${p.line}:${p.column} ${p.message}${p.code ? ` (${p.code})` : ""}`), ...(list.length > max ? [`… and ${list.length - max} more`] : [])];

/** Type errors of a project's files, from language servers started when first needed and stopped when idle. */
export class Diagnostics {
  private servers = new Map<string, Server>();
  private failed = new Map<string, number>();
  private timer: ReturnType<typeof setInterval> | null = null;
  /** The user's switch. */
  enabled = true;

  constructor(private log: (m: string) => void) {}

  private server(lang: Lang, root: string): Server | null {
    const k = `${lang.id}\0${key(root)}`;
    const s = this.servers.get(k);
    if (s && !s.dead) return s;
    if (Date.now() - (this.failed.get(k) ?? 0) < RETRY_MS) return null;
    // One that just ended is not started over and over.
    if (s) this.failed.set(k, Date.now() - RETRY_MS + 30_000);
    const command = lang.command();
    if (!command) {
      this.failed.set(k, Date.now());
      return null;
    }
    const fresh = new Server(lang, command, root);
    this.servers.set(k, fresh);
    fresh.ready.catch((e: Error) => {
      this.failed.set(k, Date.now());
      this.servers.delete(k);
      fresh.stop();
      this.log(`${lang.id} errors are not reported: ${e.message}`);
    });
    this.timer ??= setInterval(() => this.sweep(), 60_000);
    this.timer.unref?.();
    return fresh;
  }

  private sweep() {
    for (const [k, s] of this.servers)
      if (s.dead || Date.now() - s.usedAt > IDLE_MS) {
        s.stop();
        this.servers.delete(k);
      }
  }

  /** Starts the right server ahead of the first edit. */
  warm(root: string, rel: string) {
    const lang = this.enabled ? langOf(rel) : undefined;
    if (lang) this.server(lang, root);
  }

  /** Errors in these files of one project, or null when nothing on this computer can tell. */
  async errors(root: string, rels: string[]): Promise<Problem[] | null> {
    if (!this.enabled) return null;
    const by = new Map<Lang, string[]>();
    for (const r of rels) {
      const lang = langOf(r);
      if (lang) by.set(lang, [...(by.get(lang) ?? []), path.join(root, r)]);
    }
    const parts = await Promise.all(
      [...by].map(async ([lang, files]) => {
        const s = this.server(lang, root);
        if (!s) return null;
        try {
          return await s.errors(files);
        } catch (e) {
          this.log(`${lang.id} errors: ${(e as Error).message}`);
          return null;
        }
      }),
    );
    const known = parts.filter((p) => p !== null);
    return known.length ? known.flat() : null;
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    for (const s of this.servers.values()) s.stop();
    this.servers.clear();
  }
}

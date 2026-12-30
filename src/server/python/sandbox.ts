import type { Browser, BrowserContext, Page } from "playwright-core";
import { imageType } from "../store/images";
import type { Packages } from "./packages";
import { HOST_JS, WORKER_JS } from "./worker";

/** A made-up address: nothing outside ever answers for it, and every request of the page is answered or refused here. */
const ORIGIN = "https://python.invalid";
const CSP = "default-src 'none'; script-src 'self' 'unsafe-eval' 'wasm-unsafe-eval'; worker-src 'self'; connect-src 'self'";
const HEADERS = { "content-security-policy": CSP, "x-content-type-options": "nosniff" };

export interface PyFile {
  name: string;
  /** Changes when the content does. */
  tag: string;
  data: () => Uint8Array;
}

export interface PyResult {
  value: string;
  output: string;
  error: string;
  images: Uint8Array[];
  files: { name: string; data: Uint8Array }[];
  skipped: string[];
  /** Variables of earlier calls are gone: this is a new interpreter although the conversation had one before. */
  restarted: boolean;
  ms: number;
}

export interface Limits {
  /** Starting Python and fetching libraries. */
  load: number;
  /** The code itself. */
  run: number;
}
export const LIMITS: Limits = { load: 180_000, run: 90_000 };

interface Session {
  conversationId: string;
  context: BrowserContext;
  page: Page;
  sent: Map<string, string>;
  calls: number;
}

/** A file name inside the working folder: relative, no way up, nothing Windows cannot save. */
export function safeName(name: string): string {
  const parts = name
    .replace(/\\/g, "/")
    .split("/")
    .map((p) => p.replace(/[<>:"|?*\u0000-\u001f]/g, "_").trim())
    .filter((p) => p && p !== "." && p !== "..");
  return parts.join("/").slice(-180) || "file";
}

const text = (v: unknown, max: number) => (typeof v === "string" ? v.slice(0, max) : "");
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/**
 * Python for chats. CPython compiled to WebAssembly runs in a worker of a page without a network in a browser without
 * a window, so the code is held by the browser's own sandbox: no files, programs or addresses of this computer. One
 * conversation at a time keeps its variables; it ends with the browser, after five minutes without use.
 */
export class Python {
  private session: Session | null = null;
  private had = new Set<string>();
  private turn: Promise<unknown> = Promise.resolve();
  private hear: ((id: string, text: string) => void) | null = null;

  constructor(
    private browser: () => Promise<Browser>,
    private packages: Packages,
    private limits: Limits = LIMITS,
  ) {}

  /** One call after another: there is one interpreter. */
  run(conversationId: string, code: string, files: PyFile[], signal: AbortSignal, onOutput: (text: string) => void = () => {}): Promise<PyResult> {
    const mine = this.turn.then(() => this.execute(conversationId, code, files, signal, onOutput));
    this.turn = mine.catch(() => {});
    return mine;
  }

  /** Starts Python ahead of a call: the model needs longer to write the code than Python to start. */
  warm(conversationId: string) {
    this.turn = this.turn
      .then(async () => {
        const session = await this.open(conversationId);
        await session.page.evaluate(() => (window as unknown as { warm(): void }).warm());
      })
      .catch(() => {});
  }

  private async execute(conversationId: string, code: string, files: PyFile[], signal: AbortSignal, onOutput: (text: string) => void): Promise<PyResult> {
    signal.throwIfAborted();
    const session = await this.open(conversationId);
    const restarted = session.calls === 0 && this.had.has(conversationId);
    session.calls++;
    this.had.add(conversationId);
    let output = "";
    const id = `${Date.now()}`;
    this.hear = (from, t) => {
      if (from !== id || output.length > 200_000) return;
      output += t;
      onOutput(t);
    };
    const news = files.map((f) => ({ ...f, name: safeName(f.name) })).filter((f) => !f.name.includes("/") && session.sent.get(f.name) !== f.tag);
    const job = { id, code, files: news.map((f) => [f.name, Buffer.from(f.data()).toString("base64")]) };
    const started = Date.now();
    const stop = () => void this.end();
    signal.addEventListener("abort", stop, { once: true });
    let r: Record<string, unknown>;
    try {
      r = (await session.page.evaluate(([j, l]) => (window as unknown as { run(j: unknown, l: unknown): Promise<unknown> }).run(j, l), [job, this.limits] as const)) as Record<string, unknown>;
    } catch (e) {
      signal.throwIfAborted();
      await this.end();
      // Stopping a worker in the middle of compiling a library can take its page along.
      if (Date.now() - started >= this.limits.run) r = { stopped: "time" };
      else throw new Error(`Python stopped unexpectedly, probably out of memory: ${(e as Error).message.split("\n")[0]}`);
    } finally {
      signal.removeEventListener("abort", stop);
      this.hear = null;
    }
    signal.throwIfAborted();
    const why = r.stopped ?? r.broken;
    if (why !== undefined) {
      await this.end();
      if (why === "time") throw new Error(`stopped after ${this.limits.run / 1000} s. Python was restarted: variables are gone, files are kept.${output ? `\nOutput so far:\n${output.slice(-1500)}` : ""}`);
      throw new Error(why === "load" ? "Python or a library did not load in time. Is this computer online? Libraries are downloaded on first use." : `Python could not run this: ${text(why, 600)}`);
    }
    for (const f of news) session.sent.set(f.name, f.tag);
    // What comes out of the sandbox is only data: every part is checked before it is used.
    const bytes = (b: unknown) => new Uint8Array(Buffer.from(text(b, 28_000_000), "base64"));
    const made = list(r.files).slice(0, 10).map((f) => ({ name: safeName(text(list(f)[0], 300)), data: bytes(list(f)[1]) }));
    return {
      value: text(r.value, 100_000),
      output,
      error: text(r.error, 20_000) + (r.error && list(r.missing).length ? `\n${list(r.missing).map((m) => text(m, 300)).join("\n")}` : ""),
      images: list(r.images).slice(0, 6).map(bytes).filter((b) => imageType(b) === "image/png"),
      files: made,
      skipped: list(r.skipped).slice(0, 20).map((s) => text(s, 200)),
      restarted,
      ms: Date.now() - started,
    };
  }

  private async open(conversationId: string): Promise<Session> {
    // Asking for the browser also restarts its idle clock.
    const browser = await this.browser();
    const now = this.session;
    if (now && now.conversationId === conversationId && !now.page.isClosed()) return now;
    await this.end();
    const context = await browser.newContext({ serviceWorkers: "block", acceptDownloads: false, permissions: [] });
    await context.routeWebSocket(/.*/, (ws) => void ws.close());
    await context.route("**/*", async (route) => {
      const u = new URL(route.request().url());
      const give = (body: string | Buffer, contentType: string) => route.fulfill({ body, contentType, headers: HEADERS });
      if (u.origin !== ORIGIN || route.request().method() !== "GET") return route.abort("blockedbyclient");
      if (u.pathname === "/") return give('<!doctype html><script src="/host.js"></script>', "text/html");
      if (u.pathname === "/host.js") return give(HOST_JS, "text/javascript");
      if (u.pathname === "/worker.js") return give(WORKER_JS, "text/javascript");
      try {
        const f = u.pathname.startsWith("/py/") ? await this.packages.file(decodeURIComponent(u.pathname.slice(4))) : null;
        return f ? await give(f.body, f.type) : await route.fulfill({ status: 404, body: "" });
      } catch {
        await route.fulfill({ status: 502, body: "" }).catch(() => {});
      }
    });
    const page = await context.newPage();
    await page.exposeFunction("said", (id: string, t: string) => this.hear?.(id, String(t)));
    await page.goto(`${ORIGIN}/`);
    this.session = { conversationId, context, page, sent: new Map(), calls: 0 };
    return this.session;
  }

  async end() {
    const s = this.session;
    this.session = null;
    await s?.context.close().catch(() => {});
  }
}

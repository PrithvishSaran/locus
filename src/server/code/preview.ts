import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import { APP_SANDBOX, buildDoc, type AppArgs } from "../../shared/app-doc";
import { LIBRARY_HOSTS } from "../../shared/open-ui";
import type { PreviewView } from "../../shared/protocol";
import { config } from "../config";
import { parseBash } from "./bash-parse";
import { findExe } from "./exe";
import type { Jobs } from "./shell";
import type { Workspace } from "./workspace";

const READY_MS = 60_000;
const IDLE_MS = 10 * 60_000;
const FILE = ".claude/launch.json";
export const SIZES = { desktop: { width: 1280, height: 800 }, tablet: { width: 768, height: 1024 }, phone: { width: 390, height: 844 } };
export type Size = keyof typeof SIZES;

export interface LaunchConfig {
  name: string;
  /** The whole command as bash runs it: what the user approves is exactly this. */
  command: string;
  port: number;
}

const quote = (w: string) => (/^[\w@%+=:,./-]+$/.test(w) ? w : `'${w.replace(/'/g, `'\\''`)}'`);
const HOT = /\b(?:vite|next|nuxt|astro|webpack|parcel|react-scripts|ng|remix|svelte-kit|storybook|gatsby|expo|farm|rsbuild|browser-sync|live-server)\b/;
const LOOPBACK = /^(?:localhost|127\.0\.0\.1|\[::1\])$/;

function answers(port: number): Promise<boolean> {
  const one = (host: string) =>
    new Promise<boolean>((ok) => {
      const s = net.connect({ port, host });
      const end = (v: boolean) => (s.destroy(), ok(v));
      s.once("connect", () => end(true));
      s.once("error", () => end(false));
      s.setTimeout(1000, () => end(false));
    });
  return Promise.all([one("127.0.0.1"), one("::1")]).then((r) => r.some(Boolean));
}

interface Running {
  config: LaunchConfig;
  port: number;
  /** Null when the server was already running and Locus only looks at it. */
  jobId: string | null;
  state: "starting" | "ready";
}

/** Dev servers of the open projects, described by the same .claude/launch.json that Claude Code uses, and a browser to look at them. */
export class Previews {
  private running = new Map<string, Running>();
  private pages = new Map<string, Eyes>();
  private browser: Promise<Browser> | null = null;
  private idle: ReturnType<typeof setTimeout> | null = null;

  constructor(private jobs: Jobs) {}

  configs(ws: Workspace): LaunchConfig[] {
    let raw: unknown;
    try {
      raw = JSON.parse(fs.readFileSync(path.join(ws.root, FILE), "utf8"));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw new Error(`${FILE} is not valid JSON: ${(e as Error).message}`);
    }
    const list = (raw as { configurations?: unknown }).configurations;
    return (Array.isArray(list) ? (list as Record<string, unknown>[]) : []).flatMap((c) => {
      if (typeof c?.name !== "string" || typeof c.runtimeExecutable !== "string") return [];
      const args = Array.isArray(c.runtimeArgs) ? c.runtimeArgs.map(String) : [];
      const env = Object.entries((c.env ?? {}) as Record<string, unknown>).filter(([k]) => /^[A-Za-z_]\w*$/.test(k));
      const port = Number(c.port ?? 3000);
      if (!Number.isInteger(port) || port < 1 || port > 65535) return [];
      const run = [...env.map(([k, v]) => `${k}=${quote(String(v))}`), quote(c.runtimeExecutable), ...args.map(quote)].join(" ");
      return [{ name: c.name, command: typeof c.cwd === "string" && c.cwd !== "." ? `cd ${quote(c.cwd)} && ${run}` : run, port }];
    });
  }

  /** What would probably start this project, offered and never run by itself. */
  suggest(ws: Workspace): { command: string; port: number } | null {
    const scripts = ws.packageScripts();
    const name = ["dev", "start", "serve", "preview"].find((n) => scripts[n]);
    if (name) {
      const text = scripts[name];
      const port = /(?:--port[ =]|-p |PORT=)(\d{2,5})/.exec(text)?.[1];
      const usual = /\bvite\b/.test(text) ? 5173 : /\bastro\b/.test(text) ? 4321 : /\bng\b/.test(text) ? 4200 : 3000;
      return { command: `npm run ${name}`, port: Number(port ?? usual) };
    }
    if (fs.existsSync(path.join(ws.root, "manage.py"))) return { command: "python manage.py runserver 8000", port: 8000 };
    if (fs.existsSync(path.join(ws.root, "index.html")) && findExe("python")) return { command: "python -m http.server 8000 --bind 127.0.0.1", port: 8000 };
    return null;
  }

  /** Turns a typed command into an entry; only a plain one, because launch.json has no shell. */
  parse(name: string, command: string, port: number): LaunchConfig {
    // "PORT=3000 npm start" is how people write it: such settings go into the entry's env.
    const lead = /^(?:[A-Za-z_]\w*=[^\s'"$`;|&<>()]*\s+)*/.exec(command.trim())![0];
    const env = lead.trim() ? lead.trim().split(/\s+/) : [];
    const own = env.find((e) => e.startsWith("PORT="));
    if (own) port = Number(own.slice(5));
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("the port must be a number up to 65535");
    const p = parseBash(command.trim().slice(lead.length));
    if (p.complex || p.segments.length !== 1) throw new Error("give one plain command such as npm run dev, without pipes or &&");
    if (port === config.port) throw new Error(`port ${port} is Locus's own`);
    return { name, command: [...env.filter((e) => e !== own), ...p.segments[0].map(quote)].join(" "), port };
  }

  save(ws: Workspace, c: LaunchConfig) {
    const file = path.join(ws.root, FILE);
    let raw: { version?: string; configurations?: Record<string, unknown>[] } = {};
    if (fs.existsSync(file)) {
      this.configs(ws); // says what is wrong with a broken file instead of replacing it
      raw = JSON.parse(fs.readFileSync(file, "utf8")) as typeof raw;
    }
    const words = parseBash(c.command).segments[0];
    const first = words.findIndex((w) => !/^[A-Za-z_]\w*=/.test(w));
    const env = Object.fromEntries(words.slice(0, first).map((w) => [w.slice(0, w.indexOf("=")), w.slice(w.indexOf("=") + 1)]));
    const entry = { name: c.name, runtimeExecutable: words[first], runtimeArgs: words.slice(first + 1), port: c.port, ...(first > 0 ? { env } : {}) };
    const list = (raw.configurations ?? []).filter((x) => x.name !== c.name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify({ version: "0.0.1", ...raw, configurations: [...list, entry] }, null, 2)}\n`);
  }

  pick(ws: Workspace, name?: string): LaunchConfig {
    const all = this.configs(ws);
    const c = name ? all.find((x) => x.name === name) : all[0];
    if (c) return c;
    const s = this.suggest(ws);
    throw new Error(all.length ? `there is no server ${name} in ${FILE}. There are: ${all.map((x) => x.name).join(", ")}` : `${FILE} names no server yet. Call start with name, command and port${s ? `, probably command "${s.command}" and port ${s.port}` : ""}.`);
  }

  private alive(ws: Workspace): Running | undefined {
    const r = this.running.get(ws.id);
    if (r?.jobId && this.jobs.get(r.jobId)?.status !== "running") {
      this.running.delete(ws.id);
      return undefined;
    }
    return r;
  }

  url(ws: Workspace): string | null {
    const r = this.alive(ws);
    return r?.state === "ready" ? `http://localhost:${r.port}` : null;
  }

  log(ws: Workspace, chars = 6000): string {
    const r = this.running.get(ws.id);
    return (r?.jobId && this.jobs.get(r.jobId)?.output.slice(-chars)) || "";
  }

  view(ws: Workspace): PreviewView {
    let configs: LaunchConfig[] = [];
    let error: string | null = null;
    try {
      configs = this.configs(ws);
    } catch (e) {
      error = (e as Error).message;
    }
    const log = this.log(ws, 20_000);
    const r = this.alive(ws);
    return {
      configs,
      suggestion: configs.length ? null : this.suggest(ws),
      error,
      server: r ? { name: r.config.name, url: `http://localhost:${r.port}`, state: r.state, own: !!r.jobId, hot: HOT.test(`${r.config.command} ${Object.entries(ws.packageScripts()).find(([n]) => r.config.command.endsWith(` ${n}`))?.[1] ?? ""}`) } : null,
      log,
    };
  }

  /** Starts a server and waits until it answers. Another one of the same project is stopped first. */
  async start(ws: Workspace, c: LaunchConfig, conversationId: string, signal?: AbortSignal): Promise<{ url: string; note: string }> {
    if (c.port === config.port) throw new Error(`port ${c.port} is Locus's own. Change the port in ${FILE}.`);
    const old = this.alive(ws);
    if (old?.config.name === c.name && old.state === "ready") return { url: `http://localhost:${old.port}`, note: "It was already running." };
    this.stop(ws);
    if (await answers(c.port)) {
      this.running.set(ws.id, { config: c, port: c.port, jobId: null, state: "ready" });
      return { url: `http://localhost:${c.port}`, note: `Something already answers on port ${c.port}, so nothing was started. If that is not this project, use another port.` };
    }
    const job = this.jobs.start(conversationId, c.command, ws.root, { env: { PORT: String(c.port), BROWSER: "none" } });
    const r: Running = { config: c, port: c.port, jobId: job.id, state: "starting" };
    this.running.set(ws.id, r);
    const end = Date.now() + READY_MS;
    while (Date.now() < end) {
      if (signal?.aborted) {
        this.stop(ws);
        throw signal.reason;
      }
      const now = this.jobs.get(job.id);
      if (now?.status !== "running") {
        this.running.delete(ws.id);
        // The caller gets the reason right here, so the model is not told a second time.
        this.jobs.read(job.id, conversationId);
        throw new Error(`the server ended at once with exit code ${now?.exitCode}:\n${now?.output.slice(-3000).trim()}`);
      }
      if (await answers(c.port)) break;
      // Some servers take the next free port and say so.
      const said = Number(/https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]):(\d+)/.exec(now.output)?.[1]);
      if (said && said !== c.port && said !== config.port && (await answers(said))) {
        r.port = said;
        break;
      }
      await new Promise((ok) => setTimeout(ok, 250));
    }
    if (Date.now() >= end) {
      const out = this.log(ws, 2000);
      this.stop(ws);
      throw new Error(`nothing answered on port ${c.port} within ${READY_MS / 1000} s, so it was stopped. Is that the right port?\n${out.trim()}`);
    }
    r.state = "ready";
    return { url: `http://localhost:${r.port}`, note: r.port === c.port ? "" : `It uses port ${r.port} instead of ${c.port}.` };
  }

  /** Files changed: the model's page is loaded again before the next look. */
  touched(ws: Workspace) {
    const e = this.pages.get(ws.id);
    if (e) e.stale = true;
  }

  /** Stops what Locus started; a server that was already there is only let go. */
  stop(ws: Workspace) {
    const r = this.running.get(ws.id);
    this.running.delete(ws.id);
    if (r?.jobId) this.jobs.stop(r.jobId);
    void this.pages.get(ws.id)?.close();
    this.pages.delete(ws.id);
  }

  /** The model's own view of the page: a browser without a window, apart from the user's. */
  async eyes(ws: Workspace): Promise<Eyes> {
    const url = this.url(ws);
    if (!url) throw new Error("no server is running. Start it with action start.");
    const browser = await this.open();
    let e = this.pages.get(ws.id);
    if (!e || e.origin !== url || e.closed) {
      void e?.close();
      e = new Eyes(url, await browser.newContext({ viewport: SIZES.desktop, serviceWorkers: "block", acceptDownloads: false }));
      await e.open();
      this.pages.set(ws.id, e);
    }
    return e;
  }

  /** The browser without a window, started when needed and closed after a while without use. */
  shared(): Promise<Browser> {
    return this.open();
  }

  private async open(): Promise<Browser> {
    this.browser ??= this.launch();
    const browser = await this.browser;
    if (this.idle) clearTimeout(this.idle);
    this.idle = setTimeout(() => void this.closeBrowser(), IDLE_MS);
    this.idle.unref?.();
    return browser;
  }

  /**
   * Runs a render_app answer for a moment, in the same frame the user gets, and returns the errors it throws. It presses
   * the keys and the button that usually start something. Null when no browser is there to try it.
   */
  async tryApp(app: AppArgs): Promise<string[] | null> {
    let context: BrowserContext;
    try {
      context = await (await this.open()).newContext({ viewport: { width: 760, height: 900 }, serviceWorkers: "block", acceptDownloads: false });
    } catch {
      return null;
    }
    try {
      const page = await context.newPage();
      // Edge crashes on a sandboxed frame in a page without an address, so the host page gets a made-up one.
      const host = "http://app.invalid/";
      // Only the libraries the frame's own policy allows; never this computer.
      await context.route("**/*", (r) => (LIBRARY_HOSTS.includes(new URL(r.request().url()).origin) ? r.continue() : r.request().url() === host ? r.fulfill({ contentType: "text/html", body: "<!doctype html><body></body>" }) : r.abort("blockedbyclient")));
      const doc = buildDoc(app, ":root{--bg:#181818;--surface:#232323;--surface-2:#2a2a2a;--text:#ededed;--muted:#a0a0a0;--border:#2d2d2d;--accent:#4a95ee;--radius:8px;--font:system-ui}");
      await page.goto(host);
      await page.evaluate(
        ([srcdoc, sandbox]) => {
          const w = window as unknown as { errors: string[] };
          w.errors = [];
          const f = document.createElement("iframe");
          addEventListener("message", (e) => {
            const d = e.data as { locus?: number; id?: number; method?: string; params?: { message?: string } };
            if (e.source !== f.contentWindow || d?.locus !== 1) return;
            if (d.method === "error") w.errors.push(String(d.params?.message));
            else if (d.id) f.contentWindow!.postMessage({ locus: 1, id: d.id, result: d.method === "state.get" ? null : { ok: true } }, "*");
          });
          f.setAttribute("sandbox", sandbox);
          f.style.cssText = "width:740px;height:880px;border:0";
          f.srcdoc = srcdoc;
          document.body.append(f);
        },
        [doc, APP_SANDBOX] as const,
      );
      const frame = page.frameLocator("iframe");
      await page.waitForTimeout(500);
      await frame.locator("button").first().click({ timeout: 300 }).catch(() => {});
      await frame.locator("body").click({ timeout: 300, position: { x: 5, y: 5 } }).catch(() => {});
      for (const key of ["Enter", "Space", "ArrowRight", "ArrowDown"]) await page.keyboard.press(key).catch(() => {});
      await page.waitForTimeout(700);
      return [...new Set(await page.evaluate(() => (window as unknown as { errors: string[] }).errors))].slice(0, 5);
    } catch {
      return null;
    } finally {
      await context.close().catch(() => {});
    }
  }

  private async launch(): Promise<Browser> {
    let last: unknown;
    for (const channel of ["msedge", "chrome"])
      try {
        const b = await chromium.launch({ channel, headless: true });
        b.on("disconnected", () => {
          this.browser = null;
          this.pages.clear();
        });
        return b;
      } catch (e) {
        last = e;
      }
    this.browser = null;
    throw new Error(`neither Edge nor Chrome could be started: ${String((last as Error).message).split("\n")[0]}`);
  }

  private async closeBrowser() {
    const b = this.browser;
    this.browser = null;
    this.pages.clear();
    await (await b?.catch(() => null))?.close().catch(() => {});
  }

  async close() {
    if (this.idle) clearTimeout(this.idle);
    await this.closeBrowser();
  }
}

export interface Act {
  kind: "click" | "type" | "press" | "select" | "scroll";
  ref?: string;
  text?: string;
}

/** One page of a dev server as the model sees it, with what the browser console and network said about it. */
export class Eyes {
  page!: Page;
  closed = false;
  private notes: string[] = [];
  /** The page text the model has. */
  told: string | null = null;

  /** Lines that are new since then, or null when so much changed that the whole page is the better answer. */
  changes(tree: string): string | null {
    if (this.told === null) return null;
    const left = new Map<string, number>();
    for (const l of this.told.split("\n")) left.set(l, (left.get(l) ?? 0) + 1);
    const lines = tree.split("\n");
    const fresh = lines.filter((l) => {
      const n = left.get(l) ?? 0;
      if (n) left.set(l, n - 1);
      return !n;
    });
    if (lines.length < 12 || fresh.length > lines.length * 0.4) return null;
    const gone = [...left.values()].reduce((a, b) => a + b, 0);
    return `${fresh.join("\n") || "(nothing new)"}${gone ? `\n(${gone} earlier lines are gone)` : ""}`;
  }

  /** Set when files changed since the page was loaded. */
  stale = false;

  constructor(
    readonly origin: string,
    private context: BrowserContext,
  ) {}

  private note(s: string) {
    const line = s.replace(/\s+/g, " ").slice(0, 400);
    if (this.notes.length < 60 && this.notes.at(-1) !== line) this.notes.push(line);
  }

  async open() {
    this.context.setDefaultTimeout(8000);
    // The page may use whatever it needs, but the browser stays on this computer and away from Locus's own buttons.
    await this.context.route("**/*", (route) => {
      const r = route.request();
      const u = new URL(r.url());
      const local = LOOPBACK.test(u.hostname);
      const top = r.isNavigationRequest() && r.frame() === this.page?.mainFrame();
      if ((local && Number(u.port) === config.port) || (top && !local && /^https?:$/.test(u.protocol))) {
        if (!top) return route.abort("blockedbyclient");
        this.note(`navigation to ${u.origin} was blocked: the preview stays on this computer`);
        // "No content" leaves the browser on the page it is on; an error would replace it with an error page.
        return route.fulfill({ status: 204 });
      }
      return route.continue();
    });
    const page = (this.page = await this.context.newPage());
    this.context.on("page", (p) => {
      if (p === page) return;
      this.note(`a new window opened (${p.url()}) and was closed`);
      void p.close().catch(() => {});
    });
    page.on("console", (m) => (m.type() === "error" || m.type() === "warning") && this.note(`console ${m.type()}: ${m.text()}`));
    page.on("pageerror", (e) => this.note(`uncaught error: ${e.message}`));
    page.on("requestfailed", (r) => !/ERR_(?:ABORTED|BLOCKED_BY_CLIENT)/.test(r.failure()?.errorText ?? "") && this.note(`request failed: ${r.method()} ${r.url()} ${r.failure()?.errorText ?? ""}`));
    page.on("response", (r) => r.status() >= 400 && this.note(`${r.status()}: ${r.request().method()} ${r.url()}`));
    page.on("dialog", (d) => {
      this.note(`the page showed a ${d.type()} dialog: "${d.message()}", which was dismissed`);
      void d.dismiss().catch(() => {});
    });
    page.on("close", () => (this.closed = true));
  }

  private async settle() {
    await this.page.waitForLoadState("networkidle", { timeout: 1500 }).catch(() => {});
    await this.page.waitForTimeout(200);
  }

  async goto(to?: string) {
    const target = new URL(to ?? "/", this.origin);
    if (target.origin !== this.origin) throw new Error(`the preview only opens pages of ${this.origin}`);
    this.stale = false;
    await this.page.goto(target.href, { waitUntil: "load", timeout: 20_000 });
    await this.settle();
  }

  async look(o: { path?: string; size?: Size }) {
    if (o.size) await this.page.setViewportSize(SIZES[o.size]);
    if (o.path || this.page.url() === "about:blank") await this.goto(o.path);
    else if (this.stale) await this.goto(this.page.url().startsWith(`${this.origin}/`) ? this.page.url() : "/");
    else await this.settle();
  }

  async act(a: Act) {
    if (this.page.url() === "about:blank") throw new Error("look at the page first");
    const el = () => {
      if (!a.ref || !/^f?\d*e\d+$/.test(a.ref)) throw new Error("give the element's ref from the last look, such as e12");
      return this.page.locator(`aria-ref=${a.ref}`);
    };
    const text = a.text ?? "";
    try {
      if (a.kind === "click") await el().click();
      else if (a.kind === "type") await el().fill(text);
      else if (a.kind === "select") await el().selectOption({ label: text }).catch(() => el().selectOption(text));
      else if (a.kind === "press") await (a.ref ? el().press(text) : this.page.keyboard.press(text));
      else if (a.ref) await el().scrollIntoViewIfNeeded();
      else await this.page.mouse.wheel(0, text === "up" ? -600 : 600);
    } catch (e) {
      throw new Error((e as Error).message.split("\n").slice(0, 3).join(" ").slice(0, 400));
    }
    await this.settle();
  }

  /** What is on the page as text, with a ref on everything that can be used, and what went wrong since the last look. */
  async describe(): Promise<{ url: string; title: string; notes: string[]; tree: string }> {
    const tree = await this.page.ariaSnapshot({ mode: "ai" });
    const u = new URL(this.page.url());
    return { url: u.pathname + u.search + u.hash, title: await this.page.title(), notes: this.notes.splice(0), tree };
  }

  screenshot(): Promise<Buffer> {
    return this.page.screenshot({ type: "jpeg", quality: 82, scale: "css" });
  }

  async close() {
    this.closed = true;
    await this.context.close().catch(() => {});
  }
}

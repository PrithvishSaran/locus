import { createHash } from "node:crypto";
import { auth, Client, StreamableHTTPClientTransport, UnauthorizedError, type CallToolResult, type Tool, type Transport } from "@modelcontextprotocol/client";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { config } from "../config";
import { json, newId, type DB } from "../db";
import type { ConnectorsView, ConnectorTool, ConnectorView, FormField, InterruptRequest, ToolPolicy } from "../../shared/protocol";
import { CATALOG } from "./catalog";
import { AccountAuth, checkServerUrl, guardedFetch } from "./oauth";
import { Secrets } from "./secrets";
import { normalizeUrl } from "../tools/net";

const CONNECT_MS = 30_000;
const CALL_MS = 120_000;
const SIGN_IN_MS = 15 * 60_000;
const GOOGLE = "account:google";
/** The model must not drive Locus's own page: it could press the buttons that are the user's. */
const LOCUS_PORT = new RegExp(`:${config.port}(?:/|$)`);

type AuthKind = "google" | "oauth" | "token" | "none";
interface Row {
  id: string;
  slug: string;
  name: string;
  catalog_id: string | null;
  kind: "http" | "stdio";
  url: string | null;
  command: string | null;
  args: string;
  auth: AuthKind;
  enabled: number;
  tools: string;
  policies: string;
  error: string | null;
}
interface Policy {
  policy: ToolPolicy;
  hash: string;
  changed?: boolean;
}
interface LocalSecrets {
  headers?: Record<string, string>;
  env?: Record<string, string>;
}

/** Who is using a connector right now: questions from the server go to that run's user. */
export interface Caller {
  signal: AbortSignal;
  interrupt(req: Omit<InterruptRequest, "toolCallId">): Promise<string>;
}

interface Live {
  client: Client;
  caller: Caller | null;
  /** Calls to one server run one at a time, so a question from it always belongs to the right run. */
  queue: Promise<unknown>;
}

export class NeedsSignIn extends Error {}

const defHash = (t: Tool) => createHash("sha256").update(JSON.stringify([t.name, t.title, t.description, t.inputSchema, t.annotations])).digest("hex");
const say = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 500);

export interface FoundTool {
  row: Row;
  tool: Tool;
  qualified: string;
  readOnly: boolean;
  policy: ToolPolicy;
}

/** The MCP servers the user connected: configuration, sign-in, live connections and per-tool permissions. */
export class Connectors {
  readonly secrets: Secrets;
  private live = new Map<string, Promise<Live>>();
  /** Sign-ins waiting for the browser to come back, by their state token. */
  private pending = new Map<string, { auth: AccountAuth; server: URL; rows: string[]; until: number }>();

  constructor(
    private db: DB,
    private dataDir: string,
    private log: (m: string) => void,
    readonly redirectUrl = `http://127.0.0.1:${config.port}/api/connectors/callback`,
    /** Tests replace these with local servers. */
    private catalog = CATALOG,
    private googleIssuer = "https://accounts.google.com",
  ) {
    this.secrets = new Secrets(db, dataDir);
  }

  /* ---- stored state ---- */

  private rows(): Row[] {
    return this.db.prepare("SELECT * FROM connectors ORDER BY created_at").all() as unknown as Row[];
  }
  private row(id: string): Row {
    const r = this.db.prepare("SELECT * FROM connectors WHERE id = ?").get(id) as Row | undefined;
    if (!r) throw new Error("that connector no longer exists");
    return r;
  }
  private patch(id: string, p: Partial<Row>) {
    const keys = Object.keys(p) as (keyof Row)[];
    this.db.prepare(`UPDATE connectors SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE id = ?`).run(...keys.map((k) => p[k] ?? null), id);
  }
  private item(r: Row) {
    return r.catalog_id ? this.catalog.find((c) => c.id === r.catalog_id) : undefined;
  }

  private insert(o: { name: string; catalogId?: string; kind: "http" | "stdio"; url?: string; command?: string; args?: string[]; auth: AuthKind; secrets?: LocalSecrets }): Row {
    const id = newId("mcp");
    const base = (o.catalogId ?? o.name).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 30) || "app";
    const taken = new Set(this.rows().map((r) => r.slug));
    let slug = base;
    for (let n = 2; taken.has(slug); n++) slug = `${base}-${n}`;
    this.db
      .prepare("INSERT INTO connectors (id, slug, name, catalog_id, kind, url, command, args, auth, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(id, slug, o.name, o.catalogId ?? null, o.kind, o.url ?? null, o.command ?? null, JSON.stringify(o.args ?? []), o.auth, Date.now());
    if (o.secrets && (Object.keys(o.secrets.headers ?? {}).length || Object.keys(o.secrets.env ?? {}).length)) this.secrets.set(`local:${id}`, o.secrets);
    return this.row(id);
  }

  private tools(r: Row): Tool[] {
    return json<Tool[]>(r.tools, []);
  }

  /** Whether the tool only reads. The server says so itself, which is believed only for services in the catalog. */
  private readOnly(r: Row, t: Tool) {
    return !!this.item(r) && t.annotations?.readOnlyHint === true && t.annotations.destructiveHint !== true;
  }
  private policyOf(r: Row, t: Tool): { policy: ToolPolicy; changed: boolean } {
    const p = json<Record<string, Policy>>(r.policies, {})[t.name];
    if (p && p.hash === defHash(t)) return { policy: p.policy, changed: !!p.changed };
    return { policy: this.readOnly(r, t) ? "allow" : "ask", changed: false };
  }

  private saveTools(id: string, tools: Tool[]) {
    const r = this.row(id);
    const policies = json<Record<string, Policy>>(r.policies, {});
    for (const t of tools) {
      const p = policies[t.name];
      const hash = defHash(t);
      // A tool that is not what the user approved goes back to asking; a blocked one stays blocked.
      if (p && p.hash !== hash) policies[t.name] = { policy: p.policy === "block" ? "block" : "ask", hash, changed: true };
    }
    // A read-only tool allowed by default must not turn into something else unnoticed either.
    for (const old of this.tools(r)) {
      const now = tools.find((t) => t.name === old.name);
      if (now && !policies[now.name] && defHash(now) !== defHash(old)) policies[now.name] = { policy: "ask", hash: defHash(now), changed: true };
    }
    this.patch(id, { tools: JSON.stringify(tools), policies: JSON.stringify(policies), error: null });
  }

  view(): ConnectorsView {
    const google = this.auth(GOOGLE).record();
    return {
      connectors: this.rows().map((r) => this.viewOf(r)),
      catalog: this.catalog.map(({ id, name, by, included, description, auth: a, tokenHelp, tokenUrl }) => ({ id, name, by, included, description, auth: a, tokenHelp, tokenUrl })),
      google: { hasClient: !!google.own, signedIn: !!google.tokens },
      redirectUrl: this.redirectUrl,
    };
  }

  private viewOf(r: Row): ConnectorView {
    const tools = this.tools(r).map((t): ConnectorTool => ({ name: t.name, title: t.title ?? t.annotations?.title ?? t.name.replace(/[_-]+/g, " "), description: (t.description ?? "").slice(0, 600), readOnly: this.readOnly(r, t), ...this.policyOf(r, t) }));
    const signedOut = (r.auth === "oauth" || r.auth === "google") && !this.authFor(r).record().tokens;
    return {
      id: r.id,
      name: r.name,
      catalogId: r.catalog_id,
      kind: r.kind,
      target: r.kind === "http" ? r.url! : this.item(r)?.program ? `Comes with Locus (${this.item(r)!.by})` : [r.command, ...json<string[]>(r.args, [])].join(" "),
      enabled: !!r.enabled,
      status: r.error?.startsWith("client:") ? "client" : signedOut ? "signin" : r.error ? "error" : tools.length ? "ready" : "new",
      error: r.error?.replace(/^client:/, "") ?? null,
      tools,
    };
  }

  /* ---- sign-in ---- */

  private auth(key: string, scope?: string) {
    return new AccountAuth(this.secrets, key, { redirectUrl: this.redirectUrl, scope, googleIssuer: key === GOOGLE ? this.googleIssuer : undefined, log: this.log });
  }
  private googleRows() {
    return this.rows().filter((r) => r.auth === "google");
  }
  private googleScopes() {
    return [...new Set(this.googleRows().flatMap((r) => this.item(r)?.scopes ?? []))].join(" ");
  }
  private authFor(r: Row) {
    return r.auth === "google" ? this.auth(GOOGLE, this.googleScopes()) : this.auth(`oauth:${r.id}`);
  }

  /** Builds the sign-in page's address. The user opens it; the service sends the browser back to finishSignIn(). */
  private async beginSignIn(r: Row): Promise<string> {
    const provider = this.authFor(r);
    const server = new URL(r.url!);
    try {
      await auth(provider, { serverUrl: server, fetchFn: guardedFetch(server), forceReauthorization: true, ...(r.auth === "google" ? { scope: this.googleScopes() } : {}) });
    } catch (e) {
      if (!provider.pending) {
        const noClient = /regist|client/i.test(say(e)) && !provider.record().own;
        const message = noClient ? "This service does not let apps register themselves. Create an OAuth app in its settings and enter the client id here." : `Sign-in could not start: ${say(e)}`;
        this.patch(r.id, { error: `${noClient ? "client:" : ""}${message}` });
        throw new Error(message, { cause: e });
      }
    }
    if (!provider.pending) throw new Error("the service did not offer a sign-in page");
    for (const [k, p] of this.pending) if (p.until < Date.now()) this.pending.delete(k);
    this.pending.set(provider.pending.state, { auth: provider, server, rows: r.auth === "google" ? this.googleRows().map((x) => x.id) : [r.id], until: Date.now() + SIGN_IN_MS });
    return provider.pending.url.toString();
  }

  /** The browser came back from the service's sign-in page. */
  async finishSignIn(params: URLSearchParams): Promise<string> {
    const state = params.get("state") ?? "";
    const p = this.pending.get(state);
    this.pending.delete(state);
    if (!p || p.until < Date.now()) throw new Error("This sign-in has expired or was not started from Locus. Start it again.");
    if (!params.get("code")) throw new Error("The sign-in was cancelled.");
    const transport = new StreamableHTTPClientTransport(p.server, { authProvider: p.auth, fetch: guardedFetch(p.server) });
    await transport.finishAuth(params);
    for (const id of p.rows) this.drop(id);
    // Google lets people untick single permissions, so each service is checked on its own.
    const granted = new Set((p.auth.record().tokens?.scope ?? "").split(" "));
    const names: string[] = [];
    for (const id of p.rows) {
      const r = this.rows().find((x) => x.id === id);
      if (!r) continue;
      names.push(r.name);
      const missing = r.auth === "google" ? (this.item(r)?.scopes ?? []).filter((s) => !granted.has(s)) : [];
      if (missing.length) this.patch(id, { error: "Not all permissions were given. Sign in again and tick every box for this service." });
      else await this.refresh(id).catch((e) => this.log(`connector ${r.name}: ${say(e)}`));
    }
    return names.join(", ");
  }

  /* ---- actions of the settings page ---- */

  /** Adds a catalog service, or returns the one already added. */
  async add(catalogId: string, token?: string): Promise<{ authUrl?: string }> {
    const item = this.catalog.find((c) => c.id === catalogId);
    if (!item) throw new Error("unknown service");
    if (item.auth === "google") return this.google([...new Set([...this.googleRows().map((r) => r.catalog_id!), item.id])]);
    if (item.auth === "token" && !token?.trim()) throw new Error("paste a token first");
    let r = this.rows().find((x) => x.catalog_id === catalogId);
    const secrets = token ? { headers: { Authorization: `Bearer ${token.trim()}` } } : undefined;
    if (!r) r = this.insert({ name: item.name, catalogId, kind: item.program ? "stdio" : "http", url: item.url || undefined, auth: item.auth, secrets });
    else if (secrets) this.secrets.set(`local:${r.id}`, secrets);
    return this.connect(r.id);
  }

  /** Sets which Google services are connected and signs in once for all of them. */
  async google(services: string[], client?: { id: string; secret: string }): Promise<{ authUrl?: string }> {
    const account = this.auth(GOOGLE);
    if (client) {
      if (!/^[\w.-]+\.apps\.googleusercontent\.com$/.test(client.id.trim())) throw new Error("the client ID should end in .apps.googleusercontent.com");
      this.secrets.set(GOOGLE, { own: { id: client.id.trim(), secret: client.secret.trim() } });
    } else if (!account.record().own) throw new Error("add your Google client ID and secret first");
    const items = this.catalog.filter((c) => c.auth === "google" && services.includes(c.id));
    if (!items.length) throw new Error("choose at least one Google service");
    for (const r of this.googleRows()) if (!items.some((i) => i.id === r.catalog_id)) this.remove(r.id);
    for (const i of items) if (!this.googleRows().some((r) => r.catalog_id === i.id)) this.insert({ name: i.name, catalogId: i.id, kind: "http", url: i.url, auth: "google" });
    return { authUrl: await this.beginSignIn(this.googleRows()[0]) };
  }

  /** Signs out of Google and withdraws Locus's access there. The client id stays for next time. */
  async googleSignOut() {
    const account = this.auth(GOOGLE);
    const { tokens } = account.record();
    account.update({ tokens: undefined });
    for (const r of this.googleRows()) this.drop(r.id);
    const token = tokens?.refresh_token ?? tokens?.access_token;
    if (token) await fetch("https://oauth2.googleapis.com/revoke", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token }), signal: AbortSignal.timeout(10_000) }).catch((e) => this.log(`Google access could not be withdrawn: ${say(e)}`));
  }

  async addCustom(o: { name: string; url?: string; command?: string; args?: string[]; env?: Record<string, string>; headers?: Record<string, string>; client?: { id: string; secret?: string } }): Promise<{ id: string; authUrl?: string }> {
    let r: Row;
    if (o.url) {
      const url = checkServerUrl(o.url);
      r = this.insert({ name: o.name, kind: "http", url: url.toString(), auth: Object.keys(o.headers ?? {}).length ? "token" : o.client ? "oauth" : "none", secrets: { headers: o.headers } });
      if (o.client) this.auth(`oauth:${r.id}`).update({ own: o.client });
    } else if (o.command?.trim()) r = this.insert({ name: o.name, kind: "stdio", command: o.command.trim(), args: o.args, auth: "none", secrets: { env: o.env } });
    else throw new Error("give an address or a command");
    return { id: r.id, ...(await this.connect(r.id).catch(() => ({}))) }; // the reason is stored on the connector
  }

  /** Reads the "mcpServers" JSON that Claude Desktop, Claude Code and most MCP docs use. */
  async importJson(text: string): Promise<{ added: string[] }> {
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      throw new Error("that is not valid JSON");
    }
    const all = (raw as { mcpServers?: Record<string, Record<string, unknown>> }).mcpServers ?? (raw as Record<string, Record<string, unknown>>);
    const strings = (x: unknown) => Object.fromEntries(Object.entries((x ?? {}) as Record<string, unknown>).map(([k, v]) => [k, String(v)]));
    const entries = Object.entries(all).filter(([, s]) => s && typeof s === "object" && (typeof s.command === "string" || typeof (s.url ?? s.serverUrl) === "string"));
    if (!entries.length) throw new Error('no servers found: expected {"mcpServers": {"name": {"command": …} or {"url": …}}}');
    await Promise.all(
      entries.map(([name, s]) =>
        this.addCustom({ name, url: (s.url ?? s.serverUrl) as string | undefined, command: s.command as string | undefined, args: Array.isArray(s.args) ? s.args.map(String) : [], env: strings(s.env), headers: strings(s.headers) }),
      ),
    );
    return { added: entries.map(([n]) => n) };
  }

  /** Connects, or returns the sign-in page to open first. */
  async connect(id: string, client?: { id: string; secret?: string }): Promise<{ authUrl?: string }> {
    let r = this.row(id);
    this.drop(id);
    if (client) {
      this.secrets.set(`oauth:${id}`, { own: client });
      this.patch(id, { auth: "oauth", error: null });
      r = this.row(id);
    }
    if ((r.auth === "oauth" || r.auth === "google") && !this.authFor(r).record().tokens) return { authUrl: await this.beginSignIn(r) };
    try {
      await this.refresh(id);
      return {};
    } catch (e) {
      const unauthorized = e instanceof NeedsSignIn || (r.kind === "http" && r.auth === "none" && /\b401\b|unauthorized/i.test(say(e)));
      if (!unauthorized || r.auth === "token") throw e;
      if (r.auth === "none") this.patch(id, { auth: "oauth" });
      return { authUrl: await this.beginSignIn(this.row(id)) };
    }
  }

  setPolicy(id: string, tool: string | null, policy: ToolPolicy) {
    const r = this.row(id);
    const policies = json<Record<string, Policy>>(r.policies, {});
    for (const t of this.tools(r)) if (tool === null || t.name === tool) policies[t.name] = { policy, hash: defHash(t) };
    this.patch(id, { policies: JSON.stringify(policies) });
  }

  setEnabled(id: string, enabled: boolean) {
    this.patch(id, { enabled: enabled ? 1 : 0 });
    if (!enabled) this.drop(id);
  }

  remove(id: string) {
    this.drop(id);
    this.db.prepare("DELETE FROM connectors WHERE id = ?").run(id);
    this.secrets.delete(`local:${id}`);
    this.secrets.delete(`oauth:${id}`);
  }

  /* ---- connections ---- */

  private drop(id: string) {
    const l = this.live.get(id);
    this.live.delete(id);
    void l?.then((x) => x.client.close()).catch(() => {});
  }

  stop() {
    for (const id of [...this.live.keys()]) this.drop(id);
  }

  private open(r: Row): Promise<Live> {
    let l = this.live.get(r.id);
    if (l) return l;
    l = this.start(r);
    this.live.set(r.id, l);
    l.catch((e) => {
      if (this.live.get(r.id) === l) this.live.delete(r.id);
      if (this.rows().some((x) => x.id === r.id)) this.patch(r.id, { error: e instanceof NeedsSignIn ? null : say(e) });
    });
    return l;
  }

  private async start(r: Row): Promise<Live> {
    const local = this.secrets.get<LocalSecrets>(`local:${r.id}`) ?? {};
    let transport: Transport;
    let stderr = "";
    let provider: AccountAuth | undefined;
    if (r.kind === "http") {
      const url = new URL(r.url!);
      if (r.auth === "oauth" || r.auth === "google") {
        provider = this.authFor(r);
        if (!provider.record().tokens) throw new NeedsSignIn(`${r.name} needs you to sign in`);
      }
      transport = new StreamableHTTPClientTransport(url, { authProvider: provider, fetch: guardedFetch(url), requestInit: { headers: local.headers ?? {} }, onInsufficientScope: "throw" });
    } else {
      // Started outside any project, so a program lying in a project folder is never picked up by name.
      const t = new StdioClientTransport({ ...(this.item(r)?.program?.(this.dataDir) ?? { command: r.command!, args: json<string[]>(r.args, []) }), env: { ...getDefaultEnvironment(), ...local.env }, cwd: config.root, stderr: "pipe" });
      t.stderr?.on("data", (d: Buffer) => (stderr = (stderr + d.toString()).slice(-2000)));
      transport = t;
    }
    const live: Live = { client: null as unknown as Client, caller: null, queue: Promise.resolve() };
    const client = new Client(
      { name: "locus", version: "0.2.0" },
      {
        capabilities: { elicitation: { form: {} } },
        versionNegotiation: { mode: "auto" },
        listChanged: { tools: { onChanged: () => void this.refresh(r.id).catch((e) => this.log(`connector ${r.name}: ${say(e)}`)) } },
      },
    );
    live.client = client;
    client.setRequestHandler("elicitation/create", async (req) => {
      const p = req.params as { message?: string; mode?: string; requestedSchema?: { properties?: Record<string, Record<string, unknown>>; required?: string[] } };
      if (!live.caller || (p.mode && p.mode !== "form")) return { action: "decline" };
      const fields = formFields(p.requestedSchema);
      const answer = await live.caller.interrupt({ kind: "form", question: (p.message ?? "Confirm this?").slice(0, 2000), options: [], allowText: false, form: { app: r.name, fields } });
      if (answer.startsWith("deny")) return { action: "decline" };
      return { action: "accept", content: json<Record<string, string | number | boolean>>(answer, {}) };
    });
    try {
      await client.connect(transport, { timeout: CONNECT_MS });
    } catch (e) {
      void client.close().catch(() => {});
      if (e instanceof UnauthorizedError || provider?.pending) throw new NeedsSignIn(`${r.name} needs you to sign in again`);
      if (r.kind === "stdio") throw new Error(`could not start: ${say(e)}${stderr.trim() ? `\n${stderr.trim().split("\n").slice(-6).join("\n")}` : ""}`);
      throw e;
    }
    client.onclose = () => {
      const cur = this.live.get(r.id);
      void cur?.then((x) => x === live && this.live.get(r.id) === cur && this.live.delete(r.id)).catch(() => {});
    };
    return live;
  }

  /** Reads the server's tool list again. */
  async refresh(id: string): Promise<void> {
    const r = this.row(id);
    try {
      const { client } = await this.open(r);
      const tools: Tool[] = [];
      let cursor: string | undefined;
      do {
        const page = await client.listTools(cursor ? { cursor } : undefined, { timeout: CONNECT_MS });
        tools.push(...page.tools);
        cursor = page.nextCursor;
      } while (cursor && tools.length < 500);
      this.saveTools(id, tools);
    } catch (e) {
      const signIn = e instanceof UnauthorizedError || e instanceof NeedsSignIn;
      if (signIn && (r.auth === "oauth" || r.auth === "google")) this.authFor(r).update({ tokens: undefined });
      this.patch(id, { error: signIn ? null : say(e) });
      throw signIn ? new NeedsSignIn(say(e)) : e;
    }
  }

  /* ---- for the agent ---- */

  all(): FoundTool[] {
    return this.rows()
      .filter((r) => r.enabled)
      .flatMap((r) => this.tools(r).map((tool) => ({ row: r, tool, qualified: `${r.slug}.${tool.name}`, readOnly: this.readOnly(r, tool), policy: this.policyOf(r, tool).policy })))
      .filter((t) => t.policy !== "block");
  }

  /**
   * Opening a page in the browser needs no question when the user or a tool already named the address, or it is on this
   * computer (a dev server). Any other address asks: it could carry something out.
   */
  mayRun(t: FoundTool, args: Record<string, unknown>, seen: Set<string>): boolean {
    if (t.row.catalog_id !== "browser" || json<Record<string, Policy>>(t.row.policies, {})[t.tool.name]) return false;
    if (t.tool.name === "browser_navigate") {
      const u = normalizeUrl(String(args.url ?? ""));
      return !!u && (seen.has(u) || /^https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?(?:\/|$)/.test(u)) && !LOCUS_PORT.test(u);
    }
    return ["browser_navigate_back", "browser_close", "browser_resize", "browser_wait_for"].includes(t.tool.name);
  }

  /** One line naming the connected apps, for the model. ToolSearch has their tools. Empty when nothing is connected. */
  summary(): string {
    const apps = [...new Set(this.all().map((t) => (t.row.name.toLowerCase() === t.row.slug ? t.row.name : `${t.row.name} (${t.row.slug})`)))];
    return apps.length ? `connected apps: ${apps.join(", ")}` : "";
  }

  async call(t: FoundTool, args: Record<string, unknown>, caller: Caller): Promise<CallToolResult> {
    if (t.row.catalog_id === "browser" && LOCUS_PORT.test(String(args.url ?? "").replace(/^(https?:\/\/[^/]*)$/, "$1/"))) throw new Error("the browser may not open Locus itself");
    const live = await this.open(this.row(t.row.id));
    const run = live.queue.then(async () => {
      caller.signal.throwIfAborted();
      live.caller = caller;
      try {
        return (await live.client.callTool({ name: t.tool.name, arguments: args }, { signal: caller.signal, timeout: CALL_MS, resetTimeoutOnProgress: true })) as CallToolResult;
      } catch (e) {
        if (e instanceof UnauthorizedError) {
          this.drop(t.row.id);
          this.authFor(t.row).update({ tokens: undefined });
          throw new NeedsSignIn(`${t.row.name} needs the user to sign in again under Connectors`);
        }
        throw e;
      } finally {
        live.caller = null;
      }
    });
    live.queue = run.catch(() => {});
    return run;
  }
}

/** The simple form a server may ask for: flat text, number, yes/no and choice fields. */
function formFields(schema?: { properties?: Record<string, Record<string, unknown>>; required?: string[] }): FormField[] {
  return Object.entries(schema?.properties ?? {})
    .slice(0, 20)
    .map(([name, p]) => {
      const titled = (p.oneOf ?? p.anyOf) as { const: string; title?: string }[] | undefined;
      const options = titled ? titled.map((o) => ({ value: String(o.const), label: o.title ?? String(o.const) })) : Array.isArray(p.enum) ? p.enum.map((v, i) => ({ value: String(v), label: String((p.enumNames as string[] | undefined)?.[i] ?? v) })) : undefined;
      return {
        name,
        label: String(p.title ?? name).slice(0, 200),
        description: p.description ? String(p.description).slice(0, 600) : undefined,
        type: options ? ("choice" as const) : p.type === "boolean" ? ("boolean" as const) : p.type === "number" || p.type === "integer" ? ("number" as const) : ("text" as const),
        options,
        required: !!schema?.required?.includes(name),
        initial: p.default as FormField["initial"],
      };
    });
}


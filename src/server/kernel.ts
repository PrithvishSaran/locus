import path from "node:path";
import { config } from "./config";
import { openDb, type DB } from "./db";
import { Conversations } from "./store/conversations";
import { Artifacts } from "./store/artifacts";
import { Blobs, UiState } from "./store/blobs";
import { Images, imageType } from "./store/images";
import { MemoryStore } from "./memory/store";
import { History } from "./memory/history";
import { loadLocalEmbedder } from "./memory/embedder";
import { Settings } from "./setup/settings";
import { Vault } from "./setup/vault";
import { Skills } from "./skills/store";
import { Provider } from "./llm/provider";
import { JobQueue, Scheduler } from "./llm/scheduler";
import { RunRegistry } from "./agent/runs";
import { Reflector } from "./agent/reflect";
import { executeRun } from "./agent/loop";
import { decideEffort } from "./agent/effort";
import { buildSystemSnapshot } from "./agent/prompt";
import { buildCodeSnapshot } from "./code/prompt";
import { Connectors } from "./connectors/manager";
import { Files, MAX_FILE } from "./store/files";
import { Projects, standing } from "./store/projects";
import { stylePrompt, Styles } from "./store/styles";
import { Packages } from "./python/packages";
import { Python, safeName } from "./python/sandbox";
import { PROFILES } from "./agent/profiles";
import { contextParts, totalOf } from "./agent/usage";
import { CodeService, modeNote } from "./code/session";
import { assemble, headlineTitle, turnContext, userTurn } from "./agent/context";
import type { ChatRequest, ChatStarted, ContextView, Part, PermissionMode, StatusView } from "../shared/protocol";
import type { Services } from "./tools/types";
import type { Workspace } from "./code/workspace";
import type { LlmMessage } from "./llm/types";
import { expect } from "./agent/ondemand";
import { RESEARCH } from "./agent/prompt";
import type { MemoryScope } from "./memory/store";

/** The user wants to see something: the image search is defined for this message. */
const PICTURES = /\b(?:pictures?|photos?|images?|wallpapers?|logos?|screenshots?)\b|\bshow me\b|\blooks? like\b/i;

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** The process-wide kernel: stores, the model client, the slot scheduler, runs and background jobs. */
export class Kernel {
  readonly db: DB;
  readonly conversations: Conversations;
  readonly artifacts: Artifacts;
  readonly blobs: Blobs;
  readonly uiState: UiState;
  readonly memory: MemoryStore;
  readonly scheduler = new Scheduler();
  readonly jobs: JobQueue;
  readonly runs = new RunRegistry();
  readonly reflector: Reflector;
  readonly services: Services;
  readonly code: CodeService;
  readonly connectors: Connectors;
  readonly images: Images;
  readonly files: Files;
  readonly python: Python;
  readonly projects: Projects;
  readonly styles: Styles;
  readonly history: History;
  readonly vault: Vault;
  readonly skills: Skills;
  readonly settings: Settings;
  /** The skill the model wrote last, so that the page can say so. */
  learned: { name: string; at: number } | null = null;
  /** Turns started by finished background commands since the user last wrote, per conversation. */
  private wakes = new Map<string, number>();
  private probeTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    readonly dataDir = config.dataDir,
    readonly provider = new Provider(),
    readonly log: (msg: string) => void = (m) => console.log(`[locus] ${m}`),
  ) {
    this.db = openDb(dataDir);
    this.conversations = new Conversations(this.db);
    this.artifacts = new Artifacts(this.db);
    this.blobs = new Blobs(this.db);
    this.uiState = new UiState(this.db);
    this.memory = new MemoryStore(this.db);
    this.code = new CodeService(this.db, dataDir, log);
    this.connectors = new Connectors(this.db, dataDir, log);
    this.images = new Images(this.db);
    this.files = new Files(this.db);
    this.projects = new Projects(this.db);
    this.styles = new Styles(this.db);
    this.python = new Python(() => this.code.preview.shared(), new Packages(path.join(config.root, "node_modules", "pyodide"), path.join(dataDir, "python")));
    this.provider.image = (id) => this.images.dataUrl(id);
    this.vault = new Vault(this.db, this.connectors.secrets);
    this.blobs.clean = (s) => this.vault.redact(s);
    this.history = new History(this.db, () => !this.scheduler.status().busy && !this.runs.active().length, log);
    this.skills = new Skills(
      dataDir,
      () => this.settings?.claudeSkills ?? true,
      () => this.vault.get("github_token"),
      undefined,
      undefined,
      path.join(config.root, "skills"),
    );
    this.settings = new Settings(this.db, this.code.workspaces, {
      modelUrl: (url) => this.provider.configure(url),
      memory: (on) => this.memory.setEnabled(on),
      memoryOn: () => this.memory.enabled(),
      skillsChanged: () => this.skills.changed(),
      diagnostics: (on) => (this.code.diagnostics.enabled = on),
      diagnosticsOn: () => this.code.diagnostics.enabled,
    });
    this.code.jobs.onEnd = (id) => setTimeout(() => this.wake(id), 400);
    this.jobs = new JobQueue(this.scheduler, log);
    this.reflector = new Reflector(this);
    this.services = { artifacts: this.artifacts, blobs: this.blobs, memory: this.memory, connectors: this.connectors, history: this.history, transcript: this.conversations.transcript, images: this.images, files: this.files, python: this.python, projects: this.projects, skills: this.skills, settings: this.settings, vault: this.vault, tryApp: (app) => this.code.preview.tryApp(app), vision: () => this.provider.status.vision };
  }

  /** Probes the model server now and then: often while it is offline, rarely while it answers. */
  startProbing() {
    const tick = async () => {
      const s = await this.provider.probe();
      this.probeTimer = setTimeout(tick, s.online ? 30_000 : 5_000);
      this.probeTimer.unref?.();
    };
    void tick();
  }

  /** Work that waits until the server is up: old conversations are filed, and meaning search comes back if it was on. */
  warmUp() {
    if (this.memory.enabled()) this.history.backfill((id) => this.exchangesOf(id));
    if (this.flag("semantic")) void this.startSemantic();
  }

  private flag(key: string): boolean {
    return (this.db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | undefined)?.value === "1";
  }

  /** Fetches the text model the first time (the user asked for it), loads it, and lets it read the old conversations. */
  async startSemantic() {
    if (["downloading", "indexing", "ready"].includes(this.history.status().semantic)) return;
    this.history.report("downloading", "Starting");
    try {
      const e = await loadLocalEmbedder(this.dataDir, (d) => this.history.report("downloading", d));
      if (!this.db.isOpen) return;
      this.db.prepare("INSERT INTO settings (key, value) VALUES ('semantic', '1') ON CONFLICT(key) DO UPDATE SET value = '1'").run();
      this.history.use(e);
    } catch (e) {
      this.log(`meaning search could not start: ${(e as Error).message}`);
      this.history.report("error", (e as Error).message.slice(0, 400));
    }
  }

  stopSemantic() {
    this.db.prepare("DELETE FROM settings WHERE key = 'semantic'").run();
    this.history.use(null);
  }

  /** Files a finished exchange, word for word, unless the user wants nothing remembered. */
  fileExchange(assistantMessageId: string) {
    const a = this.conversations.getMessage(assistantMessageId);
    const conv = a && this.conversations.get(a.conversationId);
    const u = a?.parentId ? this.conversations.getMessage(a.parentId) : undefined;
    if (!a || !u || !conv || conv.incognito || !this.memory.enabled()) return;
    this.history.add({ id: a.id, conversationId: conv.id, workspaceId: conv.workspace_id, asked: askedText(u.parts), answered: partsText(a.parts), createdAt: u.createdAt });
  }

  private exchangesOf(conversationId: string) {
    return this.conversations.all(conversationId).flatMap((a) => {
      const u = a.role === "assistant" && a.parentId ? this.conversations.getMessage(a.parentId) : undefined;
      return u ? [{ id: a.id, asked: askedText(u.parts), answered: partsText(a.parts), createdAt: u.createdAt }] : [];
    });
  }

  stop() {
    if (this.probeTimer) clearTimeout(this.probeTimer);
    for (const r of this.runs.active()) r.cancel();
    this.code.jobs.stopAll();
    this.code.diagnostics.stop();
    void this.python.end();
    void this.code.preview.close();
    this.connectors.stop();
    this.db.close();
  }

  status(): StatusView {
    return {
      model: this.provider.status,
      scheduler: this.scheduler.status(),
      memory: { count: this.memory.count(), enabled: this.memory.enabled() },
      learned: this.learned,
      runs: this.runs.recent(30_000).map((r) => ({ runId: r.id, conversationId: r.conversationId, assistantMessageId: r.assistantMessageId, done: r.done })),
    };
  }

  /** queryVector: the message as a vector, when meaning search is on (computed first, so that this stays synchronous). */
  startChat(req: ChatRequest, queryVector: Float32Array | null = null): ChatStarted {
    let conv = req.conversationId ? this.conversations.get(req.conversationId) : undefined;
    if (req.conversationId && !conv) throw new HttpError(404, "conversation not found");
    if (conv && this.runs.activeFor(conv.id)) throw new HttpError(409, "a reply is still being written in this chat");
    const workspaceId = conv ? conv.workspace_id : req.workspaceId;
    const ws = workspaceId ? this.code.workspaces.get(workspaceId) : undefined;
    if (workspaceId && (!ws || !ws.view().available)) throw new HttpError(409, "this project's folder is no longer there");
    if (req.images?.length && !this.provider.status.vision) throw new HttpError(400, "the loaded model can't see images; start one with vision and try again");
    // Two agents editing one folder would undo each other's work and mix up the checkpoints.
    if (ws && this.workspaceBusy(ws.id)) throw new HttpError(409, "another conversation is working in this project; wait for it or stop it");
    if (req.projectId && !conv && (ws || !this.projects.get(req.projectId))) throw new HttpError(404, "project not found");
    conv ??= this.conversations.create({ effort: ws ? "high" : "low", effortMode: "auto", incognito: !!req.incognito, workspaceId: ws?.id, projectId: req.projectId, permission: req.permission });
    if (req.style !== undefined && !ws) {
      const style = this.styles.get(req.style).id;
      if (style !== (conv.style ?? "normal")) this.conversations.update(conv.id, { style });
      conv.style = style;
    }
    if (ws) this.code.workspaces.touch(ws.id);

    let userMessageId: string;
    let text: string;
    if (req.regenerate) {
      const u = req.parentId ? this.conversations.getMessage(req.parentId) : undefined;
      if (!u || u.role !== "user" || u.conversationId !== conv.id) throw new HttpError(400, "regenerate needs the id of a user message in this chat as parentId");
      userMessageId = u.id;
      text = partsText(u.parts);
    } else {
      const safe = this.vault.protect((req.text ?? "").trim());
      text = safe.text;
      const secrets = new Set(safe.names);
      const attachments = (req.attachments ?? [])
        .filter((a) => a.text || a.data)
        .map((a) => {
          const name = safeName(a.name).split("/").pop()!;
          if (a.data) {
            if (ws) throw new HttpError(400, `${a.name}: put files that are not text into the project folder`);
            const data = Buffer.from(a.data, "base64");
            if (data.length > MAX_FILE) throw new HttpError(400, `${a.name} is larger than ${MAX_FILE / 1e6} MB`);
            return { name, text: "", bytes: data.length, data };
          }
          const p = this.vault.protect(a.text!);
          p.names.forEach((n) => secrets.add(n));
          return { name, text: p.text, data: Buffer.from(p.text) };
        });
      const pictures = this.pictures(req.images ?? [], conv.id);
      if (!text && !attachments.length && !pictures.length) throw new HttpError(400, "the message is empty");
      const parentId = req.parentId === undefined ? conv.leaf_id : req.parentId;
      if (parentId) {
        const p = this.conversations.getMessage(parentId);
        if (!p || p.conversationId !== conv.id || p.role !== "assistant") throw new HttpError(400, "parentId must be an assistant message of this chat");
      }
      const memoryOn = !conv.incognito && this.memory.enabled();
      const project = this.projects.get(conv.project_id);
      if (!conv.system_snapshot) {
        const known = memoryOn ? this.memory.profile(this.memoryScope(conv.project_id)).text : "";
        const own = ws ? buildCodeSnapshot(ws, known, this.skills.overview(true)) : buildSystemSnapshot(known, this.skills.overview(false));
        // In the prompt's fixed beginning, the project's files are read once for all of its chats that follow each other.
        const snapshot = [own, standing("user_instructions", this.instructions(), []), ...this.projects.brief(project, "", this.provider.status.contextLength, []).notes].filter(Boolean).join("\n\n");
        this.conversations.update(conv.id, { system_snapshot: snapshot });
        conv.system_snapshot = snapshot;
      }
      const snapshot = conv.system_snapshot;
      const recalled = memoryOn ? this.memory.search(text, { limit: 5, exclude: (m) => snapshot.includes(m.content), scope: this.memoryScope(conv.project_id) }) : [];
      const past = memoryOn ? this.history.recall(text, { workspaceId: conv.workspace_id, projectId: conv.project_id, exclude: conv.id, vector: queryVector }) : [];
      const so = assemble(snapshot, this.conversations.path(conv.id, parentId ?? null));
      const setup = this.setupNotes(text, [...secrets], ws);
      const brief = this.projects.brief(project, text, this.provider.status.contextLength, so);
      if (brief.search) setup.tools.push("project_search");
      if (!ws && PICTURES.test(text)) setup.tools.push("image_search");
      const standingNotes = [standing("user_instructions", this.instructions(), so), ...(ws ? [] : [standing("style", this.styles.get(conv.style).instructions, so)]), ...(req.research && !ws ? [RESEARCH] : [])].filter(Boolean);
      const notes = [...standingNotes, ...brief.notes, ...(ws ? this.codeNotes(conv.permission, parentId, conv.id, ws, so) : []), ...this.appNotes(so), ...setup.notes];
      const content = userTurn(text, turnContext({ now: new Date(), memories: recalled, past, notes, tools: expect(ws ? "code" : "chat", text, setup.tools, so) }), attachments);
      const stored = attachments.map((a) => this.files.put(conv.id, a.name, a.data, "user").id);
      this.wakes.delete(conv.id);
      const user = this.conversations.insertMessage({
        conversationId: conv.id,
        parentId: parentId ?? null,
        role: "user",
        parts: [{ type: "text", text }],
        llm: [{ role: "user", content, ...(pictures.length ? { images: pictures } : {}) }],
        meta: {
          ...(attachments.length ? { attachments: attachments.map((a, i) => ({ id: stored[i], name: a.name, chars: a.text.length, ...("bytes" in a ? { bytes: a.bytes } : {}) })) } : {}),
          ...(pictures.length ? { images: pictures } : {}),
          ...(req.research && !ws ? { research: true } : {}),
          ...(secrets.size ? { secrets: [...secrets] } : {}),
        },
      });
      userMessageId = user.id;
      if (conv.title_source === "auto" && !conv.title) this.conversations.update(conv.id, { title: headlineTitle(text || attachments[0]?.name || "A picture") });
    }

    const firstTurn = this.conversations.path(conv.id, userMessageId).length === 1;
    const decision = decideEffort({
      choice: req.effort,
      current: conv.effort,
      currentMode: conv.effort_mode,
      text,
      promptTokens: conv.last_prompt_tokens,
      prefillTps: this.provider.status.prefillTps,
      budgetMs: config.agent.autoSwitchBudgetMs,
      firstTurn,
      // Agent runs gain nothing from less thinking: the model card reports more failures and retries, not less time.
      ...(ws || this.conversations.getMessage(userMessageId)?.meta.research ? { auto: "high" as const } : {}),
    });
    if (decision.effort !== conv.effort || decision.mode !== conv.effort_mode) this.conversations.update(conv.id, { effort: decision.effort, effort_mode: decision.mode });

    const assistant = this.conversations.insertMessage({ conversationId: conv.id, parentId: userMessageId, role: "assistant", parts: [], llm: [], meta: { effort: decision.effort } });
    const run = this.runs.create(conv.id, userMessageId, assistant.id);
    const notice =
      decision.switched && decision.rereadMs > 1500
        ? `Thinking effort changed to ${decision.effort}: the model re-reads this conversation first (about ${Math.round(decision.rereadMs / 1000)} s).`
        : undefined;
    void executeRun(this, run, decision.effort, notice);
    return { runId: run.id, conversationId: conv.id, userMessageId, assistantMessageId: assistant.id };
  }

  /** Stores new images; an id must belong to the same conversation. */
  private pictures(list: string[], conversationId: string): string[] {
    const data = list.map((x) => {
      const m = /^data:image\/[\w.+-]+;base64,([A-Za-z0-9+/=]+)$/.exec(x);
      if (!m) {
        if (this.images.get(x)?.conversationId !== conversationId) throw new HttpError(400, "that image is not in this conversation");
        return x;
      }
      const bytes = Buffer.from(m[1], "base64");
      if (!imageType(bytes) || bytes.length > 8_000_000) throw new HttpError(400, "images must be PNG, JPEG, GIF, WebP or BMP, up to 8 MB");
      return bytes;
    });
    return data.map((d) => (typeof d === "string" ? d : this.images.put(d, conversationId, "picture")));
  }

  /**
   * A background command ended while nobody was working: the model gets a turn to look at the result. At most five in a
   * row without the user, so that commands which start commands cannot keep it going forever.
   */
  wake(conversationId: string) {
    if (!this.db.isOpen || !this.settings.wake) return;
    const conv = this.conversations.get(conversationId);
    if (!conv?.workspace_id || !conv.leaf_id || !this.code.jobs.hasNews(conversationId) || this.workspaceBusy(conv.workspace_id)) return;
    const ws = this.code.workspaces.get(conv.workspace_id);
    const leaf = this.conversations.getMessage(conv.leaf_id);
    const n = this.wakes.get(conversationId) ?? 0;
    if (!ws?.view().available || leaf?.role !== "assistant" || leaf.meta.finish === "cancelled" || n >= 5) return;
    this.wakes.set(conversationId, n + 1);
    const ended = this.code.jobs.takeEnded(conversationId);
    const so = assemble(conv.system_snapshot ?? "", this.conversations.path(conversationId, leaf.id));
    const context = turnContext({ now: new Date(), memories: [], notes: this.codeNotes(conv.permission, leaf.id, conversationId, ws, so) });
    const lines = ended.map((j) => `Background command ${j.id} (${j.command}) ended with exit code ${j.exitCode}. Last output:\n${this.vault.redact(j.output).slice(-3000).trim() || "(none)"}`);
    const user = this.conversations.insertMessage({
      conversationId,
      parentId: leaf.id,
      role: "user",
      parts: ended.map((j) => ({ type: "notice", tone: j.exitCode ? "warning" : "info", text: `${j.exitCode ? `Command failed with exit code ${j.exitCode}` : "Command finished"}: ${j.command}` })),
      llm: [{ role: "user", content: `${context}\n\n<system-reminder>\nThis message is from Locus, not the user.\n${lines.join("\n\n")}\nGo on with what you were doing if this was needed for it. If nothing is left to do, say in one sentence how it ended.\n</system-reminder>` }],
      meta: {},
    });
    const assistant = this.conversations.insertMessage({ conversationId, parentId: user.id, role: "assistant", parts: [], llm: [], meta: { effort: conv.effort } });
    void executeRun(this, this.runs.create(conversationId, user.id, assistant.id), conv.effort);
  }

  /** Pointers for this message: a link that can be installed, credentials taken out of it, skills that fit it. */
  private setupNotes(text: string, secrets: string[], ws: Workspace | undefined): { notes: string[]; tools: string[] } {
    const notes: string[] = [];
    const tools: string[] = [];
    if (secrets.length) {
      notes.push(`saved credentials from this message: ${secrets.map((n) => `{{secret:${n}}}`).join(", ")}`);
      if (/\b(?:connect|add|set ?up|link|use|mcp|server|api|integrat)/i.test(text)) tools.push("locus.add_connector");
    }
    const link = /https?:\/\/(?:www\.)?(?:github\.com|skills\.sh|raw\.githubusercontent\.com)\/\S+|npx (?:-y )?(?:skills?|add-skill)[^\n]*/i.exec(text)?.[0];
    if (link && (/\b(?:install|skills?|add|use|set ?up|plugin|mcp|connect|get)\b/i.test(text.replace(link, "")) || /skill|\/plugin/i.test(link) || text.trim() === link)) tools.push("locus.install_from_link");
    const fit = this.skills.suggest(text, ws?.skills(), !!ws);
    if (fit.length) notes.push(`skills that may fit, load one with Skill before you start: ${fit.map((s) => `${s.name} (${s.description.slice(0, 90)})`).join("; ")}`);
    return { notes, tools };
  }

  /** Whose memories a chat of this project, or of none, may use. */
  memoryScope(projectId: string | null | undefined): MemoryScope {
    return { projectId: projectId ?? null, account: this.projects.get(projectId)?.accountMemory ?? true };
  }

  /** What the user wants observed in every conversation. Only the user writes it: there is no tool for it. */
  instructions(): string {
    return (this.db.prepare("SELECT value FROM settings WHERE key = 'instructions'").get() as { value: string } | undefined)?.value ?? "";
  }

  setInstructions(text: string) {
    this.db.prepare("INSERT INTO settings (key, value) VALUES ('instructions', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(text.trim());
  }

  /** Files whose text only a program can take out: PDFs, with the python tool's libraries, while the user goes on. */
  async readPdf(fileId: string) {
    const f = this.projects.file(fileId);
    if (!f || !/\.pdf$/i.test(f.name)) return;
    try {
      const code = "from pypdf import PdfReader\nprint('\\n\\n'.join((p.extract_text() or '') for p in PdfReader('file.pdf').pages))";
      const r = await this.python.run(`project:${fileId}`, code, [{ name: "file.pdf", tag: fileId, data: () => f.data }], AbortSignal.timeout(120_000), () => {});
      if (!r.error && r.output.trim() && this.db.isOpen) this.projects.setText(fileId, r.output.trim());
    } catch (e) {
      this.log(`${f.name}: its text could not be taken out: ${(e as Error).message}`);
    }
  }

  /** Moves a chat into a project, or out of one. The model is told what holds there with the next message. */
  moveToProject(conversationId: string, projectId: string | null) {
    const conv = this.conversations.get(conversationId);
    if (!conv) throw new HttpError(404, "conversation not found");
    if (conv.mode === "code") throw new HttpError(400, "a code task belongs to its folder");
    if (projectId && !this.projects.get(projectId)) throw new HttpError(404, "project not found");
    if (this.runs.activeFor(conversationId)) throw new HttpError(409, "wait for the current reply to finish");
    this.conversations.update(conversationId, { project_id: projectId });
  }

  /** The project with everything in it: chats, files, instructions and memory. */
  deleteProject(projectId: string) {
    for (const c of this.conversations.ofProject(projectId)) {
      this.runs.activeFor(c.id)?.cancel();
      this.conversations.delete(c.id);
      this.code.forget(c.id);
    }
    this.memory.deleteProject(projectId);
    this.projects.delete(projectId);
  }

  /** Writes the instructions of a style from a sample of the user's writing, or from a description. */
  async draftStyle(from: { sample?: string; describe?: string }, signal: AbortSignal): Promise<string> {
    if (!this.provider.status.online) throw new HttpError(409, "the model is offline; write the instructions yourself, or start it first");
    const lease = await this.scheduler.acquire("interactive", "Writing a style", signal);
    try {
      return (await this.reflector.sideQuery(lease, { ...PROFILES.chat, specs: [] }, [{ role: "system", content: "You write instructions for writers." }], "off", stylePrompt(from), 600, signal)).trim();
    } finally {
      lease.release();
    }
  }

  private workspaceBusy(workspaceId: string) {
    return this.runs.active().some((r) => this.conversations.get(r.conversationId)?.workspace_id === workspaceId);
  }

  /** What the model must know about this turn beyond the message: the permission mode, and changes the user undid. */
  private codeNotes(mode: PermissionMode, parentId: string | null | undefined, conversationId: string, ws: Workspace, so: LlmMessage[]): string[] {
    // Said once, and again only after it changed.
    const line = `permission mode: ${modeNote(mode)}`;
    const last = so.findLast((m) => (m.role === "user" || m.role === "tool") && /permission mode(?: to|:) /.test(m.content))?.content;
    const notes = last?.slice(last.lastIndexOf("permission mode")).startsWith(line) ? [] : [line];
    const stale = this.code.staleReads(conversationId, ws);
    if (stale.length) notes.push(`changed on disk since you read them: ${stale.slice(0, 20).join(", ")}${stale.length > 20 ? ` and ${stale.length - 20} more` : ""}. Read them again before relying on their content.`);
    if (parentId && this.conversations.getMessage(parentId)?.meta.undoneAt)
      notes.push("The user undid the file changes of your previous turn. Read files again before relying on what you remember of them.");
    return notes;
  }

  /**
   * The connected apps, told to the model only when the conversation does not hold the current list yet: the prompt
   * keeps growing at its end, and connecting an app never rewrites (and so never re-reads) what came before.
   */
  private appNotes(so: LlmMessage[]): string[] {
    const line = this.connectors.summary();
    const known = so.findLast((m) => m.role === "user" && m.content.includes("connected apps: "))?.content;
    if (known?.includes(line || "connected apps: none")) return [];
    return line ? [line] : known ? ["connected apps: none any more."] : [];
  }

  setPermission(conversationId: string, mode: PermissionMode) {
    if (this.conversations.get(conversationId)?.permission === mode) return;
    this.conversations.update(conversationId, { permission: mode });
    if (this.conversations.get(conversationId)?.mode === "code") this.runs.activeFor(conversationId)?.reminders.push(`The user changed it. permission mode: ${modeNote(mode)}`);
  }

  async undoTurn(messageId: string) {
    const m = this.conversations.getMessage(messageId);
    const conv = m && this.conversations.get(m.conversationId);
    const ws = conv?.workspace_id ? this.code.workspaces.get(conv.workspace_id) : undefined;
    if (!m || !conv || !ws) throw new HttpError(404, "no changes to undo");
    if (this.workspaceBusy(ws.id)) throw new HttpError(409, "wait for the current work in this project to finish");
    let r: { restored: string[]; skipped: string[] };
    try {
      r = await this.code.checkpoints.undo(ws, messageId);
    } catch (e) {
      throw new HttpError(409, (e as Error).message);
    }
    this.conversations.updateMessage(messageId, { meta: { ...m.meta, undoneAt: Date.now() } });
    this.code.state(conv.id).reads.clear();
    return r;
  }

  /** What fills the model's window in a conversation, for the ring in the message box. */
  context(conversationId: string): ContextView {
    const conv = this.conversations.get(conversationId);
    if (!conv) throw new HttpError(404, "conversation not found");
    const path = this.conversations.path(conversationId);
    const measured = conv.last_prompt_tokens || null;
    const parts = contextParts(PROFILES[conv.mode], assemble(conv.system_snapshot ?? "", path), measured);
    const job = this.reflector.compacting.get(conversationId);
    const last = path.findLast((m) => m.summary && m.meta.compacted);
    const c = last?.meta.compacted;
    return {
      window: this.provider.status.contextLength,
      used: measured ?? totalOf(parts),
      // Right after a compaction the count is an estimate until the model has read the summary.
      measured: !!measured && path.at(-1)?.id !== last?.id,
      parts,
      compactAt: Math.round(config.agent.compactAt * 100),
      compacting: !!job && !job.failed,
      failed: job?.failed ?? null,
      last: last && c ? { messageId: last.id, at: c.at, before: c.before, after: c.after, auto: c.auto } : null,
    };
  }

  /** The model reads the full messages again. */
  undoCompact(conversationId: string) {
    if (this.runs.activeFor(conversationId)) throw new HttpError(409, "wait for the current reply to finish");
    const conv = this.conversations.get(conversationId);
    const path = this.conversations.path(conversationId);
    const m = path.findLast((x) => x.summary && x.meta.compacted);
    if (!conv || !m) throw new HttpError(400, "this conversation has no summary to undo");
    const { compacted, ...meta } = m.meta;
    this.conversations.updateMessage(m.id, { summary: null, meta });
    const whole = totalOf(contextParts(PROFILES[conv.mode], assemble(conv.system_snapshot ?? "", this.conversations.path(conversationId)), null));
    this.conversations.update(conversationId, { last_prompt_tokens: path.at(-1)!.id === m.id ? compacted!.before : whole });
  }

  compact(conversationId: string, focus?: string) {
    const conv = this.conversations.get(conversationId);
    const path = this.conversations.path(conversationId);
    const leaf = path[path.length - 1];
    if (!conv || leaf?.role !== "assistant") throw new HttpError(400, "there is nothing to compact yet");
    if (this.runs.activeFor(conversationId)) throw new HttpError(409, "wait for the current reply to finish");
    if (leaf.summary) throw new HttpError(400, "everything up to here is already summarized");
    this.reflector.schedule(conversationId, conv.mode, leaf.id, assemble(conv.system_snapshot ?? "", path), conv.effort, { auto: false, focus });
  }
}

/** What a turn was about: the user's words, or the event that started it. */
const askedText = (parts: Part[]) => partsText(parts) || parts.flatMap((p) => (p.type === "notice" ? [p.text] : [])).join("\n");

function partsText(parts: Part[]): string {
  return parts
    .filter((p): p is Extract<Part, { type: "text" }> => p.type === "text")
    .map((p) => p.text)
    .join("\n");
}

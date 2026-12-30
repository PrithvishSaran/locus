import { api, followRun } from "./api";
import { store, type OpenFile } from "./store";
import { applyEvent, emptyDraft, type Draft } from "../shared/reducer";
import type { ChatRequest, FileView, MessageView, Mode, PermissionMode, SearchHit, StatusView } from "../shared/protocol";

const followers = new Map<string, () => void>();
const deltaTimes: number[] = [];

export function toast(text: string) {
  store.set({ toast: text });
  setTimeout(() => store.get().toast === text && store.set({ toast: null }), 4000);
}

export async function refreshList() {
  try {
    store.set({ conversations: await api.conversations(store.get().search) });
  } catch (e) {
    toast((e as Error).message);
  }
}

export async function refreshArtifacts() {
  const id = store.get().currentId;
  store.set({ artifacts: id ? await api.artifacts(id).catch(() => []) : [] });
}

export async function refreshProjects() {
  store.set({ projects: await api.projects().catch(() => store.get().projects) });
}

export async function refreshStyles() {
  store.set({ styles: await api.styles().catch(() => store.get().styles) });
}

/** The list of projects, or one of them. */
export function openProject(id: string | null) {
  store.set({ page: "projects", projectId: id, dialog: null, panel: null, currentId: null, view: null, focus: null, artifacts: [], ...(store.get().mode === "chat" ? {} : { mode: "chat" as const }) });
  void refreshProjects();
}

export async function moveChat(conversationId: string, projectId: string | null) {
  try {
    const view = await api.patchConversation(conversationId, { projectId });
    if (store.get().currentId === conversationId) store.set({ view });
    void refreshList();
    void refreshProjects();
    const name = store.get().projects.find((p) => p.id === projectId)?.name;
    toast(name ? `Moved to ${name}. Its instructions and files hold from the next message.` : "Taken out of the project.");
  } catch (e) {
    toast((e as Error).message);
  }
}

/** The style from the next message on: of the open chat, or of new ones. */
export function pickStyle(id: string) {
  const { currentId, view } = store.get();
  localStorage.setItem("locus.style", id);
  store.set({ styleNext: id });
  if (currentId && view?.conversation.id === currentId) void api.patchConversation(currentId, { style: id }).then((v) => store.get().currentId === currentId && store.set({ view: v }), (e) => toast((e as Error).message));
}

export async function refreshWorkspaces() {
  try {
    const workspaces = await api.workspaces();
    store.set((s) => ({ workspaces, workspaceId: workspaces.some((w) => w.id === s.workspaceId) ? s.workspaceId : null }));
  } catch (e) {
    toast((e as Error).message);
  }
}

export async function refreshSkills() {
  const s = store.get();
  store.set({ skills: await api.skills(s.mode === "code" ? s.workspaceId : null).catch(() => s.skills) });
}

export function setMode(mode: Mode) {
  if (store.get().mode === mode) return;
  localStorage.setItem("locus.mode", mode);
  store.set({ mode, panel: null });
  newChat();
}

export function pickWorkspace(id: string | null) {
  if (id) localStorage.setItem("locus.workspace", id);
  store.set({ workspaceId: id, mode: "code", panel: null });
  newChat();
  void refreshSkills();
}

export async function openFolder(path: string) {
  const w = await api.openWorkspace(path);
  await refreshWorkspaces();
  pickWorkspace(w.id);
}

export async function setPermission(permission: PermissionMode) {
  const id = store.get().currentId;
  if (!id) return store.set({ permissionNext: permission });
  try {
    const view = await api.patchConversation(id, { permission });
    if (store.get().currentId === id) store.set({ view });
  } catch (e) {
    toast((e as Error).message);
  }
}

export async function undoTurn(messageId: string) {
  const id = store.get().currentId;
  if (!id) return;
  try {
    const r = await api.undo(messageId);
    toast(r.skipped.length ? `Restored ${r.restored.length} files. Kept ${r.skipped.join(", ")}: changed again since.` : `Restored ${r.restored.length} file${r.restored.length === 1 ? "" : "s"}.`);
    store.set((s) => ({ changeTick: s.changeTick + 1 }));
    await reloadView(id);
  } catch (e) {
    toast((e as Error).message);
  }
}

export async function compact(focus?: string): Promise<boolean> {
  const id = store.get().currentId;
  if (!id) return toast("There is nothing to compact yet."), false;
  try {
    await api.compact(id, focus);
    toast("Summarizing older messages. You can keep reading.");
    void refreshStatus();
    return true;
  } catch (e) {
    toast((e as Error).message);
    return false;
  }
}

/** The model reads the whole conversation again. */
export async function undoCompact() {
  const id = store.get().currentId;
  if (!id) return;
  try {
    await api.undoCompact(id);
    await reloadView(id);
  } catch (e) {
    toast((e as Error).message);
  }
}

async function reloadView(conversationId: string) {
  const view = await api.conversation(conversationId);
  if (store.get().currentId === conversationId) store.set({ view });
  return view;
}

export async function openConversation(id: string) {
  store.set({ page: null, dialog: null, focus: null, currentId: id, view: null, loadingView: true, effortChoice: null, artifacts: [] });
  try {
    const view = await reloadView(id);
    const { mode, workspaceId } = view.conversation;
    if (store.get().mode !== mode) store.set(() => ({ mode, panel: null }));
    // A file of the chat that was open before does not belong to this one.
    else if (store.get().panel?.file) store.set({ panel: null });
    if (workspaceId) store.set({ workspaceId });
    if (view.activeRunId) {
      const last = view.messages[view.messages.length - 1];
      if (last?.role === "assistant") attachRun({ runId: view.activeRunId, conversationId: id, assistantMessageId: last.id });
    }
    void refreshArtifacts();
  } catch (e) {
    toast((e as Error).message);
    store.set({ currentId: null });
  } finally {
    store.set({ loadingView: false });
  }
}

/** Shows an artifact in the chat it was made in. */
export async function openArtifact(a: { id: string; conversationId: string }) {
  await openConversation(a.conversationId);
  if (store.get().currentId === a.conversationId) store.set({ panel: { tab: "artifacts", artifactId: a.id } });
}

/** Opens the place a search result is from, on whichever branch of the chat it is. */
export async function goTo(h: Pick<SearchHit, "conversationId" | "messageId" | "snippet"> & { callId?: string | null }) {
  if (store.get().currentId !== h.conversationId || store.get().page) await openConversation(h.conversationId);
  const view = store.get().view;
  if (view?.conversation.id !== h.conversationId) return;
  if (!view.messages.some((m) => m.id === h.messageId)) await switchBranch(h.messageId);
  const words = [...h.snippet.matchAll(/\u0001([^\u0002]*)\u0002/g)].map((m) => m[1].toLowerCase());
  store.set({ focus: { messageId: h.messageId, callId: h.callId ?? null, words: [...new Set(words)] } });
}

export const openFile = (file: OpenFile) => store.set({ page: null, dialog: null, panel: { tab: "files", file } });
export const openStored = (f: Pick<FileView, "id" | "name">) => openFile({ name: f.name, url: `/api/files/${f.id}/raw` });

/** An attachment by its name: messages from before attachments had ids. */
export async function openAttachment(a: { id?: string; name: string }) {
  if (a.id) return openStored({ id: a.id, name: a.name });
  const id = store.get().currentId;
  const f = id && (await api.chatFiles(id).catch(() => [])).find((x) => x.name === a.name);
  if (f) openStored(f);
  else toast(`Only the text of ${a.name} was kept, in the message to the model.`);
}

/** A link in an answer that is a path and not an address: a file of the project, or one of this chat. */
export async function openPath(href: string) {
  let path = href;
  try {
    path = decodeURIComponent(href);
  } catch {
    // written with a bare percent sign
  }
  path = path.replace(/#.*$/, "").replace(/(?::\d+){1,2}$/, "").replace(/^\.\//, "");
  if (store.get().mode === "code") return store.set({ panel: { tab: "files", path } });
  const id = store.get().currentId;
  const files = id ? await api.chatFiles(id).catch(() => []) : [];
  const f = files.find((x) => x.name === path) ?? files.find((x) => x.name.split("/").pop() === path.split("/").pop());
  if (f) openStored(f);
  else toast(`There is no file ${path} in this chat.`);
}

export function newChat() {
  store.set({ page: null, dialog: null, projectId: null, focus: null, currentId: null, view: null, effortChoice: null, artifacts: [], panel: ["files", "project"].includes(store.get().panel?.tab ?? "") && !store.get().panel?.file ? store.get().panel : null });
}

const lastWords = (d: Draft) => d.parts.findLast((p) => p.type === "text")?.text ?? "";

/** What the page shows follows what the model did: the preview opens, and the "/" menu has new skills. */
function refreshAfter(d: Draft, id: string, conversationId: string) {
  const p = d.parts.find((x) => x.type === "tool" && x.id === id);
  if (p?.type === "tool" && p.name === "Preview" && (p.args as { action?: string } | undefined)?.action === "start" && store.get().currentId === conversationId) store.set({ panel: { tab: "preview" } });
  if (p?.type === "tool" && /skill|install/.test(p.name === "UseTool" ? String((p.args as { tool?: string } | undefined)?.tool) : p.name.startsWith("locus.") ? p.name : "")) void refreshSkills();
}

/** Runs this page has followed or knew when it opened. */
let known: Set<string> | null = null;

/** Follows replies this page did not start: another tab's, or one begun by a finished background command. */
function joinRuns(runs: StatusView["runs"]) {
  const first = !known;
  known ??= new Set();
  for (const { done, ...r } of runs) {
    if (known.has(r.runId)) continue;
    known.add(r.runId);
    // What had finished before this page opened is already in the conversations it loads.
    if (first && done) continue;
    attachRun(r);
    if (store.get().currentId === r.conversationId) void reloadView(r.conversationId).catch(() => {});
  }
}

export const notificationsOn = () => "Notification" in window && Notification.permission === "granted" && localStorage.getItem("locus.notify") === "1";

/** A desktop notification, only while the user is looking at something else. */
function notify(conversationId: string, title: string, text: string) {
  if (!notificationsOn() || (document.visibilityState === "visible" && document.hasFocus())) return;
  const name = store.get().conversations.find((c) => c.id === conversationId)?.title;
  const n = new Notification(name ? `${title}: ${name}` : title, { body: text.replace(/[#*`_]/g, "").slice(0, 160), tag: conversationId });
  n.onclick = () => {
    window.focus();
    void openConversation(conversationId);
    n.close();
  };
}

/** Streams a run into a draft; when it ends, the persisted message replaces the draft. */
export function attachRun(run: { runId: string; conversationId: string; assistantMessageId: string }) {
  if (followers.has(run.runId)) return;
  known?.add(run.runId);
  const draft = emptyDraft();
  store.set((s) => ({ drafts: { ...s.drafts, [run.assistantMessageId]: draft }, runs: { ...s.runs, [run.runId]: run } }));
  const stop = followRun(
    run.runId,
    (e) => {
      applyEvent(draft, e, e.ts);
      if (e.type === "REASONING_MESSAGE_CONTENT" || e.type === "TEXT_MESSAGE_CONTENT" || e.type === "TOOL_CALL_ARGS") {
        const now = performance.now();
        deltaTimes.push(now);
        while (deltaTimes.length && now - deltaTimes[0] > 2000) deltaTimes.shift();
        store.set({ liveTps: deltaTimes.length / 2 });
      }
      if (e.type === "CUSTOM" && e.name === "interrupt") notify(run.conversationId, "Needs your answer", e.value.question);
      if (e.type === "RUN_FINISHED") notify(run.conversationId, "Finished", lastWords(draft));
      if (e.type === "RUN_ERROR" && e.code !== "cancelled") notify(run.conversationId, "Stopped with an error", e.message);
      if (e.type === "TOOL_CALL_RESULT" && e.status === "done") refreshAfter(draft, e.toolCallId, run.conversationId);
      if (e.type === "CUSTOM" && e.name === "changes") store.set((s) => ({ changeTick: s.changeTick + 1 }));
      if (e.type === "CUSTOM" && e.name === "permission") void reloadView(run.conversationId);
      if (e.type === "CUSTOM" && e.name === "artifact") {
        void refreshArtifacts();
        if (store.get().currentId === run.conversationId) store.set({ panel: { tab: "artifacts", artifactId: e.value.id } });
      }
      store.bump();
    },
    async (lost) => {
      followers.delete(run.runId);
      deltaTimes.length = 0;
      store.set((s) => {
        const runs = { ...s.runs };
        delete runs[run.runId];
        return { runs, liveTps: 0 };
      });
      if (lost) toast("Lost the connection to this reply; showing what was saved.");
      try {
        await reloadView(run.conversationId);
      } finally {
        store.set((s) => {
          const drafts = { ...s.drafts };
          delete drafts[run.assistantMessageId];
          return { drafts };
        });
        store.set((s) => ({ changeTick: s.changeTick + 1 }));
        void refreshList();
        void refreshStatus();
        if (store.get().mode === "code") void refreshWorkspaces();
      }
    },
  );
  followers.set(run.runId, stop);
}

async function start(req: ChatRequest, pendingText: string | null, images: string[] = []) {
  const s = store.get();
  const from = { page: s.page, projectId: s.projectId };
  store.set({ page: null });
  if (pendingText !== null) store.set({ pending: { conversationId: s.currentId, text: pendingText, images } });
  try {
    const started = await api.chat({ ...req, ...(s.effortChoice ? { effort: s.effortChoice } : {}) });
    store.set((cur) => ({
      currentId: started.conversationId,
      effortChoice: null,
      incognitoNext: false,
      researchNext: false,
      // Bypass is chosen for one conversation, never kept for the next.
      ...(cur.permissionNext === "bypass" ? { permissionNext: "acceptEdits" as const } : {}),
      pending: cur.pending ? { ...cur.pending, conversationId: started.conversationId } : null,
    }));
    attachRun({ runId: started.runId, conversationId: started.conversationId, assistantMessageId: started.assistantMessageId });
    await reloadView(started.conversationId);
    void refreshList();
    if (req.projectId) void refreshProjects();
  } catch (e) {
    toast((e as Error).message);
    if (!s.currentId) store.set(from);
  } finally {
    store.set({ pending: null });
  }
}

export function send(text: string, attachments: NonNullable<ChatRequest["attachments"]> = [], images: string[] = []) {
  const s = store.get();
  return start({ conversationId: s.currentId ?? undefined, text, attachments, images, ...(s.mode === "chat" ? { research: s.researchNext || undefined, style: s.currentId ? undefined : s.styleNext, projectId: !s.currentId && s.page === "projects" && s.projectId ? s.projectId : undefined } : {}), ...(s.currentId ? {} : s.mode === "code" ? { workspaceId: s.workspaceId ?? undefined, permission: s.permissionNext } : { incognito: s.incognitoNext, permission: s.permissionNext === "bypass" ? ("bypass" as const) : ("default" as const) }) }, text, images);
}

/** Sends a message to the model while it works; it reads it after its current step. */
export async function steer(text: string): Promise<boolean> {
  const run = activeRunFor(store.get().currentId);
  if (!run) return false;
  // While a question waits, what the user types is the answer to it.
  const ask = store.get().drafts[run.assistantMessageId]?.interrupt;
  if (ask && (ask.kind ?? "question") === "question") return respond(ask.toolCallId, text);
  try {
    await api.steer(run.runId, text);
    return true;
  } catch (e) {
    toast((e as Error).message);
    return false;
  }
}

export function regenerate(user: MessageView) {
  const id = store.get().currentId;
  if (id) return start({ conversationId: id, parentId: user.id, regenerate: true }, null);
}

export function editAndResend(user: MessageView, text: string) {
  const id = store.get().currentId;
  if (id) return start({ conversationId: id, parentId: user.parentId, text, images: user.meta.images }, text, user.meta.images?.map((i) => `/api/images/${i}`));
}

export async function switchBranch(messageId: string) {
  const id = store.get().currentId;
  if (!id) return;
  try {
    store.set({ view: await api.branch(id, messageId) });
  } catch (e) {
    toast((e as Error).message);
  }
}

export function activeRunFor(conversationId: string | null) {
  if (!conversationId) return undefined;
  return Object.values(store.get().runs).find((r) => r.conversationId === conversationId);
}

export async function stop() {
  const run = activeRunFor(store.get().currentId);
  if (run) await api.cancel(run.runId).catch(() => {});
}

export async function respond(toolCallId: string, answer: string): Promise<boolean> {
  const run = activeRunFor(store.get().currentId);
  if (!run) return false;
  try {
    await api.respond(run.runId, toolCallId, answer);
    if (answer === "always") setTimeout(() => void refreshWorkspaces(), 300);
    return true;
  } catch (e) {
    toast((e as Error).message);
    return false;
  }
}

export async function rename(id: string, title: string) {
  await api.patchConversation(id, { title }).catch((e) => toast((e as Error).message));
  await refreshList();
  if (store.get().currentId === id) await reloadView(id);
}

export async function togglePin(id: string, pinned: boolean) {
  await api.patchConversation(id, { pinned }).catch((e) => toast((e as Error).message));
  await refreshList();
}

export async function remove(id: string) {
  await api.deleteConversation(id).catch((e) => toast((e as Error).message));
  if (store.get().currentId === id) newChat();
  await refreshList();
}

let lastBusy = false;
/** Undefined until the first answer: what was learned before this page opened is no news. */
let seenLearned: number | undefined;
export async function refreshStatus() {
  try {
    const status = await api.status();
    if (status.learned && seenLearned !== undefined && status.learned.at !== seenLearned) {
      toast(`Locus learned a skill: ${status.learned.name}. It is under Plugins.`);
      void refreshSkills();
    }
    seenLearned = status.learned?.at ?? 0;
    const busy = status.scheduler.busy || status.scheduler.queue.length > 0;
    store.set({ status });
    joinRuns(status.runs);
    // Background work (titles, memory, compaction) just finished: pick up its results.
    if (lastBusy && !busy) {
      void refreshList();
      const id = store.get().currentId;
      if (id && !activeRunFor(id)) void reloadView(id).catch(() => {});
    }
    lastBusy = busy;
  } catch {
    store.set((s) => ({ status: s.status ? { ...s.status, model: { ...s.status.model, online: false, error: "Locus server unreachable" } } : null }));
  }
}

export function startStatusLoop() {
  const loop = async () => {
    await refreshStatus();
    const s = store.get();
    const busy = Object.keys(s.runs).length > 0 || !!s.status?.scheduler.busy || (s.status?.scheduler.queue.length ?? 0) > 0;
    setTimeout(loop, busy ? 1200 : 4000);
  };
  void loop();
}

let lastActivity = 0;
/** Tells the server the user is typing, so background work waits (at most every 2 s). */
export function noteTyping() {
  const now = Date.now();
  if (now - lastActivity < 2000) return;
  lastActivity = now;
  void api.activity().catch(() => {});
}

export function setTheme(theme: "dark" | "light") {
  localStorage.setItem("locus.theme", theme);
  document.documentElement.dataset.theme = theme;
  store.set({ theme });
}

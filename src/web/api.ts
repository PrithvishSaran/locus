import type {
  ConnectorsView,
  ToolPolicy,
  FileChange,
  JobView,
  PermissionMode,
  WorkspaceView,
  ArtifactCard, ArtifactSummary, ContextView,
  ArtifactVersion,
  FileView,
  ChatRequest,
  ChatStarted,
  ConversationSummary,
  ConversationView,
  EffortChoice,
  MemoryItem,
  ProjectSummary,
  ProjectView,
  StyleView,
  MemoryKind,
  StatusView,
  HistoryStatus,
  PreviewView,
  SearchHit,
  SettingsView,
  SettingValue,
  SkillPreview,
  SkillView,
  WireEvent,
} from "../shared/protocol";

async function call<T>(path: string, init?: RequestInit & { json?: unknown }): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: init?.json !== undefined ? { "content-type": "application/json" } : undefined,
    body: init?.json !== undefined ? JSON.stringify(init.json) : init?.body,
  });
  if (!res.ok) {
    const j = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new Error(j?.error ?? `Request failed (HTTP ${res.status})`);
  }
  return (await res.json()) as T;
}

export interface FolderListing {
  path: string;
  parent: string | null;
  folders: { name: string; path: string; project: boolean }[];
  drives: string[];
}
export interface FileEntry {
  name: string;
  path: string;
  dir: boolean;
}
const enc = encodeURIComponent;

type SignIn = { authUrl?: string };

export const api = {
  preview: (ws: string) => call<PreviewView>(`/api/workspaces/${ws}/preview`),
  startPreview: (ws: string, json: { name?: string; command?: string; port?: number; conversationId?: string }) => call<PreviewView>(`/api/workspaces/${ws}/preview`, { method: "POST", json }),
  stopPreview: (ws: string) => call<PreviewView>(`/api/workspaces/${ws}/preview`, { method: "DELETE" }),
  skills: (workspace?: string | null) => call<SkillView[]>(`/api/skills${workspace ? `?workspace=${enc(workspace)}` : ""}`),
  skill: (name: string, workspace?: string | null) => call<{ text: string; dir: string; files: string[] }>(`/api/skills/${enc(name)}${workspace ? `?workspace=${enc(workspace)}` : ""}`),
  previewSkills: (source: string, skills?: string[]) => call<SkillPreview>("/api/skills/preview", { method: "POST", json: { source, skills } }),
  installSkills: (id: string, names: string[], replace: boolean) => call<{ installed: string[] }>("/api/skills/install", { method: "POST", json: { id, names, replace } }),
  createSkill: (json: { name: string; description: string; instructions: string }) => call<{ installed: string[] }>("/api/skills/create", { method: "POST", json }),
  removeSkill: (name: string) => call<{ ok: true }>(`/api/skills/${enc(name)}`, { method: "DELETE" }),
  settings: (workspace?: string | null) => call<SettingsView>(`/api/settings${workspace ? `?workspace=${enc(workspace)}` : ""}`),
  changeSettings: (changes: Record<string, SettingValue>, workspace?: string | null) => call<SettingsView>("/api/settings", { method: "PATCH", json: { changes, workspace: workspace ?? undefined } }),
  removeSecret: (name: string) => call<{ ok: true }>(`/api/secrets/${enc(name)}`, { method: "DELETE" }),
  setSemantic: (on: boolean) => call<HistoryStatus>("/api/memory/semantic", { method: "PUT", json: { on } }),
  connectors: () => call<ConnectorsView>("/api/connectors"),
  addConnector: (id: string, token?: string) => call<SignIn>("/api/connectors/catalog", { method: "POST", json: { id, token } }),
  connectGoogle: (services: string[], client?: { id: string; secret: string }) => call<SignIn>("/api/connectors/google", { method: "POST", json: { services, client } }),
  googleSignOut: () => call<{ ok: true }>("/api/connectors/google/signout", { method: "POST" }),
  addCustomConnector: (json: { name: string; url?: string; command?: string; args?: string[]; env?: Record<string, string>; headers?: Record<string, string> }) => call<SignIn & { id: string }>("/api/connectors/custom", { method: "POST", json }),
  importConnectors: (text: string) => call<{ added: string[] }>("/api/connectors/import", { method: "POST", json: { text } }),
  connectConnector: (id: string, client?: { id: string; secret?: string }) => call<SignIn>(`/api/connectors/${id}/connect`, { method: "POST", json: { client } }),
  patchConnector: (id: string, json: { enabled?: boolean; policy?: { tool: string | null; policy: ToolPolicy } }) => call<{ ok: true }>(`/api/connectors/${id}`, { method: "PATCH", json }),
  removeConnector: (id: string) => call<{ ok: true }>(`/api/connectors/${id}`, { method: "DELETE" }),
  steer: (runId: string, text: string) => call<{ ok: true }>(`/api/runs/${runId}/steer`, { method: "POST", json: { text } }),
  compact: (id: string, focus?: string) => call<{ ok: true }>(`/api/conversations/${id}/compact`, { method: "POST", json: { focus } }),
  undoCompact: (id: string) => call<{ ok: true }>(`/api/conversations/${id}/compact`, { method: "DELETE" }),
  context: (id: string) => call<ContextView>(`/api/conversations/${id}/context`),
  workspaces: () => call<WorkspaceView[]>("/api/workspaces"),
  openWorkspace: (path: string) => call<WorkspaceView>("/api/workspaces", { method: "POST", json: { path } }),
  patchWorkspace: (id: string, json: { checkCommand?: string | null; checkEnabled?: boolean; allow?: string[]; trust?: boolean }) => call<WorkspaceView>(`/api/workspaces/${id}`, { method: "PATCH", json }),
  removeWorkspace: (id: string) => call<{ ok: true }>(`/api/workspaces/${id}`, { method: "DELETE" }),
  folders: (path = "") => call<FolderListing>(`/api/folders?path=${enc(path)}`),
  files: (ws: string, path: string) => call<FileEntry[]>(`/api/workspaces/${ws}/files?path=${enc(path)}`),
  findFiles: (ws: string, q: string) => call<FileEntry[]>(`/api/workspaces/${ws}/files?q=${enc(q)}`),
  rawFile: (ws: string, path: string) => `/api/workspaces/${ws}/raw?path=${enc(path)}`,
  chatFiles: (id: string) => call<FileView[]>(`/api/conversations/${id}/files`),
  search: (q: string, conversation: string | null, from: string) => call<SearchHit[]>(`/api/search?q=${enc(q)}${conversation ? `&conversation=${conversation}` : ""}${from ? `&from=${from}` : ""}`),
  changes: (id: string, message?: string) => call<FileChange[]>(`/api/conversations/${id}/changes${message ? `?message=${enc(message)}` : ""}`),
  undo: (messageId: string) => call<{ restored: string[]; skipped: string[] }>(`/api/messages/${messageId}/undo`, { method: "POST" }),
  jobs: (id: string) => call<JobView[]>(`/api/conversations/${id}/jobs`),
  stopJob: (id: string) => call<{ ok: boolean }>(`/api/jobs/${id}/stop`, { method: "POST" }),
  status: () => call<StatusView>("/api/status"),
  conversations: (q = "") => call<ConversationSummary[]>(`/api/conversations${q ? `?q=${encodeURIComponent(q)}` : ""}`),
  conversation: (id: string) => call<ConversationView>(`/api/conversations/${id}`),
  patchConversation: (id: string, json: { title?: string; pinned?: boolean; effort?: EffortChoice; permission?: PermissionMode; projectId?: string | null; style?: string }) => call<ConversationView>(`/api/conversations/${id}`, { method: "PATCH", json }),
  deleteConversation: (id: string) => call<{ ok: true }>(`/api/conversations/${id}`, { method: "DELETE" }),
  branch: (id: string, messageId: string) => call<ConversationView>(`/api/conversations/${id}/branch`, { method: "POST", json: { messageId } }),
  chat: (json: ChatRequest) => call<ChatStarted>("/api/chat", { method: "POST", json }),
  cancel: (runId: string) => call<{ ok: true }>(`/api/runs/${runId}/cancel`, { method: "POST" }),
  respond: (runId: string, toolCallId: string, answer: string) => call<{ ok: true }>(`/api/runs/${runId}/respond`, { method: "POST", json: { toolCallId, answer } }),
  artifacts: (conversationId: string) => call<ArtifactSummary[]>(`/api/conversations/${conversationId}/artifacts`),
  allArtifacts: (limit = 200) => call<ArtifactCard[]>(`/api/artifacts?limit=${limit}`),
  artifact: (id: string) => call<{ artifact: ArtifactSummary; versions: ArtifactVersion[] }>(`/api/artifacts/${id}`),
  memory: () => call<{ items: MemoryItem[]; profile: string; enabled: boolean; history: HistoryStatus; download: string }>("/api/memory"),
  addMemory: (content: string, kind: MemoryKind, projectId?: string | null) => call<{ item: MemoryItem | null }>("/api/memory", { method: "POST", json: { content, kind, projectId } }),
  patchMemory: (id: string, json: { content?: string; kind?: MemoryKind; pinned?: boolean }) => call<{ item: MemoryItem }>(`/api/memory/${id}`, { method: "PATCH", json }),
  deleteMemory: (id: string) => call<{ ok: true }>(`/api/memory/${id}`, { method: "DELETE" }),
  setMemoryEnabled: (enabled: boolean) => call<{ enabled: boolean }>("/api/memory-settings", { method: "PUT", json: { enabled } }),
  projects: () => call<ProjectSummary[]>("/api/projects"),
  project: (id: string) => call<ProjectView>(`/api/projects/${id}`),
  createProject: (json: { name: string; description?: string }) => call<ProjectView>("/api/projects", { method: "POST", json }),
  patchProject: (id: string, json: { name?: string; description?: string; instructions?: string; accountMemory?: boolean; pinned?: boolean; archived?: boolean }) => call<ProjectView>(`/api/projects/${id}`, { method: "PATCH", json }),
  deleteProject: (id: string) => call<{ ok: true }>(`/api/projects/${id}`, { method: "DELETE" }),
  addProjectFile: (id: string, json: { name: string; text?: string; data?: string }) => call<ProjectView>(`/api/projects/${id}/files`, { method: "POST", json }),
  removeProjectFile: (id: string, file: string) => call<ProjectView>(`/api/projects/${id}/files/${file}`, { method: "DELETE" }),
  styles: () => call<StyleView[]>("/api/styles"),
  saveStyle: (json: { name: string; instructions: string }, id?: string) => call<StyleView>(`/api/styles${id ? `/${id}` : ""}`, { method: id ? "PUT" : "POST", json }),
  deleteStyle: (id: string) => call<{ ok: true }>(`/api/styles/${id}`, { method: "DELETE" }),
  draftStyle: (json: { sample?: string; describe?: string }) => call<{ instructions: string }>("/api/styles/draft", { method: "POST", json }),
  instructions: () => call<{ text: string }>("/api/instructions"),
  setInstructions: (text: string) => call<{ text: string }>("/api/instructions", { method: "PUT", json: { text } }),
  uiState: (id: string) => call<Record<string, unknown>>(`/api/ui-state/${encodeURIComponent(id)}`),
  saveUiState: (id: string, state: Record<string, unknown>) => call<{ ok: true }>(`/api/ui-state/${encodeURIComponent(id)}`, { method: "PUT", json: state }),
  activity: () => call<{ ok: true }>("/api/activity", { method: "POST" }),
};

/**
 * Follows a run's events. EventSource reconnects by itself and sends Last-Event-ID, so the server replays what was
 * missed; the stream is closed here once the run ends (otherwise EventSource would keep reconnecting).
 */
export function followRun(runId: string, onEvent: (e: WireEvent) => void, onEnd: (lost: boolean) => void): () => void {
  const es = new EventSource(`/api/runs/${runId}/events`);
  let ended = false;
  const end = (lost: boolean) => {
    if (ended) return;
    ended = true;
    es.close();
    onEnd(lost);
  };
  es.onmessage = (m) => {
    const e = JSON.parse(m.data) as WireEvent;
    onEvent(e);
    if (e.type === "RUN_FINISHED" || e.type === "RUN_ERROR") end(false);
  };
  es.onerror = () => {
    if (es.readyState === EventSource.CLOSED) end(true);
  };
  return () => end(false);
}

/** Saves per-surface state at most every 400 ms. */
export function debouncedSaver(id: string) {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let latest: Record<string, unknown> = {};
  return (state: Record<string, unknown>) => {
    latest = state;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => void api.saveUiState(id, latest).catch(() => {}), 400);
  };
}

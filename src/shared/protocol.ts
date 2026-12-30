// Wire types shared by the server and the browser. Event names follow AG-UI so a standard client can be
// attached later; CUSTOM carries the Locus-specific signals (prefill progress, usage, interrupts).

export type Effort = "off" | "low" | "high" | "xhigh";
export type EffortChoice = "auto" | Effort;
export const EFFORTS: Effort[] = ["off", "low", "high", "xhigh"];

export interface Usage {
  promptTokens: number;
  cachedTokens: number;
  completionTokens: number;
  reasoningTokens: number;
  /** Wall time of the model calls, ms. */
  ms: number;
  /** Decode speed of the last call, tokens/s. */
  decodeTps?: number;
}

export interface Source {
  title: string;
  url: string;
}

export interface FileView {
  id: string;
  name: string;
  size: number;
}

export interface ToolResultView {
  /** One line for the collapsed tool card. */
  summary?: string;
  error?: string;
  sources?: Source[];
  /** Text to show when the card is expanded (stdout of run_js, a fetched page excerpt...). */
  detail?: string;
  artifact?: { id: string; title: string; kind: ArtifactKind; version: number };
  /** ask_user: what the user answered. */
  answer?: string;
  /** Code mode: the file a tool touched (relative to the project) and its change as a unified diff. */
  path?: string;
  diff?: string;
  added?: number;
  removed?: number;
  exitCode?: number | null;
  /** Ids of images the call returned. */
  images?: string[];
  /** Pictures found on the web, with where they are from. */
  pictures?: WebPicture[];
  /** Files the call made for the user. */
  files?: FileView[];
  /** A page the user has to open to go on (a sign-in). */
  link?: { label: string; url: string };
  /** Edit and Write: type errors the change brought in. */
  problems?: string[];
  /** Set when a background command was started. */
  jobId?: string;
}

/** A picture from an image search. The small version is stored with the chat, so showing it asks no other site. */
export interface WebPicture {
  /** Id of the stored small version. */
  id: string;
  title: string;
  /** The page it is on. */
  page: string;
  /** The full picture. */
  url: string;
  width: number;
  height: number;
  /** Creator and licence, when known. */
  credit?: string;
}

/** A chat project: instructions, files, memory and chats that belong together. */
export interface ProjectSummary {
  id: string;
  name: string;
  description: string;
  instructions: string;
  /** Whether its chats also use what is remembered outside of projects. */
  accountMemory: boolean;
  pinned: boolean;
  archivedAt: number | null;
  createdAt: number;
  updatedAt: number;
  chats: number;
  files: number;
}

export interface ProjectFile {
  id: string;
  name: string;
  size: number;
  /** Length of its text. */
  chars: number;
  /** False: only the python tool can open it. */
  readable: boolean;
  createdAt: number;
}

export interface ProjectView {
  project: ProjectSummary;
  files: ProjectFile[];
  chats: ConversationSummary[];
  /** Files beyond the budget are searched instead of read whole. */
  capacity: { chars: number; budget: number; searched: boolean };
  memories: number;
}

/** A way of writing the user can pick per chat. */
export interface StyleView {
  id: string;
  name: string;
  hint: string;
  instructions: string;
  preset: boolean;
}

export type ToolStatus = "streaming" | "running" | "waiting" | "done" | "error";

export type Part =
  | { type: "text"; text: string }
  | { type: "reasoning"; text: string; startedAt: number; endedAt?: number }
  | {
      type: "tool";
      id: string;
      name: string;
      argsText: string;
      args?: unknown;
      status: ToolStatus;
      result?: ToolResultView;
      /** Output streamed while the tool runs (shell output). Dropped once the result arrives. */
      live?: string;
      /** What the call is waiting for, while its status is "waiting". */
      ask?: InterruptRequest;
      startedAt: number;
      endedAt?: number;
    }
  /** A message the user sent while the run was working. */
  | { type: "steer"; text: string }
  | { type: "notice"; tone: "info" | "warning" | "error"; text: string };

/**
 * default: asks before edits and commands. acceptEdits: edits files freely, asks before commands that are not
 * read-only. plan: explores only, then presents a plan. auto: asks only before risky commands.
 */
export type PermissionMode = "default" | "acceptEdits" | "plan" | "auto" | "bypass";
export const PERMISSION_MODES: PermissionMode[] = ["default", "acceptEdits", "plan", "auto", "bypass"];

export type ToolPolicy = "allow" | "ask" | "block";

export interface CatalogEntry {
  id: string;
  name: string;
  /** Who runs the service or wrote the server. */
  by: string;
  /** Comes with Locus: nothing to sign in to or download. */
  included?: boolean;
  description: string;
  /** google: the shared Google account. oauth: sign in on the service's page. token: paste a token. none: nothing. */
  auth: "google" | "oauth" | "token" | "none";
  tokenHelp?: string;
  tokenUrl?: string;
}

export interface ConnectorTool {
  name: string;
  title: string;
  description: string;
  readOnly: boolean;
  policy: ToolPolicy;
  /** The server changed this tool after the user had decided about it; it asks again. */
  changed: boolean;
}

export interface ConnectorView {
  id: string;
  name: string;
  catalogId: string | null;
  kind: "http" | "stdio";
  /** The address, or the command line. */
  target: string;
  enabled: boolean;
  /** signin: needs the user to sign in. client: the service wants the user's own client id. new: never connected. */
  status: "ready" | "signin" | "client" | "error" | "new";
  error: string | null;
  tools: ConnectorTool[];
}

export interface ConnectorsView {
  connectors: ConnectorView[];
  catalog: CatalogEntry[];
  google: { hasClient: boolean; signedIn: boolean };
  /** Where services send the browser back to: users who create their own client need it. */
  redirectUrl: string;
}

/** project: in the open project. installed: in Locus. claude: the user's ~/.claude/skills. plugin: a Claude plugin's. */
export type SkillOrigin = "project" | "installed" | "claude" | "plugin" | "bundled";

export interface SkillView {
  name: string;
  description: string;
  origin: SkillOrigin;
  from?: string;
}

/** A skill behind a link, before it is installed. */
export interface FoundSkill {
  name: string;
  description: string;
  files: number;
  bytes: number;
  scripts: string[];
  /** Hidden text and risky requests found in it. */
  warnings: string[];
  text: string;
  /** other: a different skill of this name is installed. */
  state: "new" | "installed" | "update" | "other";
}

export interface SkillPreview {
  id: string;
  source: string;
  commit: string;
  skills: FoundSkill[];
  /** Names of further skills at the same place that were not read. */
  others: string[];
  /** MCP servers the place also describes, as JSON. */
  mcpServers: string | null;
  /** When there is no skill: what the place says about itself. */
  readme?: string;
}

export type SettingValue = string | number | boolean | null;
export interface SettingView {
  key: string;
  label: string;
  hint: string;
  type: "text" | "number" | "boolean";
  value: SettingValue;
  /** Set by an environment variable, so it cannot be changed here. */
  fixedBy?: string;
}

export interface SettingsView {
  settings: SettingView[];
  /** Names of the saved credentials. Their values never leave the server. */
  secrets: string[];
}

export interface PreviewView {
  /** Servers in the project's .claude/launch.json. */
  configs: { name: string; command: string; port: number }[];
  /** A guess when there are none, never run by itself. */
  suggestion: { command: string; port: number } | null;
  error: string | null;
  /** own: started by Locus. hot: the server updates the page by itself after an edit. */
  server: { name: string; url: string; state: "starting" | "ready"; own: boolean; hot: boolean } | null;
  log: string;
}

export interface HistoryStatus {
  exchanges: number;
  /** Meaning search: off, or the model is being fetched, reads old conversations, or is ready. */
  semantic: "off" | "downloading" | "indexing" | "ready" | "error";
  detail: string;
  /** Windows the embedder has read, of all. */
  done: number;
  total: number;
}

export interface FormField {
  name: string;
  label: string;
  description?: string;
  type: "text" | "number" | "boolean" | "choice";
  options?: { value: string; label: string }[];
  required: boolean;
  initial?: string | number | boolean;
}

export interface ApprovalView {
  tool: string;
  /** Why it asks: which rule or protection matched. */
  reason: string;
  command?: string;
  path?: string;
  diff?: string;
  /** Connected apps: what will be sent, as readable JSON. */
  input?: string;
  /** The rule "Always allow" would save for this project, e.g. Bash(npm run test *). */
  rule?: string;
}

export interface InterruptRequest {
  /**
   * question: ask_user. approval: a tool call needs permission (answers: "allow", "always", "deny", "deny:<why>").
   * plan: ExitPlanMode (answers: "allow:acceptEdits", "allow:default", "deny:<what to change>").
   */
  kind?: "question" | "approval" | "plan" | "form";
  /** form: a connected app asks for input or confirmation (answers: a JSON object of values, or "deny"). */
  form?: { app: string; fields: FormField[] };
  approval?: ApprovalView;
  toolCallId: string;
  question: string;
  options: string[];
  allowText: boolean;
}

export interface Progress {
  phase: "queued" | "prefill" | "decode";
  processed?: number;
  total?: number;
  cache?: number;
  /** What holds the slot while queued. */
  waitingFor?: string;
}

export type RunEvent =
  | { type: "RUN_STARTED"; runId: string; conversationId: string; messageId: string; parentId: string; effort: Effort }
  | { type: "STEP_STARTED"; step: number }
  | { type: "STEP_FINISHED"; step: number }
  | { type: "REASONING_MESSAGE_START" }
  | { type: "REASONING_MESSAGE_CONTENT"; delta: string }
  | { type: "REASONING_MESSAGE_END" }
  | { type: "TEXT_MESSAGE_START" }
  | { type: "TEXT_MESSAGE_CONTENT"; delta: string }
  | { type: "TEXT_MESSAGE_END" }
  | { type: "TOOL_CALL_START"; toolCallId: string; toolCallName: string }
  | { type: "TOOL_CALL_ARGS"; toolCallId: string; delta: string }
  | { type: "TOOL_CALL_END"; toolCallId: string; args?: unknown }
  | { type: "TOOL_CALL_RESULT"; toolCallId: string; status: "done" | "error"; result: ToolResultView }
  | { type: "CUSTOM"; name: "progress"; value: Progress }
  | { type: "CUSTOM"; name: "usage"; value: Usage }
  | { type: "CUSTOM"; name: "context"; value: { tokens: number } }
  | { type: "CUSTOM"; name: "interrupt"; value: InterruptRequest }
  | { type: "CUSTOM"; name: "notice"; value: { tone: "info" | "warning" | "error"; text: string } }
  | { type: "CUSTOM"; name: "output"; value: { toolCallId: string; delta: string } }
  | { type: "CUSTOM"; name: "steer"; value: { text: string } }
  | { type: "CUSTOM"; name: "answered"; value: { toolCallId: string } }
  | { type: "CUSTOM"; name: "permission"; value: { mode: PermissionMode } }
  | { type: "CUSTOM"; name: "changes"; value: ChangeStats }
  | { type: "CUSTOM"; name: "artifact"; value: { id: string; title: string; kind: ArtifactKind; version: number } }
  | { type: "RUN_FINISHED"; messageId: string; usage: Usage }
  | { type: "RUN_ERROR"; message: string; code?: string };

export type WireEvent = RunEvent & { seq: number; ts: number };

export type ArtifactKind = "markdown" | "code" | "html" | "svg" | "csv";
export const ARTIFACT_KINDS: ArtifactKind[] = ["markdown", "code", "html", "svg", "csv"];

export interface ArtifactSummary {
  id: string;
  conversationId: string;
  title: string;
  kind: ArtifactKind;
  language: string | null;
  version: number;
  updatedAt: number;
}

/** An artifact in the list of all of them. */
export interface ArtifactCard extends ArtifactSummary {
  conversationTitle: string | null;
  /** The start of the current version, for the small picture. */
  preview: string;
}

export interface ArtifactVersion {
  version: number;
  content: string;
  note: string | null;
  createdAt: number;
}

export type Mode = "chat" | "code";

export interface ChangeStats {
  files: number;
  added: number;
  removed: number;
}

export interface FileChange {
  path: string;
  status: "added" | "modified" | "deleted";
  added: number;
  removed: number;
  /** Unified diff; null for binary or very large files. */
  patch: string | null;
}

export interface WorkspaceView {
  id: string;
  name: string;
  path: string;
  /** False when the folder no longer exists. */
  available: boolean;
  branch: string | null;
  checkCommand: string | null;
  checkEnabled: boolean;
  /** A check command guessed from the project's files, offered but never run on its own. */
  suggestedCheck: string | null;
  /** "Always allow" rules the user granted for this project. */
  allow: string[];
  /** Hooks and allow rules in the project's own .locus/settings.json, inert until the user trusts that exact file. */
  settingsFile: { hooks: string[]; allow: string[]; trusted: boolean } | null;
  skills: { name: string; description: string }[];
  instructions: string[];
}

export interface JobView {
  id: string;
  command: string;
  status: "running" | "exited" | "stopped";
  exitCode: number | null;
  startedAt: number;
  endedAt: number | null;
  output: string;
}

export interface TodoItem {
  content: string;
  status: "pending" | "in_progress" | "completed";
}

export interface ConversationSummary {
  id: string;
  mode: Mode;
  workspaceId: string | null;
  /** The chat project it belongs to. */
  projectId: string | null;
  /** Id of the writing style. */
  style: string;
  permission: PermissionMode;
  title: string | null;
  createdAt: number;
  updatedAt: number;
  effort: Effort;
  effortMode: "auto" | "fixed";
  incognito: boolean;
  pinned: boolean;
  /** Prompt + answer tokens of the last model call: what the next turn re-reads if the cache is lost. */
  contextTokens: number;
  /** Search: the words found, marked as in SearchHit, and the message they are in. */
  snippet?: string;
  hit?: string;
}

/** Who a line of the transcript is from. call: a tool call's arguments. result: its whole output. event: Locus itself. */
export type TranscriptRole = "user" | "assistant" | "call" | "result" | "event";

/** A place in the word-for-word record of all chats. */
export interface SearchHit {
  id: number;
  conversationId: string;
  title: string | null;
  mode: Mode;
  messageId: string;
  role: TranscriptRole;
  tool: string | null;
  callId: string | null;
  /** The matched words stand between U+0001 and U+0002. */
  snippet: string;
  /** Length of the whole text. */
  size: number;
  createdAt: number;
}

export interface MessageView {
  id: string;
  parentId: string | null;
  role: "user" | "assistant";
  parts: Part[];
  createdAt: number;
  /** Ids of this message and its siblings (same parent), oldest first: for branch navigation. */
  siblings: string[];
  meta: MessageMeta;
  /** With meta.compacted: the summary the model reads instead of everything up to here. */
  summary?: string;
}

export interface ContextPart {
  id: "system" | "tools" | "summary" | "user" | "files" | "answers" | "thinking" | "calls" | "results" | "skills" | "notes";
  label: string;
  tokens: number;
}

/** What fills the model's window in one conversation. */
export interface ContextView {
  window: number;
  used: number;
  /** Whether `used` is the model server's count or an estimate. */
  measured: boolean;
  parts: ContextPart[];
  /** Percent of the window at which older messages are summarized; 0: never by itself. */
  compactAt: number;
  compacting: boolean;
  /** Why the last attempt did not work. */
  failed: string | null;
  last: { messageId: string; at: number; before: number; after: number; auto: boolean } | null;
}

export interface MessageMeta {
  usage?: Usage;
  effort?: Effort;
  model?: string;
  finish?: string;
  attachments?: { name: string; chars: number; bytes?: number; id?: string }[];
  /** Ids of the images sent with a message. */
  images?: string[];
  /** Sent with Research on. */
  research?: boolean;
  /** Names of credentials taken out of the message and put in the vault. */
  secrets?: string[];
  /** Code mode: what this turn changed on disk, and when the user undid it. */
  changes?: ChangeStats;
  undoneAt?: number;
  /** Everything up to this message is replaced by a summary in what the model reads. */
  compacted?: { at: number; before: number; after: number; auto: boolean; focus?: string };
}

export interface ConversationView {
  conversation: ConversationSummary;
  messages: MessageView[];
  activeRunId: string | null;
}

export type MemoryKind = "profile" | "preference" | "instruction" | "project" | "fact" | "event";
export const MEMORY_KINDS: MemoryKind[] = ["profile", "preference", "instruction", "project", "fact", "event"];

export interface MemoryItem {
  id: string;
  content: string;
  kind: MemoryKind;
  entities: string[];
  importance: number;
  createdAt: number;
  validFrom: number;
  invalidAt: number | null;
  supersededBy: string | null;
  sourceConversationId: string | null;
  pinned: boolean;
  /** Memory of one project; null: of the user in general. */
  projectId: string | null;
}

export interface SchedulerStatus {
  busy: boolean;
  current: { label: string; priority: "interactive" | "background"; since: number } | null;
  queue: { label: string; priority: "interactive" | "background" }[];
  typingHold: boolean;
}

export interface ModelStatus {
  online: boolean;
  baseUrl: string;
  model: string | null;
  contextLength: number;
  /** False: the server did not say, and the number is a careful guess. */
  contextKnown?: boolean;
  dialect: string;
  launcher: string | null;
  error?: string;
  checkedAt: number;
  /** Whether the loaded model takes images. */
  vision: boolean;
  /** Measured prefill speed (tokens/s), used to price effort switches. */
  prefillTps: number;
}

export interface StatusView {
  model: ModelStatus;
  scheduler: SchedulerStatus;
  memory: { count: number; enabled: boolean };
  /** The last skill the model wrote by itself since the server started. */
  learned: { name: string; at: number } | null;
  /** Replies being written now or finished in the last half minute, so a page can show one it did not start. */
  runs: { runId: string; conversationId: string; assistantMessageId: string; done: boolean }[];
}

export interface ChatRequest {
  conversationId?: string;
  /** Message to answer from; defaults to the conversation's current leaf. */
  parentId?: string | null;
  text?: string;
  /** `text` for text files; `data` (base64) for others, which only the python tool can open. */
  attachments?: { name: string; text?: string; data?: string }[];
  /** New images as data URLs, and ids of images already stored (an edited message keeps its pictures). */
  images?: string[];
  effort?: EffortChoice;
  incognito?: boolean;
  /** Start a code conversation in this project (new conversations only). */
  workspaceId?: string;
  /** Start a chat in this project (new conversations only). */
  projectId?: string;
  /** The writing style from now on. */
  style?: string;
  /** Search widely and write a report with sources. */
  research?: boolean;
  permission?: PermissionMode;
  /** Regenerate the assistant answer to this user message (no new user message). */
  regenerate?: boolean;
}

export interface ChatStarted {
  runId: string;
  conversationId: string;
  userMessageId: string;
  assistantMessageId: string;
}

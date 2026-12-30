import { useSyncExternalStore } from "react";
import type { ArtifactSummary, ConversationSummary, ConversationView, EffortChoice, Mode, PermissionMode, ProjectSummary, SkillView, StyleView, WebPicture, StatusView, WorkspaceView } from "../shared/protocol";
import type { Draft } from "../shared/reducer";
import type { ViewKind } from "../shared/view";

export interface ActiveRun {
  runId: string;
  conversationId: string;
  assistantMessageId: string;
}

export type PanelTab = "artifacts" | "changes" | "preview" | "files" | "terminal" | "project";
/** What lies over the page until it is closed. */
export type DialogState =
  | { kind: "memory"; projectId?: string }
  | { kind: "search"; query?: string; everywhere?: boolean }
  | { kind: "styles" }
  | { kind: "project"; project?: ProjectSummary }
  | { kind: "instructions"; project: ProjectSummary }
  | { kind: "move"; conversation: ConversationSummary }
  | { kind: "pictures"; list: WebPicture[]; at: number };
/** A file shown in the side panel. */
export interface OpenFile {
  name: string;
  url: string;
  /** When the name does not tell it. */
  kind?: ViewKind;
  note?: string;
  /** Opened from this computer: it was never sent to Locus. */
  local?: File;
}
export interface Panel {
  tab: PanelTab;
  artifactId?: string;
  /** Changes: only this turn. */
  messageId?: string;
  /** Files: the file to show. */
  path?: string;
  /** Files: one that is not in the project. */
  file?: OpenFile;
}

/** A message to scroll to, the tool call in it, and the words to mark. */
export interface Focus {
  messageId: string;
  callId: string | null;
  words: string[];
}

export interface AppState {
  conversations: ConversationSummary[];
  search: string;
  currentId: string | null;
  view: ConversationView | null;
  loadingView: boolean;
  /** Live assistant messages by message id. Mutated in place by the reducer; `tick` signals changes. */
  drafts: Record<string, Draft>;
  tick: number;
  runs: Record<string, ActiveRun>;
  /** Text shown while the first request of a send is in flight. */
  pending: { conversationId: string | null; text: string; images: string[] } | null;
  status: StatusView | null;
  liveTps: number;
  artifacts: ArtifactSummary[];
  panel: Panel | null;
  focus: Focus | null;
  /** A page that covers the conversation while it is open. */
  page: "plugins" | "settings" | "artifacts" | "projects" | null;
  dialog: DialogState | null;
  projects: ProjectSummary[];
  /** On the projects page: the one that is open. */
  projectId: string | null;
  styles: StyleView[];
  /** The style a new chat starts with. */
  styleNext: string;
  /** Research is on for the next message. */
  researchNext: boolean;
  /** Every skill the model can load, for the "/" menu. */
  skills: SkillView[];
  railHidden: boolean;
  /** Narrow windows: the sidebar lies over the page. */
  railOverlay: boolean;
  envOpen: boolean;
  mode: Mode;
  workspaces: WorkspaceView[];
  /** The project a new code conversation starts in. */
  workspaceId: string | null;
  /** The permission mode a new code conversation starts with. */
  permissionNext: PermissionMode;
  /** Grows whenever files on disk may have changed, so open diffs and file views reload. */
  changeTick: number;
  theme: "dark" | "light";
  /** Effort picked in the composer for the next message; null keeps the chat's setting. */
  effortChoice: EffortChoice | null;
  incognitoNext: boolean;
  toast: string | null;
}

const initialTheme = (localStorage.getItem("locus.theme") as "dark" | "light" | null) ?? "dark";

let state: AppState = {
  conversations: [],
  search: "",
  currentId: null,
  view: null,
  loadingView: false,
  drafts: {},
  tick: 0,
  runs: {},
  pending: null,
  status: null,
  liveTps: 0,
  artifacts: [],
  panel: null,
  focus: null,
  page: null,
  dialog: null,
  projects: [],
  projectId: null,
  styles: [],
  styleNext: localStorage.getItem("locus.style") ?? "normal",
  researchNext: false,
  skills: [],
  railHidden: localStorage.getItem("locus.rail") === "0",
  railOverlay: false,
  envOpen: window.innerWidth > 1100 && localStorage.getItem("locus.env") !== "0",
  mode: localStorage.getItem("locus.mode") === "code" ? "code" : "chat",
  workspaces: [],
  workspaceId: localStorage.getItem("locus.workspace"),
  permissionNext: "acceptEdits",
  changeTick: 0,
  theme: initialTheme,
  effortChoice: null,
  incognitoNext: false,
  toast: null,
};

const listeners = new Set<() => void>();
let frame = 0;

export const store = {
  get: () => state,
  set(patch: Partial<AppState> | ((s: AppState) => Partial<AppState>)) {
    state = { ...state, ...(typeof patch === "function" ? patch(state) : patch) };
    for (const l of listeners) l();
  },
  /** Coalesces draft updates to one render per animation frame. */
  bump() {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      store.set((s) => ({ tick: s.tick + 1 }));
    });
  },
  subscribe(l: () => void) {
    listeners.add(l);
    return () => listeners.delete(l);
  },
};

export function useStore<T>(select: (s: AppState) => T): T {
  return useSyncExternalStore(store.subscribe, () => select(state));
}

/** Chat mode before the first message. */
export const isHome = (s: AppState) => s.mode === "chat" && !s.currentId && !s.pending;

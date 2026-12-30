import type { z } from "zod";
import type { InterruptRequest, RunEvent, ToolResultView } from "../../shared/protocol";
import type { AppArgs } from "../../shared/app-doc";
import type { Artifacts } from "../store/artifacts";
import type { Blobs } from "../store/blobs";
import type { PermissionMode } from "../../shared/protocol";
import type { Jobs } from "../code/shell";
import type { Previews } from "../code/preview";
import type { Workspace } from "../code/workspace";
import type { Skill } from "../skills/store";
import type { Connectors } from "../connectors/manager";
import type { MemoryScope, MemoryStore } from "../memory/store";
import type { Projects } from "../store/projects";
import type { History } from "../memory/history";
import type { Transcript } from "../memory/transcript";
import type { Settings } from "../setup/settings";
import type { Vault } from "../setup/vault";
import type { Skills } from "../skills/store";
import type { Images } from "../store/images";
import type { Files } from "../store/files";
import type { Python } from "../python/sandbox";

export interface Services {
  artifacts: Artifacts;
  blobs: Blobs;
  memory: MemoryStore;
  connectors: Connectors;
  history: History;
  transcript: Transcript;
  images: Images;
  files: Files;
  python: Python;
  projects: Projects;
  skills: Skills;
  settings: Settings;
  vault: Vault;
  /** Tries a render_app answer out of sight; the errors it throws, or null when that is not possible. */
  tryApp(app: AppArgs): Promise<string[] | null>;
  /** Whether the loaded model can look at images. */
  vision(): boolean;
}

/** What code mode adds to a tool's context. */
export interface CodeCtx {
  ws: Workspace;
  jobs: Jobs;
  preview: Previews;
  /** The model has seen the page as it is now. */
  looked(): void;
  /** Content hash of each file as the model last saw it; write_file refuses to overwrite anything newer. */
  reads: Map<string, string>;
  /** What Read last returned of each file, and in which call. */
  shown: Map<string, { hash: string; from: number; to: number; callId: string }>;
  /** Folders whose CLAUDE.md the model has been given. */
  instructed: Set<string>;
  skills: Skill[];
  permission(): PermissionMode;
  setPermission(mode: PermissionMode): void;
  /** Snapshots the project before the turn's first change. */
  checkpoint(): Promise<void>;
}

export interface ToolCtx {
  code?: CodeCtx;
  /** Permission check and hooks, run after the arguments validate. A result here replaces the call. */
  before?(tool: ToolDef, args: unknown): Promise<ToolOutput | null>;
  after?(tool: ToolDef, args: unknown, out: ToolOutput): Promise<ToolOutput>;
  conversationId: string;
  messageId: string;
  toolCallId: string;
  workspaceId: string | null;
  /** The chat project the conversation is in, and whose memories it may use. */
  projectId: string | null;
  memoryScope: MemoryScope;
  incognito: boolean;
  /** The user turned off permission questions for this conversation. */
  bypass(): boolean;
  signal: AbortSignal;
  /** Normalized URLs that appeared in user messages or tool results of this conversation (fetch provenance). */
  seenUrls: Set<string>;
  /** Tools this mode has besides the listed ones. */
  unlisted: ToolDef[];
  /** Whether a text is still in the model's context, word for word. */
  inContext(text: string): boolean;
  /** Whether an earlier call's result is still in the context, uncleared. */
  stillShown(toolCallId: string): boolean;
  services: Services;
  emit(ev: RunEvent): void;
  /** Pauses the run until the user answers. Resolves with their answer. */
  interrupt(req: Omit<InterruptRequest, "toolCallId">): Promise<string>;
}

export interface ToolOutput {
  /** What the model reads. */
  content: string;
  /** What the tool card shows. */
  view?: ToolResultView;
  /** Ids of stored images the model should see with this result. */
  images?: string[];
  error?: boolean;
}

export interface ToolDef<S extends z.ZodType = z.ZodType> {
  name: string;
  description: string;
  schema: S;
  /** The parameters shown to the model, when not all of them. The others still work; results mention them. */
  shown?: string[];
  /** Mends arguments that are clear in spite of a mistake, before they are checked: a long text is not written twice for one word. */
  mend?(raw: Record<string, unknown>): Record<string, unknown>;
  /** Safe to run at the same time as other parallel tools of the same step. */
  parallel?: boolean;
  /** Results that must reach the model whole (never offloaded). */
  noOffload?: boolean;
  run(args: z.infer<S>, ctx: ToolCtx): Promise<ToolOutput>;
}

export function defineTool<S extends z.ZodType>(t: ToolDef<S>): ToolDef<S> {
  return t;
}

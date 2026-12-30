import { json, newId, type DB } from "../db";
import type { ConversationSummary, ConversationView, Effort, MessageMeta, MessageView, Mode, Part, PermissionMode } from "../../shared/protocol";
import type { LlmMessage } from "../llm/types";
import { Transcript } from "../memory/transcript";

export interface ConversationRow {
  id: string;
  title: string | null;
  title_source: "auto" | "model" | "user";
  created_at: number;
  updated_at: number;
  effort: Effort;
  effort_mode: "auto" | "fixed";
  incognito: number;
  pinned: number;
  system_snapshot: string | null;
  leaf_id: string | null;
  last_prompt_tokens: number;
  project_id: string | null;
  style: string | null;
  mode: Mode;
  workspace_id: string | null;
  permission: PermissionMode;
}

export interface MessageRow {
  id: string;
  conversation_id: string;
  parent_id: string | null;
  role: "user" | "assistant";
  parts: string;
  llm: string;
  meta: string;
  summary: string | null;
  created_at: number;
}

export interface StoredMessage {
  id: string;
  conversationId: string;
  parentId: string | null;
  role: "user" | "assistant";
  parts: Part[];
  llm: LlmMessage[];
  meta: MessageMeta;
  summary: string | null;
  createdAt: number;
}

const toStored = (r: MessageRow): StoredMessage => ({
  id: r.id,
  conversationId: r.conversation_id,
  parentId: r.parent_id,
  role: r.role,
  parts: json<Part[]>(r.parts, []),
  llm: json<LlmMessage[]>(r.llm, []),
  meta: json<MessageMeta>(r.meta, {}),
  summary: r.summary,
  createdAt: r.created_at,
});

export const summarize = (r: ConversationRow): ConversationSummary => ({
  id: r.id,
  mode: r.mode,
  workspaceId: r.workspace_id,
  permission: r.permission,
  title: r.title,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  effort: r.effort,
  effortMode: r.effort_mode,
  incognito: !!r.incognito,
  pinned: !!r.pinned,
  contextTokens: r.last_prompt_tokens,
  projectId: r.project_id,
  style: r.style ?? "normal",
});

export class Conversations {
  readonly transcript: Transcript;
  constructor(private db: DB) {
    this.transcript = new Transcript(db);
  }

  create(opts: { effort: Effort; effortMode: "auto" | "fixed"; incognito: boolean; workspaceId?: string; projectId?: string; style?: string; permission?: PermissionMode }): ConversationRow {
    const now = Date.now();
    const id = newId("c");
    this.db
      .prepare("INSERT INTO conversations (id, created_at, updated_at, effort, effort_mode, incognito, mode, workspace_id, permission, project_id, style) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(id, now, now, opts.effort, opts.effortMode, opts.incognito ? 1 : 0, opts.workspaceId ? "code" : "chat", opts.workspaceId ?? null, opts.permission ?? "acceptEdits", opts.projectId ?? null, opts.style ?? null);
    return this.get(id)!;
  }

  get(id: string): ConversationRow | undefined {
    return this.db.prepare("SELECT * FROM conversations WHERE id = ?").get(id) as ConversationRow | undefined;
  }

  list(query?: string): ConversationSummary[] {
    const q = query?.trim();
    if (!q) {
      const rows = this.db.prepare("SELECT * FROM conversations ORDER BY pinned DESC, updated_at DESC LIMIT 300").all() as unknown as ConversationRow[];
      return rows.map(summarize);
    }
    const byTitle = this.db
      .prepare("SELECT * FROM conversations WHERE title LIKE ? ORDER BY updated_at DESC LIMIT 50")
      .all(`%${q.replace(/[%_]/g, "")}%`) as unknown as ConversationRow[];
    const hits = this.transcript.search(q, { roles: ["user", "assistant"], limit: 200 });
    const out = new Map<string, ConversationSummary>();
    for (const r of byTitle) out.set(r.id, summarize(r));
    for (const h of hits) {
      const known = out.get(h.conversationId);
      const r = known?.hit ? undefined : this.get(h.conversationId);
      if (r) out.set(r.id, { ...summarize(r), snippet: h.snippet, hit: h.messageId });
    }
    return [...out.values()].slice(0, 60);
  }

  update(id: string, patch: Partial<Pick<ConversationRow, "title" | "title_source" | "effort" | "effort_mode" | "pinned" | "system_snapshot" | "leaf_id" | "last_prompt_tokens" | "permission" | "project_id" | "style">>) {
    const keys = Object.keys(patch) as (keyof typeof patch)[];
    if (!keys.length) return;
    const sets = keys.map((k) => `${k} = ?`).join(", ");
    this.db.prepare(`UPDATE conversations SET ${sets}, updated_at = ? WHERE id = ?`).run(...keys.map((k) => patch[k] ?? null), Date.now(), id);
  }

  ofProject(projectId: string): ConversationSummary[] {
    return (this.db.prepare("SELECT * FROM conversations WHERE project_id = ? ORDER BY updated_at DESC").all(projectId) as unknown as ConversationRow[]).map(summarize);
  }

  delete(id: string) {
    this.db.prepare("DELETE FROM conversations WHERE id = ?").run(id);
  }

  insertMessage(m: { id?: string; conversationId: string; parentId: string | null; role: "user" | "assistant"; parts: Part[]; llm: LlmMessage[]; meta?: MessageMeta }): StoredMessage {
    const id = m.id ?? newId("m");
    const now = Date.now();
    this.db
      .prepare("INSERT INTO messages (id, conversation_id, parent_id, role, parts, llm, meta, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(id, m.conversationId, m.parentId, m.role, JSON.stringify(m.parts), JSON.stringify(m.llm), JSON.stringify(m.meta ?? {}), now);
    this.transcript.add(m.conversationId, id, m.llm, now);
    this.db.prepare("UPDATE conversations SET leaf_id = ?, updated_at = ? WHERE id = ?").run(id, now, m.conversationId);
    return this.getMessage(id)!;
  }

  updateMessage(id: string, patch: { parts?: Part[]; llm?: LlmMessage[]; meta?: MessageMeta; summary?: string | null }) {
    const m = this.getMessage(id);
    if (!m) return;
    this.db
      .prepare("UPDATE messages SET parts = ?, llm = ?, meta = ?, summary = ? WHERE id = ?")
      .run(
        JSON.stringify(patch.parts ?? m.parts),
        JSON.stringify(patch.llm ?? m.llm),
        JSON.stringify(patch.meta ?? m.meta),
        patch.summary === undefined ? m.summary : patch.summary,
        id,
      );
  }

  getMessage(id: string): StoredMessage | undefined {
    const r = this.db.prepare("SELECT * FROM messages WHERE id = ?").get(id) as MessageRow | undefined;
    return r ? toStored(r) : undefined;
  }

  /** Every message of every branch, oldest first. */
  all(conversationId: string): StoredMessage[] {
    return (this.db.prepare("SELECT * FROM messages WHERE conversation_id = ? ORDER BY created_at").all(conversationId) as unknown as MessageRow[]).map(toStored);
  }

  /** Root-to-leaf path ending at `leafId` (default: the conversation's current leaf). */
  path(conversationId: string, leafId?: string | null): StoredMessage[] {
    const leaf = leafId === undefined ? this.get(conversationId)?.leaf_id : leafId;
    if (!leaf) return [];
    const rows = this.db.prepare("SELECT * FROM messages WHERE conversation_id = ?").all(conversationId) as unknown as MessageRow[];
    const byId = new Map(rows.map((r) => [r.id, r]));
    const out: StoredMessage[] = [];
    for (let cur = byId.get(leaf); cur; cur = cur.parent_id ? byId.get(cur.parent_id) : undefined) out.push(toStored(cur));
    return out.reverse();
  }

  /** Moves the conversation's leaf to `messageId`, then down its newest descendants. */
  selectBranch(conversationId: string, messageId: string) {
    const rows = this.db.prepare("SELECT id, parent_id, created_at FROM messages WHERE conversation_id = ? ORDER BY created_at").all(conversationId) as unknown as Pick<MessageRow, "id" | "parent_id" | "created_at">[];
    if (!rows.some((r) => r.id === messageId)) return;
    const kids = new Map<string, string[]>();
    for (const r of rows) if (r.parent_id) kids.set(r.parent_id, [...(kids.get(r.parent_id) ?? []), r.id]);
    let leaf = messageId;
    for (let k = kids.get(leaf); k?.length; k = kids.get(leaf)) leaf = k[k.length - 1];
    this.db.prepare("UPDATE conversations SET leaf_id = ? WHERE id = ?").run(leaf, conversationId);
  }

  view(conversationId: string, activeRunId: string | null): ConversationView | undefined {
    const c = this.get(conversationId);
    if (!c) return undefined;
    const path = this.path(conversationId);
    const rows = this.db.prepare("SELECT id, parent_id FROM messages WHERE conversation_id = ? ORDER BY created_at").all(conversationId) as unknown as Pick<MessageRow, "id" | "parent_id">[];
    const siblings = new Map<string, string[]>();
    for (const r of rows) {
      const key = r.parent_id ?? "";
      siblings.set(key, [...(siblings.get(key) ?? []), r.id]);
    }
    const messages: MessageView[] = path.map((m) => ({
      id: m.id,
      parentId: m.parentId,
      role: m.role,
      parts: m.parts,
      createdAt: m.createdAt,
      siblings: siblings.get(m.parentId ?? "") ?? [m.id],
      meta: m.meta,
      ...(m.summary && m.meta.compacted ? { summary: m.summary } : {}),
    }));
    return { conversation: summarize(c), messages, activeRunId };
  }
}

/** A safe FTS5 query: quoted prefix terms joined with OR. Returns "" when nothing searchable remains. */
export function ftsQuery(q: string, max = 12): string {
  const terms = [...new Set(q.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? [])].slice(0, max);
  return terms.map((t) => `"${t}"*`).join(" OR ");
}

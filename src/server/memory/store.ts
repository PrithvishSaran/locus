import { json, newId, tx, type DB } from "../db";
import { ftsQuery } from "../store/conversations";
import type { MemoryItem, MemoryKind } from "../../shared/protocol";

interface Row {
  id: string;
  content: string;
  kind: MemoryKind;
  entities: string;
  importance: number;
  created_at: number;
  valid_from: number;
  invalid_at: number | null;
  superseded_by: string | null;
  source_conversation: string | null;
  pinned: number;
  project_id: string | null;
}

const toItem = (r: Row): MemoryItem => ({
  id: r.id,
  content: r.content,
  kind: r.kind,
  entities: json<string[]>(r.entities, []),
  importance: r.importance,
  createdAt: r.created_at,
  validFrom: r.valid_from,
  invalidAt: r.invalid_at,
  supersededBy: r.superseded_by,
  sourceConversationId: r.source_conversation,
  pinned: !!r.pinned,
  projectId: r.project_id,
});

/**
 * Whose memories a chat may use. A project's chats have the project's own and, unless the user turned that off, the
 * general ones, but never another project's. Other chats have all of them.
 */
export interface MemoryScope {
  projectId: string | null;
  account: boolean;
}
const within = (s: MemoryScope | undefined) => (m: MemoryItem) => !s?.projectId || m.projectId === s.projectId || (s.account && !m.projectId);

export interface ScoredMemory extends MemoryItem {
  score: number;
  signals: string[];
}

const PROFILE_KINDS: MemoryKind[] = ["profile", "preference", "instruction"];
const PROFILE_BUDGET = 1400;

const tokens = (s: string) => new Set(s.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []);
function jaccard(a: Set<string>, b: Set<string>) {
  if (!a.size || !b.size) return 0;
  let n = 0;
  for (const t of a) if (b.has(t)) n++;
  return n / (a.size + b.size - n);
}

export class MemoryStore {
  constructor(private db: DB) {}

  enabled(): boolean {
    const r = this.db.prepare("SELECT value FROM settings WHERE key = 'memory_enabled'").get() as { value: string } | undefined;
    return r?.value !== "0";
  }

  setEnabled(on: boolean) {
    this.db.prepare("INSERT INTO settings (key, value) VALUES ('memory_enabled', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(on ? "1" : "0");
  }

  get(id: string): MemoryItem | undefined {
    const r = this.db.prepare("SELECT * FROM memories WHERE id = ?").get(id) as Row | undefined;
    return r ? toItem(r) : undefined;
  }

  list(includeHistory = false): MemoryItem[] {
    const sql = includeHistory ? "SELECT * FROM memories ORDER BY valid_from DESC" : "SELECT * FROM memories WHERE invalid_at IS NULL ORDER BY pinned DESC, valid_from DESC";
    return (this.db.prepare(sql).all() as unknown as Row[]).map(toItem);
  }

  count(): number {
    return (this.db.prepare("SELECT COUNT(*) n FROM memories WHERE invalid_at IS NULL").get() as { n: number }).n;
  }

  /**
   * Adds a memory (ADD-only; a near-duplicate of a current memory is skipped). `replaces` marks older memories as no
   * longer valid instead of deleting them, so history stays queryable (bi-temporal, as in Zep/Graphiti).
   */
  add(m: {
    content: string;
    kind: MemoryKind;
    entities?: string[];
    importance?: number;
    sourceConversation?: string | null;
    sourceMessage?: string | null;
    pinned?: boolean;
    projectId?: string | null;
    replaces?: string[];
  }): MemoryItem | null {
    const content = m.content.trim().replace(/\s+/g, " ").slice(0, 600);
    if (content.length < 4) return null;
    const dup = this.findDuplicate(content, m.projectId ?? null);
    if (dup && !m.replaces?.length) {
      if ((m.importance ?? 2) > dup.importance) this.db.prepare("UPDATE memories SET importance = ? WHERE id = ?").run(m.importance ?? 2, dup.id);
      return null;
    }
    const id = newId("mem");
    const now = Date.now();
    const entities = [...new Set((m.entities ?? []).map((e) => e.trim()).filter(Boolean))].slice(0, 12);
    tx(this.db, () => {
      this.db
        .prepare(
          "INSERT INTO memories (id, content, kind, entities, importance, created_at, valid_from, source_conversation, source_message, pinned, project_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(id, content, m.kind, JSON.stringify(entities), clampImportance(m.importance), now, now, m.sourceConversation ?? null, m.sourceMessage ?? null, m.pinned ? 1 : 0, m.projectId ?? null);
      this.db.prepare("INSERT INTO memories_fts (content, entities, memory_id) VALUES (?, ?, ?)").run(content, entities.join(" "), id);
      for (const old of m.replaces ?? []) this.db.prepare("UPDATE memories SET invalid_at = ?, superseded_by = ? WHERE id = ? AND invalid_at IS NULL").run(now, id, old);
    });
    return this.get(id)!;
  }

  update(id: string, patch: { content?: string; kind?: MemoryKind; importance?: number; pinned?: boolean }) {
    const cur = this.get(id);
    if (!cur) return;
    const content = patch.content?.trim() || cur.content;
    tx(this.db, () => {
      this.db
        .prepare("UPDATE memories SET content = ?, kind = ?, importance = ?, pinned = ? WHERE id = ?")
        .run(content, patch.kind ?? cur.kind, clampImportance(patch.importance ?? cur.importance), (patch.pinned ?? cur.pinned) ? 1 : 0, id);
      this.db.prepare("UPDATE memories_fts SET content = ? WHERE memory_id = ?").run(content, id);
    });
  }

  delete(id: string) {
    tx(this.db, () => {
      this.db.prepare("DELETE FROM memories_fts WHERE memory_id = ?").run(id);
      this.db.prepare("DELETE FROM memories WHERE id = ?").run(id);
    });
  }

  /**
   * Hybrid recall: BM25 over content and entities, entity overlap with the query, recency, and importance, fused by
   * reciprocal rank (k = 60). Only memories that match on text or entities qualify; recency and importance only order them.
   */
  search(query: string, opts: { limit?: number; touch?: boolean; exclude?: (m: MemoryItem) => boolean; scope?: MemoryScope } = {}): ScoredMemory[] {
    const limit = opts.limit ?? 6;
    const current = this.list().filter(within(opts.scope));
    if (!current.length) return [];
    const byId = new Map(current.map((m) => [m.id, m]));
    const q = query.toLowerCase();

    const fts = ftsQuery(query);
    const textRank = fts
      ? (this.db
          .prepare("SELECT memory_id FROM memories_fts WHERE memories_fts MATCH ? ORDER BY bm25(memories_fts, 1.0, 0.7) LIMIT 40")
          .all(fts) as { memory_id: string }[])
          .map((r) => r.memory_id)
          .filter((id) => byId.has(id))
      : [];

    const entityRank = current
      .map((m) => ({ id: m.id, n: m.entities.filter((e) => e.length > 1 && q.includes(e.toLowerCase())).length }))
      .filter((x) => x.n > 0)
      .sort((a, b) => b.n - a.n)
      .map((x) => x.id);

    const candidates = new Set([...textRank, ...entityRank]);
    const pool = [...candidates].map((id) => byId.get(id)!).filter((m) => !opts.exclude?.(m));
    const recency = [...pool].sort((a, b) => b.validFrom - a.validFrom).map((m) => m.id);
    const importance = [...pool].sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.importance - a.importance).map((m) => m.id);

    const K = 60;
    const rrf = (list: string[], id: string, w: number) => {
      const r = list.indexOf(id);
      return r < 0 ? 0 : w / (K + r + 1);
    };
    const scored = pool
      .map((m) => {
        const signals: string[] = [];
        if (textRank.includes(m.id)) signals.push("text");
        if (entityRank.includes(m.id)) signals.push("entity");
        const score = rrf(textRank, m.id, 1.0) + rrf(entityRank, m.id, 0.9) + rrf(recency, m.id, 0.15) + rrf(importance, m.id, 0.25);
        return { ...m, score, signals };
      })
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);

    if (opts.touch !== false && scored.length) {
      const now = Date.now();
      for (const m of scored) this.db.prepare("UPDATE memories SET access_count = access_count + 1, last_accessed = ? WHERE id = ?").run(now, m.id);
    }
    return scored;
  }

  /** The core profile: standing facts about the user, rendered deterministically (no model call, no slot time). */
  profile(scope: MemoryScope = { projectId: null, account: true }): { text: string; ids: string[] } {
    // Outside of projects, what belongs to one is only recalled when a message is about it.
    const rows = this.list().filter((m) => (scope.projectId ? within(scope)(m) : !m.projectId)).filter((m) => m.pinned || PROFILE_KINDS.includes(m.kind));
    rows.sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.importance - a.importance || b.validFrom - a.validFrom);
    const lines: string[] = [];
    const ids: string[] = [];
    let size = 0;
    for (const m of rows) {
      const line = `- ${m.content}`;
      if (size + line.length > PROFILE_BUDGET) break;
      lines.push(line);
      ids.push(m.id);
      size += line.length + 1;
    }
    return { text: lines.join("\n"), ids };
  }

  deleteProject(projectId: string) {
    for (const m of this.list(true)) if (m.projectId === projectId) this.delete(m.id);
  }

  private findDuplicate(content: string, projectId: string | null): MemoryItem | undefined {
    const fts = ftsQuery(content, 10);
    if (!fts) return undefined;
    const ids = (this.db.prepare("SELECT memory_id FROM memories_fts WHERE memories_fts MATCH ? ORDER BY bm25(memories_fts) LIMIT 8").all(fts) as { memory_id: string }[]).map((r) => r.memory_id);
    const t = tokens(content);
    for (const id of ids) {
      const m = this.get(id);
      if (m && m.invalidAt === null && m.projectId === projectId && jaccard(t, tokens(m.content)) >= 0.8) return m;
    }
    return undefined;
  }
}

function clampImportance(n: number | undefined) {
  return Math.min(3, Math.max(1, Math.round(n ?? 2)));
}

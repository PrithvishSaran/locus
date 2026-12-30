import { tx, type DB } from "../db";
import type { HistoryStatus } from "../../shared/protocol";
import { words } from "../skills/rank";
import type { Embedder } from "./embedder";

const CHUNK = 1000;
const OVERLAP = 130;
const MAX_ASKED = 20_000;
const MAX_ANSWERED = 40_000;
/** Below this similarity a window is not about the question. A starting value, not yet tuned on the real model. */
const NEAR = 0.45;

export interface Exchange {
  id: string;
  conversationId: string;
  workspaceId: string | null;
  /** The chat project it was said in. */
  projectId: string | null;
  title: string | null;
  asked: string;
  answered: string;
  createdAt: number;
}
export interface FoundExchange extends Exchange {
  /** The part that matched. */
  passage: string;
  score: number;
  /** Share of the question's words found, of those that were ever said before; rare ones count more (0 to 1). */
  coverage: number;
  /** How many of its words were found. */
  matched: number;
  similarity: number | null;
}

/** Overlapping windows that end at a sentence or line where possible. */
export function windows(text: string, size = CHUNK, overlap = OVERLAP): string[] {
  const out: string[] = [];
  for (let at = 0; at < text.length; ) {
    let end = Math.min(text.length, at + size);
    if (end < text.length) {
      const cut = Math.max(text.lastIndexOf("\n", end), text.lastIndexOf(". ", end) + 1);
      if (cut > at + size * 0.6) end = cut;
    }
    const w = text.slice(at, end).trim();
    if (w) out.push(w);
    if (end >= text.length) break;
    at = Math.max(at + 1, end - overlap);
  }
  return out;
}

/**
 * Past conversations, kept word for word as MemPalace does: each question with its answer is one entry, filed under its
 * project and conversation and stamped with the day it was said. Search joins word matches (exact names, numbers, error
 * texts) with meaning matches, if the user turned those on. Nothing is summarized or rewritten, so nothing is lost.
 */
export class History {
  private embedder: Embedder | null = null;
  private state: Pick<HistoryStatus, "semantic" | "detail"> = { semantic: "off", detail: "" };
  private vectors: { rowid: number; exchange: string; v: Float32Array }[] | null = null;
  private pumping = false;

  constructor(
    private db: DB,
    /** Whether the computer is free for background reading. */
    private idle: () => boolean = () => true,
    private log: (m: string) => void = () => {},
  ) {}

  /** Files one exchange. Repeating an id replaces it (a run that was continued). */
  add(e: { id: string; conversationId: string; workspaceId: string | null; asked: string; answered: string; createdAt: number }) {
    const asked = e.asked.trim().slice(0, MAX_ASKED);
    const answered = e.answered.trim().slice(0, MAX_ANSWERED);
    if (!asked || !answered) return;
    tx(this.db, () => {
      this.db.prepare("DELETE FROM exchanges WHERE id = ?").run(e.id);
      this.db.prepare("INSERT INTO exchanges (id, conversation_id, workspace_id, asked, answered, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(e.id, e.conversationId, e.workspaceId, asked, answered, e.createdAt);
      for (const w of windows(`User: ${asked}\n\nAssistant: ${answered}`)) {
        const id = Number(this.db.prepare("INSERT INTO exchange_chunks (exchange_id, text) VALUES (?, ?)").run(e.id, w).lastInsertRowid);
        this.db.prepare("INSERT INTO exchange_fts (rowid, text) VALUES (?, ?)").run(id, w);
      }
    });
    this.vectors = null;
    void this.pump();
  }

  /** Files the finished exchanges of conversations from before this store existed. */
  backfill(read: (conversationId: string) => { id: string; asked: string; answered: string; createdAt: number }[]) {
    const rows = this.db.prepare("SELECT id, workspace_id FROM conversations c WHERE incognito = 0 AND NOT EXISTS (SELECT 1 FROM exchanges e WHERE e.conversation_id = c.id)").all() as { id: string; workspace_id: string | null }[];
    for (const c of rows) for (const e of read(c.id)) this.add({ ...e, conversationId: c.id, workspaceId: c.workspace_id });
  }

  clear() {
    this.db.exec("DELETE FROM exchanges");
    this.vectors = null;
  }

  get(id: string): Exchange | undefined {
    return this.db.prepare("SELECT e.id, e.conversation_id AS conversationId, e.workspace_id AS workspaceId, c.project_id AS projectId, c.title, e.asked, e.answered, e.created_at AS createdAt FROM exchanges e JOIN conversations c ON c.id = e.conversation_id WHERE e.id = ?").get(id) as Exchange | undefined;
  }

  /** The exchanges just before and after one, in the same conversation. */
  around(e: Exchange): { before?: Exchange; after?: Exchange } {
    const near = (op: string, dir: string) => {
      const r = this.db.prepare(`SELECT id FROM exchanges WHERE conversation_id = ? AND created_at ${op} ? AND id <> ? ORDER BY created_at ${dir} LIMIT 1`).get(e.conversationId, e.createdAt, e.id) as { id: string } | undefined;
      return r && this.get(r.id);
    };
    return { before: near("<=", "DESC"), after: near(">=", "ASC") };
  }

  search(query: string, o: { limit?: number; workspaceId?: string | null; exclude?: string; from?: number; to?: number; vector?: Float32Array | null; projectId?: string | null } = {}): FoundExchange[] {
    const terms = [...new Set(words(query))].slice(0, 16);
    const total = (this.db.prepare("SELECT COUNT(*) n FROM exchange_chunks").get() as { n: number }).n;
    if (!total) return [];
    const best = new Map<string, { score: number; coverage: number; matched: number; similarity: number | null; chunk: number }>();
    const exchangeOf = this.db.prepare("SELECT exchange_id AS id FROM exchange_chunks WHERE id = ?");
    const seen = (chunk: number, exchange: string, add: number, coverage: number, matched: number, similarity: number | null) => {
      const b = best.get(exchange);
      if (!b) best.set(exchange, { score: add, coverage, matched, similarity, chunk });
      else {
        b.score += add;
        if (coverage > b.coverage) ((b.coverage = coverage), (b.matched = matched), (b.chunk = chunk));
        if (similarity !== null) b.similarity = Math.max(b.similarity ?? 0, similarity);
      }
    };

    // Words: BM25 order, plus how much of the question each window covers.
    if (terms.length) {
      const found = terms.map((t) => new Set((this.db.prepare("SELECT rowid AS r FROM exchange_fts WHERE exchange_fts MATCH ? LIMIT 5000").all(`"${t}"`) as { r: number }[]).map((x) => x.r)));
      const weight = found.map((s) => (s.size ? Math.log(1 + total / (1 + s.size)) : 0));
      const all = weight.reduce((a, b) => a + b, 0) || 1;
      const rows = this.db.prepare("SELECT rowid AS r FROM exchange_fts WHERE exchange_fts MATCH ? ORDER BY bm25(exchange_fts) LIMIT 60").all(terms.map((t) => `"${t}"`).join(" OR ")) as { r: number }[];
      const done = new Set<string>();
      let rank = 0;
      for (const { r } of rows) {
        const ex = (exchangeOf.get(r) as { id: string }).id;
        const coverage = found.reduce((n, s, i) => n + (s.has(r) ? weight[i] : 0), 0) / all;
        // Fused by rank (RRF); an exchange counts once per list, by its best window.
        seen(r, ex, done.has(ex) ? 0 : 1 / (60 + ++rank), coverage, found.filter((s) => s.has(r)).length, null);
        done.add(ex);
      }
    }
    // Meaning.
    if (o.vector) {
      const v = o.vector;
      const near = this.allVectors()
        .filter((x) => x.v.length === v.length)
        .map((x) => ({ x, s: x.v.reduce((n, a, i) => n + a * v[i], 0) }))
        .filter((x) => x.s >= NEAR)
        .sort((a, b) => b.s - a.s)
        .slice(0, 60);
      const done = new Set<string>();
      let rank = 0;
      for (const { x, s } of near) {
        seen(x.rowid, x.exchange, done.has(x.exchange) ? 0 : 1 / (60 + ++rank), 0, 0, s);
        done.add(x.exchange);
      }
    }

    const text = this.db.prepare("SELECT text FROM exchange_chunks WHERE id = ?");
    return [...best]
      .flatMap(([id, b]): FoundExchange[] => {
        const e = this.get(id);
        // Chats of a project find only each other; the rest never finds them.
        if (!e || (o.projectId !== undefined && e.projectId !== o.projectId) || e.conversationId === o.exclude || (o.from && e.createdAt < o.from) || (o.to && e.createdAt > o.to)) return [];
        // The same project is the likelier place, but never the only one.
        const here = o.workspaceId && e.workspaceId === o.workspaceId ? 1.25 : 1;
        return [{ ...e, passage: (text.get(b.chunk) as { text: string }).text, score: b.score * here * (0.5 + b.coverage / 2 + (b.similarity ?? 0) / 2), coverage: b.coverage, matched: b.matched, similarity: b.similarity }];
      })
      .sort((a, b) => b.score - a.score)
      .slice(0, o.limit ?? 5);
  }

  /** For the start of a turn: only what is clearly about the message, so ordinary questions stay free of old talk. */
  recall(message: string, o: { workspaceId?: string | null; projectId?: string | null; exclude?: string; vector?: Float32Array | null }): FoundExchange[] {
    const terms = Math.min(16, new Set(words(message)).size);
    if (terms < 2) return [];
    return this.search(message, { ...o, limit: 6 })
      .filter((e) => (e.similarity !== null && e.similarity >= 0.6) || (e.matched >= Math.max(3, terms * 0.4) && e.coverage >= 0.6))
      .slice(0, 2)
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  /* ---- meaning search ---- */

  status(): HistoryStatus {
    const n = this.db.prepare("SELECT (SELECT COUNT(*) FROM exchanges) e, (SELECT COUNT(*) FROM exchange_chunks) c, (SELECT COUNT(*) FROM exchange_chunks WHERE embedder = ?) d").get(this.embedder?.id ?? "") as { e: number; c: number; d: number };
    const semantic = this.embedder ? (n.d < n.c ? "indexing" : "ready") : this.state.semantic;
    return { exchanges: n.e, semantic, detail: this.state.detail, done: n.d, total: n.c };
  }

  report(semantic: HistoryStatus["semantic"], detail = "") {
    this.state = { semantic, detail };
  }

  use(embedder: Embedder | null) {
    this.embedder = embedder;
    this.vectors = null;
    this.report(embedder ? "ready" : "off");
    void this.pump();
  }

  async queryVector(text: string): Promise<Float32Array | null> {
    if (!this.embedder || new Set(words(text)).size < 2) return null;
    try {
      return (await this.embedder.embed([text.slice(0, 2000)], "query"))[0];
    } catch (e) {
      this.log(`meaning search failed: ${(e as Error).message}`);
      return null;
    }
  }

  private allVectors() {
    if (this.vectors) return this.vectors;
    const rows = this.db.prepare("SELECT id, exchange_id AS exchange, vector FROM exchange_chunks WHERE embedder = ?").all(this.embedder?.id ?? "") as { id: number; exchange: string; vector: Uint8Array }[];
    return (this.vectors = rows.map((r) => ({ rowid: r.id, exchange: r.exchange, v: new Float32Array(new Uint8Array(r.vector).buffer) })));
  }

  /** Reads windows that have no vector yet, a few at a time and only while the model is idle. */
  private async pump() {
    if (this.pumping || !this.embedder) return;
    this.pumping = true;
    try {
      for (;;) {
        const e = this.embedder;
        if (!e) return;
        const rows = this.db.prepare("SELECT id, text FROM exchange_chunks WHERE embedder IS NOT ? ORDER BY id DESC LIMIT 8").all(e.id) as { id: number; text: string }[];
        if (!rows.length) return;
        if (!this.idle()) {
          await new Promise((r) => setTimeout(r, 1500).unref?.());
          continue;
        }
        const vs = await e.embed(rows.map((r) => r.text), "document");
        const save = this.db.prepare("UPDATE exchange_chunks SET embedder = ?, vector = ? WHERE id = ?");
        tx(this.db, () => rows.forEach((r, i) => save.run(e.id, new Uint8Array(vs[i].buffer, vs[i].byteOffset, vs[i].byteLength), r.id)));
        this.vectors = null;
      }
    } catch (e) {
      if (this.db.isOpen) this.log(`reading old conversations for meaning search stopped: ${(e as Error).message}`);
    } finally {
      this.pumping = false;
    }
  }
}

import { json, tx, type DB } from "../db";
import type { SearchHit, TranscriptRole } from "../../shared/protocol";
import type { LlmMessage } from "../llm/types";
import { words } from "../skills/rank";

export interface TranscriptRow {
  id: number;
  conversationId: string;
  messageId: string;
  role: TranscriptRole;
  tool: string | null;
  callId: string | null;
  text: string;
  createdAt: number;
}
export interface FoundRow extends TranscriptRow {
  /** The part with most of the words in it. */
  passage: string;
}

/** How a request that a run repeats to itself after folding is told from one the user wrote. */
export const REPEATED = "This is the user's request again, word for word.";
/** Looking things up would otherwise find earlier lookups. */
const ECHO = "(t.tool IS NULL OR t.tool <> 'memory_search')";
const COLUMNS = "t.id, t.conversation_id AS conversationId, t.message_id AS messageId, t.role, t.tool, t.call_id AS callId, t.created_at AS createdAt";
const MARK = "\u0001";
const END = "\u0002";

/** Arguments the way a person reads them: line breaks in a text are line breaks, so its words can be found. */
function readable(v: unknown, indent = ""): string {
  if (v === null || typeof v !== "object") return String(v);
  const entries = Array.isArray(v) ? v.map((x) => ["-", x] as const) : Object.entries(v);
  return entries.map(([k, x]) => `${indent}${k === "-" ? "-" : `${k}:`}${x !== null && typeof x === "object" ? `\n${readable(x, `${indent}  `)}` : ` ${readable(x)}`}`).join("\n");
}

/** Every word must occur, as the start of a word; what is in quotes, or joined by signs like a file name, as it stands. */
export function keywordQuery(q: string): string {
  const parts = q.match(/"[^"]+"|[^\s"]+/g) ?? [];
  return parts
    .filter((p) => /[\p{L}\p{N}]/u.test(p))
    .slice(0, 12)
    .map((p) => (p.startsWith('"') ? p : `"${p}"*`))
    .join(" ");
}

/**
 * Everything that was said and done in every conversation, word for word: what the user wrote and attached, answers,
 * tool calls and the whole of their results. Rows are only ever added. Compaction shortens what the model reads
 * (`messages.llm`); it never touches this, so whatever a summary leaves out can still be found.
 */
export class Transcript {
  /** Messages already written: a run hands over its growing list after every step. */
  private noted = new WeakSet<LlmMessage>();

  constructor(private db: DB) {
    this.backfill();
  }

  add(conversationId: string, messageId: string, llm: LlmMessage[], at = Date.now()) {
    const fresh = llm.filter((m) => !this.noted.has(m));
    if (!fresh.length) return;
    const put = this.db.prepare("INSERT INTO transcript (conversation_id, message_id, role, tool, call_id, text, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)");
    const toolOf = this.db.prepare("SELECT tool FROM transcript WHERE message_id = ? AND call_id = ? AND role = 'call'");
    const save = (role: TranscriptRole, text: string, tool: string | null = null, callId: string | null = null) => {
      if (text.trim() || role === "call") put.run(conversationId, messageId, role, tool, callId, text, at);
    };
    tx(this.db, () => {
      for (const m of fresh) {
        if (m.role === "user") {
          if (m.content.includes(`<system-reminder>\n${REPEATED}`)) continue;
          const said = m.content.replace(/^<context>[\s\S]*?\n<\/context>\s*/, "").replace(/<system-reminder>[\s\S]*?<\/system-reminder>\s*/g, "").trim();
          if (said) save("user", said);
          // Pictures of tool results come with a reminder only; what a check or a finished command reported is worth keeping.
          else if (!m.images?.length) save("event", m.content.replace(/^<context>[\s\S]*?\n<\/context>\s*/, "").replace(/<\/?system-reminder>\n?/g, "").trim());
        } else if (m.role === "assistant") {
          save("assistant", m.content);
          for (const c of m.tool_calls ?? []) {
            const args = json<unknown>(c.function.arguments, c.function.arguments);
            save("call", args && typeof args === "object" ? readable(args) : String(args), c.function.name, c.id);
          }
        } else if (m.role === "tool") {
          const tool = (toolOf.get(messageId, m.tool_call_id) as { tool: string } | undefined)?.tool ?? null;
          save("result", tool === "memory_search" ? m.content : this.whole(m.content), tool, m.tool_call_id);
        }
      }
    });
    // Only now: a write that failed is tried again with the next step.
    for (const m of fresh) this.noted.add(m);
  }

  /** A result that was cut for the model, with the stored middle put back in its place. */
  private whole(content: string): string {
    const cut = /\n\n\[… (\d+) characters omitted; read_blob "(blob_\w+)" has all …\]\n\n/.exec(content);
    const all = cut && (this.db.prepare("SELECT content FROM blobs WHERE id = ?").get(cut[2]) as { content: string } | undefined)?.content;
    if (!cut || !all) return content;
    const head = content.slice(0, cut.index);
    const tail = content.slice(cut.index + cut[0].length);
    const at = head.indexOf(all.slice(0, 200));
    const shown = head.length - at;
    const rest = all.slice(shown + Number(cut[1]));
    if (at < 0 || !all.startsWith(head.slice(at)) || !tail.startsWith(rest)) return `${content}\n\n${all}`;
    return head.slice(0, at) + all + tail.slice(rest.length);
  }

  /** Conversations from before this store. What had been cleared by then is only left as far as its card shows it. */
  private backfill() {
    const rows = this.db.prepare("SELECT m.id, m.conversation_id AS c, m.llm, m.parts, m.created_at AS at FROM messages m WHERE m.llm <> '[]' AND NOT EXISTS (SELECT 1 FROM transcript t WHERE t.message_id = m.id) ORDER BY m.created_at").all() as { id: string; c: string; llm: string; parts: string; at: number }[];
    for (const r of rows) {
      const parts = json<{ type: string; id?: string; result?: { detail?: string; summary?: string } }[]>(r.parts, []);
      const llm = json<LlmMessage[]>(r.llm, []).map((m) => {
        if (m.role !== "tool" || !m.content.startsWith("[Old tool result cleared")) return m;
        const shown = parts.find((p) => p.id === m.tool_call_id)?.result;
        return { ...m, content: shown?.detail ?? shown?.summary ?? "" };
      });
      this.add(r.c, r.id, llm, r.at);
    }
  }

  get(id: number): TranscriptRow | undefined {
    return this.db.prepare(`SELECT ${COLUMNS}, t.text FROM transcript t WHERE t.id = ?`).get(id) as TranscriptRow | undefined;
  }

  /** For the user: keywords, in one conversation or all of them, the best first. */
  search(query: string, o: { conversationId?: string; roles?: TranscriptRole[]; limit?: number } = {}): SearchHit[] {
    const match = keywordQuery(query);
    if (!match) return [];
    const roles = o.roles?.length ? `AND t.role IN (${o.roles.map(() => "?").join(", ")})` : "";
    return this.db
      .prepare(
        `SELECT ${COLUMNS}, c.title, c.mode, length(t.text) AS size, snippet(transcript_fts, 0, '${MARK}', '${END}', ' … ', 24) AS snippet
         FROM transcript_fts JOIN transcript t ON t.id = transcript_fts.rowid JOIN conversations c ON c.id = t.conversation_id
         WHERE transcript_fts MATCH ? AND ${ECHO} ${o.conversationId ? "AND t.conversation_id = ?" : ""} ${roles} ORDER BY transcript_fts.rank LIMIT ?`,
      )
      .all(match, ...(o.conversationId ? [o.conversationId] : []), ...(o.roles ?? []), o.limit ?? 60) as unknown as SearchHit[];
  }

  /**
   * For the model: passages on the branch that ends at `leafId`, without those it still has in front of it. Any of the
   * words will do when not all are in one place; the question itself always holds them all, so it must not count.
   */
  lookUp(query: string, conversationId: string, leafId: string, visible: (r: FoundRow) => boolean, limit = 5): FoundRow[] {
    const loose = [...new Set(words(query))].slice(0, 16).map((w) => `"${w}"*`).join(" OR ");
    const find = this.db.prepare(
      `WITH RECURSIVE up(id) AS (SELECT ? UNION SELECT m.parent_id FROM messages m JOIN up ON m.id = up.id WHERE m.parent_id IS NOT NULL)
       SELECT ${COLUMNS}, t.text, highlight(transcript_fts, 0, '${MARK}', '${END}') AS marked
       FROM transcript_fts JOIN transcript t ON t.id = transcript_fts.rowid
       WHERE transcript_fts MATCH ? AND ${ECHO} AND t.conversation_id = ? AND t.message_id IN (SELECT id FROM up) ORDER BY transcript_fts.rank LIMIT ?`,
    );
    for (const match of [keywordQuery(query), loose]) {
      const rows = match ? (find.all(leafId, match, conversationId, 20) as unknown as (TranscriptRow & { marked: string })[]) : [];
      const found = rows.map(({ marked, ...r }): FoundRow => ({ ...r, passage: best(marked) })).filter((r) => !visible(r));
      if (found.length) return found.slice(0, limit);
    }
    return [];
  }
}

const PASSAGE = 700;
/** The stretch of a marked text that holds the most different marked words. */
function best(marked: string): string {
  const at: { from: number; word: string }[] = [];
  let shift = 0;
  for (const m of marked.matchAll(new RegExp(`${MARK}([^${END}]*)${END}`, "g"))) {
    at.push({ from: m.index - shift, word: m[1].toLowerCase() });
    shift += 2;
  }
  const text = marked.replace(new RegExp(`[${MARK}${END}]`, "g"), "");
  let top = { from: 0, n: 0 };
  // Long outputs can hold thousands of matches; the first few hundred are enough to choose from.
  for (const [i, a] of at.slice(0, 400).entries()) {
    const near = new Set<string>();
    for (let j = i; j < at.length && at[j].from < a.from + PASSAGE - 150; j++) near.add(at[j].word);
    if (near.size > top.n) top = { from: a.from, n: near.size };
  }
  const start = Math.max(0, top.from - 150);
  return text.slice(start, start + PASSAGE).trim();
}

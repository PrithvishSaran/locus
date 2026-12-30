import { newId, tx, type DB } from "../db";
import { windows } from "../memory/history";
import { words } from "../skills/rank";
import type { ProjectFile, ProjectSummary } from "../../shared/protocol";
import type { LlmMessage } from "../llm/types";
import { extractText } from "./extract";

export const MAX_PROJECT_FILE = 20_000_000;
/** Share of the model's window that a project's files may fill. Beyond it they are searched instead of read whole. */
const SHARE = 0.15;
const CHARS_PER_TOKEN = 3.6;

interface Row {
  id: string;
  name: string;
  description: string;
  instructions: string;
  account_memory: number;
  pinned: number;
  archived_at: number | null;
  created_at: number;
  updated_at: number;
  chats: number;
  files: number;
}

export interface Passage {
  file: string;
  text: string;
}

const SELECT = `SELECT p.*, max(p.updated_at, coalesce((SELECT max(updated_at) FROM conversations WHERE project_id = p.id), 0)) AS updated_at,
  (SELECT count(*) FROM conversations WHERE project_id = p.id) AS chats, (SELECT count(*) FROM project_files WHERE project_id = p.id) AS files FROM projects p`;

const toView = (r: Row): ProjectSummary => ({
  id: r.id,
  name: r.name,
  description: r.description,
  instructions: r.instructions,
  accountMemory: !!r.account_memory,
  pinned: !!r.pinned,
  archivedAt: r.archived_at,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  chats: r.chats,
  files: r.files,
});

/** A block of standing text must not be able to end the message part it stands in. */
const inside = (s: string) => s.replace(/<(\/?)(context|project_file|project_instructions|user_instructions|style|system-reminder)\b/gi, "‹$1$2");

/**
 * Text that holds for the whole conversation (instructions, a style), as it has to be said now: nothing when the model
 * still has the current wording in front of it, so the beginning of the prompt is never rewritten.
 */
export function standing(tag: string, text: string, so: LlmMessage[]): string {
  const block = text.trim() ? `<${tag}>\n${inside(text.trim())}\n</${tag}>` : "";
  const last = so.findLast((m) => (m.role === "user" || m.role === "system") && m.content.includes(`<${tag}>`))?.content;
  const said = last?.slice(last.lastIndexOf(`<${tag}>`));
  if (!block) return said && !said.startsWith(`<${tag}>none any more`) ? `<${tag}>none any more</${tag}>` : "";
  return said?.startsWith(block) ? "" : block;
}

/** Projects of chat mode: their own instructions, files, memory and chats. (A folder of code mode is a workspace.) */
export class Projects {
  constructor(private db: DB) {}

  list(): ProjectSummary[] {
    return (this.db.prepare(`${SELECT} ORDER BY p.archived_at IS NOT NULL, p.pinned DESC, updated_at DESC`).all() as unknown as Row[]).map(toView);
  }

  get(id: string | null | undefined): ProjectSummary | undefined {
    const r = id ? (this.db.prepare(`${SELECT} WHERE p.id = ?`).get(id) as unknown as Row | undefined) : undefined;
    return r && toView(r);
  }

  create(name: string, description = ""): ProjectSummary {
    const id = newId("p");
    const now = Date.now();
    this.db.prepare("INSERT INTO projects (id, name, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?)").run(id, name, description, now, now);
    return this.get(id)!;
  }

  update(id: string, p: { name?: string; description?: string; instructions?: string; accountMemory?: boolean; pinned?: boolean; archived?: boolean }) {
    const cur = this.get(id);
    if (!cur) return;
    this.db
      .prepare("UPDATE projects SET name = ?, description = ?, instructions = ?, account_memory = ?, pinned = ?, archived_at = ?, updated_at = ? WHERE id = ?")
      .run(p.name ?? cur.name, p.description ?? cur.description, p.instructions ?? cur.instructions, (p.accountMemory ?? cur.accountMemory) ? 1 : 0, (p.pinned ?? cur.pinned) ? 1 : 0, p.archived === undefined ? cur.archivedAt : p.archived ? (cur.archivedAt ?? Date.now()) : null, Date.now(), id);
  }

  /** The project with its files. Its chats and memories are the kernel's to remove. */
  delete(id: string) {
    this.db.prepare("DELETE FROM projects WHERE id = ?").run(id);
  }

  /* ---- files ---- */

  files(projectId: string): ProjectFile[] {
    return this.db.prepare("SELECT id, name, length(data) AS size, coalesce(length(text), 0) AS chars, text IS NOT NULL AS readable, created_at AS createdAt FROM project_files WHERE project_id = ? ORDER BY created_at DESC, rowid DESC").all(projectId).map((r) => ({ ...(r as unknown as ProjectFile), readable: !!r.readable }));
  }

  /** Adds a file. One with the same name is replaced. */
  addFile(projectId: string, name: string, data: Uint8Array): ProjectFile {
    if (data.length > MAX_PROJECT_FILE) throw new Error(`${name} is larger than ${MAX_PROJECT_FILE / 1e6} MB`);
    const id = newId("pf");
    tx(this.db, () => {
      this.db.prepare("DELETE FROM project_files WHERE project_id = ? AND name = ?").run(projectId, name);
      this.db.prepare("INSERT INTO project_files (id, project_id, name, data, created_at) VALUES (?, ?, ?, ?, ?)").run(id, projectId, name, data, Date.now());
      this.db.prepare("UPDATE projects SET updated_at = ? WHERE id = ?").run(Date.now(), projectId);
    });
    const text = extractText(name, data);
    if (text !== null) this.setText(id, text);
    return this.files(projectId).find((f) => f.id === id)!;
  }

  setText(fileId: string, text: string) {
    if (!this.db.prepare("SELECT 1 FROM project_files WHERE id = ?").get(fileId)) return;
    tx(this.db, () => {
      this.db.prepare("DELETE FROM project_chunks WHERE file_id = ?").run(fileId);
      this.db.prepare("UPDATE project_files SET text = ? WHERE id = ?").run(text, fileId);
      for (const w of windows(text)) {
        const row = Number(this.db.prepare("INSERT INTO project_chunks (file_id, text) VALUES (?, ?)").run(fileId, w).lastInsertRowid);
        this.db.prepare("INSERT INTO project_fts (rowid, text) VALUES (?, ?)").run(row, w);
      }
    });
  }

  removeFile(projectId: string, fileId: string) {
    this.db.prepare("DELETE FROM project_files WHERE id = ? AND project_id = ?").run(fileId, projectId);
  }

  file(id: string): { name: string; data: Uint8Array; text: string | null } | undefined {
    return this.db.prepare("SELECT name, data, text FROM project_files WHERE id = ?").get(id) as { name: string; data: Uint8Array; text: string | null } | undefined;
  }

  /** How much of the room for files is used, and whether they are searched instead of read whole. */
  capacity(projectId: string, contextLength: number): { chars: number; budget: number; searched: boolean } {
    const chars = (this.db.prepare("SELECT coalesce(sum(length(text)), 0) n FROM project_files WHERE project_id = ?").get(projectId) as { n: number }).n;
    const budget = Math.round(contextLength * SHARE * CHARS_PER_TOKEN);
    return { chars, budget, searched: chars > budget };
  }

  /** The passages that share the most words with the question, rare words first. */
  search(projectId: string, query: string, limit = 6): Passage[] {
    const terms = [...new Set(words(query))].slice(0, 16);
    if (!terms.length) return [];
    const rows = this.db
      .prepare("SELECT c.text, f.name AS file FROM project_fts x JOIN project_chunks c ON c.id = x.rowid JOIN project_files f ON f.id = c.file_id WHERE project_fts MATCH ? AND f.project_id = ? ORDER BY bm25(project_fts) LIMIT 40")
      .all(terms.map((t) => `"${t}"`).join(" OR "), projectId) as unknown as Passage[];
    // One long file does not crowd out the others.
    const seen = new Map<string, number>();
    const first: Passage[] = [];
    const rest: Passage[] = [];
    for (const r of rows) {
      const n = seen.get(r.file) ?? 0;
      seen.set(r.file, n + 1);
      (n < 3 ? first : rest).push({ file: r.file, text: r.text });
    }
    return [...first, ...rest].slice(0, limit);
  }

  /**
   * What a chat of the project has to be told now, besides what it already holds: instructions that are new or changed,
   * files added or removed, and, for many files, the passages that fit the message. Name and description stay out, as
   * they are for the user.
   */
  brief(p: ProjectSummary | undefined, message: string, contextLength: number, so: LlmMessage[]): { notes: string[]; search: boolean } {
    const told = so.filter((m) => m.role === "user" || m.role === "system").map((m) => m.content).join("\n");
    const notes = [standing("project_instructions", p?.instructions ?? "", so)];
    const files = p ? this.files(p.id).reverse() : [];
    const searched = !!p && this.capacity(p.id, contextLength).searched;
    const now = new Set(files.map((f) => f.id));
    const gone = [...new Set([...told.matchAll(/<project_file id="(pf_\w+)" name="([^"]*)"/g)].filter((m) => !now.has(m[1]) && !told.includes(`no longer in the project: ${m[1]}`)).map((m) => `no longer in the project: ${m[1]} (${m[2]})`))];
    const named = (f: ProjectFile) => f.name.replace(/"/g, "'");
    if (searched) {
      const line = `project files, search them with project_search: ${files.map((f) => named(f)).join(", ")}`;
      if (!told.includes(line)) notes.push(line);
      const hits = this.search(p.id, message, 4).filter((h) => !told.includes(h.text));
      if (hits.length) notes.push(`<project_passages>\n${hits.map((h) => `[${h.file}]\n${inside(h.text)}`).join("\n\n")}\n</project_passages>`);
    } else
      for (const f of files) {
        if (told.includes(`<project_file id="${f.id}"`)) continue;
        const text = f.readable ? inside(this.file(f.id)!.text!.trim()) : "[Not plain text. It is in the python tool's working folder: open it there.]";
        notes.push(`<project_file id="${f.id}" name="${named(f)}">\n${text}\n</project_file>`);
      }
    return { notes: [...notes, ...gone].filter(Boolean), search: searched };
  }
}

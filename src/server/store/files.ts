import { newId, type DB } from "../db";
import type { Served } from "../serve";
import type { FileView } from "../../shared/protocol";

export const MAX_FILE = 12_000_000;

/** Files of a conversation besides pictures: what the user attached and what Python made. */
export class Files {
  constructor(private db: DB) {}

  put(conversationId: string, name: string, data: Uint8Array, origin: "user" | "python"): FileView {
    if (data.length > MAX_FILE) throw new Error(`${name} is larger than ${MAX_FILE / 1e6} MB`);
    const id = newId("f");
    this.db.prepare("INSERT INTO files (id, conversation_id, name, origin, data, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(id, conversationId, name, origin, data, Date.now());
    return { id, name, size: data.length };
  }

  get(id: string): { name: string; data: Uint8Array } | undefined {
    return this.db.prepare("SELECT name, data FROM files WHERE id = ?").get(id) as { name: string; data: Uint8Array } | undefined;
  }

  /** For viewers: reads only the part that is asked for. */
  served(id: string): Served | undefined {
    const f = this.db.prepare("SELECT name, length(data) AS size FROM files WHERE id = ?").get(id) as { name: string; size: number } | undefined;
    const part = this.db.prepare("SELECT substr(data, ?, ?) AS data FROM files WHERE id = ?");
    // A stored file never changes, so its id is its version.
    return f && { ...f, version: id, read: (from, to) => new Uint8Array((part.get(from + 1, to - from + 1, id) as { data: Uint8Array }).data) };
  }

  /** The newest file of each name, oldest first. */
  list(conversationId: string): FileView[] {
    return this.db
      .prepare("SELECT id, name, length(data) AS size FROM files f WHERE conversation_id = ? AND rowid = (SELECT max(rowid) FROM files WHERE conversation_id = f.conversation_id AND name = f.name) ORDER BY rowid")
      .all(conversationId) as unknown as FileView[];
  }
}

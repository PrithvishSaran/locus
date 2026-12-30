import { newId, type DB } from "../db";
import type { ArtifactCard, ArtifactKind, ArtifactSummary, ArtifactVersion } from "../../shared/protocol";

interface Row {
  id: string;
  conversation_id: string;
  title: string;
  kind: ArtifactKind;
  language: string | null;
  version: number;
  updated_at: number;
}

const toSummary = (r: Row): ArtifactSummary => ({
  id: r.id,
  conversationId: r.conversation_id,
  title: r.title,
  kind: r.kind,
  language: r.language,
  version: r.version,
  updatedAt: r.updated_at,
});

export class EditError extends Error {}

export class Artifacts {
  constructor(private db: DB) {}

  create(a: { conversationId: string; title: string; kind: ArtifactKind; language?: string | null; content: string; messageId?: string }): ArtifactSummary {
    const id = newId("a");
    const now = Date.now();
    this.db
      .prepare("INSERT INTO artifacts (id, conversation_id, title, kind, language, version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)")
      .run(id, a.conversationId, a.title, a.kind, a.language ?? null, now, now);
    this.db
      .prepare("INSERT INTO artifact_versions (artifact_id, version, content, note, message_id, created_at) VALUES (?, 1, ?, ?, ?, ?)")
      .run(id, a.content, "created", a.messageId ?? null, now);
    return this.get(id)!;
  }

  get(id: string): ArtifactSummary | undefined {
    const r = this.db.prepare("SELECT * FROM artifacts WHERE id = ?").get(id) as Row | undefined;
    return r ? toSummary(r) : undefined;
  }

  list(conversationId: string): ArtifactSummary[] {
    return (this.db.prepare("SELECT * FROM artifacts WHERE conversation_id = ? ORDER BY updated_at DESC").all(conversationId) as unknown as Row[]).map(toSummary);
  }

  /** Every artifact of every chat, the last changed first. */
  all(limit = 200): ArtifactCard[] {
    const rows = this.db
      .prepare(
        `SELECT a.*, c.title AS conversation_title, substr(v.content, 1, CASE a.kind WHEN 'html' THEN 60000 WHEN 'svg' THEN 60000 ELSE 1500 END) AS preview
         FROM artifacts a JOIN conversations c ON c.id = a.conversation_id JOIN artifact_versions v ON v.artifact_id = a.id AND v.version = a.version
         ORDER BY a.updated_at DESC LIMIT ?`,
      )
      .all(limit) as unknown as (Row & { conversation_title: string | null; preview: string })[];
    return rows.map((r) => ({ ...toSummary(r), conversationTitle: r.conversation_title, preview: r.preview }));
  }

  content(id: string, version?: number): ArtifactVersion | undefined {
    const row = (
      version
        ? this.db.prepare("SELECT * FROM artifact_versions WHERE artifact_id = ? AND version = ?").get(id, version)
        : this.db.prepare("SELECT * FROM artifact_versions WHERE artifact_id = ? ORDER BY version DESC LIMIT 1").get(id)
    ) as { version: number; content: string; note: string | null; created_at: number } | undefined;
    return row ? { version: row.version, content: row.content, note: row.note, createdAt: row.created_at } : undefined;
  }

  versions(id: string): ArtifactVersion[] {
    return (this.db.prepare("SELECT * FROM artifact_versions WHERE artifact_id = ? ORDER BY version").all(id) as unknown as { version: number; content: string; note: string | null; created_at: number }[]).map((r) => ({
      version: r.version,
      content: r.content,
      note: r.note,
      createdAt: r.created_at,
    }));
  }

  /**
   * Applies exact-match replacements in order and stores the result as a new version. Each `old` must occur exactly
   * once in the text as it stands when that edit runs; otherwise nothing is stored and the error says why.
   */
  edit(id: string, edits: { old: string; new: string }[], note: string | null, messageId?: string): ArtifactSummary {
    const art = this.get(id);
    if (!art) throw new EditError(`no artifact with id ${id}`);
    let text = this.content(id)!.content;
    edits.forEach((e, i) => {
      if (!e.old) throw new EditError(`edit ${i + 1}: "old" is empty`);
      const first = text.indexOf(e.old);
      if (first < 0) throw new EditError(`edit ${i + 1}: "old" text not found${nearMiss(text, e.old)}`);
      if (text.indexOf(e.old, first + 1) >= 0) throw new EditError(`edit ${i + 1}: "old" text occurs more than once; include more surrounding text`);
      text = text.slice(0, first) + e.new + text.slice(first + e.old.length);
    });
    const version = art.version + 1;
    const now = Date.now();
    this.db.prepare("INSERT INTO artifact_versions (artifact_id, version, content, note, message_id, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(id, version, text, note, messageId ?? null, now);
    this.db.prepare("UPDATE artifacts SET version = ?, updated_at = ? WHERE id = ?").run(version, now, id);
    return this.get(id)!;
  }
}

/** Hint for a failed match: whitespace differences are the usual cause. */
function nearMiss(text: string, old: string): string {
  const squash = (s: string) => s.replace(/\s+/g, " ").trim();
  if (squash(text).includes(squash(old))) return " (it matches when whitespace is ignored: copy the exact spacing and line breaks)";
  const firstLine = old.split("\n").find((l) => l.trim().length > 8);
  if (firstLine && text.includes(firstLine.trim())) return ` (its line "${firstLine.trim().slice(0, 60)}" exists; a later line differs)`;
  return "";
}

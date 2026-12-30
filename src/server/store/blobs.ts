import { newId, json, type DB } from "../db";

export class Blobs {
  /** Applied to everything stored: takes saved credentials out. */
  clean: (s: string) => string = (s) => s;

  constructor(private db: DB) {}

  put(content: string, conversationId: string | null, label: string): string {
    const id = newId("blob");
    this.db.prepare("INSERT INTO blobs (id, conversation_id, label, content, created_at) VALUES (?, ?, ?, ?, ?)").run(id, conversationId, label, this.clean(content), Date.now());
    return id;
  }

  get(id: string): { content: string; label: string } | undefined {
    return this.db.prepare("SELECT content, label FROM blobs WHERE id = ?").get(id) as { content: string; label: string } | undefined;
  }
}

/** Persisted state of generated UI surfaces (input values, app state), keyed by tool call id. */
export class UiState {
  constructor(private db: DB) {}

  get(surfaceId: string): Record<string, unknown> {
    const r = this.db.prepare("SELECT state FROM ui_state WHERE surface_id = ?").get(surfaceId) as { state: string } | undefined;
    return json<Record<string, unknown>>(r?.state, {});
  }

  set(surfaceId: string, state: Record<string, unknown>) {
    const text = JSON.stringify(state);
    if (text.length > 256_000) throw new Error("UI state is limited to 256 KB per surface");
    this.db
      .prepare("INSERT INTO ui_state (surface_id, state, updated_at) VALUES (?, ?, ?) ON CONFLICT(surface_id) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at")
      .run(surfaceId, text, Date.now());
  }
}

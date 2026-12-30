import { newId, type DB } from "../db";

const MAX_BYTES = 8_000_000;

/** The type by content, not by name: what the bytes are is what the browser and the model will take them for. */
export function imageType(b: Uint8Array): string | null {
  const at = (i: number, s: string) => Buffer.from(b.subarray(i, i + s.length)).toString("latin1") === s;
  if (at(0, "\x89PNG\r\n\x1a\n")) return "image/png";
  if (at(0, "\xff\xd8\xff")) return "image/jpeg";
  if (at(0, "GIF87a") || at(0, "GIF89a")) return "image/gif";
  if (at(0, "RIFF") && at(8, "WEBP")) return "image/webp";
  if (at(0, "BM")) return "image/bmp";
  return null;
}

export const IMAGE_FILE = /\.(?:png|jpe?g|gif|webp|bmp)$/i;

/** Pictures of a conversation: sent by the user, read from the project, or returned by a tool. */
export class Images {
  constructor(private db: DB) {}

  put(data: Uint8Array, conversationId: string, name: string): string {
    const mime = imageType(data);
    if (!mime) throw new Error(`${name} is not a PNG, JPEG, GIF, WebP or BMP image`);
    if (data.length > MAX_BYTES) throw new Error(`${name} is larger than ${MAX_BYTES / 1e6} MB`);
    const id = newId("img");
    this.db.prepare("INSERT INTO images (id, conversation_id, name, mime, data, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(id, conversationId, name.slice(0, 200), mime, data, Date.now());
    return id;
  }

  get(id: string): { conversationId: string; name: string; mime: string; data: Uint8Array } | undefined {
    return this.db.prepare("SELECT conversation_id AS conversationId, name, mime, data FROM images WHERE id = ?").get(id) as { conversationId: string; name: string; mime: string; data: Uint8Array } | undefined;
  }

  dataUrl(id: string): string | undefined {
    const i = this.get(id);
    return i && `data:${i.mime};base64,${Buffer.from(i.data).toString("base64")}`;
  }
}

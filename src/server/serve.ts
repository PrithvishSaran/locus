import fs from "node:fs";
import { Readable } from "node:stream";
import type { Context } from "hono";
import { viewOf } from "../shared/view";

export interface Served {
  name: string;
  size: number;
  /** Changes with the content, so that a player never joins pieces of two versions. */
  version: string;
  modified?: Date;
  /** The bytes from `from` to `to`, both included. */
  read(from: number, to: number): Uint8Array<ArrayBuffer> | ReadableStream<Uint8Array>;
}

export function diskFile(abs: string, name: string): Served {
  const st = fs.statSync(abs);
  if (!st.isFile()) throw new Error(`${name} is not a file`);
  return {
    name,
    size: st.size,
    version: `${st.size.toString(36)}-${Math.round(st.mtimeMs).toString(36)}`,
    modified: st.mtime,
    read: (start, end) => Readable.toWeb(fs.createReadStream(abs, { start, end })) as ReadableStream<Uint8Array>,
  };
}

/** One range of a Range header; null when there is none we serve (the whole file is the answer then), "bad" when it lies outside. */
export function parseRange(header: string | undefined, size: number): { from: number; to: number } | "bad" | null {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header?.trim() ?? "");
  if (!m || (!m[1] && !m[2])) return null;
  const from = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
  const to = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  if (m[1] && m[2] && Number(m[2]) < Number(m[1])) return null;
  return from >= size || (!m[1] && Number(m[2]) === 0) ? "bad" : { from, to };
}

export const attachment = (name: string) => `attachment; filename*=UTF-8''${encodeURIComponent(name.split("/").pop()!).replace(/['()*]/g, (x) => `%${x.charCodeAt(0).toString(16)}`)}`;

/**
 * Sends a file, or the part a player or viewer asks for, without reading more of it than that. What is in it is not
 * trusted: the type comes from a short list by name and is never one that runs script in this origin.
 */
export function serveFile(c: Context, f: Served, download = false): Response {
  const { kind, mime } = viewOf(f.name);
  const etag = `"${f.version}"`;
  const h = new Headers({
    "content-type": mime,
    "x-content-type-options": "nosniff",
    "cross-origin-resource-policy": "same-origin",
    "cache-control": "private, no-cache",
    "accept-ranges": "bytes",
    etag,
  });
  // Opened as a page of its own, an SVG could run its scripts. The browser's PDF and media players do not start under this policy.
  if (!["pdf", "video", "audio"].includes(kind)) h.set("content-security-policy", "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox");
  if (f.modified) h.set("last-modified", f.modified.toUTCString());
  if (download || kind === "unknown") h.set("content-disposition", attachment(f.name));
  if (c.req.header("if-none-match") === etag) return new Response(null, { status: 304, headers: h });

  const ifRange = c.req.header("if-range");
  const range = ifRange && ifRange !== etag ? null : parseRange(c.req.header("range"), f.size);
  if (range === "bad") {
    h.set("content-range", `bytes */${f.size}`);
    return new Response(null, { status: 416, headers: h });
  }
  const { from, to } = range ?? { from: 0, to: f.size - 1 };
  if (range) h.set("content-range", `bytes ${from}-${to}/${f.size}`);
  h.set("content-length", String(to - from + 1));
  const body = c.req.method === "HEAD" || !f.size ? null : f.read(from, to);
  return new Response(body, { status: range ? 206 : 200, headers: h });
}

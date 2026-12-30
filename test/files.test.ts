import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { serve } from "@hono/node-server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/server/http";
import { Kernel } from "../src/server/kernel";
import { Provider } from "../src/server/llm/provider";
import { parseRange } from "../src/server/serve";
import { viewOf } from "../src/shared/view";
import { freePort, tmp, writeProject } from "./fixture";

const SIZE = 3_000_000;
const byte = (i: number) => (i * 31 + (i >> 8)) & 255;

let k: Kernel;
let server: ReturnType<typeof serve>;
let base: string;
let ws: string;
let root: string;
let chat: string;
const raw = (p: string, more = "") => `${base}/api/workspaces/${ws}/raw?path=${encodeURIComponent(p)}${more}`;
const get = (url: string, headers: Record<string, string> = {}, method = "GET") => fetch(url, { headers, method });

beforeAll(async () => {
  k = new Kernel(tmp(), new Provider("http://127.0.0.1:9/v1", "qwen4-strata"), () => {});
  root = writeProject();
  fs.writeFileSync(path.join(root, "clip.mp4"), Uint8Array.from({ length: SIZE }, (_, i) => byte(i)));
  fs.writeFileSync(path.join(root, "page.html"), "<script>fetch('/api/settings')</script>");
  fs.writeFileSync(path.join(root, "logo.svg"), '<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>');
  fs.writeFileSync(path.join(root, "data.bin"), "x");
  fs.writeFileSync(path.join(root, "doc.pdf"), "%PDF-1.4");
  fs.writeFileSync(path.join(root, "empty.txt"), "");
  ws = k.code.workspaces.open(root).id;
  chat = k.conversations.create({ effort: "low", effortMode: "auto", incognito: false }).id;
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  await new Promise<void>((ok) => (server = serve({ fetch: createApp(k).fetch, port, hostname: "127.0.0.1" }, () => ok())));
});
afterAll(async () => {
  await new Promise((ok) => (server as http.Server).close(ok));
  k.stop();
});

describe("range requests", () => {
  it("are read as the standard says", () => {
    expect(parseRange("bytes=0-99", 1000)).toEqual({ from: 0, to: 99 });
    expect(parseRange("bytes=900-", 1000)).toEqual({ from: 900, to: 999 });
    expect(parseRange("bytes=-100", 1000)).toEqual({ from: 900, to: 999 });
    expect(parseRange("bytes=-5000", 1000)).toEqual({ from: 0, to: 999 });
    expect(parseRange("bytes=990-5000", 1000)).toEqual({ from: 990, to: 999 });
    for (const h of ["bytes=1000-", "bytes=-0", "bytes=2000-3000"]) expect(parseRange(h, 1000), h).toBe("bad");
    // Several ranges, or nonsense: the whole file is a valid answer.
    for (const h of [undefined, "bytes=0-1,5-6", "bytes=5-2", "items=0-1", "bytes=-"]) expect(parseRange(h, 1000), String(h)).toBeNull();
  });

  it("give a player the piece it asks for", async () => {
    const r = await get(raw("clip.mp4"), { range: "bytes=2000000-2000999" });
    expect(r.status).toBe(206);
    expect(Object.fromEntries(["content-range", "content-length", "accept-ranges", "content-type"].map((h) => [h, r.headers.get(h)]))).toEqual({ "content-range": `bytes 2000000-2000999/${SIZE}`, "content-length": "1000", "accept-ranges": "bytes", "content-type": "video/mp4" });
    const got = new Uint8Array(await r.arrayBuffer());
    expect(got.length).toBe(1000);
    expect(got.every((b, i) => b === byte(2_000_000 + i))).toBe(true);

    const whole = await get(raw("clip.mp4"));
    expect([whole.status, (await whole.arrayBuffer()).byteLength]).toEqual([200, SIZE]);
    const beyond = await get(raw("clip.mp4"), { range: `bytes=${SIZE}-` });
    expect([beyond.status, beyond.headers.get("content-range")]).toEqual([416, `bytes */${SIZE}`]);
    const head = await get(raw("clip.mp4"), {}, "HEAD");
    expect([head.status, head.headers.get("content-length")]).toEqual([200, String(SIZE)]);
    expect([(await get(raw("empty.txt"))).status, (await get(raw("empty.txt"), { range: "bytes=0-9" })).status]).toEqual([200, 416]);
  });

  it("never join pieces of two versions of a file", async () => {
    const f = path.join(root, "note.txt");
    fs.writeFileSync(f, "first version");
    const etag = (await get(raw("note.txt"))).headers.get("etag")!;
    expect((await get(raw("note.txt"), { "if-none-match": etag })).status).toBe(304);
    expect((await get(raw("note.txt"), { range: "bytes=0-4", "if-range": etag })).status).toBe(206);
    fs.writeFileSync(f, "the second, longer version");
    const r = await get(raw("note.txt"), { range: "bytes=0-4", "if-range": etag });
    expect([r.status, await r.text()]).toEqual([200, "the second, longer version"]);
  });

  it("can be dropped halfway, as seeking does, without harm", async () => {
    for (let i = 0; i < 20; i++) {
      await new Promise<void>((done) => {
        const q = http.get(raw("clip.mp4"), { headers: { range: `bytes=${i * 1000}-` } }, (res) => res.once("data", () => (q.destroy(), done())));
        q.on("error", () => done());
      });
    }
    expect((await get(raw("clip.mp4"), { range: "bytes=0-0" })).status).toBe(206);
    // The file is not held open any more: Windows would refuse to rename it.
    await new Promise((r) => setTimeout(r, 200));
    fs.renameSync(path.join(root, "clip.mp4"), path.join(root, "clip2.mp4"));
    fs.renameSync(path.join(root, "clip2.mp4"), path.join(root, "clip.mp4"));
  });

  it("work for files kept in the database too", async () => {
    const data = Uint8Array.from({ length: 5000 }, (_, i) => byte(i));
    const f = k.files.put(chat, "song.mp3", data, "user");
    const r = await get(`${base}/api/files/${f.id}/raw`, { range: "bytes=4000-" });
    expect([r.status, r.headers.get("content-type"), r.headers.get("content-range")]).toEqual([206, "audio/mpeg", "bytes 4000-4999/5000"]);
    expect(new Uint8Array(await r.arrayBuffer())).toEqual(data.slice(4000));
    expect((await (await get(`${base}/api/conversations/${chat}/files`)).json()) as unknown).toEqual([f]);
    expect((await get(`${base}/api/files/f_none/raw`)).status).toBe(404);
  });
});

describe("what a file may do", () => {
  it("stays inside the project, however the path is written", async () => {
    const outside = path.join(path.dirname(root), "outside-secret.txt");
    fs.writeFileSync(outside, "secret");
    const link = path.join(root, "way-out");
    fs.symlinkSync(path.dirname(root), link, "junction");
    for (const p of ["../outside-secret.txt", "src/../../outside-secret.txt", "..\\outside-secret.txt", outside, "way-out/outside-secret.txt", "C:\\Windows\\win.ini", "/etc/passwd", "file.txt::$DATA", "%2e%2e/outside-secret.txt"]) {
      const r = await get(raw(p));
      expect(r.status, p).toBe(400);
      expect(await r.text(), p).not.toContain("secret\n");
    }
    for (const p of [".", "src", "missing.txt"]) expect((await get(raw(p))).status, p).toBe(400);
    fs.rmSync(outside);
    fs.unlinkSync(link);
  });

  it("no type that runs script is ever sent, and other sites cannot read it", async () => {
    const types = async (p: string) => {
      const r = await get(raw(p));
      return [r.headers.get("content-type"), r.headers.get("x-content-type-options"), /sandbox/.test(r.headers.get("content-security-policy") ?? "")];
    };
    expect(await types("page.html")).toEqual(["text/plain; charset=utf-8", "nosniff", true]);
    expect(await types("logo.svg")).toEqual(["image/svg+xml", "nosniff", true]);
    expect(await types("doc.pdf")).toEqual(["application/pdf", "nosniff", false]);
    const bin = await get(raw("data.bin"));
    expect([bin.headers.get("content-type"), bin.headers.get("content-disposition")]).toEqual(["application/octet-stream", "attachment; filename*=UTF-8''data.bin"]);
    expect((await get(raw("clip.mp4", "&download=1"), {}, "HEAD")).headers.get("content-disposition")).toContain("attachment");
    // A page in a sandboxed frame has the origin "null" and counts as another site.
    expect((await get(raw("page.html"), { origin: "null" })).status).toBe(403);
    expect((await get(raw("page.html"), { "sec-fetch-site": "cross-site" })).status).toBe(403);
    for (const n of ["a.html", "a.htm", "a.xhtml", "a.xml", "a.js", "a.mjs", "a.shtml", "a.constructor", "__proto__", "a"]) expect(viewOf(n).mime, n).toMatch(/^text\/plain|octet-stream/);
  });

  it("every main kind of file has a viewer", () => {
    const kinds = ["a.PDF", "a.docx", "a.xlsx", "a.csv", "a.pptx", "README.md", "a.html", "src/a.ts", "a.json", "a.png", "a.svg", "a.mp4", "a.mp3", "Dockerfile", "a.doc"].map((n) => viewOf(n).kind);
    expect(kinds).toEqual(["pdf", "docx", "xlsx", "csv", "pptx", "markdown", "html", "text", "text", "image", "image", "video", "audio", "text", "unknown"]);
  });
});

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { chromium, type Browser } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/server/http";
import { Kernel } from "../src/server/kernel";
import { startMockServer, type MockServer } from "../src/server/llm/mock";
import { Provider } from "../src/server/llm/provider";
import { Packages } from "../src/server/python/packages";
import { Python, safeName, type PyFile } from "../src/server/python/sandbox";
import type { Part } from "../src/shared/protocol";
import { tmp } from "./fixture";

const core = path.join(import.meta.dirname, "..", "node_modules", "pyodide");
const go = new AbortController().signal;

describe("Python's libraries", () => {
  it("come only by a known name and only with the known hash", async () => {
    const asked: string[] = [];
    const cache = tmp();
    const p = new Packages(core, cache, async (url) => (asked.push(url), new Response("not the library")));
    for (const n of ["../package.json", "pyodide.d.ts", "evil.whl", "__proto__", ""]) expect(await p.file(n), n).toBeNull();
    expect(asked).toEqual([]);
    await expect(p.file("openpyxl-3.1.5-py2.py3-none-any.whl")).rejects.toThrow(/hash/);
    expect(asked[0]).toMatch(/^https:\/\/files\.pythonhosted\.org\//);
    expect(fs.readdirSync(cache)).toEqual([]);
    const lock = JSON.parse((await p.file("pyodide-lock.json"))!.body.toString()) as { packages: Record<string, { depends: string[] }> };
    for (const n of ["openpyxl", "python-docx", "python-pptx", "pypdf", "xlsxwriter"]) for (const d of lock.packages[n].depends) expect(lock.packages, `${n} needs ${d}`).toHaveProperty([d]);
  });
  it("file names stay inside the folder", () => {
    expect(safeName("../../etc/pass:wd")).toBe("etc/pass_wd");
    expect(safeName("C:\\x\\y.csv")).toBe("C_/x/y.csv");
    expect(safeName("..")).toBe("file");
  });
});

describe("the Python sandbox", () => {
  let browser: Browser;
  let py: Python;
  let hits = 0;
  const srv = http.createServer((_q, r) => {
    hits++;
    r.setHeader("access-control-allow-origin", "*");
    r.end("secret");
  });
  let port = 0;
  beforeAll(async () => {
    browser = await chromium.launch({ channel: "msedge", headless: true }).catch(() => chromium.launch({ channel: "chrome", headless: true }));
    await new Promise<void>((ok) => srv.listen(0, "127.0.0.1", ok));
    port = (srv.address() as { port: number }).port;
    py = new Python(async () => browser, new Packages(core, tmp(), async () => new Response("", { status: 404 })), { load: 120_000, run: 6_000 });
  }, 60_000);
  afterAll(async () => {
    await browser.close();
    srv.close();
  });
  const run = (code: string, files: PyFile[] = [], id = "a") => py.run(id, code, files, go);

  it("keeps variables, prints as it goes, and shows errors from the user's lines", async () => {
    let live = "";
    const r = await py.run("a", "x = 20\nprint('hé')\nx + 1", [], go, (t) => (live += t));
    expect(r).toMatchObject({ value: "21", output: "hé\n", error: "", restarted: false });
    expect(live).toBe("hé\n");
    expect((await run("x * 2")).value).toBe("40");
    const bad = await run("def f():\n    return 1 / 0\nf()");
    expect(bad.error).toMatch(/^Traceback[\s\S]*line 3, in <module>[\s\S]*ZeroDivisionError/);
    expect(bad.error).not.toContain("pyodide");
    expect((await run("a = = 1")).error).toContain("SyntaxError");
  }, 150_000);

  it("gets files in, once, and hands new ones out", async () => {
    let read = 0;
    const csv: PyFile = { name: "in.csv", tag: "1", data: () => (read++, Buffer.from("a,b\n1,2\n")) };
    const r = await run("import csv\nrows = list(csv.reader(open('in.csv')))\nopen('out.txt','w').write('made')\nrows", [csv]);
    expect(r.value).toBe("[['a', 'b'], ['1', '2']]");
    expect(r.files.map((f) => [f.name, Buffer.from(f.data).toString()])).toEqual([["out.txt", "made"]]);
    expect((await run("1", [csv])).files).toEqual([]);
    expect(read).toBe(1);
  }, 60_000);

  it("reaches neither this computer nor the network", async () => {
    const at = `http://127.0.0.1:${port}/`;
    const r = await run(`
import js, os
out = []
for u in ["${at}", "https://example.com/", "file:///C:/Windows/win.ini"]:
    try:
        await js.fetch(u); out.append(u)
    except BaseException: pass
try:
    x = js.XMLHttpRequest.new(); x.open("GET", "${at}", False); x.send(); out.append("xhr")
except BaseException: pass
try:
    js.importScripts("${at}"); out.append("import")
except BaseException: pass
out += [n for n in ("process", "require", "window", "document", "said") if hasattr(js, n)]
out += [n for n in ("/c", "/mnt", "/host") if os.path.exists(n)]
out`);
    expect(r).toMatchObject({ value: "[]", error: "" });
    expect((await run(`import js, asyncio\nw = js.WebSocket.new("ws://127.0.0.1:${port}/")\nawait asyncio.sleep(0.4)\nw.readyState`)).value).toMatch(/^3$|^$/);
    expect((await run("import subprocess\nsubprocess.run(['cmd'])")).error).toContain("does not support processes");
    expect(hits).toBe(0);
  }, 60_000);

  it("cannot take the computer's memory or run for ever", async () => {
    expect((await run("b = bytearray(2_000_000_000)")).error).toContain("MemoryError");
    expect((await run("'still here'")).value).toBe("'still here'");
    await expect(run("while True: pass")).rejects.toThrow(/stopped after 6 s/);
    const next = await run("x");
    expect(next.restarted).toBe(true);
    expect(next.error).toContain("NameError");
  }, 180_000);

  it("stops at once when the user stops the reply, and keeps chats apart", async () => {
    const c = new AbortController();
    const slow = py.run("a", "secret = 1\nwhile True: pass", [], c.signal);
    setTimeout(() => c.abort(new Error("cancelled")), 700);
    await expect(slow).rejects.toThrow("cancelled");
    expect((await run("'secret' in globals()", [], "b")).value).toBe("False");
  }, 180_000);
});

describe("python in a chat", () => {
  let mock: MockServer;
  let k: Kernel;
  beforeAll(async () => {
    mock = await startMockServer(0, { delayMs: 0 });
    k = new Kernel(tmp(), new Provider(mock.url, "qwen4-strata"), () => {});
  });
  afterAll(async () => {
    k.stop();
    await mock.close();
  });
  it("sees attachments and artifacts, and its files can be downloaded but never opened as a page", async () => {
    const s = k.startChat({ text: "use python on these", attachments: [{ name: "a.csv", text: "x\n1" }, { name: "b.xlsx", data: Buffer.from("PK\x03\x04bin").toString("base64") }] });
    k.artifacts.create({ conversationId: s.conversationId, title: "My plan", kind: "markdown", content: "# Plan" });
    const run = k.runs.get(s.runId)!;
    const end = Date.now() + 150_000;
    while (!run.done && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
    const t = run.draft.parts.find((p): p is Extract<Part, { type: "tool" }> => p.type === "tool")!;
    expect(t.result?.detail).toContain("files: ['My plan.md', 'a.csv', 'b.xlsx']");
    expect(t).toMatchObject({ name: "python", status: "done", result: { summary: "→ 5050", files: [{ name: "result.txt", size: 4 }] } });
    const llm = k.conversations.path(s.conversationId).flatMap((m) => m.llm);
    expect(llm[0].content).toContain("not plain text");
    expect(llm.find((m) => m.role === "tool")!.content).toContain("[Given to the user: result.txt (4 B)]");
    const res = await createApp(k).request(`/api/files/${t.result!.files![0].id}`, { headers: { host: "127.0.0.1:7420" } });
    expect(await res.text()).toBe("done");
    expect(res.headers.get("content-disposition")).toMatch(/^attachment; /);
    expect(res.headers.get("content-type")).toBe("application/octet-stream");
    k.conversations.delete(s.conversationId);
    expect(k.files.list(s.conversationId)).toEqual([]);
  }, 180_000);
});

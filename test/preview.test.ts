import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { config } from "../src/server/config";
import { openDb } from "../src/server/db";
import { Kernel } from "../src/server/kernel";
import { createApp } from "../src/server/http";
import { Provider } from "../src/server/llm/provider";
import { startMockServer, type MockServer } from "../src/server/llm/mock";
import { Previews } from "../src/server/code/preview";
import { Jobs } from "../src/server/code/shell";
import { Workspaces } from "../src/server/code/workspace";
import { imageType } from "../src/server/store/images";
import type { Run } from "../src/server/agent/runs";
import type { Part, PermissionMode } from "../src/shared/protocol";
import { freePort, tmp, writeWebProject } from "./fixture";

type Tool = Extract<Part, { type: "tool" }>;
const tools = (run: Run) => run.draft.parts.filter((p): p is Tool => p.type === "tool");
const launch = (root: string, configurations: object[]) => {
  fs.mkdirSync(path.join(root, ".claude"), { recursive: true });
  fs.writeFileSync(path.join(root, ".claude/launch.json"), JSON.stringify({ version: "0.0.1", configurations }));
};
const web = (port: number) => ({ name: "web", runtimeExecutable: "node", runtimeArgs: ["web.js"], port });

describe("preview servers", () => {
  const jobs = new Jobs();
  const p = new Previews(jobs);
  const spaces = new Workspaces(openDb(tmp()));
  afterAll(async () => {
    jobs.stopAll();
    await p.close();
  });

  it("reads and writes Claude Code's launch.json", () => {
    const ws = spaces.open(writeWebProject());
    expect(p.configs(ws)).toEqual([]);
    expect(p.suggest(ws)).toEqual({ command: "npm run dev", port: 4555 });
    launch(ws.root, [{ name: "api server", runtimeExecutable: "npm", runtimeArgs: ["run", "it's"], port: 5000, cwd: "packages/api", env: { MODE: "a b" } }, { name: "broken" }]);
    expect(p.configs(ws)).toEqual([{ name: "api server", command: `cd packages/api && MODE='a b' npm run 'it'\\''s'`, port: 5000 }]);
    p.save(ws, p.parse("web", 'python -m http.server 8000 --directory "my site"', 8000));
    expect(p.configs(ws).map((c) => c.command)[1]).toBe("python -m http.server 8000 --directory 'my site'");
    expect(p.parse("web", "PORT=4100 MODE=dev node web.js", 3000)).toEqual({ name: "web", command: "MODE=dev node web.js", port: 4100 });
    p.save(ws, p.parse("web", "MODE=dev node web.js", 4100));
    expect(p.configs(ws)[1]).toEqual({ name: "web", command: "MODE=dev node web.js", port: 4100 });
    for (const bad of ["npm run dev && rm -rf x", "A=$(x) npm start", "npm run $(x)"]) expect(() => p.parse("x", bad, 1), bad).toThrow(/plain command/);
    expect(() => p.parse("x", "npm start", config.port)).toThrow(/Locus's own/);
    fs.writeFileSync(path.join(ws.root, ".claude/launch.json"), "{");
    expect(() => p.save(ws, p.parse("x", "npm start", 1))).toThrow(/not valid JSON/);
  });

  it("starts, shows, uses and stops a page, and reports what goes wrong on it", async () => {
    const ws = spaces.open(writeWebProject());
    const port = await freePort();
    launch(ws.root, [web(port)]);
    const r = await p.start(ws, p.pick(ws), "c1");
    expect(r).toEqual({ url: `http://localhost:${port}`, note: "" });
    expect(p.view(ws).server).toMatchObject({ state: "ready", own: true, hot: false });

    const eyes = await p.eyes(ws);
    await eyes.look({});
    let d = await eyes.describe();
    expect(d).toMatchObject({ url: "/", title: "Shop", notes: [] });
    const ref = (what: string) => new RegExp(`${what}[^\\n]*\\[ref=(\\w+)\\]`).exec(d.tree)![1];
    await eyes.act({ kind: "type", ref: ref("textbox"), text: "Ada" });
    await eyes.act({ kind: "click", ref: ref('button "Greet"') });
    d = await eyes.describe();
    expect(d.tree).toContain("Hello Ada");
    expect(d.notes.join("\n")).toContain("console error: clicked badly");
    expect(d.notes.join("\n")).toMatch(/404: GET .*\/missing/);
    expect((await eyes.describe()).notes).toEqual([]);

    await eyes.act({ kind: "click", ref: ref('link "Away"') });
    d = await eyes.describe();
    expect(d.notes.join("\n")).toContain("navigation to https://example.com was blocked");
    expect(d.tree).toContain("Hello Ada");
    await expect(eyes.look({ path: "https://example.com/" })).rejects.toThrow(/only opens pages/);
    await expect(eyes.act({ kind: "click", ref: "css=button" })).rejects.toThrow(/ref/);

    fs.writeFileSync(path.join(ws.root, "public/index.html"), "<title>New</title><h1>Changed</h1>");
    p.touched(ws);
    await eyes.look({ size: "phone" });
    expect((await eyes.describe()).tree).toContain("Changed");
    expect(eyes.page.viewportSize()).toEqual({ width: 390, height: 844 });
    expect(imageType(await eyes.screenshot())).toBe("image/jpeg");

    p.stop(ws);
    expect(p.view(ws).server).toBeNull();
    await expect(p.eyes(ws)).rejects.toThrow(/no server/);
  }, 60_000);

  it("keeps the page away from Locus itself", async () => {
    const hits: string[] = [];
    const locus = http.createServer((q, s) => (hits.push(q.url!), s.end("x")));
    const port = config.port;
    await new Promise<void>((ok) => void freePort().then((n) => locus.listen(n, "127.0.0.1", ok)));
    config.port = (locus.address() as { port: number }).port;
    try {
      const ws = spaces.open(writeWebProject());
      fs.writeFileSync(path.join(ws.root, "public/index.html"), `<title>x</title><img src="http://127.0.0.1:${config.port}/api/a"><script>fetch("http://localhost:${config.port}/api/b", { mode: "no-cors" }).catch(() => {}); setTimeout(() => (location = "http://127.0.0.1:${config.port}/"), 50)</script>`);
      launch(ws.root, [web(await freePort())]);
      await p.start(ws, p.pick(ws), "c1");
      const eyes = await p.eyes(ws);
      await eyes.look({});
      await new Promise((ok) => setTimeout(ok, 400));
      expect(hits).toEqual([]);
      p.stop(ws);
    } finally {
      config.port = port;
      locus.close();
    }
  }, 60_000);

  it("tries an app in the user's frame: storage works, and crashes come back", async () => {
    const key = 'document.onkeydown = () => { document.body.append("k"); };';
    expect(await p.tryApp({ html: "<p>x</p>", js: `localStorage.setItem("a", 1); localStorage.b = "2"; if (localStorage.getItem("a") !== "1" || localStorage.b !== "2" || localStorage.length !== 2 || sessionStorage.getItem("a") !== null) throw new Error("storage is wrong"); ${key}` })).toEqual([]);
    expect(await p.tryApp({ html: "<canvas id=c></canvas>", js: 'document.getElementById("d").getContext("2d");' })).toEqual([expect.stringContaining("null")]);
    expect(await p.tryApp({ html: "<button>Start</button>", js: 'document.querySelector("button").onclick = () => boom();' })).toEqual([expect.stringContaining("boom is not defined")]);
    // A stage that fills the page and holds only floating parts gets the intended height, not 0.
    expect(await p.tryApp({ height: 400, css: "#s{position:relative;height:100%;overflow:hidden}#c{position:absolute;inset:0;width:100%;height:100%}", html: "<div id=s><canvas id=c></canvas></div>", js: 'addEventListener("resize", () => { throw new Error("stage " + document.getElementById("s").offsetHeight); });' })).toEqual([expect.stringMatching(/stage 39\d/)]);
    // Libraries go by name, and a page sized by the window keeps its intended height.
    expect(await p.tryApp({ html: "<b>x</b>", js: 'if (import.meta === 1) 0;' })).toEqual([expect.stringContaining("import.meta")]);
    expect(await p.tryApp({ height: 400, css: "#a{height:50vh}", html: "<div id=a></div>", js: 'if (document.getElementById("a").offsetHeight !== 200) throw new Error("height " + document.getElementById("a").offsetHeight); if (!JSON.parse(document.querySelector("script[type=importmap]").textContent).imports.three) throw new Error("no import map");' })).toEqual([]);
    // Scripts that wait for the page to load still start, and globals are reachable from the markup.
    expect(await p.tryApp({ html: '<button onclick="go()">Go</button>', js: 'function go(){ throw new Error("went" + n) } var n = 0; addEventListener("DOMContentLoaded", () => n++); window.onload = () => n++;' })).toEqual([expect.stringMatching(/went2/)]);
    expect(await p.tryApp({ html: "x", js: 'fetch("http://127.0.0.1:7420/api/status").then(() => { throw new Error("reached Locus"); }, () => {});' })).toEqual([]);
  }, 30_000);

  it("says why a server did not start, and does not take over a port in use", async () => {
    const ws = spaces.open(writeWebProject());
    launch(ws.root, [{ ...web(await freePort()), runtimeArgs: ["-e", "console.error('no config'); process.exit(3)"] }]);
    await expect(p.start(ws, p.pick(ws), "c1")).rejects.toThrow(/exit code 3[\s\S]*no config/);
    expect(p.view(ws).server).toBeNull();
    const other = http.createServer((_q, s) => s.end("other")).listen(await freePort(), "127.0.0.1");
    await new Promise((ok) => other.once("listening", ok));
    launch(ws.root, [web((other.address() as { port: number }).port)]);
    expect((await p.start(ws, p.pick(ws), "c1")).note).toContain("nothing was started");
    expect(p.view(ws).server?.own).toBe(false);
    p.stop(ws);
    expect(other.listening).toBe(true);
    other.close();
  }, 30_000);
});

describe("preview and type errors in a run", () => {
  let mock: MockServer;
  let k: Kernel;
  beforeAll(async () => {
    mock = await startMockServer(0, { delayMs: 0 });
    k = new Kernel(tmp(), new Provider(mock.url, "qwen4-strata"), () => {});
    k.settings.change({ "skills.claude": false });
    await k.provider.probe();
  });
  afterAll(async () => {
    k.stop();
    await mock.close();
  });
  const begin = (text: string, root = writeWebProject(), permission: PermissionMode = "acceptEdits") => {
    const ws = k.code.workspaces.open(root);
    const s = k.startChat({ text, workspaceId: ws.id, permission });
    return { ws, ...s, run: k.runs.get(s.runId)! };
  };
  const settle = async (run: Run, answers: string[] = []) => {
    const asked: Tool[] = [];
    const end = Date.now() + 45_000;
    while (!run.done) {
      if (Date.now() > end) throw new Error(`stuck: ${JSON.stringify(run.draft.parts).slice(-800)}`);
      const w = tools(run).find((t) => t.status === "waiting");
      if (w) {
        asked.push(structuredClone(w));
        run.respond(w.id, answers.shift() ?? "deny");
      }
      await new Promise((r) => setTimeout(r, 10));
    }
    return asked;
  };

  it("tells the model about the errors its edit caused elsewhere, not about old ones", async () => {
    const { run, assistantMessageId } = begin("rename the price field");
    await settle(run);
    const edits = tools(run).filter((t) => t.name === "Edit");
    expect(edits[0].result?.problems).toEqual([expect.stringMatching(/^src\/cart\.ts:3:\d+ .*amount.*\(TS2339\)$/)]);
    expect(edits[1].result?.problems).toBeUndefined();
    const llm = k.conversations.getMessage(assistantMessageId)!.llm;
    expect(llm.some((m) => m.role === "user")).toBe(false);
    expect(JSON.stringify(llm)).not.toContain("cart.ts:2:");
  }, 60_000);

  it("reminds the model once of errors it left behind", async () => {
    const { run, assistantMessageId } = begin("leave it broken");
    await settle(run);
    const said = k.conversations.getMessage(assistantMessageId)!.llm.filter((m) => m.role === "user" && m.content.includes("left these type errors"));
    expect(said).toHaveLength(1);
    expect(run.draft.parts).toContainEqual({ type: "text", text: "It stays for now." });
  }, 60_000);

  it("asks before saving and starting a new server, in every mode", async () => {
    const port = await freePort();
    const no = begin(`show the page on port ${port}`, undefined, "auto");
    const [card] = await settle(no.run, ["deny"]);
    expect(card.ask?.approval).toMatchObject({ command: "node web.js", reason: "it is saved to .claude/launch.json and started" });
    expect(fs.existsSync(path.join(no.ws.root, ".claude/launch.json"))).toBe(false);
    const { ws, run } = begin(`show the page on port ${port}`, undefined, "auto");
    await settle(run, ["allow"]);
    expect(tools(run)[0]).toMatchObject({ status: "done", result: { summary: `web, http://localhost:${port}` } });
    expect(k.code.preview.configs(ws)).toEqual([{ name: "web", command: "node web.js", port }]);
    expect(mock.requests.some((r) => JSON.stringify(r.messages.at(-1)).includes("image_url"))).toBe(true);

    // The panel's routes work on the same server.
    const app = createApp(k);
    const host = { host: "127.0.0.1:7420", "content-type": "application/json" };
    const view = async (method: string) => (await (await app.request(`/api/workspaces/${ws.id}/preview`, { method, headers: host, body: method === "POST" ? "{}" : undefined })).json()) as { server: { url: string } | null };
    expect((await view("GET")).server?.url).toBe(`http://localhost:${port}`);
    expect((await view("DELETE")).server).toBeNull();
    expect((await view("POST")).server?.url).toBe(`http://localhost:${port}`);
    k.code.preview.stop(ws);
  }, 60_000);

  it("has the model look at the page before it finishes a change to it", async () => {
    const root = writeWebProject();
    launch(root, [web(await freePort())]);
    const { ws, run } = begin("restyle the heading", root);
    const asked = await settle(run, ["allow"]);
    expect(asked.map((t) => t.ask?.question)).toEqual(["Start this server for the preview?"]);
    expect(tools(run).map((t) => `${t.name}:${t.status}`)).toEqual(["Edit:done", "Preview:done"]);
    expect(run.draft.parts).toContainEqual({ type: "text", text: "It looks right." });
    k.code.preview.stop(ws);

    // Declining the server is respected: the reminder does not come back.
    const again = writeWebProject();
    launch(again, [web(await freePort())]);
    const b = begin("restyle the heading", again);
    expect(await settle(b.run, ["deny"])).toHaveLength(1);
    expect(b.run.draft.status).toBe("done");
  }, 60_000);
});

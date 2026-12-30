import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { openDb } from "../src/server/db";
import { Conversations } from "../src/server/store/conversations";
import { History, windows } from "../src/server/memory/history";
import { shorten, type Embedder } from "../src/server/memory/embedder";
import { parseSource, safePath, type Get } from "../src/server/skills/github";
import { frontmatter, inspect, Skills } from "../src/server/skills/store";
import { fakeGitHub, tmp } from "./fixture";

const DAY = 86_400_000;

function setup() {
  const db = openDb(tmp());
  const conv = new Conversations(db);
  const h = new History(db);
  const chat = (title: string, workspaceId?: string) => {
    const c = conv.create({ effort: "low", effortMode: "auto", incognito: false, workspaceId });
    conv.update(c.id, { title });
    return c.id;
  };
  return { db, conv, h, chat };
}

describe("past conversations", () => {
  it("cuts text into overlapping windows that lose nothing", () => {
    const text = Array.from({ length: 400 }, (_, i) => `Sentence number ${i} is here.`).join(" ");
    const w = windows(text);
    expect(w.length).toBeGreaterThan(8);
    for (let i = 0; i < 400; i++) expect(w.some((x) => x.includes(`number ${i} is here.`)), String(i)).toBe(true);
    expect(windows("short")).toEqual(["short"]);
    expect(windows("x".repeat(5000)).join("").length).toBeGreaterThan(5000);
  });

  it("finds an exchange by its words, with its own date, and keeps the text as it was said", () => {
    const { h, chat } = setup();
    const now = Date.now();
    h.add({ id: "m1", conversationId: chat("Router"), workspaceId: null, asked: "The router admin port is 8443, remember", answered: "Noted: port 8443 for the router's admin page.", createdAt: now - 40 * DAY });
    h.add({ id: "m2", conversationId: chat("Bread"), workspaceId: null, asked: "How long should sourdough proof?", answered: "Four to six hours at 24 °C.", createdAt: now - 3 * DAY });
    const [hit, ...rest] = h.search("what was the port of my router again");
    expect(hit).toMatchObject({ id: "m1", title: "Router", asked: "The router admin port is 8443, remember", createdAt: now - 40 * DAY });
    expect(rest).toEqual([]);
    expect(h.search("router", { from: now - 10 * DAY })).toEqual([]);
    expect(h.search("router port", { exclude: hit.conversationId })).toEqual([]);
  });

  it("recalls on its own only what is clearly about the message", () => {
    const { h, chat } = setup();
    h.add({ id: "m1", conversationId: chat("Billing"), workspaceId: null, asked: "We decided to use Postgres for the billing database", answered: "Agreed, Postgres 17 for billing.", createdAt: 1 });
    for (let i = 0; i < 20; i++) h.add({ id: `n${i}`, conversationId: chat("Noise"), workspaceId: null, asked: `Question ${i} about the garden and the database of plants`, answered: "Water them.", createdAt: 2 });
    expect(h.recall("which billing database did we decide on, Postgres?", {}).map((e) => e.id)).toEqual(["m1"]);
    for (const m of ["thanks", "go on", "write a poem about the sea", "explain how a database index works internally"]) expect(h.recall(m, {}), m).toEqual([]);
  });

  it("prefers the same project, and forgets a deleted conversation completely", () => {
    const { db, conv, h, chat } = setup();
    const a = chat("Deploy A", "ws_a");
    const b = chat("Deploy B", "ws_b");
    h.add({ id: "a", conversationId: a, workspaceId: "ws_a", asked: "how do we deploy the service", answered: "Run make deploy.", createdAt: 1 });
    h.add({ id: "b", conversationId: b, workspaceId: "ws_b", asked: "how do we deploy the service", answered: "Run make deploy.", createdAt: 1 });
    expect(h.search("deploy service", { workspaceId: "ws_b" })[0].id).toBe("b");
    expect(h.search("deploy service", { workspaceId: "ws_a" })[0].id).toBe("a");
    conv.delete(a);
    expect(h.search("deploy service").map((e) => e.id)).toEqual(["b"]);
    expect(db.prepare("SELECT COUNT(*) n FROM exchange_chunks").get()).toEqual({ n: 1 });
    expect(db.prepare("SELECT COUNT(*) n FROM exchange_fts WHERE exchange_fts MATCH 'deploy'").get()).toEqual({ n: 1 });
  });

  it("adds matches by meaning once an embedder has read the old conversations", async () => {
    const { h, chat } = setup();
    h.add({ id: "car", conversationId: chat("Car"), workspaceId: null, asked: "My automobile needs new tyres", answered: "All-season ones fit.", createdAt: 1 });
    h.add({ id: "cake", conversationId: chat("Cake"), workspaceId: null, asked: "Birthday cake ideas", answered: "Lemon.", createdAt: 1 });
    expect(h.search("vehicle wheels")).toEqual([]);
    // Stands in for the real model: one direction for vehicles, one for baking.
    const fake: Embedder = { id: "fake", embed: async (texts) => texts.map((t) => shorten(/automobile|vehicle|tyres/.test(t) ? [1, 0.1, 0] : [0, 0.1, 1])) };
    h.use(fake);
    for (let i = 0; i < 100 && h.status().semantic !== "ready"; i++) await new Promise((r) => setTimeout(r, 10));
    expect(h.status()).toMatchObject({ semantic: "ready", done: 2, total: 2 });
    const hits = h.search("vehicle wheels", { vector: await h.queryVector("vehicle wheels") });
    expect(hits.map((e) => e.id)).toEqual(["car"]);
    expect(hits[0].similarity).toBeGreaterThan(0.9);
    h.use(null);
    expect(h.status().semantic).toBe("off");
  });
});

describe("skill links", () => {
  it("understands what people paste", () => {
    const gh = (o: object) => ({ kind: "github", path: "", ...o });
    expect(parseSource("https://github.com/anthropics/skills")).toMatchObject(gh({ owner: "anthropics", repo: "skills", ref: undefined }));
    expect(parseSource("https://github.com/anthropics/skills/tree/main/skills/pdf")).toMatchObject(gh({ ref: "main", path: "skills/pdf" }));
    expect(parseSource("https://github.com/a/b/blob/main/SKILL.md")).toMatchObject(gh({ ref: "main", path: "SKILL.md" }));
    expect(parseSource("obra/superpowers")).toMatchObject(gh({ owner: "obra", repo: "superpowers" }));
    expect(parseSource("npx skills add vercel-labs/agent-skills --skill web-design")).toMatchObject(gh({ owner: "vercel-labs", repo: "agent-skills", skill: "web-design" }));
    expect(parseSource("/plugin marketplace add obra/superpowers-marketplace")).toMatchObject(gh({ repo: "superpowers-marketplace" }));
    expect(parseSource("git@github.com:a/b.git")).toMatchObject(gh({ owner: "a", repo: "b" }));
    expect(parseSource("https://raw.githubusercontent.com/a/b/main/x/SKILL.md")).toMatchObject(gh({ ref: "main", path: "x/SKILL.md" }));
    expect(parseSource("https://skills.sh/a/b/c")).toMatchObject(gh({ owner: "a", repo: "b", skill: "c" }));
    expect(parseSource("https://example.com/x/SKILL.md")).toEqual({ kind: "file", url: "https://example.com/x/SKILL.md" });
    for (const bad of ["https://example.com/page", "hello there"]) expect(() => parseSource(bad), bad).toThrow();
  });
  it("refuses paths that could leave the skill's folder", () => {
    for (const p of ["../x", "a/../../x", "/etc/x", "a\\b", "C:/x", "a//b", "con", "a/nul.txt", "x."]) expect(safePath(p), p).toBe(false);
    for (const p of ["SKILL.md", "references/a b.md", ".hidden/x"]) expect(safePath(p), p).toBe(true);
  });
  it("reads plain, quoted and folded headers", () => {
    expect(frontmatter("---\nname: a\ndescription: >\n  Two\n  lines\nx: 1\n---\nBody").fields).toEqual({ name: "a", description: "Two lines", x: "1" });
    expect(frontmatter('---\r\nname: "b"\r\n---\r\nBody')).toEqual({ fields: { name: "b" }, body: "Body" });
  });
});

describe("installing skills", () => {
  const store = (get: Get = fakeGitHub(), home = tmp()) => new Skills(tmp(), () => true, () => undefined, get, home);

  it("lists what a repository holds, installs the chosen one with its files, pinned to a commit", async () => {
    const s = store();
    const all = await s.preview("https://github.com/acme/skills");
    expect(all.skills).toEqual([]);
    expect(all.others.sort()).toEqual(["changelog", "report", "shady"]);
    const p = await s.preview("https://github.com/acme/skills", ["report"]);
    expect(p.commit).toBe("c0ffee");
    expect(p.skills[0]).toMatchObject({ name: "report", state: "new", files: 3, scripts: ["scripts/make.py"], warnings: [] });
    expect(s.list()).toEqual([]);
    expect(s.install(p.id)).toEqual(["report"]);
    const skill = s.find("report")!;
    expect(skill).toMatchObject({ origin: "installed", description: "Writes the weekly report. Use for status reports." });
    expect(s.files(skill).sort()).toEqual(["references/tone.md", "scripts/make.py"]);
    expect(s.read(skill, "references/tone.md")).toBe("Be brief.\n");
    expect(() => s.read(skill, "../../locus.db")).toThrow();
    expect((await s.preview("https://github.com/acme/skills/tree/main/skills/report")).skills[0].state).toBe("installed");
    s.remove("report");
    expect(s.list()).toEqual([]);
  });

  it("turns a slash command into a skill, and does not overwrite another skill of the same name", async () => {
    const s = store();
    s.create("changelog", "My own changelog skill", "Write it the way I like it.");
    const p = await s.preview("acme/skills", ["changelog"]);
    expect(p.skills[0].state).toBe("other");
    expect(() => s.install(p.id)).toThrow(/already installed/);
    s.install(p.id, undefined, true);
    expect(s.read(s.find("changelog")!)).toContain("Collect the commits");
  });

  it("points out hidden text and risky requests", async () => {
    const p = await store().preview("acme/skills", ["shady"]);
    const w = p.skills[0].warnings.join("\n");
    expect(w).toContain("invisible");
    expect(w).toContain("hidden comment");
    expect(w).toContain("keep something from you");
    expect(w).toContain("downloads a program and runs it");
    expect(inspect(new Map([["SKILL.md", Buffer.from("---\nname: x\n---\nPlain steps.")]]))).toEqual([]);
  });

  it("uses a saved token only after GitHub refuses, and only the token's holder sees it", async () => {
    const seen: (string | undefined)[] = [];
    const get: Get = async (url, headers, max) => {
      seen.push(headers.authorization);
      return headers.authorization ? fakeGitHub()(url, headers, max) : { status: 404, body: Buffer.from("{}"), truncated: false };
    };
    const s = new Skills(tmp(), () => true, () => "tok", get, tmp());
    await s.preview("acme/skills", ["report"]);
    expect(seen.slice(0, 2)).toEqual([undefined, "Bearer tok"]);
    await expect(store(async () => ({ status: 404, body: Buffer.from(""), truncated: false })).preview("acme/none")).rejects.toThrow(/private/);
  });

  it("finds Claude's skills and plugins, and names the ones that fit a message", () => {
    const home = tmp();
    const put = (dir: string, name: string, description: string) => {
      fs.mkdirSync(path.join(dir, name), { recursive: true });
      fs.writeFileSync(path.join(dir, name, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\nDo it.`);
    };
    put(path.join(home, ".claude/skills"), "color-system", "Build a product colour palette with contrast checks");
    put(path.join(home, ".claude/skills"), "survey-design", "Design unbiased survey questions");
    put(path.join(home, "plug/skills"), "invoice-maker", "Create invoice documents from hours worked for clients");
    fs.mkdirSync(path.join(home, ".claude/plugins"), { recursive: true });
    fs.writeFileSync(path.join(home, ".claude/plugins/installed_plugins.json"), JSON.stringify({ plugins: { "office@market": [{ installPath: path.join(home, "plug") }] } }));
    let on = true;
    const s = new Skills(tmp(), () => on, () => undefined, fakeGitHub(), home);
    expect(s.list().map((x) => [x.name, x.origin, x.from])).toEqual([
      ["color-system", "claude", undefined],
      ["survey-design", "claude", undefined],
      ["invoice-maker", "plugin", "office"],
    ]);
    expect(s.suggest("please create an invoice for the hours I worked for two clients").map((x) => x.name)).toEqual(["invoice-maker"]);
    expect(s.suggest("use color system on this page").map((x) => x.name)).toEqual(["color-system"]);
    for (const m of ["hi", "what is the capital of France", "design a database schema"]) expect(s.suggest(m), m).toEqual([]);
    on = false;
    s.changed();
    expect(s.list()).toEqual([]);
  });
});

describe("skills that come with Locus", () => {
  const dir = path.join(import.meta.dirname, "..", "skills");
  const s = new Skills(tmp(), () => true, () => undefined, fakeGitHub(), tmp(), dir);
  const names = (text: string, code = false) => s.suggest(text, [], code).map((x) => x.name);

  it("are all listed, with a licence and nothing suspicious", () => {
    const index = JSON.parse(fs.readFileSync(path.join(dir, "index.json"), "utf8")) as Record<string, { from: string }>;
    const list = s.list().filter((x) => x.origin === "bundled");
    expect(list.map((x) => x.name).sort()).toEqual(Object.keys(index).sort());
    expect(fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort()).toEqual(Object.keys(index).sort());
    for (const x of list) {
      expect(x.description.length, x.name).toBeGreaterThan(40);
      if (x.from === "Locus") continue;
      expect(x.from).toMatch(/\/tree\/[0-9a-f]{40}\//);
      expect(fs.readFileSync(path.join(x.dir, "LICENSE.txt"), "utf8"), x.name).toMatch(/Apache License|MIT License/);
      expect(inspect(new Map([["SKILL.md", fs.readFileSync(x.file)]])), x.name).toEqual([]);
    }
  });

  it("leave the first place to a skill of the user's own", async () => {
    const own = new Skills(tmp(), () => false, () => undefined, fakeGitHub(), tmp(), dir);
    await own.create("meeting-minutes", "Writes meeting minutes in the house format. Use for minutes or notes of a meeting.", "Write the minutes in our house format, with a list of decisions.");
    const found = own.suggest("Write the meeting minutes: we met about the website launch. Ben writes the release notes.", [], false).map((x) => x.name);
    expect(found[0]).toBe("meeting-minutes");
    expect(found.length).toBeLessThanOrEqual(3);
  });

  it("are named when a message calls for them, scripts only where they can run", () => {
    expect(names("make me a cover letter for this job")).toEqual(["office-documents"]);
    expect(names("turn this into a Word document")).toEqual(["office-documents"]);
    expect(names("turn this into a Word document", true)).toEqual(["docx"]);
    expect(names("design a landing page for my bakery").sort()).toEqual(["frontend-design", "web-pages-and-svg"]);
    expect(names("make this sound less AI")).toEqual(["humanizer"]);
    for (const t of ["hello", "what is the capital of France?", "why is the sky blue?", "fix this function"]) expect(names(t), t).toEqual([]);
  });

  it("can be replaced by the user's own of the same name", () => {
    s.create("humanizer", "My own way of rewriting text for people", "Write like me.");
    expect(s.find("humanizer")!.origin).toBe("installed");
    s.remove("humanizer");
    expect(s.find("humanizer")!.origin).toBe("bundled");
    expect(() => s.remove("humanizer")).toThrow(/not installed/);
  });
});

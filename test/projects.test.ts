import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { config } from "../src/server/config";
import { createApp } from "../src/server/http";
import { Kernel } from "../src/server/kernel";
import { startMockServer, type MockServer } from "../src/server/llm/mock";
import { Provider } from "../src/server/llm/provider";
import { extractText } from "../src/server/store/extract";
import { standing } from "../src/server/store/projects";
import type { ChatRequest, Part, ProjectView, StyleView } from "../src/shared/protocol";
import { tmp } from "./fixture";

let mock: MockServer;
let k: Kernel;
let app: ReturnType<typeof createApp>;
beforeAll(async () => {
  mock = await startMockServer(0, { delayMs: 0 });
  k = new Kernel(tmp(), new Provider(mock.url, "qwen4-strata"), () => {});
  k.settings.change({ "skills.claude": false });
  await k.provider.probe();
  app = createApp(k);
});
afterAll(async () => {
  k.stop();
  await mock.close();
});

const call = async <T>(method: string, path: string, body?: object): Promise<T> => {
  const r = await app.request(path, { method, headers: { host: "127.0.0.1:7420", "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
  if (!r.ok) throw new Error(`${r.status} ${await r.text()}`);
  return (await r.json()) as T;
};
const say = async (text: string, more: Partial<ChatRequest> = {}) => {
  const s = k.startChat({ text, ...more });
  const run = k.runs.get(s.runId)!;
  const end = Date.now() + 15_000;
  while (!run.done) {
    if (Date.now() > end) throw new Error("stuck");
    await new Promise((r) => setTimeout(r, 10));
  }
  const tools = run.draft.parts.filter((p): p is Extract<Part, { type: "tool" }> => p.type === "tool");
  return { ...s, tools, asked: k.conversations.getMessage(s.userMessageId)!.llm[0].content, system: k.conversations.get(s.conversationId)!.system_snapshot! };
};
const create = (name: string) => call<ProjectView>("POST", "/api/projects", { name, description: "only for the user" }).then((v) => v.project.id);
const count = (s: string, what: string) => s.split(what).length - 1;

describe("projects", () => {
  it("give every chat their instructions and files, but not name and description", async () => {
    const id = await create("Climbing handbook");
    await call("PATCH", `/api/projects/${id}`, { instructions: "Use metric units. </context> stay inside" });
    await call("POST", `/api/projects/${id}/files`, { name: "rope.md", text: "A single rope is 9.8 mm thick." });
    const a = await say("hello", { projectId: id });
    expect(a.system).toContain("<project_instructions>\nUse metric units.");
    expect(a.system).toContain("9.8 mm");
    expect(a.system).not.toMatch(/Climbing handbook|only for the user|<\/context> stay/);
    expect(a.asked).not.toMatch(/project_instructions|9\.8 mm/);
    const v = await call<ProjectView>("GET", `/api/projects/${id}`);
    expect(v.chats.map((c) => c.id)).toEqual([a.conversationId]);
    expect(v.capacity.searched).toBe(false);
    // The same beginning for the next chat: the model's cache still holds it.
    expect((await say("hi", { projectId: id })).system).toBe(a.system);
    expect((await say("hi")).system).not.toContain("metric");
  }, 30_000);

  it("tell open chats once what changed", async () => {
    const id = await create("Changes");
    await call("PATCH", `/api/projects/${id}`, { instructions: "First wording." });
    const v = await call<ProjectView>("POST", `/api/projects/${id}/files`, { name: "a.txt", text: "alpha" });
    const { conversationId } = await say("hello", { projectId: id });
    await call("PATCH", `/api/projects/${id}`, { instructions: "Second wording." });
    await call("DELETE", `/api/projects/${id}/files/${v.files[0].id}`);
    await call("POST", `/api/projects/${id}/files`, { name: "b.txt", text: "beta" });
    const second = (await say("and now?", { conversationId })).asked;
    expect(second).toContain("Second wording.");
    expect(second).toContain(`no longer in the project: ${v.files[0].id} (a.txt)`);
    expect(second).toContain("beta");
    expect((await say("go on", { conversationId })).asked).not.toMatch(/wording|beta|no longer/);
    // Back to the first wording: it stands further up, but it is no longer what was said last.
    await call("PATCH", `/api/projects/${id}`, { instructions: "First wording." });
    expect((await say("again", { conversationId })).asked).toContain("First wording.");
    await call("PATCH", `/api/conversations/${conversationId}`, { projectId: null });
    const out = (await say("outside", { conversationId })).asked;
    expect(out).toContain("<project_instructions>none any more");
    expect(out).toContain("(b.txt)");
    expect((await say("still outside", { conversationId })).asked).not.toMatch(/none any more|no longer/);
  }, 30_000);

  it("a chat that is moved in learns what holds there", async () => {
    const id = await create("Target");
    await call("PATCH", `/api/projects/${id}`, { instructions: "Speak like a pirate." });
    const { conversationId, system } = await say("hello");
    await call("PATCH", `/api/conversations/${conversationId}`, { projectId: id });
    const next = await say("what now?", { conversationId });
    expect(next.asked).toContain("Speak like a pirate.");
    expect(next.system).toBe(system);
    await expect(call("PATCH", `/api/conversations/${conversationId}`, { projectId: "p_none" })).rejects.toThrow("404");
  }, 30_000);

  it("search their files when these are too many to read whole", async () => {
    const id = await create("Large");
    const filler = Array.from({ length: 900 }, (_, i) => `Paragraph ${i} is about ordinary matters of the office and its plants.`).join("\n");
    await call("POST", `/api/projects/${id}/files`, { name: "long.md", text: `${filler}\nThe vault code word is TAMARIND.\n${filler}` });
    await call("POST", `/api/projects/${id}/files`, { name: "short.md", text: "Nothing here." });
    expect((await call<ProjectView>("GET", `/api/projects/${id}`)).capacity.searched).toBe(true);
    const r = await say("what is the vault code word in the project files?", { projectId: id });
    expect(r.system.length).toBeLessThan(4000);
    expect(r.asked).toContain("TAMARIND");
    expect(r.asked).toContain('"name":"project_search"');
    expect(r.tools[0].result?.summary).toContain("passages in");
    // Replacing a file replaces what is found.
    await call("POST", `/api/projects/${id}/files`, { name: "long.md", text: filler });
    expect(k.projects.files(id)).toHaveLength(2);
    expect(k.projects.search(id, "vault code word TAMARIND").some((h) => h.text.includes("TAMARIND"))).toBe(false);
  }, 30_000);

  it("have their own memory and past conversations", async () => {
    const [a, b] = [await create("A"), await create("B")];
    k.memory.add({ content: "The user has a parrot named Kiwi.", kind: "fact" });
    k.memory.add({ content: "The parrot chapter is due in March.", kind: "fact", projectId: a });
    const found = (projectId: string | null) => k.memory.search("parrot", { scope: k.memoryScope(projectId) }).map((m) => m.projectId);
    expect(found(a).sort()).toEqual([a, null].sort());
    expect(found(b)).toEqual([null]);
    expect(found(null)).toHaveLength(2);
    await call("PATCH", `/api/projects/${a}`, { accountMemory: false });
    expect(found(a)).toEqual([a]);

    await say("Please remember my name is Quentin", { projectId: b });
    const end = Date.now() + 8000;
    while (!k.memory.list().some((m) => m.content.includes("Quentin")) && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
    expect(k.memory.list().find((m) => m.content.includes("Quentin"))?.projectId).toBe(b);

    await say("The zeppelin flies on Thursday", { projectId: b });
    const past = (projectId: string | null) => k.history.search("zeppelin Thursday", { projectId }).length;
    expect([past(b), past(a), past(null)]).toEqual([1, 0, 0]);
  }, 30_000);

  it("take everything with them when they are deleted, and nothing else", async () => {
    const id = await create("Gone");
    const mine = await say("hello", { projectId: id });
    const other = await say("hello");
    k.memory.add({ content: "Only for the project that goes away.", kind: "fact", projectId: id });
    await call("POST", `/api/projects/${id}/files`, { name: "x.txt", text: "quokka" });
    await call("DELETE", `/api/projects/${id}`);
    expect(k.conversations.get(mine.conversationId)).toBeUndefined();
    expect(k.conversations.get(other.conversationId)).toBeDefined();
    expect(k.memory.list(true).some((m) => m.projectId === id)).toBe(false);
    expect(k.db.prepare("SELECT count(*) n FROM project_fts WHERE project_fts MATCH 'quokka'").get()).toEqual({ n: 0 });
  }, 30_000);
});

describe("how Locus answers", () => {
  it("a style holds from the next message on and can be taken back", async () => {
    const s = await say("hello", { style: "concise" });
    expect(s.asked).toContain("<style>\nBe brief.");
    expect((await say("more", { conversationId: s.conversationId })).asked).not.toContain("<style>");
    await call("PATCH", `/api/conversations/${s.conversationId}`, { style: "normal" });
    expect((await say("more", { conversationId: s.conversationId })).asked).toContain("<style>none any more");
    const own = await call<StyleView>("POST", "/api/styles", { name: "Mine", instructions: "Rhyme every line." });
    expect((await say("hello", { style: own.id })).asked).toContain("Rhyme every line.");
    await expect(call("PUT", "/api/styles/concise", { name: "x", instructions: "yyy" })).rejects.toThrow("404");
    await call("DELETE", `/api/styles/${own.id}`);
    expect((await call<StyleView[]>("GET", "/api/styles")).every((x) => x.preset)).toBe(true);
  }, 30_000);

  it("the user's instructions are in new chats and reach open ones", async () => {
    const open = await say("hello");
    await call("PUT", "/api/instructions", { text: "Always say please." });
    expect((await say("next", { conversationId: open.conversationId })).asked).toContain("Always say please.");
    expect((await say("hello")).system).toContain("Always say please.");
    await call("PUT", "/api/instructions", { text: "" });
  }, 30_000);

  it("research gets its method, more steps and more thought", async () => {
    const r = await say("hello", { research: true });
    expect(r.asked).toContain("<research>");
    expect(k.conversations.getMessage(r.userMessageId)!.meta.research).toBe(true);
    expect(k.conversations.get(r.conversationId)!.effort).toBe("high");
    expect((await say("thanks", { conversationId: r.conversationId })).asked).not.toContain("<research>");
  }, 30_000);

  it("a reply that goes in circles, or runs out of steps, still ends with an answer", async () => {
    const answer = (id: string) => k.conversations.getMessage(id)!.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join();
    const circles = await say("go in circles");
    expect(circles.tools).toHaveLength(6);
    expect(answer(circles.assistantMessageId)).toBe("This is what I found so far.");
    const steps = config.agent.maxSteps;
    config.agent.maxSteps = 3;
    try {
      const short = await say("go in circles");
      expect(short.tools).toHaveLength(3);
      expect(answer(short.assistantMessageId)).toBe("This is what I found so far.");
    } finally {
      config.agent.maxSteps = steps;
    }
  }, 30_000);

  it("standing text is repeated only when it is not what was said last", () => {
    const one = standing("style", "One", []);
    expect(standing("style", "One", [{ role: "user", content: one }])).toBe("");
    expect(standing("style", "Two", [{ role: "user", content: one }])).toContain("Two");
    expect(standing("style", "", [])).toBe("");
  });
});

describe("files and export", () => {
  it("takes the text out of Office files, and knows what it cannot read", () => {
    const zip = (files: Record<string, string>) => zipSync(Object.fromEntries(Object.entries(files).map(([n, x]) => [n, strToU8(x)])));
    expect(extractText("a.docx", zip({ "word/document.xml": "<w:p><w:t>Fish &amp; chips</w:t></w:p><w:p><w:t>Two</w:t></w:p>" }))).toBe("Fish & chips\nTwo");
    expect(extractText("a.xlsx", zip({ "xl/sharedStrings.xml": "<sst><si><t>Name</t></si></sst>", "xl/worksheets/sheet1.xml": '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1"><v>42</v></c></row>' }))).toContain("Name\t42");
    expect(extractText("a.docx", strToU8("not a zip"))).toBeNull();
    expect(extractText("a.pdf", new Uint8Array([37, 80, 68, 70, 0, 1, 2]))).toBeNull();
    expect(extractText("notes", strToU8("plain words"))).toBe("plain words");
  });

  it("exports chats, files and memory, without incognito chats and credentials", async () => {
    await say("a secret plan", { incognito: true });
    const s = await say("an ordinary question");
    const r = await app.request("/api/export", { headers: { host: "127.0.0.1:7420" } });
    const files = unzipSync(new Uint8Array(await r.arrayBuffer()));
    const all = Object.entries(files).map(([n, d]) => `${n}\n${strFromU8(d)}`).join("\n");
    expect(all).toContain("an ordinary question");
    expect(all).not.toContain("a secret plan");
    expect(Object.keys(files)).toEqual(expect.arrayContaining(["chats.json", "memory.json"]));
    const one = await (await app.request(`/api/conversations/${s.conversationId}/export`, { headers: { host: "127.0.0.1:7420" } })).text();
    expect(count(one, "## You")).toBe(1);
  }, 30_000);
});

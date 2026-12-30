import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { askOptions, SKIPPED } from "../src/shared/ask";
import { Kernel } from "../src/server/kernel";
import { Provider } from "../src/server/llm/provider";
import { Scheduler, PreemptedError } from "../src/server/llm/scheduler";
import { startMockServer, type MockServer } from "../src/server/llm/mock";
import { createApp } from "../src/server/http";
import { isPrivateAddress, assertPublicUrl, extractUrls } from "../src/server/tools/net";
import { runSandboxedJs } from "../src/server/tools/js";
import { MemoryStore } from "../src/server/memory/store";
import { openDb } from "../src/server/db";
import type { Run } from "../src/server/agent/runs";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "locus-test-"));

function finished(run: Run): Promise<void> {
  return new Promise((resolve) => {
    const off = run.subscribe(0, (e) => {
      if (e.type === "RUN_FINISHED" || e.type === "RUN_ERROR") {
        queueMicrotask(() => off());
        resolve();
      }
    });
  });
}

async function until(pred: () => boolean, ms = 4000) {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe("scheduler", () => {
  it("runs interactive work first and preempts background work", async () => {
    const s = new Scheduler();
    const bg = await s.acquire("background", "bg");
    const fg = s.acquire("interactive", "fg");
    expect(bg.signal.aborted).toBe(true);
    expect(bg.signal.reason).toBeInstanceOf(PreemptedError);
    bg.release();
    const lease = await fg;
    expect(lease.label).toBe("fg");
    lease.release();
  });
  it("holds background work while a run is active or the user types", async () => {
    const s = new Scheduler();
    s.beginRun();
    let started = false;
    const p = s.acquire("background", "bg").then((l) => {
      started = true;
      return l;
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(started).toBe(false);
    s.endRun();
    (await p).release();
    expect(started).toBe(true);
    s.noteTyping();
    expect(s.status().typingHold).toBe(true);
  });
});

describe("kernel against the mock model", () => {
  let mock: MockServer;
  let k: Kernel;
  beforeAll(async () => {
    mock = await startMockServer(0, { delayMs: 0 });
    k = new Kernel(tmp(), new Provider(mock.url, "qwen4-strata"), () => {});
    await k.provider.probe();
  });
  afterAll(async () => {
    k.stop();
    await mock.close();
  });

  it("answers, persists the parts, names the chat, and reuses the cached prefix", async () => {
    const started = k.startChat({ text: "Tell me about prefix caching, my name is Ada" });
    await finished(k.runs.get(started.runId)!);
    const view = k.conversations.view(started.conversationId, null)!;
    const answer = view.messages[1];
    expect(answer.role).toBe("assistant");
    expect(answer.parts.some((p) => p.type === "text" && p.text.includes("quick answer"))).toBe(true);
    expect(answer.meta.usage?.completionTokens).toBeGreaterThan(0);

    // Reflection runs as a fork of the conversation: it must find the whole first prompt cached.
    await until(() => k.conversations.get(started.conversationId)!.title_source === "model");
    expect(mock.usage.length).toBe(2);
    expect(mock.usage[1].cached).toBeGreaterThanOrEqual(mock.usage[0].prompt - 1);
    expect(k.memory.list().map((m) => m.content)).toContain("The user's name is Ada.");

    // The next turn still finds turn one (prompt + answer) in the slot, despite the reflection in between.
    const second = k.startChat({ conversationId: started.conversationId, text: "And what about the KV cache?" });
    await finished(k.runs.get(second.runId)!);
    expect(mock.usage[2].cached).toBeGreaterThan(mock.usage[0].prompt);
    expect(mock.usage[2].cached / mock.usage[2].prompt).toBeGreaterThan(0.9);
    // The system prompt is byte-identical across turns.
    expect(mock.requests[2].messages[0]).toEqual(mock.requests[0].messages[0]);
  });

  it("runs a tool turn: render_ui is validated and its args persisted", async () => {
    const started = k.startChat({ text: "build me a loan calculator" });
    await finished(k.runs.get(started.runId)!);
    const parts = k.conversations.view(started.conversationId, null)!.messages[1].parts;
    const tool = parts.find((p) => p.type === "tool");
    expect(tool).toMatchObject({ name: "render_ui", status: "done" });
    const llm = k.conversations.getMessage(started.assistantMessageId)!.llm;
    expect(llm.map((m) => m.role)).toEqual(["assistant", "tool", "assistant"]);
  });

  it("pauses on ask_user and resumes with the answer", async () => {
    const started = k.startChat({ text: "ask me which one to choose" });
    const run = k.runs.get(started.runId)!;
    await until(() => run.draft.interrupt !== null);
    expect(run.respond(run.draft.interrupt!.toolCallId, "Thorough")).toBe(true);
    await finished(run);
    const text = run.draft.parts.filter((p) => p.type === "text").map((p) => (p as { text: string }).text).join("");
    expect(text).toContain("Thorough");
  });

  it("lists the artifacts of all chats, the last changed first", async () => {
    const started = k.startChat({ text: "draft a document about bees" });
    await finished(k.runs.get(started.runId)!);
    const own = k.artifacts.list(started.conversationId)[0];
    const other = k.conversations.create({ effort: "low", effortMode: "auto", incognito: false });
    k.artifacts.create({ conversationId: other.id, title: "Late", kind: "csv", content: "a,b\n" + "1,2\n".repeat(2000) });
    k.artifacts.edit(own.id, [{ old: "## Goal", new: "## Aim" }], null);
    const res = await createApp(k).request("/api/artifacts", { headers: { host: "127.0.0.1:7420" } });
    const all = (await res.json()) as { id: string; title: string; preview: string; conversationId: string; version: number }[];
    expect(all.length).toBeGreaterThanOrEqual(2);
    expect(all.find((a) => a.id === own.id)).toMatchObject({ version: 2, conversationId: started.conversationId, preview: expect.stringContaining("## Aim") });
    expect(all.find((a) => a.title === "Late")!.preview).toHaveLength(1500);
  });

  it("ask_user: options with descriptions, and a skipped question", async () => {
    const started = k.startChat({ text: "ask me which one to choose" });
    const run = k.runs.get(started.runId)!;
    await until(() => run.draft.interrupt !== null);
    expect(run.draft.interrupt!.options).toEqual(["Fast", "Thorough", "Balanced"]);
    const part = run.draft.parts.find((p) => p.type === "tool")!;
    expect(askOptions((part as { args: { options: unknown } }).args.options)[0]).toEqual({ label: "Fast", description: "A short answer right away" });
    run.respond(run.draft.interrupt!.toolCallId, SKIPPED);
    await finished(run);
    expect(part).toMatchObject({ status: "done", result: { answer: "Skipped" } });
    const told = k.conversations.getMessage(started.assistantMessageId)!.llm.find((m) => m.role === "tool")!;
    expect(told.content).toContain("best assumption");
    expect(told.content).not.toContain("\u0000");
  });

  it("stops cleanly and keeps a valid history", async () => {
    const slow = await startMockServer(0, { delayMs: 30 });
    const k2 = new Kernel(tmp(), new Provider(slow.url, "qwen4-strata"), () => {});
    try {
      const started = k2.startChat({ text: "explain something long" });
      const run = k2.runs.get(started.runId)!;
      await until(() => run.draft.parts.some((p) => p.type === "text" && p.text.length > 10));
      run.cancel();
      await finished(run);
      expect(run.draft.status).toBe("cancelled");
      const llm = k2.conversations.getMessage(started.assistantMessageId)!.llm;
      expect(llm.length).toBe(1);
      expect(llm[0]).toMatchObject({ role: "assistant" });
    } finally {
      k2.stop();
      await slow.close();
    }
  });

  it("creates and patches an artifact", async () => {
    const started = k.startChat({ text: "draft a document for my garden project" });
    await finished(k.runs.get(started.runId)!);
    const [art] = k.artifacts.list(started.conversationId);
    expect(art.kind).toBe("markdown");
    const next = k.artifacts.edit(art.id, [{ old: "1. Research", new: "1. Research soil" }], "soil");
    expect(next.version).toBe(2);
    expect(k.artifacts.content(art.id)!.content).toContain("Research soil");
    expect(() => k.artifacts.edit(art.id, [{ old: "- ", new: "* " }], null)).toThrow(/more than once/);
  });

  it("finds the document that is meant without its id", async () => {
    const started = k.startChat({ text: "draft a document for my boat" });
    await finished(k.runs.get(started.runId)!);
    const [art] = k.artifacts.list(started.conversationId);
    const { artifactEdit } = await import("../src/server/tools/artifacts");
    const ctx = { services: k.services, conversationId: started.conversationId, messageId: "m", emit: () => {} } as never;
    for (const id of [undefined, art.id, art.title, art.title.toLowerCase().replace(/ /g, "-"), "a guess"]) expect((await artifactEdit.run({ id, edits: [{ old: "## Goal", new: "## Goal" }] }, ctx)).content).toContain(art.id);
    k.artifacts.create({ conversationId: started.conversationId, title: "Second", kind: "markdown", language: null, content: "x", messageId: "m" });
    await expect(artifactEdit.run({ id: "a guess", edits: [{ old: "x", new: "y" }] }, ctx)).rejects.toThrow(new RegExp(`${art.id} ".*Second`.replace(".*Second", "")));
  });

  it("compacts a long conversation at a checkpoint", async () => {
    const small = await startMockServer(0, { delayMs: 0, contextLength: 1200 });
    const k3 = new Kernel(tmp(), new Provider(small.url, "qwen4-strata"), () => {});
    await k3.provider.probe();
    try {
      const first = k3.startChat({ text: "Explain prefix caching in detail please" });
      await finished(k3.runs.get(first.runId)!);
      await until(() => !!k3.conversations.getMessage(first.assistantMessageId)!.summary);
      const second = k3.startChat({ conversationId: first.conversationId, text: "go on" });
      await finished(k3.runs.get(second.runId)!);
      const last = small.requests[small.requests.length - 1].messages;
      expect(last[1]).toMatchObject({ role: "system" });
      expect(String(last[1].content)).toContain("<earlier_conversation_summary>");
    } finally {
      k3.stop();
      await small.close();
    }
  });
});

describe("http guard", () => {
  it("refuses foreign hosts and origins, serves loopback", async () => {
    const mock = await startMockServer(0, { delayMs: 0 });
    const k = new Kernel(tmp(), new Provider(mock.url, "qwen4-strata"), () => {});
    const app = createApp(k);
    try {
      expect((await app.request("/api/status", { headers: { host: "evil.example:7420" } })).status).toBe(403);
      expect((await app.request("/api/status", { headers: { host: "127.0.0.1:7420", origin: "https://evil.example" } })).status).toBe(403);
      expect((await app.request("/api/status", { headers: { host: "localhost:5173", origin: "http://localhost:5173" } })).status).toBe(200);
      // Another local page, such as a dev server the agent started, must not be able to drive an API that runs commands.
      expect((await app.request("/api/chat", { method: "POST", headers: { host: "127.0.0.1:7420", origin: "http://127.0.0.1:3000" }, body: "{}" })).status).toBe(403);
      expect((await app.request("/api/status", { headers: { host: "127.0.0.1:7420", "sec-fetch-site": "same-site" } })).status).toBe(403);
      const res = await app.request("/api/chat", { method: "POST", headers: { host: "127.0.0.1:7420", "content-type": "application/json" }, body: JSON.stringify({ text: "hello" }) });
      const started = (await res.json()) as { runId: string };
      const sse = await app.request(`/api/runs/${started.runId}/events`, { headers: { host: "127.0.0.1:7420" } });
      const text = await sse.text();
      expect(text).toContain('"type":"RUN_STARTED"');
      expect(text).toContain('"type":"RUN_FINISHED"');
      // Resuming after the last event returns nothing new and closes.
      const lastSeq = Math.max(...[...text.matchAll(/^id: (\d+)$/gm)].map((m) => Number(m[1])));
      const resumed = await app.request(`/api/runs/${started.runId}/events`, { headers: { host: "127.0.0.1:7420", "last-event-id": String(lastSeq) } });
      expect(await resumed.text()).not.toContain("RUN_STARTED");
    } finally {
      k.stop();
      await mock.close();
    }
  });
});

describe("network guard", () => {
  it("classifies private addresses", () => {
    for (const ip of ["127.0.0.1", "10.1.2.3", "172.20.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "::1", "fd00::1", "fe80::1", "::ffff:127.0.0.1", "0.0.0.0"]) expect(isPrivateAddress(ip), ip).toBe(true);
    for (const ip of ["1.1.1.1", "93.184.216.34", "2606:4700::1111"]) expect(isPrivateAddress(ip), ip).toBe(false);
  });
  it("blocks local targets before any request is made", async () => {
    await expect(assertPublicUrl(new URL("http://127.0.0.1:8080/v1/models"))).rejects.toThrow(/private/);
    await expect(assertPublicUrl(new URL("http://localhost:7420/api/status"))).rejects.toThrow(/local/);
    await expect(assertPublicUrl(new URL("file:///C:/Windows/win.ini"))).rejects.toThrow(/http/);
  });
  it("extracts and normalizes URLs from text", () => {
    expect(extractUrls("see https://Example.com/a/ and (https://x.io/b?c=1#frag).")).toEqual(["https://example.com/a", "https://x.io/b?c=1"]);
  });
});

describe("run_js sandbox", () => {
  it("returns the last expression and captures console", async () => {
    const r = await runSandboxedJs("console.log('hi', 2); [1,2,3].reduce((a,b)=>a+b)");
    expect(r).toMatchObject({ ok: true, value: 6, logs: ["hi 2"] });
  });
  it("has no host access and stops runaway code", async () => {
    expect((await runSandboxedJs("typeof require + typeof process + typeof fetch")).value).toBe("undefinedundefinedundefined");
    const r = await runSandboxedJs("while(true){}", 300);
    expect(r.ok).toBe(false);
  });
});

describe("memory", () => {
  it("fuses text and entity signals and supersedes facts over time", () => {
    const m = new MemoryStore(openDb(tmp()));
    const a = m.add({ content: "The user works at Acme on the billing service.", kind: "project", entities: ["Acme"] })!;
    m.add({ content: "The user prefers concise answers.", kind: "preference" });
    m.add({ content: "The user's dog is named Rex.", kind: "fact", entities: ["Rex"] });
    expect(m.add({ content: "The user prefers concise answers", kind: "preference" })).toBeNull();
    const hits = m.search("what is Acme working on lately");
    expect(hits[0].id).toBe(a.id);
    expect(hits[0].signals).toContain("entity");
    const b = m.add({ content: "The user now works at Globex on payments.", kind: "project", entities: ["Globex"], replaces: [a.id] })!;
    expect(m.get(a.id)!.invalidAt).not.toBeNull();
    expect(m.get(a.id)!.supersededBy).toBe(b.id);
    expect(m.search("Acme billing").map((h) => h.id)).not.toContain(a.id);
    expect(m.profile().text).toContain("concise answers");
  });
});

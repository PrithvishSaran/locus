import { afterEach, describe, expect, it } from "vitest";
import { config } from "../src/server/config";
import { PROFILES } from "../src/server/agent/profiles";
import { contextParts, limits, totalOf } from "../src/server/agent/usage";
import { createApp } from "../src/server/http";
import { Kernel } from "../src/server/kernel";
import { startMockServer } from "../src/server/llm/mock";
import { Provider } from "../src/server/llm/provider";
import type { LlmMessage } from "../src/server/llm/types";
import type { ContextView } from "../src/shared/protocol";
import { tmp } from "./fixture";

const until = async (ok: () => boolean, ms = 8000) => {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
};

describe("what fills the window", () => {
  const messages: LlmMessage[] = [
    { role: "system", content: "s".repeat(420) },
    { role: "user", content: `<context>\ntime: now\n</context>\n\nhello\n\n<attachment name="a.txt">\n${"a".repeat(3600)}\n</attachment>`, images: ["img_1"] },
    { role: "assistant", content: "b".repeat(420), reasoning_content: "r".repeat(840), tool_calls: [{ id: "1", type: "function", function: { name: "Skill", arguments: "{}" } }, { id: "2", type: "function", function: { name: "run_js", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "1", content: "k".repeat(3600) },
    { role: "tool", tool_call_id: "2", content: "r".repeat(360) },
  ];
  const of = (p: ReturnType<typeof contextParts>) => Object.fromEntries(p.map((x) => [x.id, x.tokens]));

  it("is told apart by kind", () => {
    const n = of(contextParts(PROFILES.chat, messages, null));
    expect(n).toMatchObject({ system: 100, answers: 100, thinking: 200, skills: 1000, results: 100 });
    expect(n.files).toBeGreaterThan(2000);
    expect(n.user).toBeLessThan(5);
    expect(n.tools).toBeGreaterThan(1200);
    expect(n.summary).toBeUndefined();
  });
  it("adds up to what the model server counted, without changing the fixed part", () => {
    const free = of(contextParts(PROFILES.chat, messages, null));
    const parts = contextParts(PROFILES.chat, messages, 9000);
    expect(Math.abs(totalOf(parts) - 9000)).toBeLessThan(6);
    expect(of(parts)).toMatchObject({ system: free.system, tools: free.tools });
    expect(contextParts(PROFILES.chat, [messages[0]], 500)).toHaveLength(2);
  });
});

describe("compaction", () => {
  const was = config.agent.compactAt;
  afterEach(() => void (config.agent.compactAt = was));

  const start = async (contextLength?: number) => {
    const mock = await startMockServer(0, { delayMs: 0, contextLength });
    const k = new Kernel(tmp(), new Provider(mock.url, "qwen4-strata"), () => {});
    await k.provider.probe();
    const say = async (text: string, conversationId?: string) => {
      const s = k.startChat({ text, conversationId });
      await until(() => k.runs.get(s.runId)!.done);
      return s;
    };
    return { mock, k, say, stop: async () => (k.stop(), await mock.close()) };
  };

  it("thresholds follow the setting; off leaves only the last resort", () => {
    expect(limits()).toMatchObject({ compact: 0.7 });
    config.agent.compactAt = 0.4;
    expect(limits().fold).toBeCloseTo(0.5);
    config.agent.compactAt = 0;
    expect(limits()).toEqual({ compact: null, clear: 0.75, fold: 0.88 });
  });

  it("during a reply the details show the same count as the ring", async () => {
    const t = await start();
    try {
      const s = t.k.startChat({ text: "compute the sum of 1 to 10" });
      const run = t.k.runs.get(s.runId)!;
      const seen: [ring: number, details: number][] = [];
      run.subscribe(0, (e) => {
        if (e.type === "CUSTOM" && e.name === "context") seen.push([e.value.tokens, t.k.context(s.conversationId).used]);
      });
      await until(() => run.done);
      expect(seen.length).toBeGreaterThan(1);
      for (const [ring, details] of seen) expect(details).toBe(ring);
    } finally {
      await t.stop();
    }
  }, 30_000);

  it("on request: keeps what the user named, shows before and after, and can be undone", async () => {
    const t = await start();
    try {
      const s = await t.say("Explain prefix caching");
      const app = createApp(t.k);
      const at = `/api/conversations/${s.conversationId}`;
      const call = (method: string, path: string, body?: object) => app.request(path, { method, headers: { host: "127.0.0.1:7420", "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
      const view = async () => (await (await call("GET", `${at}/context`)).json()) as ContextView;
      const before = await view();
      expect(before).toMatchObject({ measured: true, compactAt: 70, compacting: false, last: null });
      expect((await call("DELETE", `${at}/compact`)).status).toBe(400);

      expect((await call("POST", `${at}/compact`, { focus: "the port number 8443" })).status).toBe(200);
      await until(() => !!t.k.conversations.getMessage(s.assistantMessageId)!.summary);
      // Naming the chat may follow at once, so this is not always the last request.
      expect(String(t.mock.requests.findLast((r) => String(r.messages.at(-1)!.content).includes("summary that will replace"))!.messages.at(-1)!.content)).toContain("keeps above all: the port number 8443");
      const after = await view();
      expect(after.last).toMatchObject({ messageId: s.assistantMessageId, before: before.used, auto: false });
      expect(after.used).toBe(after.last!.after);
      expect(after.measured).toBe(false);
      expect(after.parts.some((p) => p.id === "summary")).toBe(true);
      expect(after.parts.some((p) => p.id === "answers")).toBe(false);
      const shown = t.k.conversations.view(s.conversationId, null)!.messages;
      expect(shown[1].summary).toContain("## Summary");
      expect(shown[1].parts.length).toBeGreaterThan(0); // the user still sees everything
      expect((await call("POST", `${at}/compact`, {})).status).toBe(400);

      expect((await call("DELETE", `${at}/compact`)).status).toBe(200);
      expect(await view()).toMatchObject({ used: before.used, last: null });
      await t.say("go on", s.conversationId);
      expect(JSON.stringify(t.mock.requests.filter((r) => r.messages.at(-1)!.content?.includes("go on")).at(-1)!.messages)).toContain("prefix caching");
    } finally {
      await t.stop();
    }
  }, 30_000);

  it("a failed summary changes nothing and says why", async () => {
    const t = await start();
    try {
      const s = await t.say("Explain prefix caching");
      await until(() => t.k.jobs.size() === 0);
      t.k.reflector.sideQuery = async () => "too short";
      t.k.compact(s.conversationId);
      await until(() => !!t.k.context(s.conversationId).failed);
      expect(t.k.context(s.conversationId)).toMatchObject({ compacting: false, last: null, failed: expect.stringContaining("no usable summary") });
    } finally {
      await t.stop();
    }
  }, 30_000);

  it("a chat makes room before it would overflow, even when it is never idle", async () => {
    const t = await start(6000);
    config.agent.compactAt = 0;
    try {
      const s = await t.say("Explain prefix caching");
      const big = await t.say(`Remember the codeword BLUEBIRD. ${"filler text goes here. ".repeat(900)}`, s.conversationId);
      const notes = t.k.runs.get(big.runId)!.draft.parts.filter((p) => p.type === "notice").map((p) => (p as { text: string }).text);
      expect(notes.join()).toContain("Summarized the work so far");
      const last = t.mock.requests.filter((r) => !String(r.messages.at(-1)!.content).startsWith("[Background")).at(-1)!.messages;
      expect(String(last[1].content)).toContain("<earlier_conversation_summary>");
      expect(String(last[2].content)).toContain("BLUEBIRD");
      expect(t.k.runs.get(big.runId)!.draft.context).toBeGreaterThan(0);
    } finally {
      await t.stop();
    }
  }, 30_000);

  it("the threshold is a setting with sane bounds", async () => {
    const t = await start();
    try {
      t.k.settings.change({ "agent.compact_at": 50 });
      expect(config.agent.compactAt).toBe(0.5);
      t.k.settings.change({ "agent.compact_at": 0 });
      expect(limits().compact).toBeNull();
      for (const v of [10, 95, null]) expect(() => t.k.settings.change({ "agent.compact_at": v }), String(v)).toThrow();
    } finally {
      await t.stop();
    }
  });
});

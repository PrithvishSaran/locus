import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { config } from "../src/server/config";
import { assemble, isCleared, summaryMessage } from "../src/server/agent/context";
import { openDb } from "../src/server/db";
import { createApp } from "../src/server/http";
import { Kernel } from "../src/server/kernel";
import { startMockServer } from "../src/server/llm/mock";
import { Provider } from "../src/server/llm/provider";
import type { LlmMessage } from "../src/server/llm/types";
import { keywordQuery } from "../src/server/memory/transcript";
import { Conversations } from "../src/server/store/conversations";
import type { SearchHit } from "../src/shared/protocol";
import { tmp } from "./fixture";

const until = async (ok: () => boolean, ms = 8000) => {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
};

const start = async (contextLength?: number) => {
  const mock = await startMockServer(0, { delayMs: 0, contextLength });
  const k = new Kernel(tmp(), new Provider(mock.url, "qwen4-strata"), () => {});
  k.settings.change({ "skills.claude": false });
  await k.provider.probe();
  const say = async (text: string, conversationId?: string, more: object = {}) => {
    const s = k.startChat({ text, conversationId, ...more });
    await until(() => k.runs.get(s.runId)!.done);
    return s;
  };
  const rows = (id: string) => k.db.prepare("SELECT role, tool, text FROM transcript WHERE conversation_id = ? ORDER BY id").all(id) as { role: string; tool: string | null; text: string }[];
  const result = (s: { assistantMessageId: string }) => k.conversations.getMessage(s.assistantMessageId)!.llm.filter((m) => m.role === "tool").map((m) => m.content).join("\n");
  return { mock, k, say, rows, result, stop: async () => (k.stop(), await mock.close()) };
};

const store = () => {
  const c = new Conversations(openDb(tmp()));
  const id = c.create({ effort: "low", effortMode: "auto", incognito: false }).id;
  return { c, id, t: c.transcript };
};
const call = (id: string, name: string, args: object): LlmMessage => ({ role: "assistant", content: "", tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }] });

describe("the word-for-word record", () => {
  it("holds messages, calls and whole results once, without Locus's own additions", () => {
    const { c, id, t } = store();
    const user = c.insertMessage({ conversationId: id, parentId: null, role: "user", parts: [], llm: [{ role: "user", content: '<context>\ntime: now\nnotes about kangaroo\n</context>\n\nFix it\n\n<attachment name="a.txt">\nplatypus\n</attachment>' }] });
    const a = c.insertMessage({ conversationId: id, parentId: user.id, role: "assistant", parts: [], llm: [] });
    const said: LlmMessage[] = [call("1", "Write", { file_path: "src/a.ts", content: "one\ntwo" }), { role: "tool", tool_call_id: "1", content: "Wrote src/a.ts" }];
    t.add(id, a.id, said);
    said.push({ role: "assistant", content: "Done." });
    t.add(id, a.id, said);
    const rows = c["db"].prepare("SELECT role, tool, text FROM transcript ORDER BY id").all();
    expect(rows).toEqual([
      { role: "user", tool: null, text: 'Fix it\n\n<attachment name="a.txt">\nplatypus\n</attachment>' },
      { role: "call", tool: "Write", text: "file_path: src/a.ts\ncontent: one\ntwo" },
      { role: "result", tool: "Write", text: "Wrote src/a.ts" },
      { role: "assistant", tool: null, text: "Done." },
    ]);
    expect(t.search("kangaroo")).toEqual([]);
    expect(t.search("two").map((h) => h.role)).toEqual(["call"]);
  });

  it("puts the middle of a long result back that was cut for the model", () => {
    const { c, id, t } = store();
    const whole = Array.from({ length: 900 }, (_, i) => `line ${i} value ${i * 7}`).join("\n");
    c["db"].prepare("INSERT INTO blobs VALUES ('blob_1', ?, 'x', ?, 0)").run(id, whole);
    const cut = `${whole.slice(0, 3600)}\n\n[… ${whole.length - 4800} characters omitted; read_blob "blob_1" has all …]\n\n${whole.slice(-1200)}`;
    t.add(id, "m1", [{ role: "tool", tool_call_id: "1", content: cut }, { role: "tool", tool_call_id: "2", content: `exit 1\n${cut}\nend` }]);
    const texts = (c["db"].prepare("SELECT text FROM transcript ORDER BY id").all() as { text: string }[]).map((r) => r.text);
    expect(texts[0]).toBe(whole);
    expect(texts[1]).toBe(`exit 1\n${whole}\nend`);
    expect(t.search('"line 450 value"')).toHaveLength(2);
  });

  it("keywords: all of them, as beginnings; phrases and file names as they stand; signs do no harm", () => {
    const { c, id, t } = store();
    const put = (text: string) => c.insertMessage({ conversationId: id, parentId: null, role: "user", parts: [], llm: [{ role: "user", content: text }] });
    put("The staging port is 8443 in src/server/http.ts");
    put("The port of Hamburg, and staging of plays");
    expect(t.search("staging port")).toHaveLength(2);
    expect(t.search('"staging port"')).toHaveLength(1);
    expect(t.search("server/http.ts")).toHaveLength(1);
    expect(t.search("stag 84")).toHaveLength(1);
    const [h] = t.search("8443");
    expect(h.snippet).toContain("\u00018443\u0002");
    for (const q of ['"', "'", "AND", "a OR", "(", "*", "-x", "col:um", 'say "', "🙂", "NEAR(", "^"]) expect(() => t.search(q), q).not.toThrow();
    expect(keywordQuery('  "  -- ')).toBe("");
  });

  it("takes in conversations from before it existed, and goes with a deleted chat", () => {
    const dir = tmp();
    const old = openDb(dir);
    const c = new Conversations(old);
    const id = c.create({ effort: "low", effortMode: "auto", incognito: false }).id;
    c.insertMessage({ conversationId: id, parentId: null, role: "user", parts: [], llm: [{ role: "user", content: "about the walrus" }] });
    const llm: LlmMessage[] = [call("7", "Bash", { command: "ls" }), { role: "tool", tool_call_id: "7", content: "[Old tool result cleared to save context. Call the tool again if you need it.]" }];
    c.insertMessage({ conversationId: id, parentId: null, role: "assistant", parts: [{ type: "tool", id: "7", name: "Bash", argsText: "", status: "done", startedAt: 0, result: { detail: "narwhal.txt" } }], llm });
    old.exec("DELETE FROM transcript");
    old.exec("CREATE VIRTUAL TABLE messages_fts USING fts5(text)");
    old.close();

    const db = openDb(dir);
    const again = new Conversations(db);
    expect(again.list("walrus")).toHaveLength(1);
    expect(again.transcript.search("narwhal")).toHaveLength(1);
    expect(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'messages_fts'").get()).toBeUndefined();
    expect(new Conversations(db).transcript.search("walrus")).toHaveLength(1); // not twice
    again.delete(id);
    expect(db.prepare("SELECT (SELECT COUNT(*) FROM transcript) + (SELECT COUNT(*) FROM transcript_fts WHERE transcript_fts MATCH 'walrus') AS n").get()).toEqual({ n: 0 });
    db.exec("INSERT INTO transcript_fts (transcript_fts) VALUES ('integrity-check')");
    db.close();
    expect(new DatabaseSync(path.join(dir, "locus.db")).prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
  });
});

describe("compaction loses nothing", () => {
  const was = { at: config.agent.compactAt, keep: config.agent.keepResults };
  afterEach(() => void ((config.agent.compactAt = was.at), (config.agent.keepResults = was.keep)));

  it("a summarized chat: the model is told where to look, and finds what the summary left out", async () => {
    const t = await start();
    try {
      const s = await t.say("The codeword for the vault is BLUEBIRD-42");
      const at = s.conversationId;
      const before = t.rows(at);
      t.k.compact(at);
      await until(() => !!t.k.conversations.getMessage(s.assistantMessageId)!.summary);
      expect(t.rows(at)).toEqual(before);

      const q = await t.say("what did we call the codeword", at);
      const sent = t.mock.requests.findLast((r) => String(r.messages.at(-1)!.content).includes("what did we call"))!.messages;
      expect(JSON.stringify(sent)).not.toContain("BLUEBIRD");
      expect(String(sent[1].content)).toContain("memory_search");
      expect(t.result(q)).toContain("BLUEBIRD-42");
      const id = /\[(r\d+)\] the user/.exec(t.result(q))![1];
      expect(id).toBeTruthy();

      // The user's side: over HTTP, with the message to jump to.
      const app = createApp(t.k);
      const ask = async (path: string) => app.request(path, { headers: { host: "127.0.0.1:7420" } });
      const hits = (await (await ask(`/api/search?q=bluebird&conversation=${at}&from=user`)).json()) as SearchHit[];
      expect(hits.map((h) => [h.messageId, h.role])).toEqual([[s.userMessageId, "user"]]);
      expect(await (await ask(`/api/transcript/${hits[0].id}`)).text()).toBe("The codeword for the vault is BLUEBIRD-42");
      expect(t.k.conversations.list("bluebird")[0]).toMatchObject({ id: at, hit: s.userMessageId });
      expect((await ask("/api/transcript/999999")).status).toBe(404);

      // Undo still gives the model everything back.
      t.k.undoCompact(at);
      expect(JSON.stringify(assemble("", t.k.conversations.path(at)))).toContain("The codeword for the vault");
    } finally {
      await t.stop();
    }
  }, 30_000);

  it("what is still in front of the model is not repeated to it", async () => {
    const t = await start();
    try {
      const s = await t.say("The codeword for the vault is BLUEBIRD-42");
      expect(t.result(await t.say("what did we call the codeword", s.conversationId))).not.toContain("Earlier in this conversation");
    } finally {
      await t.stop();
    }
  }, 30_000);

  it("other branches, other chats and private chats stay apart; it works with memory off", async () => {
    const t = await start();
    try {
      const s = await t.say("The codeword is BLUEBIRD-42", undefined, { incognito: true });
      const edited = await t.say("The codeword is REDWING-7", s.conversationId, { parentId: null });
      t.k.compact(s.conversationId);
      await until(() => !!t.k.conversations.getMessage(edited.assistantMessageId)!.summary);
      const found = t.result(await t.say("what did we call the codeword", s.conversationId));
      expect(found).toContain("REDWING-7");
      expect(found).not.toContain("BLUEBIRD");
      expect(t.result(await t.say("what did we call the codeword"))).not.toMatch(/BLUEBIRD|REDWING/);
    } finally {
      await t.stop();
    }
  }, 30_000);

  it("tool results that are cleared, and a run that is folded in the middle, stay on record", async () => {
    const t = await start(9000);
    config.agent.compactAt = 0.4;
    config.agent.keepResults = 0;
    try {
      const long = `ok ${"PELICAN output of the tool. ".repeat(150)}`;
      const first = await t.say("compute something");
      const at = first.conversationId;
      const m = t.k.conversations.getMessage(first.assistantMessageId)!;
      const llm = [call("x1", "run_js", { code: "PELICAN()" }), { role: "tool" as const, tool_call_id: "x1", content: long }, { role: "assistant" as const, content: "Computed." }];
      t.k.conversations.transcript.add(at, m.id, llm);
      t.k.conversations.updateMessage(m.id, { llm });
      await until(() => t.k.jobs.size() === 0);

      const next = await t.say(`compute the sum of ${"these many numbers ".repeat(1000)}`, at);
      const stored = t.k.conversations.path(at).flatMap((x) => x.llm);
      expect(stored.some((x) => x.role === "tool" && isCleared(x.content))).toBe(true);
      expect(JSON.stringify(stored)).not.toContain("PELICAN output");
      expect(t.rows(at).filter((r) => r.role === "result").map((r) => r.text)).toContain(long);
      const mine = t.k.conversations.getMessage(next.assistantMessageId)!.llm;
      expect(mine[0].role).toBe("system"); // folded, more than once: earlier calls are gone from it
      const all = t.k.db.prepare("SELECT role, text FROM transcript WHERE message_id = ?").all(next.assistantMessageId) as { role: string; text: string }[];
      const calls = t.k.runs.get(next.runId)!.draft.parts.filter((p) => p.type === "tool").length;
      expect(mine.filter((x) => x.role === "tool").length).toBeLessThan(calls);
      expect(all.filter((r) => r.role === "call")).toHaveLength(calls);
      expect(all.filter((r) => r.role === "result")).toHaveLength(calls);
      // Neither the summary nor the request that is repeated to the model was said by anyone.
      expect(all.some((r) => r.role === "user" || r.text.includes("## Summary"))).toBe(false);
    } finally {
      await t.stop();
    }
  }, 30_000);

  it("the pointer comes with the summary, not with the fixed prompt", () => {
    expect(summaryMessage("s").content).toMatch(/^<earlier_conversation_summary>\ns\n<\/earlier_conversation_summary>\n.*memory_search/s);
  });
});

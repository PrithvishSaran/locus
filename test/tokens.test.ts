import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { clearOldResults } from "../src/server/agent/context";
import { bring, expect as expected } from "../src/server/agent/ondemand";
import { PROFILES } from "../src/server/agent/profiles";
import { CHAT_KERNEL_PROMPT } from "../src/server/agent/prompt";
import { CODE_KERNEL_PROMPT } from "../src/server/code/prompt";
import { fold, groupHits } from "../src/server/code/text";
import { Kernel } from "../src/server/kernel";
import { startMockServer, type MockServer } from "../src/server/llm/mock";
import { Provider } from "../src/server/llm/provider";
import type { LlmMessage, StreamChunk } from "../src/server/llm/types";
import { CallSplitter } from "../src/server/llm/undeclared";
import { coerce, isDefined, slimSchema } from "../src/server/tools/define";
import { APP_GUIDE, UI_CATALOG } from "../src/server/tools/ui";
import type { Run } from "../src/server/agent/runs";
import type { Part, PermissionMode } from "../src/shared/protocol";
import { tmp, writeProject, writeWebProject } from "./fixture";

type Tool = Extract<Part, { type: "tool" }>;
const tools = (run: Run) => run.draft.parts.filter((p): p is Tool => p.type === "tool");

describe("the fixed prompt stays small", () => {
  // In characters; Qwen's tokenizer makes about 2044 (chat) and 2511 (code) tokens of these, the template's own text included.
  it.each([
    ["chat", CHAT_KERNEL_PROMPT, 1900, 5300],
    ["code", CODE_KERNEL_PROMPT, 2150, 7400],
  ] as const)("%s", (mode, system, systemMax, toolsMax) => {
    expect(system.length).toBeLessThan(systemMax);
    const specs = PROFILES[mode].specs;
    expect(JSON.stringify(specs).length).toBeLessThan(toolsMax);
    for (const s of specs) expect(JSON.stringify(s).length, s.function.name).toBeLessThan(1100);
    expect(JSON.stringify(specs)).not.toMatch(/"(?:pattern|minLength|maxLength|minimum|maximum|additionalProperties|\$schema)":(?!\{)/);
  });
  it("lists what is used routinely, because the model does not call what is only defined later", () => {
    for (const n of ["run_js", "render_app", "memory_search", "artifact_edit", "Skill", "ToolSearch", "UseTool"]) expect(PROFILES.chat.listed.has(n), n).toBe(true);
    for (const n of ["Preview", "BashOutput", "ExitPlanMode", "Skill", "ToolSearch", "UseTool"]) expect(PROFILES.code.listed.has(n), n).toBe(true);
    const memory = PROFILES.chat.specs.find((x) => x.function.name === "memory_search")!;
    expect(Object.keys((memory.function.parameters as { properties: object }).properties)).toEqual(["query"]);
  });
});

describe("calls to unlisted tools", () => {
  const run = (text: string, size: number) => {
    const s = new CallSplitter();
    const out: StreamChunk[] = [];
    for (let i = 0; i < text.length; i += size) out.push(...s.feed(text.slice(i, i + size)));
    out.push(...s.end());
    return {
      text: out.flatMap((c) => (c.kind === "text" ? [c.text] : [])).join(""),
      calls: out.flatMap((c) => (c.kind === "tool_start" ? [[c.name, JSON.parse(out.flatMap((a) => (a.kind === "tool_args" && a.index === c.index ? [a.text] : [])).join(""))]] : [])),
    };
  };
  const call = (name: string, args: Record<string, string>) => `<tool_call>\n<function=${name}>\n${Object.entries(args).map(([k, v]) => `<parameter=${k}>\n${v}\n</parameter>\n`).join("")}</function>\n</tool_call>`;

  it("are taken out of the text, however it is cut into pieces", () => {
    const html = "<b>a</b>\n  <p>1 < 2</p>\nan inner </parameter> tag";
    const text = `Let me draw it.\n\n${call("render_app", { title: "Ball", html })}\n${call("gmail.search", {})}`;
    for (const size of [1, 2, 3, 7, 11, 1000]) expect(run(text, size), String(size)).toEqual({ text: "Let me draw it.", calls: [["render_app", { title: "Ball", html }], ["gmail.search", {}]] });
  });
  it("but not when they are quoted as code, and nothing is ever lost", () => {
    for (const text of [`Like this:\n\`\`\`xml\n${call("x", { a: "1" })}\n\`\`\`\nDone.`, "Use `<tool_call>` to open.", "a <tool and a < b\n\n", "ends with <tool_ca", "<tool_call>\nnever finished"]) for (const size of [1, 5, 1000]) expect(run(text, size), text).toEqual({ text, calls: [] });
  });
  it("are closed when the answer is cut off, and are passed on while they are written", () => {
    const whole = call("x", { a: "1", b: 'line "one"\nline two' });
    for (const size of [1, 4, 1000]) {
      expect(run(whole.replace("\n</tool_call>", ""), size).calls).toEqual([["x", { a: "1", b: 'line "one"\nline two' }]]);
      expect(run(whole.slice(0, whole.indexOf("two")), size).calls).toEqual([["x", { a: "1", b: 'line "one"\nline ' }]]);
      expect(run("<tool_call>\n<function=x>\n", size).calls).toEqual([["x", {}]]);
    }
    const s = new CallSplitter();
    expect(s.feed("<tool_call>\n<function=render_app>\n").map((c) => c.kind)).toEqual(["tool_start"]);
    expect(s.feed(`<parameter=js>\n${"x".repeat(100)}`).length).toBeGreaterThan(1);
  });
  it("get the types their schema asks for", () => {
    const schema = { properties: { n: { type: "integer" }, on: { type: "boolean" }, list: { type: "array" }, s: { type: "string" }, either: { anyOf: [{ type: "string" }, { type: "number" }] } } };
    expect(coerce({ n: "3", on: "True", list: '["a"]', s: "5", either: "7", x: "1" }, schema)).toEqual({ n: 3, on: true, list: ["a"], s: "5", either: "7", x: "1" });
    expect(coerce({ n: "three" }, schema)).toEqual({ n: "three" });
  });
});

describe("what comes into the conversation", () => {
  const user = (content: string): LlmMessage => ({ role: "user", content });
  it("a definition comes once, and again only when it is gone", () => {
    const first = bring("chat", ["locus.install_from_link", "run_js"], []);
    expect(isDefined(first, "locus.install_from_link")).toBe(true);
    expect(isDefined(first, "run_js")).toBe(false); // listed anyway
    expect(first).toContain("Run with UseTool.");
    expect(bring("chat", ["locus.install_from_link"], [user(first)])).toBe("");
    expect(bring("chat", ["locus.install_from_link"], [user("something else")])).toBe(first);
  });
  it("the component catalog comes with the first message that calls for it", () => {
    for (const t of ["hello", "write a short poem about rain", "why is the sky blue?"]) expect(expected("chat", t, [], []), t).toBe("");
    expect(expected("chat", "compare these laptops", [], [])).toBe(UI_CATALOG);
    expect(expected("chat", "compare these too", [], [user(UI_CATALOG)])).toBe("");
    expect(expected("code", "compare these files", [], [])).toBe("");
    expect(expected("chat", "explain a jet engine in 3D", [], [])).toBe(APP_GUIDE);
    expect(expected("chat", "make it an interactive map", [], [user(APP_GUIDE)])).toBe("");
    expect(expected("code", "add a map to the game", [], [])).toBe("");
  });
  it("schemas of apps lose what a call is checked for anyway", () => {
    expect(slimSchema({ $schema: "x", type: "object", additionalProperties: false, title: "T", properties: { pattern: { type: "string", pattern: "^a$", description: `${"long ".repeat(100)}` }, k: { type: "string", enum: ["a", "b"] } }, required: [] }, 20)).toEqual({
      type: "object",
      properties: { pattern: { type: "string", description: "long long long long " }, k: { enum: ["a", "b"] } },
    });
  });
  it("repeated output lines are folded, others kept", () => {
    const passed = Array.from({ length: 50 }, (_, i) => `  ok test ${i} (${i * 3} ms)`);
    expect(fold(["start", "", "", "", ...passed, "FAIL a", "FAIL b"].join("\n")).split("\n")).toEqual(["start", "", passed[0], "[… 48 similar lines]", passed[49], "FAIL a", "FAIL b"]);
    expect(fold("a\nb\nc")).toBe("a\nb\nc");
    expect(groupHits("a.ts\x001:x\na.ts\x002:y\nb.ts\x009:z")).toBe("a.ts\n1:x\n2:y\n\nb.ts\n9:z");
  });
  it("clearing keeps loaded skills and definitions", () => {
    const step = (id: string, name: string): LlmMessage[] => [{ role: "assistant", content: "", tool_calls: [{ id, type: "function", function: { name, arguments: "{}" } }] }, { role: "tool", tool_call_id: id, content: name.repeat(1000) }];
    const m = [...step("1", "Skill"), ...step("2", "ToolSearch"), ...step("3", "Bash"), ...step("4", "Bash")];
    expect(clearOldResults(m, 1, 100)).toBeGreaterThan(0);
    expect(m.filter((x) => x.role === "tool").map((x) => x.content.length > 500)).toEqual([true, true, false, true]);
  });
});

describe("in whole conversations", () => {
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
  const say = async (text: string, more: object = {}, answers: string[] = []) => {
    const s = k.startChat({ text, ...more });
    const run = k.runs.get(s.runId)!;
    const end = Date.now() + 20_000;
    while (!run.done) {
      if (Date.now() > end) throw new Error("stuck");
      const w = tools(run).find((t) => t.status === "waiting");
      if (w) run.respond(w.id, answers.shift() ?? "deny");
      await new Promise((r) => setTimeout(r, 10));
    }
    return { ...s, run, asked: k.conversations.getMessage(s.userMessageId)!.llm[0].content, llm: k.conversations.getMessage(s.assistantMessageId)!.llm };
  };

  it("a greeting is read in a few hundred words, and a call written as text still runs", async () => {
    const hi = await say("hello");
    const sent = mock.requests.find((r) => r.messages.at(-1)?.content?.endsWith("hello"))!;
    // 7600 and the list of bundled skills (about 200 tokens).
    expect(JSON.stringify(sent).length).toBeLessThan(8350);
    expect(hi.asked.length).toBeLessThan(80);
    // artifact_read is not listed, so the mock returns the call as text, as Strata does.
    const sum = await say("read the unlisted document");
    expect(tools(sum.run).map((t) => t.name)).toEqual(["artifact_read"]);
    // The answer shows no trace of the call's text form.
    expect(JSON.stringify(sum.run.draft.parts)).not.toContain("<tool_call>");
  }, 30_000);

  it("the permission mode is told once, and again after a change", async () => {
    const ws = k.code.workspaces.open(writeProject());
    const say1 = await say("what is here?", { workspaceId: ws.id, permission: "acceptEdits" satisfies PermissionMode });
    expect(say1.asked).toContain("permission mode: edits");
    const again = await say("what else?", { conversationId: say1.conversationId });
    expect(again.asked).not.toContain("permission mode");
    k.setPermission(say1.conversationId, "plan");
    const plan = await say("what now?", { conversationId: say1.conversationId });
    expect(plan.asked).toContain("permission mode: plan");
  }, 30_000);

  it("the same unchanged lines are not sent twice, unless the model insists", async () => {
    const ws = k.code.workspaces.open(writeWebProject());
    const r = await say("read it again and again", { workspaceId: ws.id });
    const results = r.llm.filter((m) => m.role === "tool").map((m) => m.content);
    expect(results[0]).toContain("export const total");
    expect(results[1]).toBe("src/cart.ts is unchanged since you read these lines above.");
    expect(results[2]).toContain("export const total");
  }, 30_000);
});

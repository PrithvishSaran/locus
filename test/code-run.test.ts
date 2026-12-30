import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Kernel } from "../src/server/kernel";
import { Provider } from "../src/server/llm/provider";
import { startMockServer, type MockServer } from "../src/server/llm/mock";
import type { Run } from "../src/server/agent/runs";
import type { Part, PermissionMode } from "../src/shared/protocol";
import { tmp, writeProject } from "./fixture";

type Tool = Extract<Part, { type: "tool" }>;
const tools = (run: Run) => run.draft.parts.filter((p): p is Tool => p.type === "tool");

describe("code mode against the mock model", () => {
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

  const begin = (ask: string, permission: PermissionMode = "acceptEdits") => {
    const ws = k.code.workspaces.open(writeProject());
    const started = k.startChat({ text: ask, workspaceId: ws.id, permission });
    return { ws, started, run: k.runs.get(started.runId)!, math: () => fs.readFileSync(path.join(ws.root, "src/math.js"), "utf8") };
  };
  /** Waits for the end, answering each approval with the next answer. */
  const settle = async (run: Run, answers: string[] = []) => {
    const asked: Tool[] = [];
    const end = Date.now() + 25_000;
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

  it("fixes the bug, asks before the command, remembers 'always', and can be undone", async () => {
    const { ws, started, run, math } = begin("fix the add function");
    const asked = await settle(run, ["always"]);
    expect(asked.map((t) => t.ask?.approval?.command)).toEqual(["node test.js"]);
    expect(run.draft.status).toBe("done");
    expect(math()).toContain("return a + b;");
    expect(tools(run).map((t) => `${t.name}:${t.status}`)).toEqual(["TodoWrite:done", "Read:done", "Edit:done", "Bash:done", "TodoWrite:done"]);
    expect(tools(run)[2].result).toMatchObject({ path: "src/math.js", added: 2, removed: 1 });
    expect(k.code.workspaces.get(ws.id)!.settings().rules.allow).toEqual(["Bash(node test.js)"]);

    const m = k.conversations.getMessage(started.assistantMessageId)!;
    expect(m.meta.changes).toEqual({ files: 1, added: 2, removed: 1 });
    // The project's CLAUDE.md is in the frozen prompt; reasoning is sent back between steps (it carries the model's notes).
    const req = mock.requests.find((r) => JSON.stringify(r.messages).includes("fix the add") && r.messages.length > 4)!;
    expect(req.messages[0].content).toContain("Use CommonJS modules.");
    expect(req.messages.some((x) => x.role === "assistant" && (x as { reasoning_content?: string }).reasoning_content)).toBe(true);

    expect(await k.undoTurn(started.assistantMessageId)).toMatchObject({ restored: ["src/math.js"], skipped: [] });
    expect(math()).toContain("return a - b;");
    const next = k.startChat({ conversationId: started.conversationId, text: "what is here?" });
    await settle(k.runs.get(next.runId)!);
    expect(String(k.conversations.getMessage(next.userMessageId)!.llm[0].content)).toContain("undid the file changes");
  }, 40_000);

  it("keeps the prompt prefix cached across the steps of a run", async () => {
    const { ws, run } = begin("fix the add function");
    await settle(run, ["allow"]);
    // Only this run's calls: background work of the test before may still use the slot.
    const steps = mock.requests.flatMap((r, i) => (r.messages[0].content?.includes(ws.root) && !r.messages.at(-1)!.content?.startsWith("[Background") ? [mock.usage[i]] : []));
    expect(steps).toHaveLength(6);
    // Every step finds the whole prompt of the step before it in the cache.
    steps.slice(1).forEach((u, i) => expect(u.cached).toBeGreaterThanOrEqual(steps[i].prompt - 1));
  }, 40_000);

  it("a declined command is not run and the model is told why", async () => {
    const { run } = begin("fix the add function");
    await settle(run, ["deny:use npm test"]);
    expect(tools(run).find((t) => t.name === "Bash")!.result).toMatchObject({ error: "Declined: use npm test" });
  }, 40_000);

  it("plans first, changes nothing until approved, then builds", async () => {
    const { started, run, math } = begin("plan the add fix", "plan");
    const end = Date.now() + 10_000;
    while (!tools(run).some((t) => t.status === "waiting") && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
    expect(math()).toContain("a - b");
    expect(run.draft.interrupt?.kind).toBe("plan");
    await settle(run, ["allow:acceptEdits"]);
    expect(math()).toContain("a + b");
    expect(k.conversations.get(started.conversationId)!.permission).toBe("acceptEdits");
  }, 40_000);

  it("runs the project check after edits and sends failures back", async () => {
    const ws = k.code.workspaces.open(writeProject());
    k.code.workspaces.update(ws.id, { checkCommand: "node test.js", checkEnabled: true });
    const started = k.startChat({ text: "break it", workspaceId: ws.id });
    const run = k.runs.get(started.runId)!;
    await settle(run);
    expect(tools(run).map((t) => `${t.name}:${t.status}`)).toEqual(["Edit:done", "project_check:error", "Edit:done", "project_check:done"]);
  }, 40_000);

  it("stops a model that repeats itself", async () => {
    const { run } = begin("loop please");
    await settle(run);
    // Six ran. This model ignores the request to finish: its next call is refused, and the run ends.
    expect(tools(run).map((t) => t.status)).toEqual([...Array(6).fill("done"), "error"]);
    expect(tools(run).at(-1)!.result?.error).toContain("Not run");
    expect(run.draft.parts).toContainEqual(expect.objectContaining({ type: "notice", tone: "warning" }));
  }, 40_000);

  it("delivers messages sent while it works, and refuses a second run in the same project", async () => {
    const { ws, run, started } = begin("fix the add function");
    run.steering.push("also keep it short");
    expect(() => k.startChat({ text: "hi", workspaceId: ws.id })).toThrow(/another conversation/);
    await settle(run, ["allow"]);
    expect(run.draft.parts).toContainEqual({ type: "steer", text: "also keep it short" });
    expect(k.conversations.getMessage(started.assistantMessageId)!.llm.some((m) => m.role === "user" && m.content.includes("keep it short"))).toBe(true);
  }, 40_000);

  it("runs PreToolUse hooks from the user's settings and stops what they reject", async () => {
    const ws = k.code.workspaces.open(writeProject());
    fs.mkdirSync(path.join(ws.root, ".locus"));
    fs.writeFileSync(path.join(ws.root, ".locus/settings.json"), JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Edit|Write", hooks: [{ type: "command", command: "grep -q math.js && { echo 'math.js is frozen' >&2; exit 2; }; exit 0" }] }] } }));
    k.code.workspaces.update(ws.id, { trust: true });
    const run = k.runs.get(k.startChat({ text: "break it", workspaceId: ws.id }).runId)!;
    await settle(run);
    expect(tools(run)[0].result?.error).toContain("math.js is frozen");
    expect(fs.readFileSync(path.join(ws.root, "src/math.js"), "utf8")).toContain("a - b");
  }, 40_000);

  it("clears old results, then folds the work into a summary, when the window fills", async () => {
    const small = await startMockServer(0, { delayMs: 0, contextLength: 2100 });
    const k2 = new Kernel(tmp(), new Provider(small.url, "qwen4-strata"), () => {});
    await k2.provider.probe();
    try {
      const ws = k2.code.workspaces.open(writeProject());
      const started = k2.startChat({ text: `fix the add function. ${"It should add its two numbers. ".repeat(25)}`, workspaceId: ws.id, permission: "auto" });
      await settle(k2.runs.get(started.runId)!);
      const llm = k2.conversations.getMessage(started.assistantMessageId)!.llm;
      expect(llm[0]).toMatchObject({ role: "system" });
      expect(llm[1].content).toContain("fix the add function");
    } finally {
      k2.stop();
      await small.close();
    }
  }, 40_000);
});

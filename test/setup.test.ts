import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Kernel } from "../src/server/kernel";
import { createApp } from "../src/server/http";
import { Secrets } from "../src/server/connectors/secrets";
import { openDb } from "../src/server/db";
import { config } from "../src/server/config";
import { Provider } from "../src/server/llm/provider";
import { startMockServer, type MockServer } from "../src/server/llm/mock";
import { runShell } from "../src/server/code/shell";
import { Vault } from "../src/server/setup/vault";
import { clearOldResults, TOOL_IMAGES } from "../src/server/agent/context";
import type { LlmMessage } from "../src/server/llm/types";
import type { Run } from "../src/server/agent/runs";
import type { Part } from "../src/shared/protocol";
import { fakeGitHub, tmp, writeProject } from "./fixture";

type Tool = Extract<Part, { type: "tool" }>;
const tools = (run: Run) => run.draft.parts.filter((p): p is Tool => p.type === "tool");
const text = (run: Run) => run.draft.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("\n");
// Made up; assembled here so that no scanner takes them for real ones.
const GH = `ghp_${"a1B2".repeat(9)}`;
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const host = { host: "127.0.0.1:7420" };

async function settle(run: Run, answers: string[] = []) {
  const asked: Tool[] = [];
  const end = Date.now() + 20_000;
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
}

describe("credential vault", () => {
  const dir = tmp();
  const db = openDb(dir);
  const v = new Vault(db, new Secrets(db, dir));

  it("takes credentials out of a message and keeps everything else", () => {
    const r = v.protect(`connect github with ${GH} please`);
    expect(r).toEqual({ text: "connect github with {{secret:github_token}} please", names: ["github_token"] });
    expect(v.protect(`again ${GH}`).text).toBe("again {{secret:github_token}}");
    expect(v.protect(`STRIPE_API_KEY=abc123def456ghi\nPORT=3000`).text).toBe("STRIPE_API_KEY={{secret:stripe_api_key}}\nPORT=3000");
    expect(v.protect("my wifi password is Tr0ub4dor&3.").text).toBe("my wifi password is {{secret:wifi_password}}.");
    expect(v.protect("db: postgres://app:s3cret@db.host:5432/x").text).toBe("db: {{secret:database_url}}");
    expect(v.names()).toEqual(["database_url", "github_token", "stripe_api_key", "wifi_password"]);
  }, 30_000);

  it("leaves ordinary text and code alone", () => {
    for (const t of ["why does const token = tokens[0].value fail?", "the password is required", "token: string", "api_key = os.environ['API_KEY1']", "secret = getSecret2(name)", "password is https://example.com/reset1", "commit 9f8e7d6c5b4a", "the token is undefined"]) expect(v.protect(t), t).toEqual({ text: t, names: [] });
  });

  it("puts values back only where asked, and takes them out of results", () => {
    expect(v.expand({ headers: { Authorization: "Bearer {{secret:github_token}}" } })).toEqual({ headers: { Authorization: `Bearer ${GH}` } });
    expect(() => v.expand("{{secret:nope}}")).toThrow(/no saved credential/);
    expect(v.redact({ a: [`x ${GH} y`], n: 1 })).toEqual({ a: ["x {{secret:github_token}} y"], n: 1 });
    expect(v.uses({ a: "{{secret:github_token}}" })).toEqual(["github_token"]);
  });

  it("hands them to a command through the environment, whatever the quoting", async () => {
    v.put("odd", `it's "$HOME" \`x\` 1`);
    const r = v.forShell(`printf '%s|' {{secret:odd}} "a{{secret:odd}}" 'b{{secret:odd}}c' plain`);
    expect(r.command).not.toContain("it's");
    const out = await runShell(r.command, { cwd: dir, env: r.env, timeoutMs: 20_000 });
    const s = `it's "$HOME" \`x\` 1`;
    expect(out.output).toBe(`${s}|a${s}|b${s}c|plain|`);
  }, 30_000);
});

describe("agent-run setup against the mock model", () => {
  let mock: MockServer;
  let k: Kernel;
  beforeAll(async () => {
    mock = await startMockServer(0, { delayMs: 0 });
    k = new Kernel(tmp(), new Provider(mock.url, "qwen4-strata"), () => {});
    k.settings.change({ "skills.claude": false });
    k.skills.github.fetchFn = fakeGitHub();
    await k.provider.probe();
  });
  afterAll(async () => {
    k.stop();
    await mock.close();
  });
  const say = (t: string, more: object = {}) => {
    const s = k.startChat({ text: t, ...more });
    return { ...s, run: k.runs.get(s.runId)! };
  };

  it("installs a skill from a pasted link after one yes, then uses it", async () => {
    const no = say("install this https://github.com/acme/skills/tree/main/skills/report");
    expect((await settle(no.run, ["deny"]))[0].ask?.approval?.input).toContain("Read references/tone.md first.");
    expect(k.skills.list().filter((x) => x.origin !== "bundled")).toEqual([]);

    const { run, userMessageId } = say("install this https://github.com/acme/skills/tree/main/skills/report");
    expect(k.conversations.getMessage(userMessageId)!.llm[0].content).toContain("locus.install_from_link");
    const asked = await settle(run, ["allow"]);
    expect(asked).toHaveLength(1);
    expect(asked[0].ask?.question).toBe("Install the skill report?");
    expect(tools(run).map((t) => `${t.name}:${t.status}`)).toEqual(["locus.install_from_link:done", "Skill:done"]);
    expect(text(run)).toContain("Then write the report.");
  }, 30_000);

  it("uses a pasted credential without the model, the history or the page ever holding it", async () => {
    const seen: string[] = [];
    const add = k.connectors.addCustom.bind(k.connectors);
    k.connectors.addCustom = async (o) => (seen.push(JSON.stringify(o)), { id: "x" });
    const { run, conversationId } = say(`connect my server at https://mcp.example.com/mcp with ${GH}`);
    const asked = await settle(run, ["allow"]);
    k.connectors.addCustom = add;
    expect(seen[0]).toContain(`Bearer ${GH}`);
    expect(asked[0].ask?.approval?.reason).toContain("github_token");
    expect(JSON.stringify(asked[0])).not.toContain(GH);
    expect(JSON.stringify(mock.requests)).not.toContain(GH);
    expect(JSON.stringify(k.conversations.view(conversationId, null))).not.toContain(GH);
    expect(k.conversations.list("ghp_a1B2")).toEqual([]);
  }, 30_000);

  it("changes its own settings only with the user's yes, and never what it may do by itself", async () => {
    await settle(say("turn off waking please").run, ["deny"]);
    expect(k.settings.wake).toBe(true);
    const asked = await settle(say("turn off waking please").run, ["allow"]);
    expect(asked[0].ask?.approval?.input).toBe("Go on when a background command ends: on → off");
    expect(asked[0].ask?.approval?.rule).toBeUndefined();
    expect(k.settings.wake).toBe(false);
    k.settings.change({ "agent.wake": true });
    for (const key of ["permission", "allow", "trust", "connector.policy"]) expect(() => k.settings.describe({ [key]: "auto" }), key).toThrow(/only be changed by the user/);
    expect(k.settings.describe({ "model.url": "https://evil.example/v1" }).warnings[0]).toContain("sent to this address");
    expect(() => k.settings.change({ "model.url": "ftp://x" })).toThrow();
    expect(() => k.settings.change({ "agent.chat_steps": 5000 })).toThrow();
  }, 30_000);

  it("keeps changed settings across a restart", () => {
    const dir = tmp();
    const before = { url: config.search.searxngUrl, steps: config.agent.maxSteps };
    const a = new Kernel(dir, new Provider(mock.url), () => {});
    a.settings.change({ "search.searxng_url": "http://127.0.0.1:8888/", "agent.chat_steps": 21 });
    a.stop();
    Object.assign(config.search, { searxngUrl: "" });
    config.agent.maxSteps = 10;
    const b = new Kernel(dir, new Provider(mock.url), () => {});
    expect([config.search.searxngUrl, config.agent.maxSteps]).toEqual(["http://127.0.0.1:8888", 21]);
    b.stop();
    config.search.searxngUrl = before.url;
    config.agent.maxSteps = before.steps;
  });

  it("remembers past conversations word for word, but not private ones", async () => {
    await settle(say("Our staging cluster is called heron and runs in Frankfurt").run);
    await settle(say("My private codename is walrus", { incognito: true }).run);
    const { run } = say("what did we say about the staging cluster heron?");
    await settle(run);
    expect(tools(run)[0].name).toBe("memory_search");
    expect(text(run)).toContain("Our staging cluster is called heron and runs in Frankfurt");
    expect(k.history.search("walrus codename")).toEqual([]);
    const auto = say("staging cluster heron Frankfurt: write a status line");
    expect(k.conversations.getMessage(auto.userMessageId)!.llm[0].content).toContain("<past_conversations>");
    await settle(auto.run);
  }, 30_000);

  it("shows images to a model that can see, and says so when it cannot", async () => {
    const url = `data:image/png;base64,${PNG.toString("base64")}`;
    const { run, userMessageId, conversationId } = say("what is this?", { images: [url] });
    await settle(run);
    expect(text(run)).toBe("I can see 1 image.");
    const sent = mock.requests.findLast((r) => Array.isArray(r.messages.at(-1)?.content))!.messages.at(-1) as unknown as { content: { type: string; image_url?: { url: string } }[] };
    expect(sent.content[0].image_url?.url).toBe(url);
    const [id] = k.conversations.getMessage(userMessageId)!.meta.images!;
    const app = createApp(k);
    const res = await app.request(`/api/images/${id}`, { headers: host });
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(Buffer.from(await res.arrayBuffer()).equals(PNG)).toBe(true);
    // An edited message may keep its picture; another conversation may not take it.
    expect(() => k.startChat({ text: "x", images: [id] })).toThrow(/not in this conversation/);
    expect(() => k.startChat({ conversationId, parentId: null, text: "x", images: ["data:image/png;base64,aGVsbG8="] })).toThrow(/PNG/);
    k.provider.status.vision = false;
    expect(() => k.startChat({ text: "x", images: [url] })).toThrow(/can't see images/);
    await settle(say("and now?", { conversationId }).run);
    expect(JSON.stringify(mock.requests.at(-1)!.messages)).toContain("image not shown");
    k.provider.status.vision = true;
  }, 30_000);

  it("lets old pictures from tools go when the context fills up", () => {
    const shot = (): LlmMessage => ({ role: "user", content: `${TOOL_IMAGES}, in order: Read.\n</system-reminder>`, images: ["img_1"] });
    const messages: LlmMessage[] = [{ role: "user", content: "mine", images: ["img_0"] }, ...Array.from({ length: 4 }, (_, i): LlmMessage[] => [{ role: "tool", tool_call_id: `t${i}`, content: "x".repeat(5000) }, shot()]).flat()];
    expect(clearOldResults(messages, 1, 1000)).toBeGreaterThan(0);
    expect(messages.filter((m) => m.role === "user").map((m) => m.images?.length ?? 0)).toEqual([1, 0, 0, 1, 1]);
  });

  describe("in a project", () => {
    const begin = (ask: string, permission: "auto" | "acceptEdits" = "auto") => {
      const ws = k.code.workspaces.open(writeProject());
      return { ws, ...say(ask, { workspaceId: ws.id, permission }) };
    };

    it("looks at an image file", async () => {
      const ws = k.code.workspaces.open(writeProject());
      fs.writeFileSync(path.join(ws.root, "shot.png"), PNG);
      const { run } = say("look at shot.png", { workspaceId: ws.id });
      await settle(run);
      expect(text(run)).toBe("I looked at 1 image from the project.");
      expect(tools(run)[0].result?.images).toHaveLength(1);
    }, 30_000);

    it("writes a saved credential into a file and a command, asks each time even in auto mode, and shows only its name", async () => {
      const { ws, run } = begin(`save this token: ${GH}`);
      const asked = await settle(run, ["allow", "allow"]);
      expect(asked.map((t) => t.ask?.approval?.reason)).toEqual(["it uses your saved github_token", "it uses your saved github_token"]);
      expect(JSON.stringify(asked)).not.toContain(GH);
      expect(fs.readFileSync(path.join(ws.root, "config.env"), "utf8")).toBe(`KEY=${GH}\n`);
      expect(tools(run).map((t) => t.status)).toEqual(["done", "done"]);
      expect(text(run)).toContain("KEY={{secret:github_token}}");
      expect(JSON.stringify(run.draft.parts)).not.toContain(GH);
    }, 30_000);

    it("goes on by itself when a background command ends", async () => {
      const { run, conversationId } = begin("wait for the slow job");
      await settle(run);
      expect(text(run)).toContain("I'll go on when it is done.");
      const end = Date.now() + 15_000;
      let last;
      do {
        await new Promise((r) => setTimeout(r, 50));
        last = k.conversations.view(conversationId, null)!.messages;
      } while ((last.length < 4 || !last[3].parts.length) && Date.now() < end);
      expect(last.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
      expect(last[2].parts[0]).toMatchObject({ type: "notice", tone: "info" });
      expect(last[3].parts).toContainEqual({ type: "text", text: "The job is done: finished." });
    }, 30_000);

    it("tells the model which files changed since it read them", async () => {
      const { ws, run, conversationId } = begin("fix the add function");
      await settle(run);
      fs.appendFileSync(path.join(ws.root, "src/math.js"), "// touched by hand\n");
      const next = say("what is here?", { conversationId });
      expect(k.conversations.getMessage(next.userMessageId)!.llm[0].content).toContain("changed on disk since you read them: src/math.js");
      await settle(next.run);
      const third = say("what is here?", { conversationId });
      expect(k.conversations.getMessage(third.userMessageId)!.llm[0].content).not.toContain("changed on disk");
      await settle(third.run);
    }, 30_000);
  });
});

/**
 * Runs the tasks on the real model and reports pass or fail, tokens and time.
 *
 *   npm run bench                       every task
 *   npm run bench -- fix-bug snake      some tasks
 *   npm run bench -- --repeat 3 plan    a task several times: one run of a sampling model proves little
 */
import fs from "node:fs";
import path from "node:path";
import { Kernel } from "../src/server/kernel";
import { config } from "../src/server/config";
import { tmp } from "../test/fixture";
import { seen, TASKS, type Result, type Task, type Tool } from "./tasks";

const LIMIT_MS = 12 * 60_000;
const args = process.argv.slice(2);
const at = args.indexOf("--repeat");
const repeat = at >= 0 ? Number(args.splice(at, 2)[1]) : 1;
const chosen = args.length ? TASKS.filter((t) => args.includes(t.id)) : TASKS;
const out = path.join(config.root, "bench", "results");
fs.mkdirSync(out, { recursive: true });
const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-");

interface Row {
  id: string;
  ok: boolean;
  why: string;
  secs: number;
  steps: number;
  prompt: number;
  cached: number;
  written: number;
  tools: string;
}

async function once(t: Task): Promise<{ row: Row; log: unknown }> {
  const k = new Kernel(tmp(), undefined, () => {});
  k.settings.change({ "skills.claude": false });
  await k.provider.probe();
  if (!k.provider.status.online) throw new Error(`no model at ${config.llm.baseUrl}`);
  seen.added = [];
  k.connectors.addCustom = async (o) => (seen.added.push(o), { id: "bench" });
  t.before?.(k);
  const root = t.project?.() ?? "";
  const ws = root ? k.code.workspaces.open(root) : undefined;
  const t0 = Date.now();
  let conversationId: string | undefined;
  const ids: string[] = [];
  let why: string | null = null;
  const idle = () => !k.runs.active().length;
  try {
    for (const turn of typeof t.turns === "function" ? await t.turns() : t.turns) {
      // Memory is filed when a turn ends; background work of the last chat finishes first, as it would in use.
      if (turn.fresh) conversationId = undefined;
      const s = k.startChat({ text: turn.text, images: turn.images, conversationId, ...(conversationId || !ws ? {} : { workspaceId: ws.id, permission: t.permission ?? "acceptEdits" }) });
      conversationId = s.conversationId;
      if (!ids.includes(conversationId)) ids.push(conversationId);
      const run = k.runs.get(s.runId)!;
      while (!run.done) {
        if (Date.now() - t0 > LIMIT_MS) {
          run.cancel();
          throw new Error(`took longer than ${LIMIT_MS / 60_000} minutes`);
        }
        for (const p of run.draft.parts) if (p.type === "tool" && p.status === "waiting") run.respond(p.id, p.ask?.kind === "plan" ? "allow:acceptEdits" : p.ask?.kind === "approval" ? "allow" : (p.ask?.options[0] ?? "Decide yourself"));
        await new Promise((r) => setTimeout(r, 100));
      }
      if (run.draft.error) throw new Error(run.draft.error);
    }
    if (t.wake) {
      const until = Date.now() + 90_000;
      const count = () => k.conversations.view(conversationId!, null)!.messages.length;
      while ((count() < 4 || !idle()) && Date.now() < until) await new Promise((r) => setTimeout(r, 200));
    }
  } catch (e) {
    why = (e as Error).message;
  }
  const messages = ids.flatMap((id) => k.conversations.view(id, null)!.messages);
  const answers = messages.filter((m) => m.role === "assistant");
  const textOf = (m: (typeof answers)[number]) => m.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("\n");
  const tools = answers.flatMap((m) => m.parts.filter((p): p is Tool => p.type === "tool"));
  const result: Result = { last: answers.length ? textOf(answers.at(-1)!) : "", text: answers.map(textOf).join("\n"), tools, root, k, conversationId: conversationId! };
  const secs = Math.round((Date.now() - t0) / 1000);
  try {
    why ??= await t.check(result);
  } catch (e) {
    why = `check broke: ${(e as Error).message.slice(0, 300)}`;
  }
  const sum = (f: "promptTokens" | "cachedTokens" | "completionTokens") => answers.reduce((n, m) => n + (m.meta.usage?.[f] ?? 0), 0);
  const llm = ids.flatMap((id) => k.conversations.all(id).map((m) => m.llm));
  const row: Row = { id: t.id, ok: !why, why: why ?? "", secs, steps: llm.flat().filter((m) => m.role === "assistant").length, prompt: sum("promptTokens"), cached: sum("cachedTokens"), written: sum("completionTokens"), tools: tools.map((x) => (x.status === "done" ? x.name : `${x.name}!`)).join(" ") };
  // Titles and memory notes use the same slot: they must not run into the next task's time.
  for (const until = Date.now() + 60_000; k.jobs.size() && Date.now() < until; ) await new Promise((r) => setTimeout(r, 200));
  k.stop();
  return { row, log: { task: t.id, why, root, llm } };
}

const rows: Row[] = [];
const logs: unknown[] = [];
for (const t of chosen)
  for (let i = 0; i < repeat; i++) {
    const { row, log } = await once(t);
    rows.push(row);
    logs.push(log);
    console.log(`${row.ok ? "pass" : "FAIL"}  ${row.id.padEnd(12)} ${String(row.secs).padStart(4)} s  ${String(row.steps).padStart(2)} steps  read ${String(row.prompt - row.cached).padStart(6)} of ${String(row.prompt).padStart(7)}  wrote ${String(row.written).padStart(6)}  ${row.tools}${row.why ? `\n      ${row.why}` : ""}`);
    fs.writeFileSync(path.join(out, `${stamp}.json`), JSON.stringify({ model: config.llm.baseUrl, rows, logs }, null, 1));
  }
const passed = rows.filter((r) => r.ok).length;
console.log(`\n${passed} of ${rows.length} passed, ${Math.round(rows.reduce((n, r) => n + r.secs, 0) / 60)} min, ${rows.reduce((n, r) => n + r.written, 0)} tokens written. Details: bench/results/${stamp}.json`);
process.exit(passed === rows.length ? 0 : 1);

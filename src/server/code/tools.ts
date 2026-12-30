import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { unifiedDiff } from "../../shared/diff";
import { clip } from "../tools/registry";
import { defineTool, type CodeCtx, type ToolCtx, type ToolDef } from "../tools/types";
import { webFetch, webSearch } from "../tools/web";
import { askUser, memorySearch, readBlob } from "../tools/misc";
import { previewTool } from "./preview-tool";
import { skillTool } from "../skills/tool";
import { IMAGE_FILE } from "../store/images";
import { toolSearch, useTool } from "../connectors/tools";
import { runShell } from "./shell";
import { findFiles, grep } from "./search";
import { applyEdit, fold, groupHits, hashText, readText, writeText } from "./text";

const code = (ctx: ToolCtx): CodeCtx => {
  if (!ctx.code) throw new Error("this tool only works in code mode");
  return ctx.code;
};
const plural = (n: number, s: string) => `${n.toLocaleString("en-US")} ${s}${n === 1 ? "" : s.endsWith("ch") ? "es" : "s"}`;

const READ_LINES = 600;
const READ_CHARS = 24_000;

/** CLAUDE.md files of the folders between the project root and a file, each given once per conversation. */
function folderInstructions(c: CodeCtx, abs: string): string {
  const out: string[] = [];
  for (let dir = path.dirname(abs); dir.length > c.ws.root.length; dir = path.dirname(dir)) {
    if (c.instructed.has(dir)) continue;
    c.instructed.add(dir);
    const f = c.ws.instructionFile(dir);
    if (f && f !== abs) out.unshift(`<system-reminder>\nInstructions for files in ${path.relative(c.ws.root, dir).split(path.sep).join("/")}/ (${path.basename(f)}):\n${fs.readFileSync(f, "utf8").slice(0, 6000)}\n</system-reminder>`);
  }
  return out.length ? `\n\n${out.join("\n")}` : "";
}

export const readTool = defineTool({
  name: "Read",
  description: `Read a text file (as "number<tab>text", up to ${READ_LINES} lines) or look at an image.`,
  schema: z.object({
    file_path: z.string().min(1),
    offset: z.number().int().min(1).optional().describe("First line"),
    limit: z.number().int().min(1).max(3000).optional().describe("Lines"),
  }),
  parallel: true,
  noOffload: true,
  async run({ file_path, offset, limit }, ctx) {
    const c = code(ctx);
    const { abs, rel } = c.ws.resolve(file_path);
    if (!fs.existsSync(abs)) throw new Error(`${rel} does not exist`);
    if (IMAGE_FILE.test(rel)) {
      const id = ctx.services.images.put(fs.readFileSync(abs), ctx.conversationId, rel);
      const sees = ctx.services.vision();
      return { content: sees ? `${rel} is shown after the results.` : `${rel} is an image, which the loaded model cannot see. The user sees it in the app.`, images: sees ? [id] : undefined, view: { path: rel, summary: rel, images: [id] } };
    }
    const { text } = readText(abs, rel);
    c.reads.set(rel, hashText(text));
    const lines = text.replace(/\n$/, "").split("\n");
    const from = (offset ?? 1) - 1;
    if (from >= lines.length) throw new Error(`${rel} has only ${lines.length} lines`);
    let body = "";
    let n = from;
    const stop = Math.min(lines.length, from + (limit ?? READ_LINES));
    while (n < stop) {
      const line = `${n + 1}\t${lines[n].length > 2000 ? `${lines[n].slice(0, 2000)}… (line cut)` : lines[n]}\n`;
      if (body && body.length + line.length > READ_CHARS) break;
      body += line;
      n++;
    }
    const more = n < lines.length ? `[Lines ${from + 1}-${n} of ${lines.length}]` : "";
    // The same lines a second time cost the context twice. If the model insists, it gets them.
    const hash = hashText(text);
    const old = c.shown.get(rel);
    if (old && old.hash === hash && old.from <= from && old.to >= n && ctx.stillShown(old.callId)) {
      c.shown.delete(rel);
      return { content: `${rel} is unchanged since you read these lines above.`, view: { path: rel, summary: `${rel}, unchanged` } };
    }
    c.shown.set(rel, { hash, from, to: n, callId: ctx.toolCallId });
    return {
      content: (text === "" ? "(the file is empty)" : body + more) + folderInstructions(c, abs),
      view: { path: rel, summary: from > 0 || more ? `${rel}, lines ${from + 1}–${n}` : `${rel}, ${plural(lines.length, "line")}` },
    };
  },
});

function changed(rel: string, before: string, after: string, verb: string, note?: string) {
  const d = unifiedDiff(before, after);
  let content = `${verb} ${rel} (+${d.added} -${d.removed}).${note ? ` Note: ${note}.` : ""}`;
  if (rel.endsWith(".json") && after.trim())
    try {
      JSON.parse(after);
    } catch (e) {
      if (!/(?:^|\/)(?:tsconfig[^/]*|jsconfig|\.eslintrc|settings)\.json$/.test(rel)) content += ` Warning: the file is no longer valid JSON: ${(e as Error).message}`;
    }
  return { content, view: { path: rel, summary: rel, diff: d.patch.slice(0, 60_000), added: d.added, removed: d.removed } };
}

/** The change an Edit or Write call would make, without making it: what the approval card shows. */
export function previewChange(tool: string, args: Record<string, unknown>, c: CodeCtx): { path: string; diff: string } | null {
  try {
    const { abs, rel } = c.ws.resolve(String(args.file_path));
    const before = fs.existsSync(abs) ? readText(abs, rel).text : "";
    const after = tool === "Write" ? String(args.content) : applyEdit(before, String(args.old_string), String(args.new_string), !!args.replace_all).text;
    return { path: rel, diff: unifiedDiff(before, after).patch.slice(0, 60_000) };
  } catch {
    return null;
  }
}

export const editTool = defineTool({
  name: "Edit",
  description:
    "Replace text in a file. old_string is the exact current text without line numbers, just long enough to be unique.",
  schema: z.object({
    file_path: z.string().min(1),
    old_string: z.string().min(1),
    new_string: z.string(),
    replace_all: z.boolean().optional(),
  }),
  noOffload: true,
  async run(raw, ctx) {
    const { file_path, old_string, new_string, replace_all } = ctx.services.vault.expand(raw);
    const c = code(ctx);
    const { abs, rel } = c.ws.resolve(file_path);
    c.ws.assertWritable(abs, rel);
    if (!fs.existsSync(abs)) throw new Error(`${rel} does not exist. Create it with Write.`);
    const f = readText(abs, rel);
    const r = applyEdit(f.text, old_string, new_string, !!replace_all);
    await c.checkpoint();
    writeText(abs, { ...f, text: r.text });
    c.reads.set(rel, hashText(r.text));
    return changed(rel, f.text, r.text, r.count > 1 ? `Replaced ${r.count} occurrences in` : "Edited", r.note);
  },
});

export const writeTool = defineTool({
  name: "Write",
  description: "Create a file or replace it completely. Read an existing one first; to change a part, use Edit.",
  schema: z.object({ file_path: z.string().min(1), content: z.string().max(400_000) }),
  noOffload: true,
  async run(raw, ctx) {
    const { file_path, content } = ctx.services.vault.expand(raw);
    const c = code(ctx);
    const { abs, rel } = c.ws.resolve(file_path);
    c.ws.assertWritable(abs, rel);
    const text = content.replace(/\r\n/g, "\n");
    const old = fs.existsSync(abs) ? readText(abs, rel) : null;
    if (old) {
      const seen = c.reads.get(rel);
      if (!seen) throw new Error(`${rel} already exists. Read it before replacing it, or use Edit.`);
      if (seen !== hashText(old.text)) throw new Error(`${rel} changed since you read it. Read it again first.`);
      if (old.text === text) return { content: `${rel} already has exactly this content.`, view: { path: rel, summary: `${rel}, no change` } };
    }
    await c.checkpoint();
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    writeText(abs, { text, crlf: old ? old.crlf : /\.(?:bat|cmd)$/i.test(rel), bom: old?.bom ?? false });
    c.reads.set(rel, hashText(text));
    return changed(rel, old?.text ?? "", text, old ? "Replaced" : "Created");
  },
});

export const globTool = defineTool({
  name: "Glob",
  description: 'Find files by name, newest first, e.g. "src/**/*.ts".',
  schema: z.object({ pattern: z.string().min(1).max(300), path: z.string().optional() }),
  parallel: true,
  noOffload: true,
  async run({ pattern, path: dir }, ctx) {
    const c = code(ctx);
    const { abs, rel } = c.ws.resolve(dir ?? ".");
    if (!fs.existsSync(abs)) throw new Error(`${rel} does not exist`);
    const files = await findFiles(c.ws.root, rel, pattern, ctx.signal);
    const shown = files.slice(0, 100);
    return {
      content: files.length ? shown.join("\n") + (files.length > shown.length ? `\n[${files.length - shown.length} more; use a narrower pattern]` : "") : `No files match ${pattern}.`,
      view: { summary: `${pattern}, ${plural(files.length, "file")}`, detail: shown.join("\n") },
    };
  },
});

export const grepTool = defineTool({
  name: "Grep",
  description: 'Search file contents (ripgrep regex).',
  schema: z.object({
    pattern: z.string().min(1).max(500),
    path: z.string().optional(),
    glob: z.string().max(200).optional(),
    output: z.enum(["content", "files"]).optional(),
    ignore_case: z.boolean().optional(),
    context: z.number().int().min(0).max(10).optional().describe("Lines around each match"),
  }),
  parallel: true,
  noOffload: true,
  async run(a, ctx) {
    const c = code(ctx);
    const { abs, rel } = c.ws.resolve(a.path ?? ".");
    if (!fs.existsSync(abs)) throw new Error(`${rel} does not exist`);
    const hits = await grep(c.ws.root, { pattern: a.pattern, rel, glob: a.glob, ignoreCase: a.ignore_case, filesOnly: a.output === "files", context: a.context }, ctx.signal);
    let body = "";
    let n = 0;
    while (n < hits.length && n < 150 && body.length < 12_000) body += `${hits[n++]}\n`;
    const count = a.context ? plural(hits.length, "line") : plural(hits.length, a.output === "files" ? "file" : "match");
    return {
      content: hits.length ? groupHits(body) + (n < hits.length ? `[${hits.length - n} more; narrow the pattern, path or glob]` : "") : `No matches for ${a.pattern}.`,
      view: { summary: `${a.pattern}, ${count}`, detail: body.replaceAll("\0", ":") },
    };
  },
});

export const bashTool = defineTool({
  name: "Bash",
  description: `Run a bash command in the project folder; no interactive input, each call starts fresh. Use the file tools, not the shell, to read, search and change files. run_in_background: for what does not end by itself.`,
  schema: z.object({
    command: z.string().min(1).max(8000),
    description: z.string().max(120).optional().describe("What it does, 3 to 8 words"),
    timeout: z.number().int().min(1).max(600).optional().describe("Seconds, default 120"),
    run_in_background: z.boolean().optional(),
  }),
  noOffload: true,
  async run({ command, timeout, run_in_background }, ctx) {
    const c = code(ctx);
    const real = ctx.services.vault.forShell(command);
    await c.checkpoint();
    if (run_in_background) {
      const job = c.jobs.start(ctx.conversationId, real.command, c.ws.root, { env: real.env, label: command });
      await new Promise((r) => setTimeout(r, 1500));
      const r = c.jobs.read(job.id, ctx.conversationId)!;
      return {
        content: `${r.job.status === "running" ? `Running in the background as ${job.id}.` : `It ended at once (exit code ${r.job.exitCode}).`}${r.fresh ? `\nOutput so far:\n${clip(fold(r.fresh), ctx, "Bash", 2000, 4000)}` : ""}`,
        view: { summary: command, jobId: job.id, detail: r.fresh, exitCode: r.job.exitCode },
        error: r.job.status !== "running" && r.job.exitCode !== 0,
      };
    }
    let pending = "";
    let timer: ReturnType<typeof setTimeout> | null = null;
    const flush = () => {
      timer = null;
      if (pending) ctx.emit({ type: "CUSTOM", name: "output", value: { toolCallId: ctx.toolCallId, delta: ctx.services.vault.redact(pending).slice(-4000) } });
      pending = "";
    };
    const r = await runShell(real.command, {
      cwd: c.ws.root,
      env: real.env,
      timeoutMs: (timeout ?? 120) * 1000,
      signal: ctx.signal,
      onOutput: (d) => {
        pending = (pending + d).slice(-8000);
        timer ??= setTimeout(flush, 250);
      },
    }).finally(() => timer && clearTimeout(timer));
    const status = r.timedOut ? `Stopped after ${timeout ?? 120} s without finishing. If it is a server or watcher, use run_in_background.` : `Exit code ${r.exitCode}`;
    return {
      // Errors are usually at the end, so the tail gets most of the room.
      // What worked needs less room than what failed.
      content: `${status}\n${(r.exitCode === 0 ? clip(fold(r.output), ctx, "Bash", 1500, 3500) : clip(fold(r.output), ctx, "Bash", 3000, 8000)) || "(no output)"}`,
      view: { summary: command, detail: r.output.slice(-40_000), exitCode: r.exitCode },
      error: r.timedOut || r.exitCode !== 0,
    };
  },
});

export const bashOutputTool = defineTool({
  name: "BashOutput",
  description: "Read a background command's new output, or stop it. Do not poll: you are told when it ends, even after your reply.",
  schema: z.object({
    id: z.string(),
    wait: z.number().int().min(0).max(60).optional().describe("Seconds"),
    stop: z.boolean().optional(),
  }),
  noOffload: true,
  async run({ id, wait, stop }, ctx) {
    const c = code(ctx);
    if (!c.jobs.get(id, ctx.conversationId)) throw new Error(`there is no background command ${id}`);
    const until = Date.now() + (wait ?? 0) * 1000;
    while (Date.now() < until && !ctx.signal.aborted && c.jobs.get(id)?.status === "running") await new Promise((r) => setTimeout(r, 250));
    if (stop) c.jobs.stop(id);
    const r = c.jobs.read(id, ctx.conversationId)!;
    const state = r.job.status === "exited" ? `exited with code ${r.job.exitCode}` : r.job.status;
    return { content: `${id} (${r.job.command}): ${state}\n${clip(fold(r.fresh.trimEnd()), ctx, "BashOutput", 2000, 6000) || "(no new output)"}`, view: { summary: `${r.job.command}: ${state}`, detail: r.fresh, jobId: id } };
  },
});

export const todoTool = defineTool({
  name: "TodoWrite",
  description: "Task list the user follows, for work of three or more steps. Each call replaces it. Keep one item in_progress.",
  schema: z.object({
    todos: z.array(z.object({ content: z.string().min(1).max(160), status: z.enum(["pending", "in_progress", "completed"]) })).min(1).max(12),
  }),
  noOffload: true,
  async run({ todos }) {
    const done = todos.filter((t) => t.status === "completed").length;
    return { content: `Task list saved: ${done} of ${todos.length} done.`, view: { summary: `${done} of ${todos.length} done` } };
  },
});

export const exitPlanTool = defineTool({
  name: "ExitPlanMode",
  description: "Plan mode only: show the finished plan (files, approach, how you will check it) and ask to start.",
  schema: z.object({ plan: z.string().min(20).max(12_000) }),
  noOffload: true,
  async run(_args, ctx) {
    const c = code(ctx);
    if (c.permission() !== "plan") return { content: "Plan mode is already off. Go ahead with the work.", view: { summary: "Plan mode is off" } };
    const answer = await ctx.interrupt({ kind: "plan", question: "Start building this plan?", options: [], allowText: true });
    if (answer === "allow:acceptEdits" || answer === "allow:default") {
      c.setPermission(answer === "allow:default" ? "default" : "acceptEdits");
      return { content: "The user approved the plan. Plan mode is off: carry it out now.", view: { summary: "Plan approved", answer: "Approved" } };
    }
    const why = answer.replace(/^deny:?/, "").trim();
    return { content: `The user wants changes to the plan${why ? `: ${why}` : ". Ask what to change."} Plan mode is still on.`, view: { summary: "Changes requested", answer: why || "Not yet" } };
  },
});

/** The order is part of the cached prompt prefix and never changes at runtime. */
export const CODE_TOOLS: ToolDef[] = [readTool, editTool, writeTool, globTool, grepTool, bashTool, bashOutputTool, previewTool, todoTool, exitPlanTool, webSearch, webFetch, memorySearch, askUser, readBlob, skillTool, toolSearch, useTool] as ToolDef[];

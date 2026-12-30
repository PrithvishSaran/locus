import { z } from "zod";
import { clip } from "../tools/registry";
import { defineTool, type ToolCtx, type ToolOutput } from "../tools/types";
import type { Act, Eyes } from "./preview";

const ACTS = ["click", "type", "press", "select", "scroll"] as const;

export const previewTool = defineTool({
  name: "Preview",
  description: "Run the project's web page and see it in a browser. start: the dev server from .claude/launch.json; for a new entry give name, command and port. look: the page as text with a ref per element, its errors, and a picture, reloaded after edits. click, type, press, select, scroll use it; logs is the server's output.",
  schema: z.object({
    action: z.enum(["start", "look", ...ACTS, "logs", "stop"]),
    name: z.string().max(60).optional().describe("Which server"),
    command: z.string().max(500).optional().describe('e.g. "npm run dev"'),
    port: z.number().int().min(1).max(65535).optional(),
    path: z.string().max(1000).optional().describe('look: e.g. "/settings"'),
    size: z.enum(["desktop", "tablet", "phone"]).optional(),
    ref: z.string().max(20).optional().describe("e.g. e12"),
    text: z.string().max(5000).optional().describe("Text to type, key to press, option to select, or up/down"),
  }),
  noOffload: true,
  async run(a, ctx) {
    const c = ctx.code;
    if (!c) throw new Error("this tool only works in code mode");
    const { preview, ws } = c;
    if (a.action === "logs") {
      const log = preview.log(ws);
      return { content: log ? clip(log, ctx, "Preview", 1500, 5000) : "The server wrote nothing, or none was started here.", view: { summary: "Server output", detail: log } };
    }
    if (a.action === "stop") {
      preview.stop(ws);
      return { content: "Stopped.", view: { summary: "Stopped the preview" } };
    }
    if (a.action === "start") {
      const config = a.command ? preview.parse(a.name ?? "web", a.command, a.port ?? 3000) : preview.pick(ws, a.name);
      if (a.command) {
        await c.checkpoint();
        preview.save(ws, config);
      }
      const { url, note } = await preview.start(ws, config, ctx.conversationId, ctx.signal);
      return shown(await preview.eyes(ws), ctx, `${config.name} runs at ${url}. ${note} The user sees it in the Preview tab.`, `${config.name}, ${url}`, { path: a.path, size: a.size });
    }
    const eyes = await preview.eyes(ws);
    if (a.action === "look") return shown(eyes, ctx, "", "", { path: a.path, size: a.size });
    if (c.permission() === "plan") throw new Error("plan mode is on: you may look at the page but not use it");

    const secrets = ctx.services.vault.uses(a.text);
    if (secrets.length) {
      const answer = await ctx.interrupt({ kind: "approval", question: `Type your saved ${secrets.join(", ")} into the page?`, options: [], allowText: true, approval: { tool: "Preview", reason: `it goes to ${eyes.origin}` } });
      if (answer !== "allow") return { content: `The user declined${answer.replace(/^deny:?/, "") && ` and said: ${answer.replace(/^deny:?/, "")}`}. Nothing was typed.`, error: true, view: { summary: "Type a credential", error: "Declined" } };
    }
    await eyes.act({ kind: a.action, ref: a.ref, text: a.text === undefined ? undefined : ctx.services.vault.expand(a.text) } satisfies Act);
    const label = `${a.action} ${a.ref ?? ""} ${a.action === "click" ? "" : (a.text ?? "")}`.replace(/\s+/g, " ").trim();
    return report(eyes, ctx, `Done: ${label}.`, label, false);
  },
});

async function shown(eyes: Eyes, ctx: ToolCtx, lead: string, label: string, o: { path?: string; size?: "desktop" | "tablet" | "phone" }): Promise<ToolOutput> {
  await eyes.look(o);
  ctx.code!.looked();
  return report(eyes, ctx, lead, label, true);
}

async function report(eyes: Eyes, ctx: ToolCtx, lead: string, label: string, picture: boolean): Promise<ToolOutput> {
  const d = await eyes.describe();
  const { images, vision } = ctx.services;
  const id = picture ? images.put(await eyes.screenshot(), ctx.conversationId, `preview ${d.url}`) : undefined;
  const sees = !!id && vision();
  const wrong = d.notes.length ? `Problems since the last look:\n${d.notes.map((n) => `- ${n}`).join("\n")}` : "No console or network errors.";
  // After a click most of the page is as it was: only what is new is told.
  const fresh = picture ? null : eyes.changes(d.tree);
  eyes.told = d.tree;
  const tree = clip(fresh ?? (d.tree || "(the page is empty)"), ctx, "Preview", sees ? 5000 : 8000, 1500).replace(/<(\/?)page_content/gi, "<$1page-content");
  return {
    content: `${lead ? `${lead}\n` : ""}Page ${d.url}, "${d.title}". ${wrong}${sees ? "\nThe picture follows the results." : ""}\n<page_content${fresh === null ? "" : ' only="what changed"'}>\n${tree}\n</page_content>`,
    images: sees ? [id] : undefined,
    view: { summary: label || `${d.url}${d.notes.length ? `, ${d.notes.length} ${d.notes.length === 1 ? "problem" : "problems"}` : ""}`, detail: `${wrong}\n\n${d.tree.slice(0, 20_000)}`, images: id ? [id] : undefined },
  };
}

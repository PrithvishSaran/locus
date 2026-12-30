import { z } from "zod";
import { defineTool, type ToolCtx } from "./types";
import { ARTIFACT_KINDS } from "../../shared/protocol";

/** The document meant by an id, a title, or nothing at all (the one changed last). People say "the plan", and so does the model. */
function meant(ctx: ToolCtx, ref: string | undefined) {
  const { artifacts } = ctx.services;
  const exact = ref ? artifacts.get(ref) : undefined;
  if (exact) return exact;
  const mine = artifacts.list(ctx.conversationId).sort((a, b) => b.updatedAt - a.updatedAt);
  const plain = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  const named = ref ? mine.filter((a) => plain(a.title) === plain(ref)) : mine;
  const hit = named[0] ?? (mine.length === 1 ? mine[0] : undefined);
  if (!hit) throw new Error(mine.length ? `there is no document ${ref}. There are: ${mine.map((a) => `${a.id} "${a.title}"`).join(", ")}` : "there is no document in this conversation yet");
  return hit;
}

/** What a text is, when the model forgot to say or used a word of its own. */
export function kindOf(content: string): string {
  if (/^\s*(?:<!--[\s\S]*?-->\s*)?(?:<!doctype html|<html\b)/i.test(content)) return "html";
  return /^\s*(?:<\?xml[^>]*>\s*)?<svg\b/i.test(content) ? "svg" : "markdown";
}

export const artifactCreate = defineTool({
  name: "artifact_create",
  mend: (raw) => (typeof raw.content === "string" && !(ARTIFACT_KINDS as unknown[]).includes(raw.kind) ? { ...raw, kind: kindOf(raw.content) } : raw),
  description:
    "Create something the user will keep: document, slides, sheet (CSV), web page, SVG, long code. They can download it as Word, PowerPoint or Excel. Do not repeat its content afterwards.",
  schema: z.object({
    title: z.string().min(1).max(120),
    kind: z.enum(ARTIFACT_KINDS as [string, ...string[]]),
    language: z.string().max(30).optional(),
    content: z.string().min(1).max(200000),
  }),
  noOffload: true,
  async run(a, ctx) {
    const art = ctx.services.artifacts.create({
      conversationId: ctx.conversationId,
      title: a.title,
      kind: a.kind as (typeof ARTIFACT_KINDS)[number],
      language: a.language ?? null,
      content: a.content,
      messageId: ctx.messageId,
    });
    const ref = { id: art.id, title: art.title, kind: art.kind, version: art.version };
    ctx.emit({ type: "CUSTOM", name: "artifact", value: ref });
    const lines = a.content.split("\n").length;
    return {
      content: `Created the document "${art.title}" with id ${art.id} (${lines} lines). Change it with artifact_edit.`,
      view: { summary: `${art.title}, version 1`, artifact: ref },
    };
  },
});

export const artifactEdit = defineTool({
  name: "artifact_edit",
  shown: ["id", "edits"],
  description:
    "Change an artifact by exact replacements, applied in order. Each old must match the current text exactly once, spacing included.",
  schema: z.object({
    id: z.string().optional().describe("Default: the latest document"),
    edits: z
      .array(z.object({ old: z.string().min(1), new: z.string() }))
      .min(1)
      .max(30),
    note: z.string().max(200).optional().describe("What changed"),
  }),
  noOffload: true,
  async run({ id, edits, note }, ctx) {
    const art = ctx.services.artifacts.edit(meant(ctx, id).id, edits, note ?? null, ctx.messageId);
    const ref = { id: art.id, title: art.title, kind: art.kind, version: art.version };
    ctx.emit({ type: "CUSTOM", name: "artifact", value: ref });
    return { content: `Applied ${edits.length} edit(s) to ${art.id}: now version ${art.version}.`, view: { summary: `${art.title}, version ${art.version}${note ? `: ${note}` : ""}`, artifact: ref } };
  },
});

export const artifactRead = defineTool({
  name: "artifact_read",
  description: "Read an artifact, by default its current version.",
  schema: z.object({ id: z.string().optional(), version: z.number().int().min(1).optional() }),
  parallel: true,
  async run({ id, version }, ctx) {
    const art = meant(ctx, id);
    const v = ctx.services.artifacts.content(art.id, version);
    if (!v) throw new Error(`"${art.title}" has no version ${version}`);
    return { content: `Document ${art.id} "${art.title}" (${art.kind}${art.language ? `, ${art.language}` : ""}), version ${v.version}:\n${v.content}`, view: { summary: `${art.title}, version ${v.version}` } };
  },
});

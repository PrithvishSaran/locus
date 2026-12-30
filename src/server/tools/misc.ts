import { z } from "zod";
import { clip } from "./registry";
import { defineTool } from "./types";
import { askOptions, SKIPPED } from "../../shared/ask";
import { MEMORY_KINDS, type MemoryKind, type TranscriptRole } from "../../shared/protocol";

const saidBy = (r: { role: TranscriptRole; tool: string | null }) => ({ user: "the user", assistant: "you", call: `your ${r.tool} call`, result: `result of ${r.tool ?? "a tool"}`, event: "Locus" })[r.role];

export const memorySearch = defineTool({
  name: "memory_search",
  description:
    "Search past conversations and saved facts about the user.",
  schema: z.object({
    query: z.string().min(2).max(300).optional(),
    from: z.string().regex(/^\d{4}-\d\d-\d\d$/, "must be YYYY-MM-DD").optional().describe("YYYY-MM-DD"),
    to: z.string().regex(/^\d{4}-\d\d-\d\d$/, "must be YYYY-MM-DD").optional().describe("YYYY-MM-DD"),
    open: z.string().max(60).optional(),
  }),
  shown: ["query"],
  parallel: true,
  noOffload: true,
  async run({ query, from, to, open }, ctx) {
    const { memory, history, transcript } = ctx.services;
    const day = (t: number) => new Date(t).toLocaleDateString("sv-SE");
    // This conversation's own record is no memory across chats, so it is searched even when that is off.
    if (open && /^r\d+$/.test(open)) {
      const r = transcript.get(Number(open.slice(1)));
      if (r?.conversationId !== ctx.conversationId) throw new Error(`there is no message ${open} in this conversation`);
      return { content: clip(`[${open}] ${saidBy(r)}, ${day(r.createdAt)}:\n${r.text}`, ctx, "memory_search", 9000, 2500), view: { summary: `An earlier message, ${saidBy(r)}` } };
    }
    // Only what the model no longer has in front of it, because it was summarized or cleared.
    const earlier = query && !from && !to ? transcript.lookUp(query, ctx.conversationId, ctx.messageId, (r) => (r.role === "call" ? ctx.stillShown(r.callId!) : ctx.inContext(r.passage))) : [];
    const here = earlier.length ? [`Earlier in this conversation, word for word (open: "r…" reads one in full):\n${earlier.map((r) => `[r${r.id}] ${saidBy(r)}\n${r.passage}`).join("\n\n")}`] : [];
    if (ctx.incognito || !memory.enabled()) {
      if (here.length) return { content: here[0], view: { summary: `${query}, ${earlier.length} earlier in this chat`, detail: here[0] } };
      return { content: "Memory is off for this chat.", view: { summary: "Memory off" } };
    }
    if (open) {
      const e = history.get(open);
      if (!e || e.projectId !== ctx.projectId) throw new Error(`there is no exchange ${open}`);
      const { before, after } = history.around(e);
      return {
        content: clip(`${day(e.createdAt)}, "${e.title ?? "untitled"}"\nUser: ${e.asked}\n\nAssistant: ${e.answered}`, ctx, "memory_search", 9000, 2500) + `\n${before ? `[before it: ${before.id}] ` : ""}${after ? `[after it: ${after.id}]` : ""}`,
        view: { summary: `${e.title ?? "A conversation"}, ${day(e.createdAt)}` },
      };
    }
    if (!query) throw new Error("give a query, or the id of an exchange to open");
    const facts = from || to ? [] : memory.search(query, { limit: 6, scope: ctx.memoryScope });
    const start = from ? new Date(`${from}T00:00:00`).getTime() : undefined;
    const end = to ? new Date(`${to}T23:59:59.999`).getTime() : undefined;
    const past = history.search(query, { limit: 5, workspaceId: ctx.workspaceId, projectId: ctx.projectId, exclude: ctx.conversationId, from: start, to: end, vector: await history.queryVector(query) }).sort((a, b) => b.createdAt - a.createdAt);
    if (!facts.length && !past.length && !here.length) return { content: `Nothing in memory matches "${query}". Try other words.`, view: { summary: `${query}, no matches` } };
    const parts = [
      ...here,
      ...(facts.length ? [`Facts:\n${facts.map((m) => `[${m.id}] (${m.kind}, ${day(m.validFrom)}) ${m.content}`).join("\n")}`] : []),
      ...(past.length ? [`Past conversations, newest first (open: "id" reads one in full; from and to take YYYY-MM-DD):\n${past.map((e) => `[${e.id}] ${day(e.createdAt)}, "${e.title ?? "untitled"}"\n${e.passage}`).join("\n\n")}`] : []),
    ];
    return {
      content: parts.join("\n\n"),
      view: { summary: `${query}, ${[earlier.length && `${earlier.length} earlier in this chat`, facts.length && `${facts.length} facts`, past.length && `${past.length} conversations`].filter(Boolean).join(", ")}`, detail: parts.join("\n\n") },
    };
  },
});

export const memorySave = defineTool({
  name: "memory_save",
  description:
    "Remember a lasting fact or preference, when the user asks for it. No secrets.",
  schema: z.object({
    content: z.string().min(4).max(400),
    kind: z.enum(MEMORY_KINDS as [string, ...string[]]).optional(),
    entities: z.array(z.string()).max(8).optional(),
  }),
  shown: ["content"],
  async run({ content, kind, entities }, ctx) {
    if (ctx.incognito) return { content: "Not saved: this is an incognito chat.", view: { summary: "Incognito: not saved" } };
    if (!ctx.services.memory.enabled()) return { content: "Not saved: memory is turned off.", view: { summary: "Memory off" } };
    const m = ctx.services.memory.add({ content, kind: (kind ?? "fact") as MemoryKind, entities, importance: 3, projectId: ctx.projectId, sourceConversation: ctx.conversationId, sourceMessage: ctx.messageId });
    return m
      ? { content: `Saved as ${m.id}.`, view: { summary: `Remembered: ${m.content}` } }
      : { content: "Already remembered (an equivalent memory exists).", view: { summary: "Already remembered" } };
  },
});

/** Defined in the chats of a project whose files are too many to be read whole. */
export const projectSearch = defineTool({
  name: "project_search",
  description: "Search the files of this project. Returns the passages that fit.",
  schema: z.object({ query: z.string().min(2).max(300), max_results: z.number().int().min(1).max(12).optional() }),
  parallel: true,
  noOffload: true,
  async run({ query, max_results }, ctx) {
    if (!ctx.projectId) throw new Error("this chat is not in a project");
    const hits = ctx.services.projects.search(ctx.projectId, query, max_results ?? 6);
    if (!hits.length) return { content: `No project file has "${query}". Try other words.`, view: { summary: `${query}, no matches` } };
    const text = hits.map((h) => `[${h.file}]\n${h.text}`).join("\n\n");
    const files = new Set(hits.map((h) => h.file)).size;
    return { content: text, view: { summary: `${query}, ${hits.length} passages in ${files} ${files === 1 ? "file" : "files"}`, detail: text } };
  },
});

export const askUser = defineTool({
  name: "ask_user",
  description:
    "Let the user pick from options, and wait. For a choice that is theirs and changes the result. They can also type their own answer.",
  schema: z.object({
    question: z.string().min(3).max(300),
    options: z
      .array(z.preprocess((o) => (typeof o === "string" ? { label: o } : o), z.object({ label: z.string().min(1).max(120), description: z.string().max(240).optional().describe("What choosing it means") })))
      .max(8)
      .optional()
      .describe("2 to 6, the best one first"),
    multiple: z.boolean().optional().describe("Several may be picked"),
  }),
  noOffload: true,
  async run({ question, options }, ctx) {
    const answer = await ctx.interrupt({ question, options: askOptions(options).map((o) => o.label), allowText: true });
    if (answer === SKIPPED) return { content: "The user skipped the question. Go on with your best assumption and say what it is.", view: { summary: question, answer: "Skipped" } };
    return { content: `The user answered: ${answer}`, view: { summary: question, answer } };
  },
});

export const readBlob = defineTool({
  name: "read_blob",
  description: "Read more of a result that was cut.",
  schema: z.object({
    id: z.string(),
    offset: z.number().int().min(0).optional(),
    length: z.number().int().min(100).max(8000).optional(),
  }),
  shown: ["id", "offset"],
  noOffload: true,
  parallel: true,
  async run({ id, offset, length }, ctx) {
    const b = ctx.services.blobs.get(id);
    if (!b) throw new Error(`no stored result ${id}`);
    const start = offset ?? 0;
    const end = Math.min(b.content.length, start + (length ?? 6000));
    return {
      content: `${id} [${start}–${end} of ${b.content.length}]:\n${b.content.slice(start, end)}${end < b.content.length ? `\n[Continue with offset ${end}.]` : ""}`,
      view: { summary: `${b.label}: characters ${start}–${end} of ${b.content.length}` },
    };
  },
});

import { z } from "zod";
import { clip } from "../tools/registry";
import { defineTool } from "../tools/types";
import { rankText } from "../skills/rank";
import { describeOwn, findOwn, ownAsTool, OWN_PREFIX, OWN_TOOLS, runOwn, searchOwn } from "../setup/tools";
import { coerce, defineAs, defineTools, schemaOf, slimSchema, toolsBlock } from "../tools/define";
import type { ToolDef } from "../tools/types";
import type { FoundTool } from "./manager";

function rank(all: FoundTool[], query: string): FoundTool[] {
  const exact = all.filter((t) => query.split(/[\s,]+/).some((q) => q === t.qualified || q === t.tool.name));
  if (exact.length) return exact.slice(0, 6);
  return rankText(all, query, (t) => ({ name: `${t.row.name} ${t.row.slug} ${t.tool.name} ${t.tool.title ?? ""}`, body: t.tool.description ?? "" }))
    .slice(0, 6)
    .map((r) => r.item);
}

const describe = (t: FoundTool) => toolsBlock([defineAs(t.qualified, (t.tool.description ?? "").replace(/\s+/g, " ").trim().slice(0, 400), slimSchema(t.tool.inputSchema, 160))]);

export const toolSearch = defineTool({
  name: "ToolSearch",
  description: "Find tools of the user's connected apps, skills, and locus.* tools (Locus's settings, connecting apps and MCP servers, installing skills).",
  schema: z.object({ query: z.string().min(1).max(200).describe("What you want to do") }),
  parallel: true,
  noOffload: true,
  async run({ query }, ctx) {
    const { connectors, skills } = ctx.services;
    const all = connectors.all();
    const apps = rank(all, query).slice(0, 4);
    const own = searchOwn(query);
    const named = ctx.unlisted.filter((t) => new RegExp(`\\b${t.name}\\b`, "i").test(query));
    const built = named.length ? named : apps.length || own.length ? [] : rankText(ctx.unlisted, query, (t) => ({ name: t.name.replace(/_/g, " "), body: t.description })).slice(0, 2).map((r) => r.item);
    const found = skills.search(query.replace(/\bskills?\b/gi, ""), ctx.code?.skills ?? [], !!ctx.code).filter((r) => r.nameHits || r.hits > 1);
    const best = found.filter((r) => r.score >= found[0].score * 0.4).slice(0, apps.length || own.length || built.length ? 3 : 6).map((r) => r.item);
    if (!apps.length && !own.length && !built.length && !best.length) {
      const names = [...new Set(all.map((t) => t.row.name))].join(", ");
      return { content: `Nothing matches "${query}". Connected apps: ${names || "none; the user can add some under Plugins"}.`, view: { summary: `${query}, no matches` } };
    }
    const defined = [...apps.map(describe), ...own.map((t) => defineTools([ownAsTool(t)])), ...(built.length ? [defineTools(built)] : [])].join("\n").replaceAll("\n</tools>\n<tools>", "");
    const parts = [
      ...(defined ? [`${defined}\n${"Run with UseTool."}`] : []),
      ...(best.length ? [`Skills, to load with Skill:\n${best.map((s) => `- ${s.name}: ${s.description.slice(0, 160)}`).join("\n")}`] : []),
    ];
    return { content: parts.join("\n"), view: { summary: query, detail: [...apps.map((t) => t.qualified), ...own.map((t) => OWN_PREFIX + t.name), ...built.map((t) => t.name), ...best.map((s) => `skill ${s.name}`)].join("\n") } };
  },
});

export const useTool = defineTool({
  name: "UseTool",
  description: "Run a tool that ToolSearch found or <context> defines.",
  schema: z.object({
    tool: z.string().min(3).max(200).describe("e.g. gmail.search_threads"),
    arguments: z.looseObject({}).or(z.string()).optional(),
  }),
  noOffload: true,
  async run({ tool, arguments: raw }, ctx) {
    const { connectors, vault, images } = ctx.services;
    const all = connectors.all();
    const own = findOwn(tool);
    const built = ctx.unlisted.find((x) => x.name === tool && x.name !== "UseTool");
    const t = all.find((x) => x.qualified === tool) ?? all.filter((x) => x.tool.name === tool).find((_, __, list) => list.length === 1);
    if (!t && !own && !built) throw new Error(tool.startsWith(OWN_PREFIX) ? `there is no ${tool}. There are: ${OWN_TOOLS.map((o) => OWN_PREFIX + o.name).join(", ")}` : `there is no connected tool ${tool}. Find its exact name with ToolSearch.`);
    let args: Record<string, unknown> = {};
    try {
      const v: unknown = typeof raw === "string" ? (raw.trim() ? JSON.parse(raw) : {}) : (raw ?? {});
      if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("not an object");
      args = v as Record<string, unknown>;
    } catch {
      throw new Error(`arguments must be a JSON object. ${own ? describeOwn(own) : built ? defineTools([built]) : describe(t!)}`);
    }
    if (own) return runOwn(own, args, ctx);
    if (built) {
      const parsed = built.schema.safeParse(coerce(args, schemaOf(built)));
      if (!parsed.success) throw new Error(`invalid arguments. ${defineTools([built])}`);
      return (await ctx.before?.(built, parsed.data)) ?? built.run(parsed.data, ctx);
    }
    if (!t) throw new Error("unreachable");
    args = coerce(args, t.tool.inputSchema);
    const missing = ((t.tool.inputSchema.required as string[] | undefined) ?? []).filter((k) => !(k in args));
    if (missing.length) throw new Error(`missing ${missing.join(", ")}. ${describe(t)}`);

    const title = (t.tool.title ?? t.tool.annotations?.title ?? t.tool.name.replace(/[_-]+/g, " ")).slice(0, 80);
    const label = `${t.row.name}, ${title}`;
    if (ctx.code?.permission() === "plan" && !t.readOnly) return { content: "Not allowed: plan mode is on, so only read-only tools run.", error: true, view: { summary: label, error: "Plan mode is on" } };
    const secrets = vault.uses(args);
    if ((t.policy === "ask" && !ctx.bypass() && !connectors.mayRun(t, args, ctx.seenUrls)) || secrets.length) {
      const answer = await ctx.interrupt({
        kind: "approval",
        question: `Use ${t.row.name}: ${title}?`,
        options: [],
        allowText: true,
        approval: { tool: "UseTool", reason: secrets.length ? `your saved ${secrets.join(", ")} will be sent to this app` : t.readOnly ? "you chose to be asked for this tool" : "this can send or change things in your account", input: JSON.stringify(args, null, 2).slice(0, 20_000), rule: secrets.length ? undefined : `${title} in ${t.row.name}` },
      });
      if (answer === "always" && !secrets.length) connectors.setPolicy(t.row.id, t.tool.name, "allow");
      else if (answer !== "allow") {
        const why = answer.replace(/^deny:?/, "").trim();
        return { content: `The user declined this call${why ? ` and said: ${why}` : "."} Nothing was sent.`, error: true, view: { summary: label, error: why ? `Declined: ${why}` : "Declined" } };
      }
    }
    const r = await connectors.call(t, vault.expand(args), ctx);
    const shown: string[] = [];
    const text = (r.content ?? [])
      .map((b) => {
        if (b.type === "text") return b.text;
        if (b.type === "resource") return "text" in b.resource ? b.resource.text : `[file ${b.resource.uri}, not readable as text]`;
        if (b.type === "resource_link") return `[link: ${b.name} ${b.uri}]`;
        if (b.type === "image" && shown.length < 4)
          try {
            shown.push(images.put(Buffer.from(b.data, "base64"), ctx.conversationId, `${t.tool.name} result`));
            return ctx.services.vision() ? "[image, shown after the results]" : "[image, which the loaded model cannot see; the user can]";
          } catch {
            // not an image the browser or the model can show
          }
        return `[${b.type}, not readable here]`;
      })
      .join("\n")
      .trim();
    const body = (text || (r.structuredContent ? JSON.stringify(r.structuredContent) : "(empty result)")).replace(/<(\/?)untrusted_app_content/gi, "<$1app_content");
    return {
      content: `<untrusted_app_content app="${t.row.name.replace(/"/g, "'")}" tool="${t.tool.name}">\n${clip(body, ctx, "UseTool", 9000, 2500)}\n</untrusted_app_content>${r.isError ? `\nThe tool reported an error. ${describe(t)}` : ""}`,
      error: !!r.isError,
      images: ctx.services.vision() ? shown : undefined,
      view: { summary: label, images: shown.length ? shown : undefined, detail: `${JSON.stringify(args, null, 2)}\n\n${body.slice(0, 20_000)}` },
    };
  },
});

/** A connected app's tool under its own name ("gmail.search_threads"), for calls that skip UseTool. */
export const appTool = (name: string): ToolDef => ({ name, description: "", schema: z.looseObject({}), noOffload: true, run: (args, ctx) => useTool.run({ tool: name, arguments: args as Record<string, unknown> }, ctx) });

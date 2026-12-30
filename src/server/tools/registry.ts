import { config } from "../config";
import { coerce, defineTools, schemaOf } from "./define";
import type { ToolCtx, ToolDef, ToolOutput } from "./types";

/** Parses, validates and runs one call. Never throws: failures become error results the model can act on. */
export async function runTool(tool: ToolDef | undefined, name: string, argsText: string, ctx: ToolCtx): Promise<ToolOutput & { args?: unknown }> {
  const { args, ...out } = await run(tool, name, argsText, ctx);
  // A saved credential that shows up in a result (a config file, a command's output) stays out of the conversation.
  return { ...ctx.services.vault.redact(out), args };
}

async function run(tool: ToolDef | undefined, name: string, argsText: string, ctx: ToolCtx): Promise<ToolOutput & { args?: unknown }> {
  if (!tool) return { content: `Error: there is no tool named "${name}".`, error: true, view: { error: `Unknown tool ${name}` } };
  let raw: unknown;
  try {
    raw = argsText.trim() ? JSON.parse(argsText) : {};
  } catch (e) {
    return { content: `Error: the arguments were not valid JSON (${(e as Error).message}). Call ${name} again with valid arguments.`, error: true, view: { error: "Invalid JSON arguments" } };
  }
  if (tool.mend && raw && typeof raw === "object" && !Array.isArray(raw)) raw = tool.mend(raw as Record<string, unknown>);
  let parsed = tool.schema.safeParse(raw);
  // Calls to unlisted tools carry every value as text.
  if (!parsed.success && raw && typeof raw === "object") parsed = tool.schema.safeParse(coerce(raw as Record<string, unknown>, schemaOf(tool)));
  if (!parsed.success) {
    const issues = parsed.error.issues.slice(0, 6).map((i) => `${i.path.join(".") || "(arguments)"}: ${i.message}`);
    return { args: raw, content: `Error: invalid arguments for ${name}:\n- ${issues.join("\n- ")}\nFix them and call ${name} again.${ctx.unlisted.includes(tool) ? `\n${defineTools([tool])}` : ""}`, error: true, view: { error: issues.join("; ") } };
  }
  try {
    const stopped = await ctx.before?.(tool, parsed.data);
    if (stopped) return { ...stopped, args: parsed.data };
    let out = await tool.run(parsed.data, ctx);
    if (ctx.after) out = await ctx.after(tool, parsed.data, out);
    return { ...offload(tool, out, ctx), args: parsed.data };
  } catch (e) {
    if (ctx.signal.aborted) throw e;
    const msg = e instanceof Error ? e.message : String(e);
    return { args: parsed.data, content: `Error: ${msg}`, error: true, view: { error: msg } };
  }
}

/** Keeps head and tail of a long text and stores the whole of it as a blob. */
export function clip(text: string, ctx: ToolCtx, label: string, headChars: number, tailChars: number): string {
  if (text.length <= headChars + tailChars) return text;
  const id = ctx.services.blobs.put(text, ctx.conversationId, label);
  return `${text.slice(0, headChars)}\n\n[… ${text.length - headChars - tailChars} characters omitted; read_blob "${id}" has all …]\n\n${text.slice(-tailChars)}`;
}

/** Keeps a large result out of the context: head and tail stay, the whole text goes to the blob store. */
function offload(tool: ToolDef, out: ToolOutput, ctx: ToolCtx): ToolOutput {
  const limit = config.agent.offloadChars;
  if (tool.noOffload || out.content.length <= limit) return out;
  const id = ctx.services.blobs.put(out.content, ctx.conversationId, tool.name);
  const head = out.content.slice(0, Math.floor(limit * 0.6));
  const tail = out.content.slice(-Math.floor(limit * 0.2));
  const omitted = out.content.length - head.length - tail.length;
  return {
    ...out,
    content: `${head}\n\n[… ${omitted} characters omitted; read_blob "${id}" has all …]\n\n${tail}`,
  };
}

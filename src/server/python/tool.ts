import { z } from "zod";
import { clip } from "../tools/registry";
import { defineTool, type ToolCtx } from "../tools/types";
import { fileNameOf } from "../../shared/files";
import type { PyFile } from "./sandbox";

/** What the working folder starts with: the project's files, the chat's artifacts, its attachments, and files Python made before. */
function inputs(ctx: ToolCtx): PyFile[] {
  const { artifacts, files, projects } = ctx.services;
  const out = new Map<string, PyFile>();
  if (ctx.projectId) for (const f of projects.files(ctx.projectId).slice(0, 30)) out.set(f.name, { name: f.name, tag: f.id, data: () => projects.file(f.id)!.data });
  for (const a of artifacts.list(ctx.conversationId).reverse()) out.set(fileNameOf(a), { name: fileNameOf(a), tag: `${a.id}:${a.version}`, data: () => Buffer.from(artifacts.content(a.id)?.content ?? "") });
  for (const f of files.list(ctx.conversationId)) out.set(f.name, { name: f.name, tag: f.id, data: () => files.get(f.id)!.data });
  return [...out.values()].slice(-60);
}

const size = (n: number) => (n < 1000 ? `${n} B` : n < 1e6 ? `${Math.round(n / 1000)} KB` : `${(n / 1e6).toFixed(1)} MB`);

export const pythonTool = defineTool({
  name: "python",
  description:
    "Run Python in a sandbox: data, matplotlib charts, Excel, Word and PDF files. Attached files are in the working folder; files you save there and open figures go to the user. Variables are kept. No internet.",
  schema: z.object({ code: z.string().min(1).max(60_000) }),
  noOffload: true,
  async run({ code }, ctx) {
    const { python, images, files } = ctx.services;
    const r = await python.run(ctx.conversationId, code, inputs(ctx), ctx.signal, (delta) => ctx.emit({ type: "CUSTOM", name: "output", value: { toolCallId: ctx.toolCallId, delta } }));
    const shown = r.images.flatMap((b, i) => {
      try {
        return [images.put(b, ctx.conversationId, `figure ${i + 1}`)];
      } catch {
        return [];
      }
    });
    const made = r.files.map((f) => files.put(ctx.conversationId, f.name, f.data, "python"));
    const lines = [
      ...(r.restarted ? ["(Python was restarted since the last call: variables from before are gone, files are kept.)"] : []),
      ...(r.output.trim() ? [r.output.trimEnd()] : []),
      ...(r.value ? [r.value] : []),
      ...(r.error ? [r.error] : []),
      ...(shown.length ? [`[${shown.length === 1 ? "The figure is" : `${shown.length} figures are`} shown to the user.]`] : []),
      ...(made.length ? [`[Given to the user: ${made.map((f) => `${f.name} (${size(f.size)})`).join(", ")}]`] : []),
      ...(r.skipped.length ? [`[Too large or too many to hand over: ${r.skipped.join(", ")}]`] : []),
    ];
    const last = (r.error ? r.error.split("\n").at(-1)! : r.value || r.output.trim().split("\n").at(-1) || "").trim();
    return {
      content: clip(lines.join("\n") || "(no output)", ctx, "python", 5000, 2500),
      error: !!r.error,
      view: {
        summary: r.error ? undefined : last ? `→ ${last.slice(0, 80)}${last.length > 80 ? "…" : ""}` : `${(r.ms / 1000).toFixed(1)} s`,
        error: r.error ? last.slice(0, 300) : undefined,
        detail: `${code.trim()}\n\n# ${(r.ms / 1000).toFixed(1)} s\n${[r.output.trimEnd(), r.value, r.error].filter(Boolean).join("\n").slice(0, 20_000)}`,
        images: shown.length ? shown : undefined,
        files: made.length ? made : undefined,
      },
    };
  },
});

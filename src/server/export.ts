import { strToU8, zipSync } from "fflate";
import type { ConversationView, Part } from "../shared/protocol";
import { fileNameOf } from "../shared/files";
import type { Kernel } from "./kernel";

function part(p: Part): string {
  if (p.type === "text" || p.type === "steer") return p.text;
  if (p.type !== "tool") return "";
  const r = p.result;
  const sources = r?.sources?.map((s) => `  - [${s.title.replace(/[[\]]/g, "")}](${s.url})`).join("\n");
  return `> *${p.name}${r?.summary ? `: ${r.summary.replace(/\s+/g, " ")}` : ""}*${sources ? `\n\n${sources}` : ""}`;
}

/** The branch of a chat that is shown, as a document. */
export function markdownOf(v: ConversationView): string {
  const turns = v.messages.map((m) => `## ${m.role === "user" ? "You" : "Locus"}\n\n${m.parts.map(part).filter(Boolean).join("\n\n")}`);
  return `# ${v.conversation.title ?? "Chat"}\n\n${new Date(v.conversation.createdAt).toLocaleString("sv-SE")}\n\n${turns.join("\n\n")}\n`;
}

/** Everything the user could want elsewhere, as a zip: no credentials, and no incognito chats. */
export function exportAll(k: Kernel): Uint8Array {
  const out: Record<string, Uint8Array> = {};
  const add = (path: string, data: string | Uint8Array) => {
    const dot = path.lastIndexOf(".");
    let name = path;
    for (let n = 2; name in out; n++) name = `${path.slice(0, dot)} (${n})${path.slice(dot)}`;
    out[name] = typeof data === "string" ? strToU8(data) : new Uint8Array(data);
  };
  const safe = (s: string | null) => (s ?? "Untitled").replace(/[\\/:*?"<>|\u0000-\u001f]+/g, " ").trim().slice(0, 80) || "Untitled";
  const json = (x: unknown) => JSON.stringify(x, null, 2);
  const chats = (k.db.prepare("SELECT id FROM conversations WHERE incognito = 0 ORDER BY created_at").all() as { id: string }[]).flatMap(({ id }) => k.conversations.view(id, null) ?? []);
  for (const v of chats) {
    add(`chats/${safe(v.conversation.title)}.md`, markdownOf(v));
    for (const a of k.artifacts.list(v.conversation.id)) add(`artifacts/${fileNameOf(a)}`, k.artifacts.content(a.id)?.content ?? "");
  }
  add("chats.json", json(chats));
  add("memory.json", json(k.memory.list(true)));
  add("styles.json", json(k.styles.list().filter((s) => !s.preset)));
  add("instructions.md", k.instructions());
  for (const p of k.projects.list()) {
    add(`projects/${safe(p.name)}/project.json`, json(p));
    for (const f of k.projects.files(p.id)) add(`projects/${safe(p.name)}/files/${f.name}`, k.projects.file(f.id)!.data);
  }
  return zipSync(out, { level: 6 });
}

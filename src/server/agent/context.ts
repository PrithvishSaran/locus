import type { LlmMessage } from "../llm/types";
import type { StoredMessage } from "../store/conversations";
import type { FoundExchange } from "../memory/history";
import type { ScoredMemory } from "../memory/store";
import { extractUrls } from "../tools/net";

const ATTACHMENT_BUDGET = 60_000;

/**
 * The prompt for a conversation (see docs/ARCHITECTURE.md §4): the frozen system snapshot, then — when a compaction
 * checkpoint exists on the path — its summary as a second system message and only the turns after it, then each
 * message's stored `llm` form exactly as it was first sent. Nothing earlier is ever re-rendered differently.
 */
export function assemble(systemSnapshot: string, path: StoredMessage[]): LlmMessage[] {
  let start = 0;
  let summary: string | null = null;
  for (let i = path.length - 1; i >= 0; i--) {
    if (path[i].summary) {
      summary = path[i].summary;
      start = i + 1;
      break;
    }
  }
  const out: LlmMessage[] = [{ role: "system", content: systemSnapshot }];
  if (summary) out.push(summaryMessage(summary));
  for (const m of path.slice(start)) out.push(...m.llm);
  // A long code run may have folded everything before some point into a summary of its own.
  const fold = out.findLastIndex((m, i) => i > 0 && isSummary(m));
  return fold > 1 ? [out[0], ...out.slice(fold)] : out;
}

export const SUMMARY_TAG = "<earlier_conversation_summary>";
/** Tells the model where the rest is. It comes with the summary, so the fixed prompt does not carry it. */
const LOOK_UP = "The messages this replaces are kept word for word, tool results included. When a detail you need is not in the summary, search them with memory_search (names, numbers, file names, error texts) before you ask the user or guess.";
export const summaryMessage = (text: string): LlmMessage => ({ role: "system", content: `${SUMMARY_TAG}\n${text}\n</earlier_conversation_summary>\n${LOOK_UP}` });
const isSummary = (m: LlmMessage) => m.role === "system" && m.content.startsWith(SUMMARY_TAG);

/** How a user message that carries the images of tool results begins. */
export const TOOL_IMAGES = "<system-reminder>\nImages from the tool calls above";
/** What one image costs the model at most (the user's vision settings cap it), in characters of text. */
const IMAGE_CHARS = 1024 * 3.6;
export const sizeOf = (m: LlmMessage) => m.content.length + (m.role === "user" ? (m.images?.length ?? 0) * IMAGE_CHARS : 0);

const CLEARED_START = "[Old tool result cleared";
export const CLEARED = `${CLEARED_START} to save context. memory_search still finds its text by keyword; or call the tool again.]`;
/** Conversations keep the wording they were cleared with. */
export const isCleared = (content: string) => content.startsWith(CLEARED_START);

/**
 * Clears the bodies of old tool results in place, keeping the newest `keep`. Cleared in one batch, not one per step,
 * because every rewrite of earlier text costs a re-read. Returns the characters saved; does nothing for small gains.
 */
export function clearOldResults(messages: LlmMessage[], keep: number, minChars: number): number {
  // Instructions and definitions the model still works by are not output that can be fetched again.
  const names = new Map(messages.flatMap((m) => (m.role === "assistant" ? (m.tool_calls ?? []).map((c) => [c.id, c.function.name] as const) : [])));
  const results = messages.filter((m): m is Extract<LlmMessage, { role: "tool" }> => m.role === "tool" && !["Skill", "ToolSearch"].includes(names.get(m.tool_call_id) ?? ""));
  const old = results.slice(0, Math.max(0, results.length - keep)).filter((m) => m.content.length > 400);
  const saved = old.reduce((n, m) => n + m.content.length - CLEARED.length, 0);
  if (saved < minChars) return 0;
  for (const m of old) m.content = CLEARED;
  // Pictures that tools returned cost about as much as a long result: only the newest stay.
  const shots = messages.filter((m): m is Extract<LlmMessage, { role: "user" }> => m.role === "user" && !!m.images?.length && m.content.startsWith(TOOL_IMAGES));
  for (const m of shots.slice(0, -2)) {
    delete m.images;
    m.content = `${TOOL_IMAGES}\n[Old images cleared to save context.]\n</system-reminder>`;
  }
  return saved;
}

export function turnContext(opts: { now: Date; memories: ScoredMemory[]; past?: FoundExchange[]; notes?: string[]; tools?: string }): string {
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const when = opts.now.toLocaleString("en-GB", { weekday: "short", day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: tz });
  const lines = ["<context>", `time: ${when}`, ...(opts.notes ?? [])];
  if (opts.memories.length) {
    lines.push("<memory>");
    for (const m of opts.memories) lines.push(`- ${m.content} (${new Date(m.validFrom).toISOString().slice(0, 10)})`);
    lines.push("</memory>");
  }
  if (opts.past?.length) {
    lines.push("<past_conversations>");
    for (const e of opts.past) lines.push(`[${e.id}] ${new Date(e.createdAt).toLocaleDateString("sv-SE")}, "${e.title ?? "untitled"}": ${e.passage.slice(0, 700)}`);
    lines.push("</past_conversations>");
  }
  if (opts.tools) lines.push(opts.tools);
  lines.push("</context>");
  return lines.join("\n");
}

/** The user turn as the model reads it. Stored verbatim, so later prompts re-render it to the same tokens. */
export function userTurn(text: string, context: string, attachments: { name: string; text: string; bytes?: number }[] = []): string {
  let budget = ATTACHMENT_BUDGET;
  const files = attachments.map((a) => {
    if (a.bytes) return `<attachment name="${a.name.replace(/"/g, "'")}">\n[A file of ${Math.max(1, Math.round(a.bytes / 1000))} KB that is not plain text. It is in the python tool's working folder: open it there.]\n</attachment>`;
    const body = a.text.slice(0, Math.max(0, budget));
    budget -= body.length;
    const cut = body.length < a.text.length ? `\n[… truncated: ${a.text.length - body.length} more characters. In a chat, the python tool has the whole file.]` : "";
    return `<attachment name="${a.name.replace(/"/g, "'")}">\n${body}${cut}\n</attachment>`;
  });
  return [context, text.trim(), ...files].filter(Boolean).join("\n\n");
}

/** URLs the user wrote or tools returned on this path: the only ones web_fetch may open. */
export function seenUrls(path: StoredMessage[]): Set<string> {
  const set = new Set<string>();
  for (const m of path)
    for (const l of m.llm) {
      if (l.role === "user" || l.role === "tool") for (const u of extractUrls(l.content)) set.add(u);
    }
  return set;
}

export function headlineTitle(text: string): string {
  const line = text.trim().split("\n")[0].replace(/\s+/g, " ");
  if (line.length <= 48) return line || "New chat";
  const cut = line.slice(0, 48);
  return `${cut.slice(0, cut.lastIndexOf(" ") > 20 ? cut.lastIndexOf(" ") : 48)}…`;
}

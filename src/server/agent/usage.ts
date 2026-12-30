import { config } from "../config";
import type { LlmMessage } from "../llm/types";
import type { ContextPart } from "../../shared/protocol";
import { SUMMARY_TAG } from "./context";
import type { Profile } from "./profiles";

/** Shares of the window at which a conversation makes room. With automatic compaction off, only the last resort is left. */
export function limits(): { compact: number | null; clear: number; fold: number } {
  const at = config.agent.compactAt;
  if (!at) return { compact: null, clear: 0.75, fold: 0.88 };
  return { compact: at, clear: Math.max(0.2, at - 0.1), fold: Math.min(0.88, at + 0.1) };
}

/** Characters per token, measured with Qwen's tokenizer: prose, tool definitions, and what tools return. */
const PROSE = 4.2;
const SPECS = 3.38;
const MIXED = 3.6;
const IMAGE = 1024;
const PROJECT_FILE = /<project_file [\s\S]*?\n<\/project_file>/g;

const ORDER: [ContextPart["id"], string][] = [
  ["system", "Instructions"],
  ["tools", "Tools"],
  ["summary", "Summary of earlier messages"],
  ["user", "Your messages"],
  ["files", "Attachments and pictures"],
  ["answers", "Answers"],
  ["thinking", "Thinking"],
  ["calls", "Tool calls"],
  ["results", "Tool results"],
  ["skills", "Skills"],
  ["notes", "Memory and notes"],
];

/**
 * What fills the window, by kind. The model server only counts the whole prompt, so the parts are estimated from their
 * length and scaled to that count when there is one.
 */
export function contextParts(profile: Pick<Profile, "specs">, messages: LlmMessage[], measured: number | null): ContextPart[] {
  const n = Object.fromEntries(ORDER.map(([id]) => [id, 0])) as Record<ContextPart["id"], number>;
  n.tools = JSON.stringify(profile.specs).length / SPECS;
  const names = new Map<string, string>();
  messages.forEach((m, i) => {
    if (m.role === "system") {
      if (m.content.startsWith(SUMMARY_TAG)) n.summary += m.content.length / PROSE;
      else if (i === 0) {
        const own = m.content.replace(PROJECT_FILE, (x) => ((n.files += x.length / MIXED), ""));
        n.system += own.length / PROSE;
      }
      else n.notes += m.content.length / PROSE;
    } else if (m.role === "user") {
      let rest = m.content;
      const take = (rx: RegExp, id: ContextPart["id"], per: number) => {
        rest = rest.replace(rx, (x) => ((n[id] += x.length / per), ""));
      };
      take(/<attachment name="[^"]*">[\s\S]*?\n<\/attachment>/g, "files", MIXED);
      take(PROJECT_FILE, "files", MIXED);
      take(/^<context>[\s\S]*?\n<\/context>/, "notes", MIXED);
      take(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "notes", MIXED);
      n.user += rest.trim().length / PROSE;
      n.files += (m.images?.length ?? 0) * IMAGE;
    } else if (m.role === "assistant") {
      n.answers += m.content.length / PROSE;
      n.thinking += (m.reasoning_content?.length ?? 0) / PROSE;
      for (const c of m.tool_calls ?? []) {
        names.set(c.id, c.function.name);
        n.calls += (c.function.name.length + c.function.arguments.length) / MIXED;
      }
    } else n[names.get(m.tool_call_id) === "Skill" ? "skills" : "results"] += m.content.length / MIXED;
  });
  // The fixed part is known well; what the count adds or lacks belongs to the conversation.
  const fixed = n.system + n.tools;
  const talk = ORDER.reduce((s, [id]) => s + n[id], 0) - fixed;
  const scale = measured && measured > fixed && talk > 0 ? (measured - fixed) / talk : 1;
  return ORDER.map(([id, label]) => ({ id, label, tokens: Math.round(id === "system" || id === "tools" ? n[id] : n[id] * scale) })).filter((p) => p.tokens > 0);
}

export const totalOf = (parts: ContextPart[]) => parts.reduce((s, p) => s + p.tokens, 0);

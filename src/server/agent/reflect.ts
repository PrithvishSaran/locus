import { z } from "zod";
import { PROFILES, type Profile } from "./profiles";
import { learnPrompt, parseSkill, reflectionPrompt } from "./prompt";
import { MEMORY_KINDS, type Part, type Effort, type MemoryKind, type Mode } from "../../shared/protocol";
import { summaryMessage } from "./context";
import { contextParts, limits, totalOf } from "./usage";
import type { LlmMessage } from "../llm/types";
import type { Lease } from "../llm/scheduler";
import type { Kernel } from "../kernel";

/** A user turn worth mining for memories talks about the user (cheap gate: most questions are not). */
const PERSONAL = /\b(i|i'm|im|i've|i'd|my|me|mine|myself|we|our|us|remember|prefer|always|never|call me|from now on)\b/i;

const reflectionSchema = z.object({
  title: z.string().optional(),
  memories: z
    .array(
      z.object({
        content: z.string(),
        kind: z.string().optional(),
        entities: z.array(z.string()).optional(),
        importance: z.number().optional(),
        replaces: z.array(z.string()).optional(),
      }),
    )
    .optional(),
});

export function parseReflection(text: string): z.infer<typeof reflectionSchema> | null {
  const s = text.replace(/```(?:json)?/g, "");
  const a = s.indexOf("{");
  const b = s.lastIndexOf("}");
  if (a < 0 || b <= a) return null;
  try {
    const r = reflectionSchema.safeParse(JSON.parse(s.slice(a, b + 1)));
    return r.success ? r.data : null;
  } catch {
    return null;
  }
}

const OUTSIDE = new Set(["web_search", "web_fetch", "UseTool", "Preview"]);

/** Many steps, or fewer with failures on the way that were overcome; and nothing read from outside. */
export function isHard(parts: Part[]): boolean {
  const tools = parts.filter((p): p is Extract<Part, { type: "tool" }> => p.type === "tool" && p.name !== "TodoWrite");
  if (tools.some((t) => (OUTSIDE.has(t.name) || t.name.includes(".")) && t.status === "done")) return false;
  const failed = tools.filter((t) => t.status === "error").length;
  return tools.at(-1)?.status === "done" && (tools.length >= 14 || (tools.length >= 5 && failed >= 1));
}

/**
 * Post-turn background work, run as side queries forked off the conversation's exact prompt: the slot already holds
 * that prefix, so only the short instruction is read, and the next real turn still finds its prefix cached.
 * (No response_format here: Strata appends its JSON directive to the system message, which would break the prefix.)
 */
export class Reflector {
  constructor(private k: Kernel) {}

  afterTurn(conversationId: string, messageId: string, messages: LlmMessage[], effort: Effort, contextTokens: number) {
    const conv = this.k.conversations.get(conversationId);
    if (!conv) return;
    const profile = PROFILES[conv.mode];
    const lastUser = [...messages].reverse().find((m) => m.role === "user" && !m.content.startsWith("<system-reminder>"))?.content ?? "";
    const userText = lastUser.replace(/<context>[\s\S]*?<\/context>/, "");
    const needTitle = conv.title_source === "auto";
    const memoryOn = !conv.incognito && this.k.memory.enabled() && PERSONAL.test(userText);
    if (needTitle || memoryOn)
      this.k.jobs.enqueue({
        key: `reflect:${conversationId}`,
        label: memoryOn ? "Updating memory" : "Naming the chat",
        run: (lease) => this.reflect(lease, profile, conversationId, messageId, messages, effort, needTitle, memoryOn, userText),
      });
    const at = limits().compact;
    if (at && contextTokens > at * this.k.provider.status.contextLength) this.schedule(conversationId, conv.mode, messageId, messages, effort, { auto: true }, 600);
  }

  /**
   * After a hard task the model may write a skill. Not from chats the user wants forgotten, and not when pages or apps
   * were read: a text from outside could plant instructions that would then hold for every later task.
   */
  learnFrom(conversationId: string, parts: Part[], messages: LlmMessage[], effort: Effort) {
    const conv = this.k.conversations.get(conversationId);
    if (!conv || conv.incognito || !this.k.settings.learn || !this.k.memory.enabled() || !isHard(parts)) return;
    const profile = PROFILES[conv.mode];
    this.k.jobs.enqueue({
      key: `learn:${conversationId}`,
      label: "Learning from the task",
      run: async (lease) => {
        const known = this.k.skills.list().filter((s) => s.origin === "bundled" || s.origin === "installed").map((s) => s.name).slice(0, 60);
        const s = parseSkill(await this.sideQuery(lease, profile, messages, effort, learnPrompt(known), effort === "off" ? 1500 : 5000));
        if (!s) return;
        const clean = (x: string) => this.k.vault.redact(x);
        try {
          this.k.learned = { name: this.k.skills.learn(s.name, clean(s.description), clean(s.instructions)), at: Date.now() };
          this.k.log(`learned the skill ${s.name}`);
        } catch (e) {
          this.k.log(`a skill was not kept: ${(e as Error).message}`);
        }
      },
    });
  }

  async sideQuery(lease: Lease, profile: Profile, messages: LlmMessage[], effort: Effort, instruction: string, maxTokens: number, signal?: AbortSignal): Promise<string> {
    let text = "";
    const stream = this.k.provider.stream({ messages: [...messages, { role: "user", content: instruction }], tools: profile.specs, effort, maxTokens, signal: signal ? AbortSignal.any([signal, lease.signal]) : lease.signal });
    for await (const c of stream) if (c.kind === "text") text += c.text;
    return text;
  }

  private async reflect(lease: Lease, profile: Profile, conversationId: string, messageId: string, messages: LlmMessage[], effort: Effort, needTitle: boolean, memoryOn: boolean, userText: string) {
    const lastAnswer = [...messages].reverse().find((m) => m.role === "assistant" && m.content)?.content ?? "";
    const scope = this.k.memoryScope(this.k.conversations.get(conversationId)?.project_id);
    const known = memoryOn ? this.k.memory.search(`${userText}\n${lastAnswer.slice(0, 1000)}`, { limit: 10, touch: false, scope }) : [];
    const out = await this.sideQuery(lease, profile, messages, effort, reflectionPrompt({ needTitle, memoryOn, known }), effort === "off" ? 600 : 3000);
    const r = parseReflection(out);
    if (!r) {
      this.k.log(`reflection for ${conversationId}: no JSON in the answer`);
      return;
    }
    const conv = this.k.conversations.get(conversationId);
    const title = r.title?.trim().replace(/^["'“]|["'”.]$/g, "").slice(0, 80);
    if (needTitle && title && conv?.title_source === "auto") this.k.conversations.update(conversationId, { title, title_source: "model" });
    if (!memoryOn) return;
    const knownIds = new Set(known.map((m) => m.id));
    for (const m of (r.memories ?? []).slice(0, 5)) {
      const kind = (MEMORY_KINDS as string[]).includes(m.kind ?? "") ? (m.kind as MemoryKind) : "fact";
      this.k.memory.add({
        content: m.content,
        kind,
        entities: m.entities,
        importance: m.importance,
        replaces: m.replaces?.filter((id) => knownIds.has(id)),
        projectId: conv?.project_id,
        sourceConversation: conversationId,
        sourceMessage: messageId,
      });
    }
  }

  /** Conversations about to be summarized or being so, and why the last attempt of one failed. */
  readonly compacting = new Map<string, { failed: string | null }>();

  /** Replaces everything up to `messageId` by a summary in what the model reads, as soon as it has nothing better to do. */
  schedule(conversationId: string, mode: Mode, messageId: string, messages: LlmMessage[], effort: Effort, how: { auto: boolean; focus?: string }, delayMs = 0) {
    this.compacting.set(conversationId, { failed: null });
    let interrupted = 0;
    this.k.jobs.enqueue(
      {
        key: `compact:${conversationId}`,
        label: "Compacting the conversation",
        run: async (lease) => {
          try {
            await this.compact(lease, PROFILES[mode], conversationId, messageId, messages, effort, how);
            this.compacting.delete(conversationId);
          } catch (e) {
            // A message of the user comes first. The queue tries three times more, and the next reply asks again.
            if (lease.signal.aborted && ++interrupted > 3) this.compacting.delete(conversationId);
            if (!lease.signal.aborted) this.compacting.set(conversationId, { failed: e instanceof Error ? e.message : String(e) });
            throw e;
          }
        },
      },
      delayMs,
    );
  }

  private async compact(lease: Lease, profile: Profile, conversationId: string, messageId: string, messages: LlmMessage[], effort: Effort, how: { auto: boolean; focus?: string }) {
    const ask = how.focus ? `${profile.compactionPrompt}\n\nThe user asks that the summary keeps above all: ${how.focus}` : profile.compactionPrompt;
    const summary = (await this.sideQuery(lease, profile, messages, effort, ask, effort === "off" ? 2000 : 5000)).trim();
    if (summary.length < 200) throw new Error("the model gave no usable summary, so nothing was changed");
    const m = this.k.conversations.getMessage(messageId);
    if (!m) return;
    const conv = this.k.conversations.get(conversationId)!;
    const last = this.k.conversations.path(conversationId).at(-1)?.id === messageId;
    const before = (last && conv.last_prompt_tokens) || totalOf(contextParts(profile, messages, null));
    const after = totalOf(contextParts(profile, [messages[0], summaryMessage(summary)], null));
    this.k.conversations.updateMessage(messageId, { summary, meta: { ...m.meta, compacted: { at: Date.now(), before, after, ...how } } });
    // Messages that came in the meantime are still read in full; the next reply counts them.
    if (last) this.k.conversations.update(conversationId, { last_prompt_tokens: after });
    this.k.log(`compacted conversation at ${messageId}: ${before} to about ${after} tokens`);
  }
}

import type { Effort, EffortChoice } from "../../shared/protocol";

const HARD = /\b(prove|derive|debug|refactor|algorithm|optimi[sz]e|architect|design|analy[sz]e|compare|trade-?offs?|plan|strategy|calculate|estimate|why does|why is|explain how|step[- ]by[- ]step|implement|write (a|an|the) (function|program|script|class|essay|report)|research)\b/i;
const SMALL_TALK = /^(hi|hey|hello|yo|thanks|thank you|thx|ok|okay|cool|nice|great|good (morning|night|evening)|bye|lol)\b[\s!.?]*$/i;

/** A free guess at how much thinking a message needs (no model call). */
export function guessEffort(text: string): Effort {
  const t = text.trim();
  if (!t || SMALL_TALK.test(t)) return "off";
  if (t.length > 700 || /```|\$\$|\\frac|\bO\(n/.test(t) || HARD.test(t)) return "high";
  return "low";
}

export interface EffortDecision {
  effort: Effort;
  mode: "auto" | "fixed";
  /** Predicted cost of re-reading the conversation because the effort changed (ms), when it changed. */
  rereadMs: number;
  switched: boolean;
}

/**
 * The effort is the first line of Qwen4's prompt, so changing it re-reads the whole conversation. Auto mode follows
 * the message only while that re-read is cheap; once the conversation is long it keeps the effort it has.
 */
export function decideEffort(opts: {
  choice: EffortChoice | undefined;
  current: Effort;
  currentMode: "auto" | "fixed";
  text: string;
  promptTokens: number;
  prefillTps: number;
  budgetMs: number;
  firstTurn: boolean;
  /** What auto picks, when it does not depend on the message. */
  auto?: Effort;
}): EffortDecision {
  const mode = opts.choice === undefined ? opts.currentMode : opts.choice === "auto" ? "auto" : "fixed";
  const wanted: Effort = opts.choice && opts.choice !== "auto" ? opts.choice : mode === "fixed" ? opts.current : (opts.auto ?? guessEffort(opts.text));
  if (opts.firstTurn || wanted === opts.current) return { effort: wanted, mode, rereadMs: 0, switched: false };
  const rereadMs = Math.round((opts.promptTokens / Math.max(50, opts.prefillTps)) * 1000);
  if (mode === "fixed" || rereadMs <= opts.budgetMs) return { effort: wanted, mode, rereadMs, switched: true };
  return { effort: opts.current, mode, rereadMs: 0, switched: false };
}

import { config } from "../config";
import { CHAT_TOOLS, CHAT_UNLISTED } from "../tools";
import { CODE_TOOLS } from "../code/tools";
import { toToolSpec } from "../tools/define";
import { CODE_COMPACTION_PROMPT } from "../code/prompt";
import { COMPACTION_PROMPT } from "./prompt";
import type { ToolDef } from "../tools/types";
import type { ToolSpec } from "../llm/types";
import type { Mode } from "../../shared/protocol";

/** A mode of the app: which tools the model has, how long a run may go, how its context is summarized. */
export interface Profile {
  /** The definitions in every prompt. */
  specs: ToolSpec[];
  listed: Set<string>;
  /** Callable, but found only with ToolSearch. */
  unlisted: ToolDef[];
  byName: Map<string, ToolDef>;
  maxSteps(): number;
  maxTokens: number;
  compactionPrompt: string;
}

const profile = (tools: ToolDef[], unlisted: ToolDef[], rest: Pick<Profile, "maxSteps" | "maxTokens" | "compactionPrompt">): Profile => ({
  specs: tools.map(toToolSpec),
  listed: new Set(tools.map((t) => t.name)),
  unlisted,
  byName: new Map([...tools, ...unlisted].map((t) => [t.name, t])),
  ...rest,
});

export const PROFILES: Record<Mode, Profile> = {
  chat: profile(CHAT_TOOLS, CHAT_UNLISTED, { maxSteps: () => config.agent.maxSteps, maxTokens: 16_384, compactionPrompt: COMPACTION_PROMPT }),
  code: profile(CODE_TOOLS, [], { maxSteps: () => config.agent.codeMaxSteps, maxTokens: 32_768, compactionPrompt: CODE_COMPACTION_PROMPT }),
};

import { APP_GUIDE, UI_CATALOG } from "../tools/ui";
import { defineTools, isDefined } from "../tools/define";
import type { LlmMessage } from "../llm/types";
import type { Mode } from "../../shared/protocol";
import type { ToolDef } from "../tools/types";
import { OWN_TOOLS, ownAsTool } from "../setup/tools";
import { PROFILES } from "./profiles";

/**
 * What comes into a conversation only when it is about to be useful, appended to a user message: the prompt's beginning
 * never changes. Tools the model uses routinely are listed instead, in a short form: measured on Qwen4 (docs/ARCHITECTURE.md §14),
 * it does not call a tool that is only defined later in the conversation, but it does run one through UseTool.
 */
const holds = (messages: LlmMessage[], test: (text: string) => boolean) => messages.some((m) => (m.role === "user" || m.role === "tool" || m.role === "system") && test(m.content));

export function findTool(mode: Mode, name: string): ToolDef | undefined {
  const own = OWN_TOOLS.find((t) => `locus.${t.name}` === name);
  return PROFILES[mode].byName.get(name) ?? (own && ownAsTool(own));
}

/** Definitions of locus.* tools a message calls for, without the ones the conversation already has. */
export function bring(mode: Mode, names: string[], messages: LlmMessage[]): string {
  const missing = [...new Set(names)].filter((n) => !PROFILES[mode].listed.has(n) && !holds(messages, (t) => isDefined(t, n)));
  const defined = defineTools(missing.flatMap((n) => findTool(mode, n) ?? []));
  return defined && `${defined}\nRun with UseTool. They are ready: no ToolSearch needed.`;
}

const VISUAL = /\b(?:compar|versus|vs\.?\b|chart|graph|plot|table|calculator|timeline|step.by.step|dashboard|break ?down|visuali[sz]|diagram|adjust|slider|what if)/i;

const EXPLORE = /\b(?:3-?d|three\.js|simulat|game|maps?\b|itinerary|diagram|flow ?chart|animat|interactive|explorable|playground|mini.?app|svg|visuali[sz])/i;

/** What a message will probably need: definitions, the component catalog of render_ui, the guide of render_app. */
export function expect(mode: Mode, text: string, names: string[], messages: LlmMessage[]): string {
  const catalog = mode === "chat" && VISUAL.test(text) && !holds(messages, (t) => t.includes(UI_CATALOG)) ? UI_CATALOG : "";
  const guide = mode === "chat" && EXPLORE.test(text) && !holds(messages, (t) => t.includes(APP_GUIDE)) ? APP_GUIDE : "";
  return [bring(mode, names, messages), catalog, guide].filter(Boolean).join("\n");
}

export interface AskOption {
  label: string;
  description?: string;
}

/** The answer when the user would rather not choose. Nothing a user types can equal it. */
export const SKIPPED = "\u0000skipped";

/** The options of an ask_user call as far as they have arrived: the model may give texts or objects. */
export function askOptions(raw: unknown): AskOption[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  return raw.flatMap((o) => {
    const { label, description } = (typeof o === "string" ? { label: o } : (o ?? {})) as { label?: unknown; description?: unknown };
    if (typeof label !== "string" || !label.trim() || seen.has(label.trim())) return [];
    seen.add(label.trim());
    return [{ label: label.trim(), ...(typeof description === "string" && description.trim() ? { description: description.trim() } : {}) }];
  });
}

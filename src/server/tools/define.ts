import { z } from "zod";
import type { ToolSpec } from "../llm/types";
import type { ToolDef } from "./types";

type Schema = Record<string, unknown>;
const KEPT = new Set(["type", "properties", "required", "items", "enum", "const", "description", "anyOf", "oneOf"]);

/**
 * A schema without what the model does not need. Limits, patterns and formats are checked when the call arrives, and a
 * wrong call is answered with the reason, so stating them in advance only costs tokens in every prompt.
 */
export function slimSchema(s: unknown, descriptions = 200): Schema {
  const walk = (x: unknown): unknown => {
    if (Array.isArray(x)) return x.map(walk);
    if (!x || typeof x !== "object") return x;
    const out: Schema = {};
    for (const [k, v] of Object.entries(x)) {
      if (!KEPT.has(k)) continue;
      if (k === "properties") out.properties = Object.fromEntries(Object.entries(v as Schema).map(([name, p]) => [name, walk(p)]));
      else if (k === "description") out.description = String(v).replace(/\s+/g, " ").trim().slice(0, descriptions);
      else if (k === "required" && !(v as unknown[]).length) continue;
      else out[k] = k === "enum" || k === "required" || k === "const" ? v : walk(v);
    }
    // An enum of texts says its type by itself.
    if (Array.isArray(out.enum) && out.enum.every((e) => typeof e === "string")) delete out.type;
    return out;
  };
  return walk(s) as Schema;
}

export const schemaOf = (t: Pick<ToolDef, "schema">) => z.toJSONSchema(t.schema, { unrepresentable: "any" }) as Schema;

export function toToolSpec(t: Pick<ToolDef, "name" | "description" | "schema" | "shown">): ToolSpec {
  const parameters = slimSchema(schemaOf(t));
  if (t.shown) parameters.properties = Object.fromEntries(t.shown.map((k) => [k, (parameters.properties as Schema)[k]]));
  return { type: "function", function: { name: t.name, description: t.description, parameters } };
}

/** The one place that knows how a definition looks in a conversation, so it can also be found there again. */
export const defineAs = (name: string, description: string, parameters: Schema) => JSON.stringify({ type: "function", function: { name, description, parameters } });
export const isDefined = (text: string, name: string) => text.includes(`"function":{"name":"${name}"`);
export const toolsBlock = (definitions: string[]) => (definitions.length ? `<tools>\n${definitions.join("\n")}\n</tools>` : "");
export const defineTools = (tools: Pick<ToolDef, "name" | "description" | "schema">[]) =>
  toolsBlock(tools.map((t) => {
    const f = toToolSpec(t).function;
    return defineAs(f.name, f.description, f.parameters);
  }));

/** Calls to unlisted tools arrive with every value as text: this gives them the types the schema asks for. */
export function coerce(args: Record<string, unknown>, schema: Schema): Record<string, unknown> {
  const props = (schema.properties ?? {}) as Record<string, Schema>;
  const types = (p: Schema | undefined): string[] => (!p ? ["string"] : p.enum ? ["string"] : p.type ? [p.type].flat() as string[] : [...((p.anyOf ?? p.oneOf ?? []) as Schema[])].flatMap(types));
  return Object.fromEntries(
    Object.entries(args).map(([k, v]) => {
      const want = types(props[k]);
      if (typeof v !== "string" || !want.length || want.includes("string")) return [k, v];
      try {
        return [k, JSON.parse(/^(?:True|False|None)$/.test(v.trim()) ? v.trim().toLowerCase().replace("none", "null") : v)];
      } catch {
        return [k, v];
      }
    }),
  );
}

import { describe, expect, it } from "vitest";
import { parsePartialJson } from "../src/shared/partial-json";
import { evaluate, tryEvaluate, referencedNames } from "../src/shared/expr";
import { validateSurface } from "../src/shared/ui-spec";
import { applyEvent, emptyDraft } from "../src/shared/reducer";

describe("parsePartialJson", () => {
  it("parses complete documents exactly", () => {
    expect(parsePartialJson('{"a":[1,2,{"b":"c"}]}')).toEqual({ a: [1, 2, { b: "c" }] });
  });
  it("closes an open string value so streaming text shows", () => {
    expect(parsePartialJson('{"spec":{"type":"text","md":"Hello wor')).toEqual({ spec: { type: "text", md: "Hello wor" } });
  });
  it("keeps a completed value when the next key is half written", () => {
    expect(parsePartialJson('{"a":"x","b')).toEqual({ a: "x" });
    expect(parsePartialJson('{"a":"x","b":')).toEqual({ a: "x" });
  });
  it("withholds a number that may still grow", () => {
    expect(parsePartialJson('{"a":1,"b":2')).toEqual({ a: 1 });
    expect(parsePartialJson('{"a":12}')).toEqual({ a: 12 });
  });
  it("closes nested arrays", () => {
    expect(parsePartialJson('{"rows":[["a","b"],["c"')).toEqual({ rows: [["a", "b"], ["c"]] });
  });
  it("handles escapes at the cut", () => {
    expect(parsePartialJson('{"s":"a\\')).toEqual({ s: "a" });
    expect(parsePartialJson('{"s":"a\\u00')).toEqual({ s: "a" });
  });
  it("returns undefined when nothing usable arrived", () => {
    expect(parsePartialJson("")).toBeUndefined();
    expect(parsePartialJson("hmm")).toBeUndefined();
  });
});

describe("expr", () => {
  it("follows precedence and associativity", () => {
    expect(evaluate("1 + 2 * 3", {})).toBe(7);
    expect(evaluate("2 ^ 3 ^ 2", {})).toBe(512);
    expect(evaluate("-2 ^ 2", {})).toBe(-4);
    expect(evaluate("(1 + 2) * 3", {})).toBe(9);
    expect(evaluate("x > 2 ? 'big' : 'small'", { x: 3 })).toBe("big");
  });
  it("computes a loan payment", () => {
    const v = evaluate("pmt(rate/100/12, years*12, amount)", { rate: 6, years: 30, amount: 250000 }) as number;
    expect(v).toBeCloseTo(1498.88, 2);
  });
  it("reports unknown names instead of throwing at the caller", () => {
    expect(tryEvaluate("a + b", { a: 1 })).toEqual({ ok: false, error: "unknown name 'b'" });
  });
  it("lists referenced names without constants", () => {
    expect(referencedNames("pi * r ^ 2 + max(a, 2)").sort()).toEqual(["a", "r"]);
  });
  it("rejects code", () => {
    expect(tryEvaluate("constructor.constructor('x')()", {}).ok).toBe(false);
    expect(tryEvaluate("a; b", { a: 1, b: 2 }).ok).toBe(false);
  });
});

describe("validateSurface", () => {
  const calc = {
    type: "card",
    title: "Tip",
    children: [
      { type: "input", id: "bill", label: "Bill", kind: "number", value: 50 },
      { type: "input", id: "tip", label: "Tip %", kind: "slider", value: 15, min: 0, max: 30 },
      { type: "metric", label: "Total", expr: "bill * (1 + tip/100)", format: "currency" },
      { type: "button", label: "Explain", action: "prompt", prompt: "Explain a {tip}% tip" },
    ],
  };
  it("accepts a valid calculator", () => {
    const r = validateSurface(calc);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.count).toBe(5);
  });
  it("names unknown component types and their path", () => {
    const r = validateSurface({ type: "card", children: [{ type: "slider" }] });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors[0]).toContain("spec.children[0]: unknown component type \"slider\"");
  });
  it("checks formulas against input ids", () => {
    const r = validateSurface({ ...calc, children: [...calc.children, { type: "metric", label: "Bad", expr: "bil * 2" }] });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.join()).toContain("'bil' is not an input id");
  });
  it("requires https images and xRange for formula series", () => {
    const r = validateSurface({ type: "stack", children: [{ type: "image", src: "http://x.y/a.png", alt: "a" }, { type: "chart", kind: "line", series: [{ name: "s", expr: "x*2" }] }] });
    expect(r.ok).toBe(false);
  });
});

describe("reducer", () => {
  it("folds a run into parts", () => {
    const d = emptyDraft();
    const evs = [
      { type: "REASONING_MESSAGE_START" },
      { type: "REASONING_MESSAGE_CONTENT", delta: "think" },
      { type: "REASONING_MESSAGE_END" },
      { type: "TEXT_MESSAGE_START" },
      { type: "TEXT_MESSAGE_CONTENT", delta: "Hello " },
      { type: "TEXT_MESSAGE_CONTENT", delta: "there" },
      { type: "TEXT_MESSAGE_END" },
      { type: "TOOL_CALL_START", toolCallId: "t1", toolCallName: "render_ui" },
      { type: "TOOL_CALL_ARGS", toolCallId: "t1", delta: '{"spec":{"type":"text","md":"Hi' },
      { type: "TOOL_CALL_END", toolCallId: "t1", args: { spec: { type: "text", md: "Hi!" } } },
      { type: "TOOL_CALL_RESULT", toolCallId: "t1", status: "done", result: { summary: "ok" } },
      { type: "RUN_FINISHED", messageId: "m", usage: { promptTokens: 1, cachedTokens: 0, completionTokens: 1, reasoningTokens: 0, ms: 1 } },
    ] as const;
    for (const e of evs) applyEvent(d, e as never, 1000);
    expect(d.status).toBe("done");
    expect(d.parts.map((p) => p.type)).toEqual(["reasoning", "text", "tool"]);
    expect(d.parts[1]).toMatchObject({ text: "Hello there" });
    expect(d.parts[2]).toMatchObject({ status: "done", args: { spec: { md: "Hi!" } } });
  });
  it("marks unfinished tools as interrupted on error", () => {
    const d = emptyDraft();
    applyEvent(d, { type: "TOOL_CALL_START", toolCallId: "t", toolCallName: "web_search" });
    applyEvent(d, { type: "RUN_ERROR", message: "Stopped.", code: "cancelled" });
    expect(d.status).toBe("cancelled");
    expect(d.parts[0]).toMatchObject({ status: "error" });
  });
});

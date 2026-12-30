/**
 * Parses a JSON prefix as streamed by a model: closes open strings, arrays and objects and drops a trailing
 * key or value that cannot be completed yet (a half-written number, `tru`, a key without its value).
 * Returns undefined when nothing usable has arrived. A complete document parses exactly like JSON.parse.
 */
export function parsePartialJson(input: string): unknown {
  const text = input.trim();
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    // fall through to repair
  }
  const repaired = repair(text);
  if (repaired === null) return undefined;
  try {
    return JSON.parse(repaired);
  } catch {
    return undefined;
  }
}

type Frame = { kind: "obj" | "arr"; expectKey: boolean };

function repair(src: string): string | null {
  const stack: Frame[] = [];
  let out = "";
  let i = 0;
  let inString = false;
  let escape = false;
  // `safe` is the longest prefix of `out` that ends at a point where the open structures can be closed.
  let safe = "";
  let safeStack: Frame[] = [];
  const mark = () => {
    safe = out;
    safeStack = stack.map((f) => ({ ...f }));
  };

  // Skip any prose before the first { or [.
  while (i < src.length && src[i] !== "{" && src[i] !== "[") i++;
  if (i >= src.length) return null;

  for (; i < src.length; i++) {
    const c = src[i];
    if (inString) {
      out += c;
      if (escape) escape = false;
      else if (c === "\\") escape = true;
      else if (c === '"') {
        inString = false;
        const top = stack[stack.length - 1];
        // A completed string is a safe point only when it is a value, not a key.
        if (top && !(top.kind === "obj" && top.expectKey)) mark();
      }
      continue;
    }
    if (c === '"') {
      inString = true;
      out += c;
      continue;
    }
    if (c === "{" || c === "[") {
      stack.push({ kind: c === "{" ? "obj" : "arr", expectKey: c === "{" });
      out += c;
      mark();
      continue;
    }
    if (c === "}" || c === "]") {
      stack.pop();
      out += c;
      mark();
      if (stack.length === 0) return out;
      continue;
    }
    if (c === ":") {
      const top = stack[stack.length - 1];
      if (top) top.expectKey = false;
      out += c;
      continue;
    }
    if (c === ",") {
      const top = stack[stack.length - 1];
      if (top?.kind === "obj") top.expectKey = true;
      out += c;
      continue;
    }
    out += c;
    // A literal or number is complete once the next structural character arrives; mark after it below.
    if (/[\d.eE+\-a-z]/.test(c)) {
      const next = src[i + 1];
      if (next === undefined) continue;
      if (/[\s,}\]]/.test(next)) mark();
    }
  }

  // Close an open string value: keeps streaming text visible as it is written.
  if (inString) {
    const top = stack[stack.length - 1];
    const isValue = top && !(top.kind === "obj" && top.expectKey);
    if (isValue) {
      let s = out;
      if (escape) s = s.slice(0, -1);
      // Drop a dangling \u escape.
      s = s.replace(/\\u[0-9a-fA-F]{0,3}$/, "");
      return closeAll(s + '"', stack);
    }
  }
  return closeAll(trimTrailing(safe), safeStack);
}

function trimTrailing(s: string): string {
  return s.replace(/[,:\s]+$/, "");
}

// `s` ends at a safe point (see `mark`), so no key is left without its value.
function closeAll(s: string, stack: Frame[]): string {
  let out = s.replace(/,\s*$/, "");
  for (let j = stack.length - 1; j >= 0; j--) out += stack[j].kind === "obj" ? "}" : "]";
  return out;
}

/**
 * The formula language of `render_ui`: arithmetic over the surface's input values, evaluated without `eval`.
 *   numbers, "strings", true/false, identifiers (input ids, `x` in plotted series, constants pi and e)
 *   + - * / % ^(power, right-assoc)  == != < <= > >=  && || !  cond ? a : b  f(args)
 */

export type Value = number | string | boolean;
export type Env = Record<string, Value | undefined>;

type Node =
  | { k: "num"; v: number }
  | { k: "str"; v: string }
  | { k: "bool"; v: boolean }
  | { k: "id"; name: string }
  | { k: "un"; op: string; a: Node }
  | { k: "bin"; op: string; a: Node; b: Node }
  | { k: "tern"; c: Node; a: Node; b: Node }
  | { k: "call"; fn: string; args: Node[] };

type Tok = { t: "num"; v: number } | { t: "str"; v: string } | { t: "id"; v: string } | { t: "op"; v: string } | { t: "end" };

const FUNCS: Record<string, (...a: number[]) => number> = {
  min: Math.min,
  max: Math.max,
  abs: Math.abs,
  floor: Math.floor,
  ceil: Math.ceil,
  sqrt: Math.sqrt,
  pow: Math.pow,
  exp: Math.exp,
  log: Math.log,
  log10: Math.log10,
  sin: Math.sin,
  cos: Math.cos,
  tan: Math.tan,
  round: (x, d = 0) => {
    const f = 10 ** d;
    return Math.round(x * f) / f;
  },
  clamp: (x, lo, hi) => Math.min(Math.max(x, lo), hi),
  sum: (...a) => a.reduce((s, v) => s + v, 0),
  avg: (...a) => (a.length ? a.reduce((s, v) => s + v, 0) / a.length : NaN),
  /** Payment per period for a loan: rate per period, number of periods, present value. */
  pmt: (rate, n, pv) => (rate === 0 ? pv / n : (pv * rate) / (1 - (1 + rate) ** -n)),
  /** Future value of a series of equal deposits plus a present value. */
  fv: (rate, n, payment, pv = 0) =>
    rate === 0 ? pv + payment * n : pv * (1 + rate) ** n + payment * (((1 + rate) ** n - 1) / rate),
};
const CONSTS: Record<string, number> = { pi: Math.PI, e: Math.E };

export class ExprError extends Error {}

function tokenize(src: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    const num = /^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(src.slice(i));
    if (num) {
      out.push({ t: "num", v: Number(num[0]) });
      i += num[0].length;
      continue;
    }
    const id = /^[A-Za-z_][A-Za-z0-9_]*/.exec(src.slice(i));
    if (id) {
      out.push({ t: "id", v: id[0] });
      i += id[0].length;
      continue;
    }
    if (c === '"' || c === "'") {
      let j = i + 1;
      let s = "";
      while (j < src.length && src[j] !== c) {
        if (src[j] === "\\" && j + 1 < src.length) j++;
        s += src[j++];
      }
      if (j >= src.length) throw new ExprError("unterminated string");
      out.push({ t: "str", v: s });
      i = j + 1;
      continue;
    }
    const two = src.slice(i, i + 2);
    if (["==", "!=", "<=", ">=", "&&", "||", "**"].includes(two)) {
      out.push({ t: "op", v: two === "**" ? "^" : two });
      i += 2;
      continue;
    }
    if ("+-*/%^<>!?:(),".includes(c)) {
      out.push({ t: "op", v: c });
      i++;
      continue;
    }
    throw new ExprError(`unexpected character '${c}'`);
  }
  out.push({ t: "end" });
  return out;
}

const BIN: Record<string, [number, "l" | "r"]> = {
  "||": [1, "l"],
  "&&": [2, "l"],
  "==": [3, "l"],
  "!=": [3, "l"],
  "<": [4, "l"],
  "<=": [4, "l"],
  ">": [4, "l"],
  ">=": [4, "l"],
  "+": [5, "l"],
  "-": [5, "l"],
  "*": [6, "l"],
  "/": [6, "l"],
  "%": [6, "l"],
  "^": [8, "r"],
};

function parse(src: string): Node {
  const toks = tokenize(src);
  let p = 0;
  const peek = () => toks[p];
  const next = () => toks[p++];
  const expectOp = (v: string) => {
    const t = next();
    if (t.t !== "op" || t.v !== v) throw new ExprError(`expected '${v}'`);
  };

  function primary(): Node {
    const t = next();
    if (t.t === "num") return { k: "num", v: t.v };
    if (t.t === "str") return { k: "str", v: t.v };
    if (t.t === "id") {
      if (t.v === "true" || t.v === "false") return { k: "bool", v: t.v === "true" };
      const n = peek();
      if (n.t === "op" && n.v === "(") {
        next();
        const args: Node[] = [];
        if (!(peek().t === "op" && (peek() as { v: string }).v === ")")) {
          for (;;) {
            args.push(expr(0));
            const s = next();
            if (s.t === "op" && s.v === ")") break;
            if (!(s.t === "op" && s.v === ",")) throw new ExprError("expected ',' or ')'");
          }
        } else next();
        if (!(t.v in FUNCS) && t.v !== "if") throw new ExprError(`unknown function '${t.v}'`);
        return { k: "call", fn: t.v, args };
      }
      return { k: "id", name: t.v };
    }
    if (t.t === "op" && t.v === "(") {
      const e = expr(0);
      expectOp(")");
      return e;
    }
    if (t.t === "op" && (t.v === "-" || t.v === "+" || t.v === "!")) {
      // Unary binds tighter than * but looser than ^ (so -2^2 = -4).
      return { k: "un", op: t.v, a: expr(7) };
    }
    throw new ExprError(t.t === "end" ? "unexpected end" : `unexpected '${(t as { v: unknown }).v}'`);
  }

  function expr(minPrec: number): Node {
    let left = primary();
    for (;;) {
      const t = peek();
      if (t.t !== "op") break;
      if (t.v === "?" && minPrec <= 0) {
        next();
        const a = expr(0);
        expectOp(":");
        const b = expr(0);
        left = { k: "tern", c: left, a, b };
        continue;
      }
      const info = BIN[t.v];
      if (!info) break;
      const [prec, assoc] = info;
      if (prec < minPrec) break;
      next();
      const right = expr(assoc === "l" ? prec + 1 : prec);
      left = { k: "bin", op: t.v, a: left, b: right };
    }
    return left;
  }

  const root = expr(0);
  if (peek().t !== "end") throw new ExprError("unexpected trailing input");
  return root;
}

const cache = new Map<string, Node>();

export function compile(src: string): Node {
  let n = cache.get(src);
  if (!n) {
    n = parse(src);
    if (cache.size > 500) cache.clear();
    cache.set(src, n);
  }
  return n;
}

const num = (v: Value): number => (typeof v === "number" ? v : typeof v === "boolean" ? (v ? 1 : 0) : Number(v));

function ev(n: Node, env: Env): Value {
  switch (n.k) {
    case "num":
    case "str":
    case "bool":
      return n.v;
    case "id": {
      const v = env[n.name];
      if (v !== undefined) return v;
      if (n.name in CONSTS) return CONSTS[n.name];
      throw new ExprError(`unknown name '${n.name}'`);
    }
    case "un": {
      const a = ev(n.a, env);
      return n.op === "!" ? !a : n.op === "-" ? -num(a) : num(a);
    }
    case "tern":
      return ev(n.c, env) ? ev(n.a, env) : ev(n.b, env);
    case "call": {
      if (n.fn === "if") {
        if (n.args.length !== 3) throw new ExprError("if(cond, a, b) takes 3 arguments");
        return ev(n.args[0], env) ? ev(n.args[1], env) : ev(n.args[2], env);
      }
      return FUNCS[n.fn](...n.args.map((a) => num(ev(a, env))));
    }
    case "bin": {
      if (n.op === "&&") return ev(n.a, env) ? ev(n.b, env) : false;
      if (n.op === "||") return ev(n.a, env) || ev(n.b, env);
      const a = ev(n.a, env);
      const b = ev(n.b, env);
      switch (n.op) {
        case "+":
          return typeof a === "string" || typeof b === "string" ? `${a}${b}` : num(a) + num(b);
        case "-":
          return num(a) - num(b);
        case "*":
          return num(a) * num(b);
        case "/":
          return num(a) / num(b);
        case "%":
          return num(a) % num(b);
        case "^":
          return num(a) ** num(b);
        case "==":
          return a === b;
        case "!=":
          return a !== b;
        case "<":
          return num(a) < num(b);
        case "<=":
          return num(a) <= num(b);
        case ">":
          return num(a) > num(b);
        case ">=":
          return num(a) >= num(b);
      }
    }
  }
  throw new ExprError("bad expression");
}

export function evaluate(src: string, env: Env): Value {
  return ev(compile(src), env);
}

/** Evaluates and returns either the value or an error message (never throws). */
export function tryEvaluate(src: string, env: Env): { ok: true; value: Value } | { ok: false; error: string } {
  try {
    return { ok: true, value: evaluate(src, env) };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/** Names the expression reads (for validation against the surface's inputs). */
export function referencedNames(src: string): string[] {
  const names = new Set<string>();
  const walk = (n: Node) => {
    if (n.k === "id") names.add(n.name);
    else if (n.k === "un") walk(n.a);
    else if (n.k === "bin") (walk(n.a), walk(n.b));
    else if (n.k === "tern") (walk(n.c), walk(n.a), walk(n.b));
    else if (n.k === "call") n.args.forEach(walk);
  };
  walk(compile(src));
  for (const c of Object.keys(CONSTS)) names.delete(c);
  return [...names];
}

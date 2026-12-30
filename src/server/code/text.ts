import fs from "node:fs";
import { createHash } from "node:crypto";

export interface TextFile {
  /** Content with \n line endings and no BOM. */
  text: string;
  crlf: boolean;
  bom: boolean;
}

export const hashText = (s: string) => createHash("sha1").update(s).digest("hex");

export function readText(abs: string, shown: string, maxBytes = 5_000_000): TextFile {
  const st = fs.statSync(abs);
  if (st.isDirectory()) throw new Error(`${shown} is a folder. Use Glob to list files.`);
  if (st.size > maxBytes) throw new Error(`${shown} is ${Math.round(st.size / 1e6)} MB, too large to open. Use Grep to find the part you need.`);
  const buf = fs.readFileSync(abs);
  if (buf.subarray(0, 8192).includes(0)) throw new Error(`${shown} is a binary file`);
  let raw: string;
  try {
    raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buf);
  } catch {
    throw new Error(`${shown} is not UTF-8 text`);
  }
  const bom = raw.startsWith("\ufeff");
  if (bom) raw = raw.slice(1);
  const crlf = (raw.match(/\r\n/g)?.length ?? 0) > (raw.match(/(?<!\r)\n/g)?.length ?? 0);
  return { text: raw.replace(/\r\n/g, "\n"), crlf, bom };
}

export function writeText(abs: string, f: TextFile) {
  const body = f.crlf ? f.text.replace(/\n/g, "\r\n") : f.text;
  // Write beside the file, then swap: a crash never leaves half a file.
  const tmp = `${abs}.locus-${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, (f.bom ? "\ufeff" : "") + body);
    if (fs.existsSync(abs)) fs.chmodSync(tmp, fs.statSync(abs).mode);
    fs.renameSync(tmp, abs);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

const indentOf = (l: string) => /^[ \t]*/.exec(l)![0];
const NUMBERED = /^\s*\d+\t/;

/**
 * Exact find-and-replace with two forgiving fallbacks for what models get wrong: line numbers copied from Read, and
 * wrong indentation. Both apply only when they point at exactly one place.
 */
export function applyEdit(text: string, oldStr: string, newStr: string, all: boolean): { text: string; count: number; note?: string } {
  let o = oldStr.replace(/\r\n/g, "\n");
  let n = newStr.replace(/\r\n/g, "\n");
  if (o === n) throw new Error("old_string and new_string are the same");
  let count = text.split(o).length - 1;
  let note: string | undefined;
  const oldLines = o.split("\n");
  if (!count && oldLines.every((l) => NUMBERED.test(l) || l === "")) {
    const strip = (s: string) => s.split("\n").map((l) => l.replace(NUMBERED, "")).join("\n");
    o = strip(o);
    n = strip(n);
    count = text.split(o).length - 1;
    note = "line numbers were removed from the edit";
  }
  if (count === 1 || (count > 1 && all)) return { text: text.split(o).join(n), count, note };
  if (count > 1) throw new Error(`old_string appears ${count} times. Include more surrounding lines to make it unique, or set replace_all.`);

  const want = o.replace(/\n$/, "").split("\n").map((l) => l.trim());
  const lines = text.split("\n");
  const at: number[] = [];
  if (want.some(Boolean)) for (let i = 0; i + want.length <= lines.length; i++) if (want.every((w, j) => lines[i + j].trim() === w)) at.push(i);
  if (at.length === 1) {
    const first = want.findIndex(Boolean);
    const from = indentOf(o.split("\n")[first]);
    const to = indentOf(lines[at[0] + first]);
    const fixed = n.replace(/\n$/, "").split("\n").map((l) => (l.trim() && l.startsWith(from) ? to + l.slice(from.length) : l));
    const out = [...lines.slice(0, at[0]), ...(n === "" ? [] : fixed), ...lines.slice(at[0] + want.length)];
    return { text: out.join("\n"), count: 1, note: "matched after adjusting whitespace" };
  }
  throw new Error(`old_string was not found.${nearest(lines, want)}`);
}

/** Shows the most similar place, so the next attempt can copy the real text. */
function nearest(lines: string[], want: string[]): string {
  const words = (s: string) => new Set(s.match(/\w{2,}/g) ?? []);
  const keys = want.filter((w) => w.length > 3).map(words);
  if (!keys.length) return " Read the file again and copy the text exactly.";
  let best = { score: 0, at: 0 };
  const lineWords = lines.map(words);
  for (let i = 0; i < lines.length; i++) {
    let score = 0;
    for (let j = 0; j < keys.length && i + j < lines.length; j++) for (const w of keys[j]) if (lineWords[i + j].has(w)) score++;
    if (score > best.score) best = { score, at: i };
  }
  const total = keys.reduce((s, k) => s + k.size, 0);
  if (best.score < total * 0.4) return " Read the file again and copy the text exactly.";
  const from = Math.max(0, best.at - 1);
  return ` The closest text is:\n${lines.slice(from, best.at + want.length + 1).map((l, i) => `${from + i + 1}\t${l}`).join("\n")}`;
}

/** Folds runs of lines that differ only in numbers (progress, passing tests) and blank lines, and cuts very long lines. */
export function fold(text: string): string {
  const shape = (l: string) => l.replace(/\d+/g, "0").replace(/\s+/g, " ").trim();
  const lines = text.split("\n").map((l) => l.trimEnd());
  const out: string[] = [];
  for (let i = 0; i < lines.length; ) {
    const s = shape(lines[i]);
    let j = i + 1;
    while (j < lines.length && shape(lines[j]) === s) j++;
    const cut = (l: string) => (l.length > 600 ? `${l.slice(0, 450)} … ${l.slice(-100)}` : l);
    if (!s) out.push("");
    else if (j - i <= 4) out.push(...lines.slice(i, j).map(cut));
    else out.push(cut(lines[i]), `[… ${j - i - 2} similar lines]`, cut(lines[j - 1]));
    i = j;
  }
  return out.join("\n");
}

/** Search hits ("file\0line:text") with each file named once. */
export function groupHits(body: string): string {
  let file = "";
  return body
    .split("\n")
    .map((l) => {
      const at = l.indexOf("\0");
      if (at < 0) return l;
      const f = l.slice(0, at);
      const rest = l.slice(at + 1);
      if (f === file) return rest;
      const lead = file ? "\n" : "";
      file = f;
      return `${lead}${f}\n${rest}`;
    })
    .join("\n");
}

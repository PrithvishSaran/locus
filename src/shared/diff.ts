/** Line diffs: a unified patch for one file, and the parser the UI uses to draw patches. */

export interface DiffLine {
  kind: "ctx" | "add" | "del";
  text: string;
  oldNo?: number;
  newNo?: number;
}
export interface Hunk {
  header: string;
  lines: DiffLine[];
}

/** Above this many cells the changed block is shown as one replacement instead of being aligned line by line. */
const MAX_CELLS = 1_500_000;

function alignMiddle(a: string[], b: string[]): { kind: "ctx" | "add" | "del"; text: string }[] {
  const n = a.length;
  const m = b.length;
  if (!n || !m || n * m > MAX_CELLS) return [...a.map((text) => ({ kind: "del" as const, text })), ...b.map((text) => ({ kind: "add" as const, text }))];
  const w = m + 1;
  const lcs = new Uint32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--) lcs[i * w + j] = a[i] === b[j] ? lcs[(i + 1) * w + j + 1] + 1 : Math.max(lcs[(i + 1) * w + j], lcs[i * w + j + 1]);
  const out: { kind: "ctx" | "add" | "del"; text: string }[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) out.push({ kind: "ctx", text: a[i++] }), j++;
    else if (lcs[(i + 1) * w + j] >= lcs[i * w + j + 1]) out.push({ kind: "del", text: a[i++] });
    else out.push({ kind: "add", text: b[j++] });
  }
  while (i < n) out.push({ kind: "del", text: a[i++] });
  while (j < m) out.push({ kind: "add", text: b[j++] });
  return out;
}

const split = (s: string) => (s === "" ? [] : s.replace(/\n$/, "").split("\n"));

export function unifiedDiff(before: string, after: string, context = 3): { patch: string; added: number; removed: number } {
  const a = split(before);
  const b = split(after);
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const ops = [
    ...a.slice(Math.max(0, head - context), head).map((text) => ({ kind: "ctx" as const, text })),
    ...alignMiddle(a.slice(head, a.length - tail), b.slice(head, b.length - tail)),
    ...a.slice(a.length - tail, a.length - tail + context).map((text) => ({ kind: "ctx" as const, text })),
  ];
  let added = 0;
  let removed = 0;
  let oldNo = Math.max(0, head - context) + 1;
  let newNo = oldNo;
  const numbered = ops.map((o) => {
    const l = { ...o, oldNo, newNo };
    if (o.kind !== "add") oldNo++;
    if (o.kind !== "del") newNo++;
    if (o.kind === "add") added++;
    if (o.kind === "del") removed++;
    return l;
  });
  if (!added && !removed) return { patch: "", added, removed };

  const keep = new Array<boolean>(numbered.length).fill(false);
  numbered.forEach((l, i) => {
    if (l.kind !== "ctx") for (let j = Math.max(0, i - context); j <= Math.min(numbered.length - 1, i + context); j++) keep[j] = true;
  });
  const out: string[] = [];
  for (let i = 0; i < numbered.length; ) {
    if (!keep[i]) {
      i++;
      continue;
    }
    let j = i;
    while (j < numbered.length && keep[j]) j++;
    const lines = numbered.slice(i, j);
    const olds = lines.filter((l) => l.kind !== "add").length;
    const news = lines.filter((l) => l.kind !== "del").length;
    out.push(`@@ -${olds ? lines[0].oldNo : lines[0].oldNo - 1},${olds} +${news ? lines[0].newNo : lines[0].newNo - 1},${news} @@`);
    for (const l of lines) out.push((l.kind === "add" ? "+" : l.kind === "del" ? "-" : " ") + l.text);
    i = j;
  }
  return { patch: out.join("\n"), added, removed };
}

/** Reads the hunks of a single-file unified patch (git headers are skipped). */
export function parsePatch(patch: string): Hunk[] {
  const hunks: Hunk[] = [];
  let cur: Hunk | null = null;
  let oldNo = 0;
  let newNo = 0;
  for (const line of patch.split("\n")) {
    const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (m) {
      cur = { header: line, lines: [] };
      hunks.push(cur);
      oldNo = Number(m[1]);
      newNo = Number(m[2]);
    } else if (cur) {
      const text = line.slice(1);
      if (line[0] === "+") cur.lines.push({ kind: "add", text, newNo: newNo++ });
      else if (line[0] === "-") cur.lines.push({ kind: "del", text, oldNo: oldNo++ });
      else if (line[0] === " ") cur.lines.push({ kind: "ctx", text, oldNo: oldNo++, newNo: newNo++ });
    }
  }
  return hunks;
}

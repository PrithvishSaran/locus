const STOP = new Set("a an and are as at be but by can could do does for from get give had has have help how i if in into is it its just let like make me my need new not now of on one or our please should so some that the their them then there these they this to up us use used using want was we what when where which who why will with would you your also about any all more".split(" "));

export const words = (s: string) =>
  (s.toLowerCase().replace(/([a-z])([A-Z])/g, "$1 $2").match(/[\p{L}\p{N}]{2,}/gu) ?? []).filter((w) => !STOP.has(w));

const same = (a: string, b: string) => a === b || (a.length > 3 && b.length > 3 && (a.startsWith(b) || b.startsWith(a)));

export interface Ranked<T> {
  item: T;
  score: number;
  /** Distinct query words found, and how many of them in the name. */
  hits: number;
  nameHits: number;
}

/** Ranks by shared words, rare ones counting more, and words in the name counting most. */
export function rankText<T>(items: T[], query: string, text: (t: T) => { name: string; body: string }): Ranked<T>[] {
  const want = [...new Set(words(query.replace(/([a-z])([A-Z])/g, "$1 $2")))].slice(0, 24);
  if (!want.length) return [];
  const docs = items.map((item) => {
    const t = text(item);
    return { item, name: new Set(words(t.name.replace(/([a-z])([A-Z])/g, "$1 $2"))), body: new Set(words(t.body)) };
  });
  const has = (set: Set<string>, w: string) => set.has(w) || [...set].some((x) => same(x, w));
  const table = want.map((w) => docs.map((d) => (has(d.name, w) ? 3 : has(d.body, w) ? 1 : 0)));
  const weight = table.map((row) => Math.log(1 + docs.length / (1 + row.filter(Boolean).length)));
  return docs
    .map(({ item }, i) => ({
      item,
      score: table.reduce((n, row, w) => n + row[i] * weight[w], 0),
      hits: table.filter((row) => row[i]).length,
      nameHits: table.filter((row) => row[i] === 3).length,
    }))
    .filter((r) => r.score > 0)
    .sort((a, b) => b.score - a.score);
}

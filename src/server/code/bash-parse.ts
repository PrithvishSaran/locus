/**
 * A deliberately small bash reader used only to decide whether a command may run without asking. It understands
 * simple commands joined by && || ; | with quoted words; anything it does not fully understand (expansions,
 * substitutions, redirects to files, globs, subshells, escapes) is reported as `complex` and never auto-approved.
 */
export interface ParsedCommand {
  /** Words of each simple command. */
  segments: string[][];
  complex: boolean;
}

export function parseBash(src: string): ParsedCommand {
  const segments: string[][] = [];
  let words: string[] = [];
  let word: string | null = null;
  let complex = false;
  const endWord = () => {
    if (word !== null) words.push(word);
    word = null;
  };
  const endSegment = () => {
    endWord();
    if (words.length) segments.push(words);
    words = [];
  };
  const s = src.trim();
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "'") {
      const end = s.indexOf("'", i + 1);
      if (end < 0) return { segments, complex: true };
      word = (word ?? "") + s.slice(i + 1, end);
      i = end;
    } else if (c === '"') {
      let j = i + 1;
      let text = "";
      while (j < s.length && s[j] !== '"') {
        if (s[j] === "$" || s[j] === "`" || s[j] === "\\" || s[j] === "!") complex = true;
        text += s[j++];
      }
      if (j >= s.length) return { segments, complex: true };
      word = (word ?? "") + text;
      i = j;
    } else if (c === " " || c === "\t") endWord();
    else if (c === "&" || c === "|" || c === ";") {
      const pair = s[i + 1] === c && c !== ";";
      if (c === "&" && !pair) complex = true; // background
      if (pair) i++;
      if (!pair && c === "|" && s[i + 1] === "&") i++;
      endSegment();
    } else if (c === ">" || c === "<") {
      // Only the harmless forms: 2>&1, >/dev/null, 2>/dev/null, &>/dev/null is treated as complex.
      const m = /^>\s*(\/dev\/null|&[12])(?=$|[\s;&|])/.exec(s.slice(i));
      if (!m) complex = true;
      else {
        if (word !== null && /^[12]$/.test(word)) word = null;
        i += m[0].length - 1;
      }
      endWord();
    } else if ("$`\\(){}*?[]!#~\n\r".includes(c)) {
      complex = true;
      if (c === "\n" || c === "\r") endSegment();
      else word = (word ?? "") + c;
    } else word = (word ?? "") + c;
  }
  endSegment();
  // NAME=value prefixes can change what a program loads (LD_PRELOAD, GIT_SSH_COMMAND, NODE_OPTIONS).
  if (segments.some((w) => /^[A-Za-z_]\w*\+?=/.test(w[0]))) complex = true;
  return { segments, complex };
}

/** Text of every command in the line, including ones nested in substitutions: what deny and ask rules look at. */
export function looseSegments(src: string): string[] {
  return src
    .split(/&&|\|\||[;|&\n()`{}]|\$\(/)
    .map((x) => x.trim().replace(/^(?:[A-Za-z_]\w*=\S*\s+)+/, "").replace(/^(?:sudo|env|command|exec|nohup|time)\s+/, "").replace(/["']/g, "").replace(/\s+/g, " "))
    .filter(Boolean);
}

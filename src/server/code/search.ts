import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { findExe } from "./exe";
import { isSensitive } from "./permissions";
import { IGNORED_DIRS } from "./workspace";

const HIDE = ["!.git/**", "!**/.env", "!**/.env.*", "!**/*.pem", "!**/*.key"];

/** Runs ripgrep; null when it is not installed. Exit code 1 means no matches. The last -g wins, so HIDE follows the caller's. */
function rg(options: string[], targets: string[], cwd: string, signal: AbortSignal): Promise<string | null> {
  const exe = findExe("rg");
  if (!exe) return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    execFile(exe, ["--no-config", "--color=never", "--path-separator=/", "--hidden", ...options, ...HIDE.flatMap((g) => ["-g", g]), ...targets], { cwd, signal, windowsHide: true, maxBuffer: 20_000_000, timeout: 30_000 }, (err, stdout, stderr) => {
      const code = (err as { code?: number | string } | null)?.code;
      if (!err || code === 1) resolve(stdout);
      else if (code === 2 && stdout) resolve(stdout); // some files unreadable
      else if (code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") resolve(stdout);
      else reject(signal.aborted ? signal.reason : new Error(stderr.trim().slice(0, 400) || err.message));
    });
  });
}

export function globToRegExp(glob: string): RegExp {
  let out = "";
  let depth = 0;
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*" && glob[i + 1] === "*") {
      i++;
      if (glob[i + 1] === "/") i++, (out += "(?:.*/)?");
      else out += ".*";
    } else if (c === "*") out += "[^/]*";
    else if (c === "?") out += "[^/]";
    else if (c === "{") depth++, (out += "(?:");
    else if (c === "}" && depth) depth--, (out += ")");
    else if (c === "," && depth) out += "|";
    else out += c.replace(/[.+^$()|[\]\\{}]/g, "\\$&");
  }
  // Like ripgrep, a pattern without a slash matches at any depth.
  return new RegExp(`^${glob.includes("/") ? "" : "(?:.*/)?"}${out}$`);
}

/** Fallback walker for machines without ripgrep: skips the usual generated folders, does not read .gitignore. */
function walk(root: string, start: string): string[] {
  const out: string[] = [];
  const go = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (out.length > 50_000) return;
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!IGNORED_DIRS.has(e.name)) go(abs);
      } else if (e.isFile()) {
        const rel = path.relative(root, abs).split(path.sep).join("/");
        if (!isSensitive(rel)) out.push(rel);
      }
    }
  };
  if (fs.statSync(start).isFile()) return [path.relative(root, start).split(path.sep).join("/")];
  go(start);
  return out;
}

/** Project files matching a glob, newest first. */
export async function findFiles(root: string, rel: string, pattern: string | null, signal: AbortSignal): Promise<string[]> {
  if (pattern?.startsWith("!")) throw new Error("patterns starting with ! are not supported");
  // Filtering happens here, not in rg: an rg -g pattern would override .gitignore.
  const out = await rg(["--files"], ["--", rel], root, signal);
  const files = (out === null ? walk(root, path.join(root, rel)) : out.split(/\r?\n/).filter(Boolean)).map((f) => f.replace(/^\.\//, ""));
  const base = rel === "." ? "" : `${rel}/`;
  const rx = pattern ? globToRegExp(pattern.replace(/\\/g, "/").replace(/^\.\//, "")) : null;
  const hits = rx ? files.filter((f) => rx.test(f) || (base && f.startsWith(base) && rx.test(f.slice(base.length)))) : files;
  const time = (f: string) => {
    try {
      return fs.statSync(path.join(root, f)).mtimeMs;
    } catch {
      return 0;
    }
  };
  return hits.length > 5000 ? hits : hits.map((f) => [f, time(f)] as const).sort((a, b) => b[1] - a[1]).map(([f]) => f);
}

export async function grep(root: string, o: { pattern: string; rel: string; glob?: string; ignoreCase?: boolean; filesOnly?: boolean; context?: number }, signal: AbortSignal): Promise<string[]> {
  const args = [
    ...(o.filesOnly ? ["--files-with-matches"] : ["--line-number", "--no-heading", "--with-filename", "--null", "--max-columns=300", "--max-columns-preview"]),
    ...(o.ignoreCase ? ["--ignore-case"] : []),
    ...(!o.filesOnly && o.context ? [`--context=${o.context}`] : []),
    ...(o.glob ? ["-g", o.glob] : []),
  ];
  const out = await rg(args, ["-e", o.pattern, "--", o.rel], root, signal);
  if (out !== null) return out.split(/\r?\n/).filter(Boolean).map((l) => l.replace(/^\.\//, ""));
  const rx = new RegExp(o.pattern, o.ignoreCase ? "i" : "");
  const want = o.glob ? globToRegExp(o.glob) : null;
  const hits: string[] = [];
  for (const f of walk(root, path.join(root, o.rel))) {
    if (want && !want.test(f)) continue;
    let text: string;
    try {
      if (fs.statSync(path.join(root, f)).size > 2_000_000) continue;
      text = fs.readFileSync(path.join(root, f), "utf8");
    } catch {
      continue;
    }
    if (text.includes("\0")) continue;
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length && hits.length < 5000; i++)
      if (rx.test(lines[i])) {
        hits.push(o.filesOnly ? f : `${f}\0${i + 1}:${lines[i].slice(0, 300)}`);
        if (o.filesOnly) break;
      }
  }
  return hits;
}

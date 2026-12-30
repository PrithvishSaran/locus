import path from "node:path";
import type { PermissionMode } from "../../shared/protocol";
import { looseSegments, parseBash } from "./bash-parse";

export interface Rules {
  deny: string[];
  ask: string[];
  allow: string[];
}

export interface Request {
  tool: string;
  /** Bash: the command. */
  command?: string;
  /** File tools: path relative to the project, with forward slashes. */
  path?: string;
}

export type Decision = { behavior: "allow" } | { behavior: "ask"; reason: string; rule?: string } | { behavior: "deny"; reason: string };

const EDITS = new Set(["Edit", "Write"]);
const READS = new Set(["Read", "Glob", "Grep"]);

/** Files whose content controls the agent or runs code later (hooks, settings, editor tasks): edits ask in every mode. */
const PROTECTED = /^(?:\.locus|\.claude|\.vscode|\.idea|\.husky|\.github\/workflows)(?:\/|$)|(?:^|\/)\.(?:gitmodules|gitattributes|gitconfig|npmrc|envrc|mcp\.json)$/i;
const SENSITIVE = /(?:^|\/)(?:\.env(?!\.(?:example|sample|template)$)(?:\.[^/]*)?|\.netrc|\.pgpass|\.npmrc|id_(?:rsa|dsa|ecdsa|ed25519)|credentials(?:\.json)?|secrets?\.(?:json|ya?ml|toml))$|\.(?:pem|key|p12|pfx|keystore|jks)$/i;

export const isSensitive = (rel: string) => SENSITIVE.test(rel);

/** `*` matches anything, `**` too; a trailing " *" (or ":*") also matches the bare command. */
function globMatch(pattern: string, text: string): boolean {
  const p = pattern.replace(/:\*$/, " *");
  const rx = (g: string) => new RegExp(`^${g.split(/\*+/).map((x) => x.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`, "s");
  return rx(p).test(text) || (p.endsWith(" *") && rx(p.slice(0, -2)).test(text));
}

function pathMatch(pattern: string, rel: string): boolean {
  const p = pattern.replace(/\\/g, "/").replace(/^\.?\//, "");
  return globMatch(p, rel) || (!p.includes("/") && globMatch(p, rel.split("/").pop()!)) || globMatch(`${p.replace(/\/$/, "")}/*`, rel);
}

function parseRule(rule: string): { tool: string; spec: string | null } | null {
  const m = /^(\w+)(?:\(([\s\S]*)\))?$/.exec(rule.trim());
  return m ? { tool: m[1], spec: m[2] === undefined || m[2] === "*" ? null : m[2] } : null;
}

/** Edit rules also cover Write, as both change files. */
const sameTool = (rule: string, tool: string) => rule === tool || (rule === "Edit" && tool === "Write");

/** Whether a deny or ask rule catches the request: any part of a compound command is enough. */
function catches(rule: string, req: Request): boolean {
  const r = parseRule(rule);
  if (!r || !sameTool(r.tool, req.tool)) return false;
  if (r.spec === null) return true;
  if (req.command !== undefined) return [req.command.trim(), ...looseSegments(req.command)].some((s) => globMatch(r.spec!, s));
  return req.path !== undefined && pathMatch(r.spec, req.path);
}

/* ---- read-only commands: every option is on a per-command list; anything unlisted asks. ---- */

type ArgRule = { flags?: RegExp; maxPaths?: number; sub?: Record<string, RegExp>; noArgs?: boolean };
const GIT_LIST = /^(?:--(?:oneline|graph|all|stat|shortstat|numstat|name-only|name-status|decorate|no-color|cached|staged|no-merges|merges|reverse|follow|abbrev-commit|patch|no-patch|short|branch|porcelain|word-diff|ignore-all-space)|--(?:since|until|after|before|author|grep|format|pretty|max-count|date|unified|diff-filter)=[^\0]*|-[pswbuiz]|-n|-\d+|-U\d+)$/;
const READ_ONLY: Record<string, ArgRule> = {
  ls: { flags: /^-[lahtrRS1dF]+$/ },
  pwd: { noArgs: true },
  cat: { flags: /^-[nbs]+$/ },
  head: { flags: /^-(?:\d+|[nc]\d*)$/ },
  tail: { flags: /^-(?:\d+|[nc]\d*)$/ },
  wc: { flags: /^-[lwcm]+$/ },
  echo: { flags: /^-[ne]+$/ },
  true: { noArgs: true },
  grep: { flags: /^-[nirlcvEFwoHhqs]+$|^-[ABC]\d+$|^--include=.*$/ },
  diff: { flags: /^-[uqrwbB]+$/ },
  stat: {},
  du: { flags: /^-[shac]+$/ },
  which: {},
  uniq: { flags: /^-[cdu]+$/, maxPaths: 1 },
  git: { sub: { status: GIT_LIST, diff: GIT_LIST, log: GIT_LIST, show: GIT_LIST, "rev-parse": /^--(?:show-toplevel|abbrev-ref|short)$/, "ls-files": /^-[mocd]$|^--others$|^--exclude-standard$/ } },
};
const VERSION = /^(?:node|npm|npx|pnpm|yarn|python|python3|py|pip|cargo|rustc|go|java|javac|dotnet|tsc|git|deno|bun|cmake|make|gcc|clang)$/;

/** A word that stays inside the project when used as a path: relative, no "..". */
function staysInside(w: string, root: string): boolean {
  if (/(?:^|[\\/=:])\.\.(?:[\\/]|$)/.test(w) || w.startsWith("~")) return false;
  const abs = toNative(w);
  if (path.isAbsolute(abs) || /^[A-Za-z]:/.test(abs) || w.startsWith("/") || w.startsWith("\\")) return isInside(root, path.resolve(abs));
  return true;
}

/** Git Bash spells C:\x as /c/x. */
export function toNative(p: string): string {
  const m = process.platform === "win32" ? /^\/([A-Za-z])(?:\/(.*))?$/.exec(p) : null;
  return m ? `${m[1].toUpperCase()}:\\${(m[2] ?? "").replace(/\//g, "\\")}` : p;
}

export function isInside(root: string, abs: string): boolean {
  const norm = (x: string) => (process.platform === "win32" ? x.toLowerCase() : x);
  const rel = path.relative(norm(root), norm(abs));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function isReadOnlySegment(words: string[], root: string): boolean {
  const [cmd, ...args] = words;
  if (cmd === "cd") return args.length === 1 && !args[0].startsWith("-") && staysInside(args[0], root);
  if (VERSION.test(cmd) && args.length === 1 && /^(?:--version|-v|-V|version)$/.test(args[0])) return true;
  const spec = Object.hasOwn(READ_ONLY, cmd) ? READ_ONLY[cmd] : undefined;
  if (!spec) return false;
  if (spec.noArgs) return args.length === 0;
  let flags = spec.flags;
  let rest = args;
  if (spec.sub) {
    if (!args[0] || !Object.hasOwn(spec.sub, args[0])) return false;
    flags = spec.sub[args[0]];
    rest = args.slice(1);
  }
  let paths = 0;
  for (const a of rest) {
    if (a === "--") continue;
    if (a.startsWith("-")) {
      if (!flags?.test(a)) return false;
    } else {
      paths++;
      if (cmd !== "echo" && (!staysInside(a, root) || isSensitive(a.replace(/\\/g, "/").replace(/^.*:/, "")))) return false;
    }
  }
  return spec.maxPaths === undefined || paths <= spec.maxPaths;
}

/** Commands that ask even in auto mode: they reach outside the project or cannot be undone from a checkpoint. */
const RISKY: [RegExp, string][] = [
  [/\bgit\b.*\bpush\b/, "publishes commits"],
  [/\bgit\b.*\b(?:reset\b.*--hard|clean\b|checkout\b.*\s--(?:\s|$)|restore\b|stash\s+(?:drop|clear)|branch\s+-D|filter-branch|reflog\s+expire|config\b)/, "can discard work or change git's settings"],
  [/\b(?:npm|pnpm|yarn|cargo|gem|twine|docker|gh)\b.*\b(?:publish|push|upload|release|login|merge)\b/, "publishes or signs in"],
  [/\b(?:curl|wget|iwr|Invoke-WebRequest|Invoke-Expression|iex|ssh|scp|sftp|rsync|nc|ncat|telnet|ftp)\b/i, "uses the network directly"],
  [/\b(?:sudo|runas|su|doas|chmod|chown|icacls|takeown|attrib)\b/, "changes permissions or runs as another user"],
  [/(?:^|[;&|(]\s*)(?:shutdown|reboot|format|diskpart|mkfs|dd|bcdedit|reg|regedit|sc|schtasks|crontab|taskkill|kill|pkill|killall|netsh|setx|wmic|vssadmin|cipher)(?:\.exe)?(?=\s|$)/, "affects the whole computer"],
  [/\b(?:powershell|pwsh|cmd|wsl|osascript|wscript|cscript|mshta|rundll32)(?:\.exe)?\b/i, "starts another shell, which Locus cannot check"],
  [/\b(?:eval|base64\s+-d|base64\s+--decode|xargs)\b/, "builds a command from data"],
  [/\brm\b|\brmdir\b|\bdel\b|\bshred\b|\btruncate\b|\bfind\b.*-(?:delete|exec)/, "deletes files"],
  [/\b(?:docker|podman|kubectl|terraform|aws|az|gcloud|heroku|vercel|netlify|wrangler)\b/, "acts on containers or cloud resources"],
];

function outsidePath(command: string, root: string): string | null {
  for (const m of command.matchAll(/(?:^|[\s"'=:>(])((?:~|\/|[A-Za-z]:[\\/]|\.\.[\\/]?)[^\s"';|&)]*)/g)) {
    const w = m[1];
    if (/^\/dev\/(?:null|stdin|stdout|stderr)$/.test(w)) continue;
    if (w.startsWith("..") || w.startsWith("~") || !staysInside(w, root)) return w;
  }
  return /\$(?:\{)?(?:HOME|USERPROFILE|APPDATA|LOCALAPPDATA)\b/.test(command) ? "your home folder" : null;
}

/** Families where approving one form reasonably covers its arguments; for anything else only the exact command is saved. */
const FAMILY = /^(?:(?:npm|pnpm|yarn|bun) run [\w:.-]+|(?:npm|pnpm|yarn|bun|cargo|go|dotnet) (?:test|build|check|clippy|fmt|vet|lint|install|ci)|pytest|(?:python|python3|py) -m (?:pytest|unittest|mypy|ruff)|(?:npx )?(?:tsc|vitest|jest|eslint|prettier|biome)|ruff|mypy|make [\w.-]+|git (?:add|commit)|mkdir|touch)(?= |$)/;

function suggestRule(command: string, open: string[][], complex: boolean): string | undefined {
  if (complex) return `Bash(${command.trim()})`;
  if (open.length !== 1) return undefined;
  const text = open[0].join(" ");
  const fam = FAMILY.exec(text);
  return `Bash(${fam ? `${fam[0]} *` : text})`;
}

export function decide(req: Request, ctx: { mode: PermissionMode; rules: Rules; root: string }): Decision {
  const { mode, rules, root } = ctx;
  const denied = rules.deny.find((r) => catches(r, req));
  if (denied) return { behavior: "deny", reason: `blocked by the rule ${denied}` };

  const isEdit = EDITS.has(req.tool);
  const isBash = req.command !== undefined;
  const parsed = isBash ? parseBash(req.command!) : null;
  const open = parsed ? parsed.segments.filter((s) => !isReadOnlySegment(s, root)) : [];
  const readOnly = isBash ? !parsed!.complex && open.length === 0 && parsed!.segments.length > 0 : !isEdit;

  if (mode === "plan" && !readOnly)
    return { behavior: "deny", reason: isEdit ? "plan mode is on: nothing may be changed yet. Finish exploring, then call ExitPlanMode with the plan" : "plan mode only allows read-only commands. Use Read, Grep and Glob, then call ExitPlanMode with the plan" };

  // Deny rules hold in every mode. Everything else is what bypass is for.
  if (mode === "bypass") return { behavior: "allow" };

  const askRule = rules.ask.find((r) => catches(r, req));
  const sensitive = req.path !== undefined && READS.has(req.tool) && isSensitive(req.path);
  const guarded = isEdit && req.path !== undefined && (PROTECTED.test(req.path) || isSensitive(req.path));
  if (askRule) return { behavior: "ask", reason: `the rule ${askRule} asks first` };
  if (guarded) return { behavior: "ask", reason: "this file holds settings, automation or secrets" };

  const allowed = isBash
    ? rules.allow.some((r) => parseRule(r)?.tool === "Bash" && (parseRule(r)!.spec === req.command!.trim() || parseRule(r)!.spec === null)) ||
      (!parsed!.complex &&
        parsed!.segments.length > 0 &&
        open.every((seg) => rules.allow.some((r) => {
          const p = parseRule(r);
          return p?.tool === "Bash" && p.spec !== null && globMatch(p.spec, seg.join(" "));
        })))
    : rules.allow.some((r) => catches(r, req));
  if (allowed) return { behavior: "allow" };
  if (sensitive) return { behavior: "ask", reason: "this file may hold secrets" };
  if (readOnly) return { behavior: "allow" };

  if (isEdit) return mode === "default" ? { behavior: "ask", reason: "edits need your OK in this mode" } : { behavior: "allow" };

  const rule = suggestRule(req.command!, open, parsed!.complex);
  if (mode === "auto") {
    const risky = RISKY.find(([rx]) => rx.test(req.command!));
    if (risky) return { behavior: "ask", reason: `this command ${risky[1]}` };
    const outside = outsidePath(req.command!, root);
    if (outside) return { behavior: "ask", reason: `this command reaches outside the project (${outside})` };
    return { behavior: "allow" };
  }
  return { behavior: "ask", reason: "commands that can change things need your OK", rule };
}

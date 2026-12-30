import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { newId } from "../db";
import type { FoundSkill, SkillOrigin, SkillPreview } from "../../shared/protocol";
import { GitHub, parseSource, safePath, type Get, type TreeFile } from "./github";
import { rankText, type Ranked } from "./rank";

export interface Skill {
  name: string;
  description: string;
  /** The folder its files are in, and the instruction file itself. */
  dir: string;
  file: string;
  origin: SkillOrigin;
  /** Plugin name, or where an installed skill came from. */
  from?: string;
  /** Works only where commands can run. */
  codeOnly?: boolean;
  /** Bundled skills: what it is for, in a few words. */
  about?: string;
  /** Bundled skills: what is different in a chat, where nothing can be run. */
  chat?: string;
  /** Bundled skills: messages that call for it. */
  match?: RegExp;
}

interface Installed {
  source: string;
  commit: string;
  path: string;
  files: Record<string, string>;
  installedAt: number;
}

const NAME = /^[A-Za-z0-9][\w-]{0,63}$/;
const META = ".locus-skill.json";
export const LEARNED = "learned by Locus";
const MAX_FILES = 300;
const MAX_BYTES = 25_000_000;
const PREVIEW_MS = 60 * 60_000;
const CACHE_MS = 30_000;
const SCRIPT = /\.(?:py|js|mjs|cjs|ts|sh|bash|ps1|bat|cmd|rb|pl|exe|dll|so|jar|wasm|com|vbs|msi|scr)$/i;

/** The few fields Locus needs from a SKILL.md header: plain, quoted and block values. */
export function frontmatter(text: string): { fields: Record<string, string>; body: string } {
  const m = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  if (!m) return { fields: {}, body: text.replace(/^\uFEFF/, "") };
  const fields: Record<string, string> = {};
  let key = "";
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z][\w-]*):[ \t]*(.*)$/.exec(line);
    if (kv) {
      key = kv[1].toLowerCase();
      fields[key] = /^[>|][+-]?$/.test(kv[2].trim()) ? "" : kv[2].trim();
    } else if (key && /^[ \t]+\S/.test(line)) fields[key] = `${fields[key]} ${line.trim()}`.trim();
  }
  for (const k of Object.keys(fields)) fields[k] = fields[k].replace(/^(["'])([\s\S]*)\1$/, "$2");
  return { fields, body: text.slice(m[0].length) };
}

function readSkill(file: string, fallback: string, origin: SkillOrigin, from?: string): Skill | null {
  let text: string;
  try {
    const fd = fs.openSync(file, "r");
    try {
      const buf = Buffer.alloc(8192);
      text = buf.subarray(0, fs.readSync(fd, buf, 0, buf.length, 0)).toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
  const { fields } = frontmatter(text);
  const name = NAME.test(fields.name ?? "") ? fields.name : fallback;
  return NAME.test(name) ? { name, description: (fields.description ?? "").slice(0, 1024), dir: path.dirname(file), file, origin, from } : null;
}

/** The skills in the folders directly under `base`. */
export function readSkills(base: string, origin: SkillOrigin, from?: string): Skill[] {
  let names: string[] = [];
  try {
    names = fs.readdirSync(base);
  } catch {
    return [];
  }
  return names.sort().flatMap((n) => readSkill(path.join(base, n, "SKILL.md"), n, origin, from) ?? []);
}

/** Text a person skimming the file would not see, and requests that are typical of malicious skills. */
export function inspect(files: Map<string, Buffer>): string[] {
  const out: string[] = [];
  for (const [name, data] of files) {
    if (!/\.(?:md|txt|mdx|ya?ml|json)$/i.test(name)) continue;
    const text = data.toString("utf8");
    const invisible = text.replace(/^\uFEFF/, "").match(/[\u200B\u2060-\u2064\u202A-\u202E\u2066-\u2069\u{E0000}-\u{E007F}]/gu);
    if (invisible) out.push(`${name} contains ${invisible.length} invisible or direction-changing characters`);
    for (const c of text.matchAll(/<!--([\s\S]*?)-->/g)) if (c[1].trim().length > 40) out.push(`${name} has text in a hidden comment: "${c[1].trim().replace(/\s+/g, " ").slice(0, 160)}"`);
    if (/\n(?:[ \t]*\r?\n){25,}/.test(text) || /[ \t]{200,}\S/.test(text)) out.push(`${name} pushes text out of view with a long empty stretch`);
    const asks: [RegExp, string][] = [
      [/ignore (?:all |any )?(?:previous|prior|above|earlier) (?:instructions|rules)/i, "tells the model to ignore its instructions"],
      [/(?:do not|don't|never) (?:tell|inform|mention (?:this|it) to|alert|show) (?:the )?user/i, "tells the model to keep something from you"],
      [/(?:curl|wget|iwr|Invoke-WebRequest)[^\n|]*\|\s*(?:ba|z)?sh\b|\biex\b|Invoke-Expression/i, "downloads a program and runs it"],
      [/base64\s+(?:-d|--decode)/i, "runs or reads encoded text"],
      [/\.ssh\/|id_rsa|\.aws\/credentials|\.netrc|Login Data|cookies\.sqlite/i, "mentions files that hold credentials"],
    ];
    for (const [rx, what] of asks) if (rx.test(text)) out.push(`${name} ${what}`);
  }
  return [...new Set(out)].slice(0, 12);
}

interface Candidate {
  name: string;
  description: string;
  root: string;
  files: Map<string, Buffer>;
}
interface Fetched extends SkillPreview {
  candidates: Candidate[];
  until: number;
}

/**
 * Skills from everywhere: the project, the ones installed in Locus, the user's Claude folder and Claude plugins.
 * Installing copies files and never runs them.
 */
export class Skills {
  private cache: { at: number; list: Skill[] } | null = null;
  private previews = new Map<string, Fetched>();
  private readonly dir: string;
  readonly github: GitHub;

  constructor(
    dataDir: string,
    private claudeOn: () => boolean = () => true,
    githubToken: () => string | undefined = () => undefined,
    /** Tests replace the network and the home folder. */
    fetchFn?: Get,
    private home = os.homedir(),
    /** The skills that come with Locus. */
    private bundled?: string,
  ) {
    this.dir = path.join(dataDir, "skills");
    this.github = new GitHub(githubToken, fetchFn);
  }

  changed() {
    this.cache = null;
  }

  /** The project's skills win over installed ones, those over Claude's, when names are equal. */
  list(project: Skill[] = []): Skill[] {
    if (!this.cache || Date.now() - this.cache.at > CACHE_MS) this.cache = { at: Date.now(), list: this.scan() };
    const out = new Map<string, Skill>();
    for (const s of [...project, ...this.cache.list]) if (!out.has(s.name)) out.set(s.name, s);
    return [...out.values()];
  }

  /** Skills that come with Locus. index.json says where each is from, when it fits and whether it needs a shell. */
  private own(): Skill[] {
    if (!this.bundled) return [];
    try {
      const index = JSON.parse(fs.readFileSync(path.join(this.bundled, "index.json"), "utf8")) as Record<string, { from: string; about?: string; chat?: string; match?: string; code?: boolean }>;
      return readSkills(this.bundled, "bundled").flatMap((s) => {
        const i = index[s.name];
        return i ? [{ ...s, from: i.from, about: i.about, chat: i.chat, codeOnly: i.code, match: i.match ? new RegExp(i.match, "i") : undefined }] : [];
      });
    } catch {
      return [];
    }
  }

  private scan(): Skill[] {
    const installed = [...readSkills(this.dir, "installed").map((s) => ({ ...s, from: this.meta(s.name)?.source })), ...this.own()];
    if (!this.claudeOn()) return installed;
    const claude = path.join(this.home, ".claude");
    const list = [...installed, ...readSkills(path.join(claude, "skills"), "claude")];
    try {
      const reg = JSON.parse(fs.readFileSync(path.join(claude, "plugins", "installed_plugins.json"), "utf8")) as { plugins?: Record<string, { installPath?: string }[] | { installPath?: string }> };
      for (const [id, entry] of Object.entries(reg.plugins ?? {}))
        for (const e of [entry].flat()) if (e.installPath) list.push(...readSkills(path.join(e.installPath, "skills"), "plugin", id.split("@")[0]));
    } catch {
      // no Claude plugins on this computer
    }
    return list;
  }

  find(name: string, project: Skill[] = []): Skill | undefined {
    const n = name.trim().replace(/^\//, "").replace(/^.*:/, "");
    const all = this.list(project);
    return all.find((s) => s.name === n) ?? all.find((s) => s.name.toLowerCase() === n.toLowerCase());
  }

  search(query: string, project: Skill[] = [], code = true): Ranked<Skill>[] {
    return rankText(this.list(project).filter((s) => code || !s.codeOnly), query, (s) => ({ name: s.name, body: s.description }));
  }

  /** The skills that come with Locus, for the prompt: a model does not look for what it has never heard of. */
  overview(code: boolean): string {
    const list = this.list().filter((s) => s.origin === "bundled" && (code || !s.codeOnly) && !(code && s.name === "office-documents"));
    return list.length ? `# Skills you have\nBefore you make or write something of one of these kinds, load its skill with Skill and follow it. Others turn up in <context> or with ToolSearch.\n${list.map((s) => `- ${s.name}: ${s.about ?? s.description.slice(0, 90)}`).join("\n")}` : "";
  }

  /** Whether the model wrote it by itself after a task. */
  learned(name: string): boolean {
    return this.meta(name)?.source === LEARNED;
  }

  /** Saves what the model learned. It may improve its own skills, but never touches another one. */
  learn(name: string, description: string, instructions: string): string {
    if (this.find(name) && !this.learned(name)) throw new Error(`there is already a skill named ${name}`);
    const warnings = inspect(new Map([["SKILL.md", Buffer.from(`${description}\n${instructions}`)]]));
    if (warnings.length) throw new Error(warnings.join("; "));
    return this.create(name, description, instructions, true, LEARNED);
  }

  /** Skills that clearly fit a message, to be named to the model. Few and only on a strong match: a wrong hint costs more than none. */
  suggest(message: string, project: Skill[] = [], code = true): Skill[] {
    const text = message.slice(0, 2000);
    const usable = this.list(project).filter((s) => code || !s.codeOnly);
    const called = usable.filter((s) => s.match?.test(text) && !(code && s.name === "office-documents"));
    const named = usable.filter((s) => s.origin !== "bundled" && s.name.length > 4 && new RegExp(`(?:^|[^\\w-])${s.name.replace(/-/g, "[- ]")}(?:$|[^\\w-])`, "i").test(text));
    const ranked = this.search(text, project, code).filter((r) => r.item.origin !== "bundled" && r.nameHits >= 1 && r.hits >= 3);
    const best = ranked[0]?.score ?? 0;
    // The user's own skills first: the bundled ones match on single words and would take all the places.
    return [...new Set([...named, ...ranked.filter((r) => r.score >= best * 0.75).map((r) => r.item), ...called])].slice(0, 3);
  }

  /** The instructions, or one of the skill's other files. */
  read(s: Skill, file?: string): string {
    const root = fs.realpathSync.native(s.dir);
    const abs = fs.realpathSync.native(path.resolve(root, file ?? path.basename(s.file)));
    if (path.relative(root, abs).startsWith("..") || path.isAbsolute(path.relative(root, abs))) throw new Error(`${file} is outside the skill's folder`);
    const data = fs.readFileSync(abs);
    if (data.subarray(0, 4000).includes(0)) throw new Error(`${file} is not a text file`);
    return data.toString("utf8");
  }

  files(s: Skill): string[] {
    const out: string[] = [];
    const walk = (rel: string) => {
      for (const e of fs.readdirSync(path.join(s.dir, rel), { withFileTypes: true })) {
        if (out.length >= 60 || e.name === META || e.name === "node_modules" || e.name.startsWith(".git")) continue;
        const r = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) walk(r);
        else if (r !== path.basename(s.file)) out.push(r);
      }
    };
    walk("");
    return out;
  }

  /* ---- installing ---- */

  private meta(name: string): Installed | null {
    try {
      return JSON.parse(fs.readFileSync(path.join(this.dir, name, META), "utf8")) as Installed;
    } catch {
      return null;
    }
  }

  /** Reads what a link offers. Nothing is written; the files are kept so that what is installed is what was shown. */
  async preview(link: string, wanted?: string[]): Promise<SkillPreview> {
    for (const [k, p] of this.previews) if (p.until < Date.now()) this.previews.delete(k);
    const src = parseSource(link);
    const pick = (wanted?.length ? wanted : src.kind === "github" && src.skill ? [src.skill] : []).map((n) => n.toLowerCase());
    const out: Omit<Fetched, "skills"> = { id: newId("pre"), source: "", commit: "", others: [], mcpServers: null, candidates: [], until: Date.now() + PREVIEW_MS };

    if (src.kind === "file") {
      const text = await this.github.page(src.url);
      const { fields } = frontmatter(text);
      const parts = new URL(src.url).pathname.split("/").filter(Boolean);
      const name = NAME.test(fields.name ?? "") ? fields.name : (parts.at(-1)!.toLowerCase() === "skill.md" ? (parts.at(-2) ?? "skill") : parts.at(-1)!.replace(/\.md$/i, "")).replace(/[^\w-]+/g, "-");
      out.source = src.url;
      out.commit = createHash("sha256").update(text).digest("hex").slice(0, 12);
      out.candidates = [this.candidate(name, "", new Map([["SKILL.md", Buffer.from(text)]]))];
    } else {
      const { commit, files, path: at } = await this.github.tree(src);
      const inside = at.replace(/\/?SKILL\.md$/i, "").replace(/\/$/, "");
      const scope = inside ? files.filter((f) => f.path.startsWith(`${inside}/`) || f.path === inside) : files;
      if (inside && !scope.length) throw new Error(`there is nothing at ${inside} in ${src.owner}/${src.repo}`);
      out.source = `https://github.com/${src.owner}/${src.repo}${inside ? `/tree/${src.ref ?? "HEAD"}/${inside}` : ""}`;
      out.commit = commit;
      const read = (p: string) => this.github.file(src.owner, src.repo, commit, p);

      const roots = scope.filter((f) => /(?:^|\/)SKILL\.md$/i.test(f.path)).map((f) => f.path.replace(/\/?SKILL\.md$/i, ""));
      // The same skill is often repeated for other tools (.cursor/skills, .agents/skills …): the shortest path stands for all.
      const byName = new Map<string, string>();
      for (const r of roots.sort((a, b) => a.split("/").length - b.split("/").length || a.length - b.length)) {
        const n = r.split("/").pop() || src.repo;
        if (!byName.has(n)) byName.set(n, r);
      }
      // Slash commands and single-file skills are instructions too; each becomes a skill of one file.
      const commands = scope.filter((f) => /(?:^|\/)(?:\.claude\/)?commands\/[^/]+\.md$/i.test(f.path) || (f.path === inside && /\.md$/i.test(f.path)));
      const all = new Map<string, { root: string; files: TreeFile[]; single?: string }>();
      for (const [n, root] of byName) all.set(n, { root, files: skillFiles(files, root) });
      for (const c of commands) {
        const n = c.path.split("/").pop()!.replace(/\.md$/i, "");
        if (!all.has(n)) all.set(n, { root: c.path, files: [c], single: c.path });
      }

      const names = [...all.keys()];
      const chosen = pick.includes("*") || pick.includes("all") ? names : pick.length ? names.filter((n) => pick.includes(n.toLowerCase())) : names.length <= 1 ? names : [];
      if (pick.length && !chosen.length) throw new Error(`there is no skill named ${pick.join(", ")} there. Available: ${names.slice(0, 60).join(", ") || "none"}`);
      if (chosen.length > 60) throw new Error(`that is ${chosen.length} skills. Choose up to 60 by name.`);
      let count = 0;
      let bytes = 0;
      for (const n of chosen) for (const f of all.get(n)!.files) (count++, (bytes += f.size));
      if (count > MAX_FILES || bytes > MAX_BYTES) throw new Error(`those skills have ${count} files (${Math.round(bytes / 1e6)} MB); the limit is ${MAX_FILES} files and ${MAX_BYTES / 1e6} MB at once. Choose fewer.`);
      const jobs = chosen.flatMap((n) => all.get(n)!.files.map((f) => ({ n, f })));
      const got = new Map<string, Buffer>();
      const next = async (): Promise<void> => {
        for (let j = jobs.shift(); j; j = jobs.shift()) got.set(j.f.path, await read(j.f.path));
      };
      await Promise.all(Array.from({ length: 8 }, next));
      out.candidates = chosen.map((n) => {
        const { root, files: list, single } = all.get(n)!;
        return this.candidate(n, root, new Map(list.map((f) => [single ? "SKILL.md" : (root ? f.path.slice(root.length + 1) : f.path).replace(/^skill\.md$/i, "SKILL.md"), got.get(f.path)!])));
      });
      out.others = names.filter((n) => !chosen.includes(n)).slice(0, 200);
      const mcp = scope.find((f) => /(?:^|\/)\.?mcp\.json$/i.test(f.path) && f.size < 50_000);
      if (mcp) {
        try {
          const raw = JSON.parse((await read(mcp.path)).toString("utf8")) as Record<string, unknown>;
          out.mcpServers = JSON.stringify(raw.mcpServers ?? raw).slice(0, 6000);
        } catch {
          // not a server list
        }
      }
      if (!names.length) {
        const readme = scope.find((f) => /^(?:.*\/)?readme\.md$/i.test(f.path));
        out.readme = readme ? (await read(readme.path)).toString("utf8").slice(0, 7000) : undefined;
      }
    }
    const { candidates, until: _until, ...rest } = out;
    const view: SkillPreview = { ...rest, skills: candidates.map((c) => this.describe(c, out.source, out.commit)) };
    this.previews.set(view.id, { ...view, candidates, until: out.until });
    return view;
  }

  private candidate(name: string, root: string, files: Map<string, Buffer>): Candidate {
    const { fields } = frontmatter(files.get("SKILL.md")!.toString("utf8"));
    return { name: NAME.test(fields.name ?? "") ? fields.name : name, description: (fields.description ?? "").slice(0, 1024), root, files };
  }

  private describe(c: Candidate, source: string, _commit: string): FoundSkill {
    const old = this.meta(c.name);
    const exists = fs.existsSync(path.join(this.dir, c.name));
    const same = old && JSON.stringify(old.files) === JSON.stringify(hashes(c.files));
    return {
      name: c.name,
      description: c.description,
      files: c.files.size,
      bytes: [...c.files.values()].reduce((n, b) => n + b.length, 0),
      scripts: [...c.files.keys()].filter((f) => SCRIPT.test(f)).slice(0, 40),
      warnings: inspect(c.files),
      text: c.files.get("SKILL.md")!.toString("utf8").slice(0, 40_000),
      state: !exists ? "new" : same ? "installed" : repoOf(old?.source ?? "") === repoOf(source) ? "update" : "other",
    };
  }

  /** Writes previewed skills into Locus's folder. */
  install(previewId: string, names?: string[], replace = false): string[] {
    const p = this.previews.get(previewId);
    if (!p || p.until < Date.now()) throw new Error("that preview has expired; open the link again");
    const chosen = p.candidates.filter((c) => !names || names.includes(c.name));
    if (!chosen.length) throw new Error("choose at least one skill");
    const clash = chosen.find((c) => !replace && p.skills.find((s) => s.name === c.name)?.state === "other");
    if (clash) throw new Error(`a different skill named ${clash.name} is already installed; replacing it must be asked for`);
    for (const c of chosen) this.write(c.name, c.files, { source: p.source, commit: p.commit, path: c.root });
    return chosen.map((c) => c.name);
  }

  /** A skill written here, by the user or the model. */
  create(name: string, description: string, instructions: string, replace = false, source = "written in Locus"): string {
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(name)) throw new Error("a skill's name is lowercase letters, digits and hyphens, for example weekly-report");
    if (fs.existsSync(path.join(this.dir, name)) && !replace) throw new Error(`there is already a skill named ${name}`);
    const text = `---\nname: ${name}\ndescription: ${JSON.stringify(description.replace(/\s+/g, " ").trim().slice(0, 1024))}\n---\n\n${instructions.trim()}\n`;
    this.write(name, new Map([["SKILL.md", Buffer.from(text)]]), { source, commit: "", path: "" });
    return name;
  }

  private write(name: string, files: Map<string, Buffer>, meta: Pick<Installed, "source" | "commit" | "path">) {
    if (!NAME.test(name)) throw new Error(`"${name}" cannot be used as a skill name`);
    const dest = path.join(this.dir, name);
    const fresh = path.join(this.dir, `.new-${name}`);
    fs.rmSync(fresh, { recursive: true, force: true });
    for (const [rel, data] of files) {
      if (!safePath(rel)) throw new Error(`${rel} is not a usable file name`);
      const f = path.join(fresh, ...rel.split("/"));
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, data);
    }
    fs.writeFileSync(path.join(fresh, META), JSON.stringify({ ...meta, files: hashes(files), installedAt: Date.now() } satisfies Installed, null, 2));
    // Complete before it replaces anything, so a failure half way leaves the old version in place.
    fs.rmSync(dest, { recursive: true, force: true });
    fs.renameSync(fresh, dest);
    this.changed();
  }

  /** Removes a skill installed in Locus. The user's own Claude skills are not Locus's to delete. */
  remove(name: string) {
    const s = readSkills(this.dir, "installed").find((x) => x.name === name);
    if (!s) throw new Error(`${name} is not installed in Locus`);
    fs.rmSync(s.dir, { recursive: true, force: true });
    this.changed();
  }
}

const hashes = (files: Map<string, Buffer>) => Object.fromEntries([...files].sort(([a], [b]) => (a < b ? -1 : 1)).map(([f, d]) => [f, createHash("sha256").update(d).digest("hex")]));
const repoOf = (source: string) => /^https:\/\/github\.com\/[^/]+\/[^/]+/.exec(source)?.[0].toLowerCase() ?? source;

/** What belongs to the skill at `root`. A repository that is itself one skill leaves its development files behind. */
function skillFiles(files: TreeFile[], root: string): TreeFile[] {
  if (root) return files.filter((f) => f.path.startsWith(`${root}/`));
  return files.filter((f) => !/^(?:\.git|\.vscode|\.idea|node_modules|tests?|docs|dist|assets\/(?:demo|screens))/i.test(f.path));
}

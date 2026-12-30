import { safeFetch } from "../tools/net";

/** A place skills can come from. */
export type Source = { kind: "github"; owner: string; repo: string; ref?: string; path: string; skill?: string } | { kind: "file"; url: string };

const clean = (s: string) => s.replace(/\.git$/, "");

/** Understands what people paste: repository, folder and file links, raw links, skills.sh links, "owner/repo", and "npx skills add …". */
export function parseSource(text: string): Source {
  let s = text.trim().replace(/^<|>$/g, "");
  let skill: string | undefined;
  const cli = /\b(?:npx|bunx|pnpm dlx)\s+(?:-y\s+)?(?:skills?|add-skill)(?:@\S+)?\s+(?:add\s+|install\s+)?(\S+)([\s\S]*)$/.exec(s) ?? /\/plugin\s+(?:marketplace\s+add|install)\s+(\S+)()/.exec(s);
  if (cli) {
    s = cli[1];
    skill = /(?:--skill|-s)[ =]([\w-]+)/.exec(cli[2])?.[1];
  }
  const short = /^([\w.-]+)\/([\w.-]+?)(?:\/([\w./-]+))?(?:@([\w-]+))?$/.exec(s);
  if (short && !/^(?:www\.)?[\w-]+\.(?:com|org|sh|io|dev|net)$/i.test(short[1])) return { kind: "github", owner: short[1], repo: clean(short[2]), path: short[3] ?? "", skill: skill ?? short[4] };
  const ssh = /^git@github\.com:([\w.-]+)\/([\w.-]+?)(?:\.git)?$/.exec(s);
  if (ssh) return { kind: "github", owner: ssh[1], repo: ssh[2], path: "", skill };
  let url: URL;
  try {
    url = new URL(/^https?:\/\//.test(s) ? s : `https://${s}`);
  } catch {
    throw new Error(`"${text.slice(0, 200)}" is not a link to a skill. Give a GitHub link, owner/repo, or the address of a SKILL.md file.`);
  }
  const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
  const host = url.hostname.replace(/^www\./, "");
  if (host === "github.com" && parts.length >= 2) {
    const [owner, repo, view, ref, ...rest] = parts;
    const inside = view === "tree" || view === "blob" || view === "raw";
    return { kind: "github", owner, repo: clean(repo), ref: inside ? ref : undefined, path: inside ? rest.join("/") : "", skill };
  }
  if (host === "raw.githubusercontent.com" && parts.length >= 4) {
    const [owner, repo, ...rest] = parts;
    if (rest[0] === "refs" && rest[1] === "heads") rest.splice(0, 2);
    return { kind: "github", owner, repo, ref: rest[0], path: rest.slice(1).join("/") };
  }
  if (host === "skills.sh" && parts.length >= 2) return { kind: "github", owner: parts[0], repo: parts[1], path: "", skill: parts[2] };
  if (/\.md$/i.test(url.pathname)) return { kind: "file", url: url.toString() };
  throw new Error(`${host} links are not supported. Give a GitHub link, owner/repo, or the address of a SKILL.md file.`);
}

export interface TreeFile {
  path: string;
  size: number;
}
export interface Tree {
  commit: string;
  files: TreeFile[];
}

export type Get = (url: string, headers: Record<string, string>, maxBytes: number) => Promise<{ status: number; body: Buffer; truncated: boolean }>;
const get: Get = (url, headers, maxBytes) => safeFetch(new URL(url), { headers, maxBytes, timeoutMs: 30_000 });

/** Reads public repositories without an account; a saved GitHub token is used only when that is refused. */
export class GitHub {
  constructor(
    private token: () => string | undefined,
    /** Tests replace the network. */
    public fetchFn: Get = get,
  ) {}

  private async request(url: string, headers: Record<string, string>, maxBytes: number) {
    const base = { "user-agent": "locus", ...headers };
    let r = await this.fetchFn(url, base, maxBytes);
    const token = [401, 403, 404, 429].includes(r.status) ? this.token() : undefined;
    if (token) r = await this.fetchFn(url, { ...base, authorization: `Bearer ${token}` }, maxBytes);
    return r;
  }

  private async json<T>(path: string): Promise<T | null> {
    const r = await this.request(`https://api.github.com/${path}`, { accept: "application/vnd.github+json" }, 20_000_000);
    if (r.status === 404 || r.status === 422) return null;
    if (r.status === 403 || r.status === 429) throw new Error("GitHub allows only 60 requests an hour without an account and that is used up. Try again later, or paste a GitHub token.");
    if (r.status !== 200) throw new Error(`GitHub answered with status ${r.status}`);
    return JSON.parse(r.body.toString("utf8")) as T;
  }

  /** The files of a repository, pinned to one commit. A branch name may contain slashes, so the longest reading that exists wins. */
  async tree(s: Extract<Source, { kind: "github" }>): Promise<Tree & { path: string }> {
    const repo = `repos/${encodeURIComponent(s.owner)}/${encodeURIComponent(s.repo)}`;
    const segments = s.path.split("/").filter(Boolean);
    let commit: string | undefined;
    let path = s.path;
    for (let n = 0; n <= (s.ref ? Math.min(3, segments.length) : 0) && !commit; n++) {
      const ref = [s.ref ?? "HEAD", ...segments.slice(0, n)].join("/");
      commit = (await this.json<{ sha?: string }>(`${repo}/commits/${encodeURIComponent(ref)}`))?.sha;
      if (commit) path = segments.slice(n).join("/");
    }
    if (!commit) throw new Error(`GitHub has no repository or branch at ${s.owner}/${s.repo}${s.ref ? ` (${s.ref})` : ""}. If it is private, paste a GitHub token that can read it.`);
    const t = await this.json<{ tree: { path: string; mode: string; type: string; size?: number }[]; truncated: boolean }>(`${repo}/git/trees/${commit}?recursive=1`);
    if (!t) throw new Error(`the files of ${s.owner}/${s.repo} could not be listed`);
    // Links (mode 120000) could point anywhere, so only plain files count.
    const files = t.tree.filter((f) => f.type === "blob" && f.mode !== "120000" && safePath(f.path)).map((f) => ({ path: f.path, size: f.size ?? 0 }));
    return { commit, files, path };
  }

  async file(owner: string, repo: string, commit: string, path: string, maxBytes = 3_000_000): Promise<Buffer> {
    const r = await this.request(`https://raw.githubusercontent.com/${owner}/${repo}/${commit}/${path.split("/").map(encodeURIComponent).join("/")}`, {}, maxBytes);
    if (r.status !== 200) throw new Error(`${path} could not be read (status ${r.status})`);
    if (r.truncated) throw new Error(`${path} is larger than ${maxBytes / 1e6} MB`);
    return r.body;
  }

  /** One page from any public address. */
  async page(url: string): Promise<string> {
    const r = await this.fetchFn(url, {}, 1_000_000);
    if (r.status !== 200) throw new Error(`${url} answered with status ${r.status}`);
    return r.body.toString("utf8");
  }
}

/** No path that could land outside its folder or that Windows reads differently. */
export function safePath(p: string): boolean {
  return !!p && !p.startsWith("/") && !/[\\:*?"<>|\x00-\x1f]/.test(p) && p.split("/").every((c) => c !== "" && c !== "." && c !== ".." && !/[. ]$/.test(c) && !/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(c));
}

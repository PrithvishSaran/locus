import type { DB } from "../db";
import type { Secrets } from "../connectors/secrets";

/** Credentials that are recognizable by themselves. */
const KNOWN: [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]+?-----END [A-Z ]*PRIVATE KEY-----/g, "private_key"],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})\b/g, "github_token"],
  [/\bglpat-[\w-]{20,}/g, "gitlab_token"],
  [/\bsk-ant-[\w-]{20,}/g, "anthropic_api_key"],
  [/\bsk-or-v1-[a-f0-9]{40,}\b/g, "openrouter_api_key"],
  [/\bsk-(?:proj-|svcacct-)?[\w-]{32,}/g, "openai_api_key"],
  [/\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g, "stripe_key"],
  [/\bxox[abeoprs]-[\w-]{10,}/g, "slack_token"],
  [/\bAIza[\w-]{35}/g, "google_api_key"],
  [/\bGOCSPX-[\w-]{20,}/g, "google_client_secret"],
  [/\bAKIA[A-Z0-9]{16}\b/g, "aws_access_key_id"],
  [/\bhf_[A-Za-z0-9]{30,}\b/g, "huggingface_token"],
  [/\bnpm_[A-Za-z0-9]{36}\b/g, "npm_token"],
  [/\b(?:ntn_|secret_)[A-Za-z0-9]{40,}\b/g, "notion_token"],
  [/\blin_api_[A-Za-z0-9]{30,}\b/g, "linear_api_key"],
  [/\beyJ[\w-]{10,}\.eyJ[\w-]{10,}\.[\w-]{10,}/g, "jwt"],
  [/\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|rediss?|amqps?):\/\/[^\s:@/]*:[^\s@/]+@[^\s"'`]+/g, "database_url"],
];
/** "STRIPE_API_KEY=…", "my github token is …", "password: …". */
const NAMED = /\b((?:[A-Za-z][\w-]*[ ])?[\w-]*(?:api[ _-]?key|(?:secret|access|private)[ _-]?key(?:[ _-]?id)?|token|secret|password|passwd|pwd))["'`]?[ \t]*(?::|=|\bis\b)[ \t]*(["'`]?)([^\s"'`,;]{8,400})\2/gi;

/** A value a person would paste as a credential, as opposed to a word, an address or a piece of code. */
const credible = (v: string) => /\d/.test(v) && /[A-Za-z]/.test(v) && !/[()[\]{}<>$]|^https?:|^process\.|^os\.|^env\./.test(v);

const PLACEHOLDER = /\{\{secret:([a-z0-9_]{1,60})\}\}/g;
const slug = (s: string) => s.toLowerCase().replace(/^(?:the|my|a|an|this|our|your|and|with|use) /, "").replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 50) || "secret";
export const envName = (name: string) => `LOCUS_SECRET_${name.toUpperCase()}`;

/**
 * Credentials the user pastes. The value goes to the encrypted store before the message is saved; the model, the
 * history and the logs only ever hold {{secret:name}}. The value is put back at the last moment, in the calls that may
 * use one (commands, file writes, connector setup), and each of those asks the user first.
 */
export class Vault {
  private values: Map<string, string> | null = null;

  constructor(
    private db: DB,
    private secrets: Secrets,
  ) {}

  names(): string[] {
    return (this.db.prepare("SELECT id FROM secrets WHERE id LIKE 'vault:%' ORDER BY id").all() as { id: string }[]).map((r) => r.id.slice(6));
  }

  private all(): Map<string, string> {
    return (this.values ??= new Map(this.names().map((n) => [n, this.secrets.get<string>(`vault:${n}`) ?? ""])));
  }

  /** Stores a value and returns its name: the same value keeps its name, another value under a taken name gets a number. */
  put(wanted: string, value: string): string {
    const all = this.all();
    for (const [n, v] of all) if (v === value) return n;
    const base = slug(wanted);
    let name = base;
    for (let i = 2; all.has(name); i++) name = `${base}_${i}`;
    this.secrets.set(`vault:${name}`, value);
    all.set(name, value);
    return name;
  }

  delete(name: string) {
    this.secrets.delete(`vault:${name}`);
    this.values?.delete(name);
  }

  get(name: string): string | undefined {
    return this.all().get(name);
  }

  /** Moves every credential in the text into the vault. */
  protect(text: string): { text: string; names: string[] } {
    const names: string[] = [];
    const keep = (wanted: string, value: string) => {
      const n = this.put(wanted, value);
      if (!names.includes(n)) names.push(n);
      return `{{secret:${n}}}`;
    };
    let out = text;
    // One that is already saved is found wherever it appears.
    if (this.names().length) out = this.redact(out);
    for (const [rx, name] of KNOWN) out = out.replace(rx, (v) => keep(name, v));
    out = out.replace(NAMED, (whole, label: string, _q: string, value: string) => {
      const v = value.replace(/[.!?)]+$/, "");
      return credible(v) ? whole.replace(v, () => keep(label, v)) : whole;
    });
    return { text: out, names };
  }

  uses(x: unknown): string[] {
    const text = typeof x === "string" ? x : (JSON.stringify(x) ?? "");
    return [...new Set([...text.matchAll(PLACEHOLDER)].map((m) => m[1]))];
  }

  private value(name: string): string {
    const v = this.get(name);
    if (v === undefined) throw new Error(`there is no saved credential named ${name}. Saved: ${this.names().join(", ") || "none"}. Ask the user to paste it.`);
    return v;
  }

  /** Puts the values back into a call's arguments. */
  expand<T>(x: T): T {
    return walk(x, (s) => s.replace(PLACEHOLDER, (_, n: string) => this.value(n)));
  }

  /** Commands get credentials as environment variables, so they appear in no command line and need no quoting. */
  forShell(command: string): { command: string; env: Record<string, string> } {
    const env: Record<string, string> = {};
    let quote = "";
    let out = "";
    for (let i = 0; i < command.length; i++) {
      PLACEHOLDER.lastIndex = i;
      const m = command.startsWith("{{secret:", i) ? PLACEHOLDER.exec(command) : null;
      if (m && m.index === i) {
        env[envName(m[1])] = this.value(m[1]);
        const ref = `\${${envName(m[1])}}`;
        out += quote === "'" ? `'"${ref}"'` : quote === '"' ? ref : `"${ref}"`;
        i += m[0].length - 1;
        continue;
      }
      const c = command[i];
      if (c === "\\" && quote !== "'") {
        out += c + (command[++i] ?? "");
        continue;
      }
      if (c === quote) quote = "";
      else if (!quote && (c === "'" || c === '"')) quote = c;
      out += c;
    }
    PLACEHOLDER.lastIndex = 0;
    return { command: out, env };
  }

  /** Replaces saved values by their names wherever they turn up: tool output, diffs, approval cards. */
  redact<T>(x: T): T {
    const all = [...this.all()].filter(([, v]) => v.length >= 8).sort((a, b) => b[1].length - a[1].length);
    if (!all.length) return x;
    return walk(x, (s) => all.reduce((t, [n, v]) => (t.includes(v) ? t.replaceAll(v, `{{secret:${n}}}`) : t), s));
  }
}

function walk<T>(x: T, fn: (s: string) => string): T {
  if (typeof x === "string") return fn(x) as T;
  if (Array.isArray(x)) return x.map((v) => walk(v, fn)) as T;
  if (x && typeof x === "object") return Object.fromEntries(Object.entries(x).map(([k, v]) => [k, walk(v, fn)])) as T;
  return x;
}

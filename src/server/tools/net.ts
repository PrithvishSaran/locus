import dns from "node:dns/promises";
import net from "node:net";

/** True for loopback, private, link-local, CGNAT, multicast and unspecified addresses (IPv4 and IPv6). */
export function isPrivateAddress(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split(".").map(Number);
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a >= 224
    );
  }
  if (net.isIPv6(ip)) {
    const v = ip.toLowerCase();
    if (v === "::" || v === "::1") return true;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(v);
    if (mapped) return isPrivateAddress(mapped[1]);
    return /^(fc|fd|fe8|fe9|fea|feb|ff)/.test(v);
  }
  return true;
}

/** Refuses non-http(s) URLs and hosts that resolve to a non-public address (SSRF guard for fetches the model asks for). */
export async function assertPublicUrl(url: URL): Promise<void> {
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error(`only http and https URLs can be fetched (got ${url.protocol})`);
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) throw new Error(`${host} is a local address`);
  const addrs = net.isIP(host) ? [host] : (await dns.lookup(host, { all: true })).map((a) => a.address);
  if (!addrs.length) throw new Error(`${host} does not resolve`);
  const bad = addrs.find(isPrivateAddress);
  if (bad) throw new Error(`${host} resolves to a private address (${bad}); local network targets are blocked`);
}

/** Normalized form used for provenance comparisons: no fragment, no trailing slash, lowercase host. */
export function normalizeUrl(u: string): string | null {
  try {
    const url = new URL(u);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    url.hash = "";
    url.hostname = url.hostname.toLowerCase();
    let s = url.toString();
    if (s.endsWith("/") && url.pathname !== "/") s = s.slice(0, -1);
    if (url.pathname === "/" && !url.search) s = s.replace(/\/$/, "");
    return s;
  } catch {
    return null;
  }
}

const URL_RE = /https?:\/\/[^\s<>"'`)\]}]+/gi;

/** URLs in free text (trailing punctuation trimmed). */
export function extractUrls(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(URL_RE)) {
    const n = normalizeUrl(m[0].replace(/[.,;:!?]+$/, ""));
    if (n) out.push(n);
  }
  return out;
}

export const BROWSER_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";

/** fetch with manual redirects (each hop re-checked), a timeout and a size cap. */
export async function safeFetch(url: URL, opts: { signal?: AbortSignal; maxBytes?: number; timeoutMs?: number; headers?: Record<string, string> } = {}) {
  const maxBytes = opts.maxBytes ?? 4_000_000;
  const signal = AbortSignal.any([AbortSignal.timeout(opts.timeoutMs ?? 15000), ...(opts.signal ? [opts.signal] : [])]);
  let current = url;
  for (let hop = 0; hop < 6; hop++) {
    await assertPublicUrl(current);
    const res = await fetch(current, {
      redirect: "manual",
      signal,
      headers: { "user-agent": BROWSER_UA, accept: "text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.5", "accept-language": "en-US,en;q=0.8", ...opts.headers },
    });
    if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
      current = new URL(res.headers.get("location")!, current);
      continue;
    }
    const reader = res.body?.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    if (reader) {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > maxBytes) {
          await reader.cancel();
          break;
        }
        chunks.push(value);
      }
    }
    const buf = Buffer.concat(chunks);
    return { url: current, status: res.status, contentType: res.headers.get("content-type") ?? "", body: buf, truncated: size > maxBytes };
  }
  throw new Error("too many redirects");
}

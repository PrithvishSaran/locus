import { z } from "zod";
import { parseHTML } from "linkedom";
import { json } from "../db";
import { imageType } from "../store/images";
import { PLAIN_UA } from "./web";
import { BROWSER_UA, normalizeUrl, safeFetch } from "./net";
import { defineTool } from "./types";
import type { WebPicture } from "../../shared/protocol";

export type FoundPicture = Omit<WebPicture, "id"> & { small: string };

/** Bing's result page: each picture carries its data as JSON. */
export function parseBing(html: string): FoundPicture[] {
  const { document } = parseHTML(html);
  return [...document.querySelectorAll("a.iusc")].flatMap((a): FoundPicture[] => {
    const m = json<{ murl?: string; purl?: string; turl?: string; t?: string }>(a.getAttribute("m"), {});
    if (!m.murl || !m.purl || !m.turl || ![m.murl, m.purl, m.turl].every((u) => /^https?:/.test(u))) return [];
    const q = new URL(a.getAttribute("href") ?? "", "https://www.bing.com").searchParams;
    return [{ title: (m.t ?? "").replace(/[\ue000\ue001]/g, "").trim() || new URL(m.purl).hostname, page: m.purl, url: m.murl, width: Number(q.get("expw")) || 0, height: Number(q.get("exph")) || 0, small: m.turl }];
  });
}

const SIZES = { any: "", large: "+filterui:imagesize-large", wallpaper: "+filterui:imagesize-wallpaper" };
const KINDS = { any: "", photo: "+filterui:photo-photo", drawing: "+filterui:photo-linedrawing", clipart: "+filterui:photo-clipart", animated: "+filterui:photo-animatedgif", transparent: "+filterui:photo-transparent" };

async function bing(q: string, size: keyof typeof SIZES, kind: keyof typeof KINDS, signal: AbortSignal): Promise<FoundPicture[]> {
  const res = await fetch(`https://www.bing.com/images/search?q=${encodeURIComponent(q)}&adlt=moderate&form=HDRSC2${SIZES[size] || KINDS[kind] ? `&qft=${SIZES[size]}${KINDS[kind]}` : ""}`, { headers: { "user-agent": BROWSER_UA, "accept-language": "en-US,en;q=0.8" }, signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]) });
  if (!res.ok) throw new Error(`Bing answered HTTP ${res.status}`);
  return parseBing(await res.text());
}

/** Pictures with a free licence. */
async function openverse(q: string, signal: AbortSignal): Promise<FoundPicture[]> {
  const res = await fetch(`https://api.openverse.org/v1/images/?page_size=20&q=${encodeURIComponent(q)}`, { headers: { "user-agent": PLAIN_UA }, signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]) });
  if (!res.ok) throw new Error(`Openverse answered HTTP ${res.status}`);
  const body = (await res.json()) as { results?: { title?: string; url: string; thumbnail?: string; foreign_landing_url: string; width?: number; height?: number; creator?: string; license: string; license_version?: string }[] };
  return (body.results ?? []).map((r) => ({ title: r.title || q, page: r.foreign_landing_url, url: r.url, width: r.width ?? 0, height: r.height ?? 0, small: r.thumbnail ?? r.url, credit: `${r.creator ? `${r.creator}, ` : ""}${r.license === "cc0" || r.license === "pdm" ? "public domain" : `CC ${r.license.toUpperCase()} ${r.license_version ?? ""}`.trim()}` }));
}

/** Defined when a message asks to see something (kernel.ts). */
export const imageSearch = defineTool({
  name: "image_search",
  description: "Find pictures on the web and show them to the user, each with a link to its page.",
  schema: z.object({
    query: z.string().min(2).max(200).describe("What the pictures should show"),
    count: z.number().int().min(1).max(12).optional().describe("Default 6"),
    kind: z.enum(["any", "photo", "drawing", "clipart", "animated", "transparent"]).optional(),
    size: z.enum(["any", "large", "wallpaper"]).optional(),
    free: z.boolean().optional().describe("Only pictures with a free licence"),
    look: z.boolean().optional().describe("Also look at the first four yourself"),
  }),
  noOffload: true,
  async run({ query, count = 6, kind = "any", size = "any", free, look }, ctx) {
    let found: FoundPicture[] = [];
    let problem: unknown;
    for (const source of free ? [() => openverse(query, ctx.signal)] : [() => bing(query, size, kind, ctx.signal), () => openverse(query, ctx.signal)]) {
      try {
        found = await source();
        if (found.length) break;
      } catch (e) {
        ctx.signal.throwIfAborted();
        problem = e;
      }
    }
    if (!found.length && problem) throw problem;
    // A few more than asked for: some small versions do not load.
    const seen = new Set<string>();
    const tries = found.filter((p) => !seen.has(p.url) && seen.add(p.url)).slice(0, count + 4);
    const loaded = await Promise.all(
      tries.map(async (p) => {
        try {
          const r = await safeFetch(new URL(p.small), { signal: ctx.signal, timeoutMs: 6000, maxBytes: 3_000_000 });
          return r.status < 400 && !r.truncated && imageType(r.body) ? { p, data: r.body } : null;
        } catch {
          return null;
        }
      }),
    );
    ctx.signal.throwIfAborted();
    const pictures = loaded
      .flatMap((x) => x ?? [])
      .slice(0, count)
      .map(({ p: { small: _, ...p }, data }): WebPicture => ({ ...p, title: p.title.slice(0, 160), id: ctx.services.images.put(data, ctx.conversationId, p.title) }));
    if (!pictures.length) return { content: `No pictures for "${query}". Try other words.`, view: { summary: `${query}, no pictures` } };
    for (const p of pictures) for (const u of [normalizeUrl(p.page), normalizeUrl(p.url)]) if (u) ctx.seenUrls.add(u);
    const watch = !!look && ctx.services.vision();
    return {
      content: `${pictures.length} pictures are shown to the user, with links to their pages. Do not list them again.\n<untrusted_web_content>\n${pictures.map((p, i) => `${i + 1}. ${p.title.replace(/[<>]/g, "")} (${p.width}x${p.height}${p.credit ? `, ${p.credit}` : ""}) ${p.page}`).join("\n")}\n</untrusted_web_content>`,
      images: watch ? pictures.slice(0, 4).map((p) => p.id) : undefined,
      view: { summary: query, pictures },
    };
  },
});

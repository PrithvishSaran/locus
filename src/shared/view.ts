/** How a file is shown in the side panel, told from its name. */
export type ViewKind = "pdf" | "docx" | "xlsx" | "pptx" | "csv" | "markdown" | "html" | "image" | "video" | "audio" | "text" | "unknown";

const TEXT = "text/plain; charset=utf-8";
const TYPES: [ViewKind, Record<string, string>][] = [
  ["pdf", { pdf: "application/pdf" }],
  ["image", { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", avif: "image/avif", bmp: "image/bmp", ico: "image/x-icon", svg: "image/svg+xml" }],
  ["video", { mp4: "video/mp4", m4v: "video/mp4", mov: "video/mp4", webm: "video/webm", ogv: "video/ogg", mkv: "video/x-matroska" }],
  ["audio", { mp3: "audio/mpeg", m4a: "audio/mp4", aac: "audio/aac", wav: "audio/wav", ogg: "audio/ogg", oga: "audio/ogg", opus: "audio/ogg", flac: "audio/flac", weba: "audio/webm" }],
];
const OFFICE: Record<string, ViewKind> = { docx: "docx", docm: "docx", dotx: "docx", xlsx: "xlsx", xlsm: "xlsx", pptx: "pptx", pptm: "pptx", ppsx: "pptx" };
const TEXTS =
  "txt log json jsonl json5 jsonc ndjson yaml yml toml ini cfg conf env properties xml css scss less js jsx mjs cjs ts tsx mts cts vue svelte py pyi ipynb rs go java kt kts c h cpp hpp cc cs rb php sh bash zsh fish ps1 psm1 bat cmd sql r swift lua tex bib diff patch lock graphql proto gradle cmake mk dockerfile gitignore gitattributes editorconfig srt vtt rst adoc"
    .split(" ");

export const extOf = (name: string) => {
  const base = name.slice(Math.max(name.lastIndexOf("/"), name.lastIndexOf("\\")) + 1).toLowerCase();
  return base.slice(base.lastIndexOf(".") + 1);
};

/**
 * What to do with a file and the type it is served with. Pages, scripts and everything else that is not on the list
 * never get a type a browser would run: they are plain text or bytes.
 */
export function viewOf(name: string): { kind: ViewKind; mime: string } {
  const ext = extOf(name);
  for (const [kind, types] of TYPES) if (Object.hasOwn(types, ext)) return { kind, mime: types[ext] };
  if (Object.hasOwn(OFFICE, ext)) return { kind: OFFICE[ext], mime: "application/octet-stream" };
  if (ext === "csv" || ext === "tsv") return { kind: "csv", mime: TEXT };
  if (["md", "markdown", "mdx"].includes(ext)) return { kind: "markdown", mime: TEXT };
  if (["html", "htm", "xhtml"].includes(ext)) return { kind: "html", mime: TEXT };
  if (TEXTS.includes(ext)) return { kind: "text", mime: TEXT };
  return { kind: "unknown", mime: "application/octet-stream" };
}

import { strFromU8, unzipSync } from "fflate";

const TEXT_NAME = /\.(?:txt|md|markdown|csv|tsv|json|jsonl|ya?ml|toml|ini|log|xml|html?|s?css|jsx?|tsx?|mjs|cjs|py|rs|go|java|kt|c|h|cpp|hpp|cs|rb|php|sh|ps1|bat|sql|r|swift|lua|tex|rtf|srt|vtt)$/i;
const MAX_UNZIPPED = 60_000_000;

const plain = (xml: string) =>
  xml
    .replace(/<[^>]+>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Math.min(Number(n), 0x10ffff)))
    .replace(/&amp;/g, "&");
const number = (path: string) => Number(/(\d+)\.xml$/.exec(path)?.[1] ?? 0);

function office(data: Uint8Array, wanted: RegExp): [string, string][] {
  let size = 0;
  const files = unzipSync(data, {
    filter: (f) => {
      if (!wanted.test(f.name)) return false;
      size += f.originalSize;
      if (size > MAX_UNZIPPED) throw new Error("the document is too large when unpacked");
      return true;
    },
  });
  return Object.entries(files)
    .map(([k, v]): [string, string] => [k, strFromU8(v)])
    .sort((a, b) => number(a[0]) - number(b[0]));
}

function sheets(data: Uint8Array): string {
  const parts = office(data, /^xl\/(?:sharedStrings|worksheets\/sheet\d+)\.xml$/);
  const shared = [...(parts.find(([k]) => k.endsWith("sharedStrings.xml"))?.[1] ?? "").matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)].map((m) => plain(m[1]));
  return parts
    .filter(([k]) => k.includes("worksheets/"))
    .map(([k, xml]) => {
      const rows = [...xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)].map((r) =>
        [...r[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)]
          .map(([, attrs, body = ""]) => {
            const v = /<v[^>]*>([\s\S]*?)<\/v>/.exec(body)?.[1] ?? "";
            return /\bt="s"/.test(attrs) ? (shared[Number(v)] ?? "") : /<is>/.test(body) ? plain(body) : plain(v);
          })
          .join("\t"),
      );
      return `Sheet ${number(k)}\n${rows.join("\n")}`;
    })
    .join("\n\n");
}

/** The text of a file the user gives to a project; null when only a program can read it (PDFs and pictures, say). */
export function extractText(name: string, data: Uint8Array): string | null {
  try {
    if (/\.docx$/i.test(name))
      return office(data, /^word\/document\.xml$/)
        .map(([, x]) => plain(x.replace(/<w:tab\/>/g, "\t").replace(/<\/w:p>|<w:br\/>/g, "\n")))
        .join("\n")
        .trim();
    if (/\.pptx$/i.test(name))
      return office(data, /^ppt\/slides\/slide\d+\.xml$/)
        .map(([k, x]) => `Slide ${number(k)}\n${plain(x.replace(/<\/a:p>/g, "\n")).trim()}`)
        .join("\n\n");
    if (/\.xlsx$/i.test(name)) return sheets(data);
  } catch {
    return null;
  }
  // By content as well as by name: a null byte means it is not text.
  if (data.subarray(0, 8000).includes(0)) return null;
  const text = new TextDecoder("utf-8").decode(data);
  return TEXT_NAME.test(name) || !text.slice(0, 8000).includes("\ufffd") ? text : null;
}

import type { ArtifactKind } from "./protocol";

const EXT: Record<ArtifactKind, string> = { markdown: "md", code: "txt", html: "html", svg: "svg", csv: "csv" };
const LANG_EXT: Record<string, string> = { python: "py", typescript: "ts", javascript: "js", rust: "rs", go: "go", java: "java", c: "c", cpp: "cpp", bash: "sh", powershell: "ps1", json: "json", sql: "sql", css: "css", html: "html", yaml: "yml" };

export const extensionOf = (a: { kind: ArtifactKind; language?: string | null }) => (a.kind === "code" ? (LANG_EXT[a.language ?? ""] ?? "txt") : EXT[a.kind]);
export const baseNameOf = (title: string) => title.replace(/[^\p{L}\p{N}_\- ]+/gu, "").trim() || "document";
/** What an artifact is called as a file. */
export const fileNameOf = (a: { title: string; kind: ArtifactKind; language?: string | null }) => `${baseNameOf(a.title)}.${extensionOf(a)}`;

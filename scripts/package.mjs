// Makes release/locus-setup.zip: the source and a fresh build, without libraries, chats or benchmark results.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const out = path.join(root, "release");
const stage = path.join(out, "locus");
const PARTS = [".claude/skills", "CLAUDE.md", "README.md", "SETUP.md", "bench/run.ts", "bench/tasks.ts", "dist", "docs", "index.html", "licenses", "LICENSE", "package-lock.json", "package.json", "scripts", "setup.bat", "skills", "src", "start-locus.bat", "start-locus.sh", "test", "tsconfig.json", "vite.config.ts", ".gitignore", ".gitattributes"];

fs.rmSync(out, { recursive: true, force: true });
for (const p of PARTS) fs.cpSync(path.join(root, p), path.join(stage, p), { recursive: true, preserveTimestamps: true });
// Batch files need Windows line ends and shell scripts must not have them, whatever this checkout uses.
for (const f of ["setup.bat", "start-locus.bat"]) fs.writeFileSync(path.join(stage, f), fs.readFileSync(path.join(stage, f), "utf8").replace(/\r?\n/g, "\r\n"));
fs.writeFileSync(path.join(stage, "start-locus.sh"), fs.readFileSync(path.join(stage, "start-locus.sh"), "utf8").replace(/\r\n/g, "\n"), { mode: 0o755 });
// Windows' own tar writes zip files; Git's does not.
const tar = process.platform === "win32" ? path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar";
execFileSync(tar, ["-a", "-c", "-f", "locus-setup.zip", "locus"], { cwd: out });
fs.rmSync(stage, { recursive: true, force: true });
console.log(`release/locus-setup.zip, ${(fs.statSync(path.join(out, "locus-setup.zip")).size / 1e6).toFixed(1)} MB`);

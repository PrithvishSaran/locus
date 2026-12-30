import fs from "node:fs";
import path from "node:path";

const cache = new Map<string, string | null>();

/**
 * Absolute path of a program on PATH. Programs are never started by bare name: Windows looks in the working folder
 * first, so a project containing its own git.exe or rg.exe would run instead of the real one.
 */
export function findExe(name: string): string | null {
  const hit = cache.get(name);
  if (hit !== undefined) return hit;
  const exts = process.platform === "win32" ? [".exe"] : [""];
  let found: string | null = null;
  for (const dir of (process.env.PATH ?? process.env.Path ?? "").split(path.delimiter)) {
    if (!dir || !path.isAbsolute(dir)) continue;
    for (const ext of exts) {
      const p = path.join(dir, name + ext);
      if (!found && fs.existsSync(p)) found = p;
    }
  }
  cache.set(name, found);
  return found;
}

/** Git Bash on Windows (never System32\bash.exe, which is WSL and sees another filesystem), bash or sh elsewhere. */
export function findBash(): string | null {
  if (process.platform !== "win32") return findExe("bash") ?? findExe("sh");
  const git = findExe("git");
  const roots = [git ? path.resolve(path.dirname(git), "..") : "", git ? path.resolve(path.dirname(git), "..", "..") : "", "C:\\Program Files\\Git"];
  for (const r of roots) {
    const p = r && path.join(r, "bin", "bash.exe");
    if (p && fs.existsSync(p)) return p;
  }
  return null;
}

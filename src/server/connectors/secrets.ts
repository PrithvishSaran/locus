import { execFileSync } from "node:child_process";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { DB } from "../db";

/** Encrypts or decrypts with Windows' per-user data protection, so the key file is useless on another account or PC. */
function dpapi(mode: "Protect" | "Unprotect", data: Buffer): Buffer {
  const exe = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const script = `Add-Type -AssemblyName System.Security; $d=[Convert]::FromBase64String([Console]::In.ReadLine()); [Console]::Out.Write([Convert]::ToBase64String([Security.Cryptography.ProtectedData]::${mode}($d,$null,'CurrentUser')))`;
  return Buffer.from(execFileSync(exe, ["-NoProfile", "-NonInteractive", "-Command", script], { input: `${data.toString("base64")}\n`, windowsHide: true, timeout: 20_000 }).toString(), "base64");
}

/** Sign-in tokens, client secrets and server environment values, encrypted at rest. */
export class Secrets {
  private key: Buffer | null = null;

  constructor(
    private db: DB,
    private dataDir: string,
  ) {}

  private master(): Buffer {
    if (this.key) return this.key;
    const file = path.join(this.dataDir, "secret.key");
    const win = process.platform === "win32";
    if (fs.existsSync(file)) {
      const raw = Buffer.from(fs.readFileSync(file, "utf8"), "base64");
      return (this.key = win ? dpapi("Unprotect", raw) : raw);
    }
    const key = randomBytes(32);
    fs.writeFileSync(file, (win ? dpapi("Protect", key) : key).toString("base64"), { mode: 0o600 });
    return (this.key = key);
  }

  get<T>(id: string): T | null {
    const r = this.db.prepare("SELECT value FROM secrets WHERE id = ?").get(id) as { value: string } | undefined;
    if (!r) return null;
    const [iv, tag, body] = r.value.split(".").map((x) => Buffer.from(x, "base64"));
    const d = createDecipheriv("aes-256-gcm", this.master(), iv);
    d.setAAD(Buffer.from(id));
    d.setAuthTag(tag);
    return JSON.parse(Buffer.concat([d.update(body), d.final()]).toString("utf8")) as T;
  }

  set(id: string, value: unknown) {
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", this.master(), iv);
    c.setAAD(Buffer.from(id));
    const body = Buffer.concat([c.update(JSON.stringify(value), "utf8"), c.final()]);
    const text = [iv, c.getAuthTag(), body].map((b) => b.toString("base64")).join(".");
    this.db.prepare("INSERT INTO secrets (id, value) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET value = excluded.value").run(id, text);
  }

  delete(id: string) {
    this.db.prepare("DELETE FROM secrets WHERE id = ?").run(id);
  }
}

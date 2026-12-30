import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

interface Entry {
  name: string;
  version: string;
  file_name: string;
  sha256: string;
  imports: string[];
  depends: string[];
  install_dir: string;
  package_type: string;
  tool?: object;
  unvendored_tests: boolean;
}
interface Lock {
  info: { python: string };
  packages: Record<string, Entry>;
}

const pypi = (name: string, version: string, imports: string[], depends: string[], at: string, sha256: string): Entry & { url: string } => ({
  name,
  version,
  imports,
  depends,
  sha256,
  file_name: at.split("/").pop()!,
  url: `https://files.pythonhosted.org/packages/${at}`,
  install_dir: "site",
  package_type: "package",
  unvendored_tests: false,
});

/** Office and PDF files: pure Python, not part of Pyodide's own set, pinned by hash. */
const EXTRA = [
  pypi("et-xmlfile", "2.0.0", ["et_xmlfile"], [], "c1/8b/5fe2cc11fee489817272089c4203e679c63b570a5aaeb18d852ae3cbba6a/et_xmlfile-2.0.0-py3-none-any.whl", "7a91720bc756843502c3b7504c77b8fe44217c85c537d85037f0f536151b2caa"),
  pypi("openpyxl", "3.1.5", ["openpyxl"], ["et-xmlfile"], "c0/da/977ded879c29cbd04de313843e76868e6e13408a94ed6b987245dc7c8506/openpyxl-3.1.5-py2.py3-none-any.whl", "5282c12b107bffeef825f4617dc029afaf41d0ea60823bbb665ef3079dc79de2"),
  pypi("xlsxwriter", "3.3.7", ["xlsxwriter"], [], "ec/ae/fff452ce6310e87e8b94ea9b941123320b0b1567367466afab7c9ef8d60c/xlsxwriter-3.3.7-py3-none-any.whl", "84de3a3305e003b4d5a8dfaa48af9b62dc0f3c8a216bda967d032e9e6ec738ae"),
  pypi("python-docx", "1.2.0", ["docx"], ["lxml", "typing-extensions"], "d0/00/1e03a4989fa5795da308cd774f05b704ace555a70f9bf9d3be057b680bcf/python_docx-1.2.0-py3-none-any.whl", "3fd478f3250fbbbfd3b94fe1e985955737c145627498896a8a6bf81f4baf66c7"),
  pypi("python-pptx", "1.0.2", ["pptx"], ["pillow", "xlsxwriter", "lxml", "typing-extensions"], "d9/4f/00be2196329ebbff56ce564aa94efb0fbc828d00de250b1980de1a34ab49/python_pptx-1.0.2-py3-none-any.whl", "160838e0b8565a8b1f67947675886e9fea18aa5e795db7ae531606d68e785cba"),
  pypi("pypdf", "7.4.2", ["pypdf"], [], "22/9e/d1dfa9f3fe72390050fff365c34137aab93f9d46771046fdd33ba0281ada/pypdf-7.4.2-py3-none-any.whl", "50c057d2928b337757944aff50d9da4f72666381f9f94f3684f490f1380bd3f7"),
];

const CORE: Record<string, string> = {
  "pyodide.mjs": "text/javascript",
  "pyodide.asm.mjs": "text/javascript",
  "pyodide.asm.wasm": "application/wasm",
  "python_stdlib.zip": "application/zip",
};

/**
 * The files Python runs from. The interpreter comes with Locus. A library is fetched the first time some code imports
 * it, only by a name in the list, checked against its hash, and kept in the data folder.
 */
export class Packages {
  private lock: Lock;
  private byFile: Map<string, Entry & { url?: string }>;
  private fetching = new Map<string, Promise<Buffer>>();
  readonly python: string;

  constructor(
    private core: string,
    private cache: string,
    private get: (url: string) => Promise<Response> = (url) => fetch(url, { signal: AbortSignal.timeout(120_000) }),
  ) {
    this.lock = JSON.parse(fs.readFileSync(path.join(core, "pyodide-lock.json"), "utf8")) as Lock;
    this.python = this.lock.info.python;
    const { version } = JSON.parse(fs.readFileSync(path.join(core, "package.json"), "utf8")) as { version: string };
    this.byFile = new Map(Object.values(this.lock.packages).map((p) => [p.file_name, { ...p, url: `https://cdn.jsdelivr.net/pyodide/v${version}/full/${p.file_name}` }]));
    for (const e of EXTRA) {
      const { url, ...entry } = e;
      this.lock.packages[e.name] = entry;
      this.byFile.set(e.file_name, { ...entry, url });
    }
  }

  /** One file by its bare name, or null when the sandbox has no business with it. */
  async file(name: string): Promise<{ body: Buffer; type: string } | null> {
    if (name === "pyodide-lock.json") return { body: Buffer.from(JSON.stringify(this.lock)), type: "application/json" };
    if (Object.hasOwn(CORE, name)) return { body: fs.readFileSync(path.join(this.core, name)), type: CORE[name] };
    const p = this.byFile.get(name);
    if (!p) return null;
    let job = this.fetching.get(name);
    if (!job) {
      job = this.load(p).finally(() => this.fetching.delete(name));
      this.fetching.set(name, job);
    }
    return { body: await job, type: "application/octet-stream" };
  }

  private async load(p: Entry & { url?: string }): Promise<Buffer> {
    const good = (b: Buffer) => createHash("sha256").update(b).digest("hex") === p.sha256;
    const at = path.join(this.cache, p.file_name);
    try {
      const kept = fs.readFileSync(at);
      if (good(kept)) return kept;
    } catch {
      // not fetched yet
    }
    const r = await this.get(p.url!);
    if (!r.ok) throw new Error(`${p.name} could not be downloaded (HTTP ${r.status})`);
    const body = Buffer.from(await r.arrayBuffer());
    if (!good(body)) throw new Error(`${p.name} does not match its known hash, so it was not used`);
    fs.mkdirSync(this.cache, { recursive: true });
    const part = `${at}.${process.pid}.part`;
    fs.writeFileSync(part, body);
    fs.renameSync(part, at);
    return body;
  }
}

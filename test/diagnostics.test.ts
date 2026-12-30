import fs from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { added, Diagnostics, type Problem } from "../src/server/code/diagnostics";
import { tmp, writeWebProject } from "./fixture";

describe("type errors after an edit", () => {
  const logs: string[] = [];
  const d = new Diagnostics((m) => logs.push(m));
  afterAll(() => d.stop());

  it("counts only what is new, wherever it moved", () => {
    const p = (file: string, line: number, message: string): Problem => ({ file, line, column: 1, message, code: "TS1" });
    expect(added([p("a", 1, "x")], [p("a", 9, "x")])).toEqual([]);
    expect(added([p("a", 1, "x")], [p("a", 1, "x"), p("a", 2, "x"), p("b", 1, "x")])).toEqual([p("a", 2, "x"), p("b", 1, "x")]);
  });

  it("sees TypeScript errors in the edited file and in the files that use it", async () => {
    const root = writeWebProject();
    const files = ["src/price.ts", "src/cart.ts"];
    const before = (await d.errors(root, files))!;
    expect(before.map((p) => `${p.file}:${p.line} ${p.code}`)).toEqual(["src/cart.ts:2 TS2322"]);
    const price = path.join(root, "src/price.ts");
    fs.writeFileSync(price, fs.readFileSync(price, "utf8").replace("amount", "cents"));
    const fresh = added(before, (await d.errors(root, files))!);
    expect(fresh).toHaveLength(1);
    expect(fresh[0]).toMatchObject({ file: "src/cart.ts", line: 3, code: "TS2339" });
    // A file that did not exist when the server started.
    fs.writeFileSync(path.join(root, "src/new.ts"), 'import { base } from "./price";\nexport const s: string = base;\n');
    expect((await d.errors(root, ["src/new.ts"]))!.map((p) => p.code)).toEqual(["TS2322"]);
    fs.rmSync(path.join(root, "src/new.ts"));
    expect(await d.errors(root, ["src/new.ts"])).toEqual([]);
    expect(logs).toEqual([]);
  }, 30_000);

  it("says nothing about languages it cannot check, or when it is off", async () => {
    expect(await d.errors(tmp(), ["a.css", "b.rs"])).toBeNull();
    d.enabled = false;
    expect(await d.errors(writeWebProject(), ["src/cart.ts"])).toBeNull();
    d.enabled = true;
  });

  it("sees Python errors when Pyright is installed", async () => {
    const root = tmp();
    fs.writeFileSync(path.join(root, "a.py"), "def f(n: int) -> int:\n    return n\n");
    const first = await d.errors(root, ["a.py"]);
    if (first === null) return; // no Pyright on this computer
    expect(first).toEqual([]);
    fs.writeFileSync(path.join(root, "a.py"), "def f(n: int) -> int:\n    return 'x'\n");
    expect((await d.errors(root, ["a.py"]))!.map((p) => [p.line, p.code])).toEqual([[2, "reportReturnType"]]);
    fs.writeFileSync(path.join(root, "a.py"), "def f(n: int) -> int:\n    return n\n");
    expect(await d.errors(root, ["a.py"])).toEqual([]);
  }, 30_000);
});

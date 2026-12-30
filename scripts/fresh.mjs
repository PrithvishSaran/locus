// Exit code 0 when dist holds a build of the current source, 1 when it has to be built again.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const time = (f) => fs.statSync(path.join(root, f), { throwIfNoEntry: false })?.mtimeMs;
const built = ["dist/web/index.html", "dist/server/main.mjs"].map(time);
const sources = [...fs.readdirSync(path.join(root, "src"), { recursive: true }).map((f) => path.join("src", f)), "index.html", "vite.config.ts", "package.json"];
process.exit(built.every((t) => t !== undefined) && Math.max(...sources.map(time)) <= Math.min(...built) ? 0 : 1);

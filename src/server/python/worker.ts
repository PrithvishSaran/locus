/** What runs inside the sandboxed browser page. Kept as text: it is served to that page, never loaded by the server. */

export const MEMORY_LIMIT = 768 * 1024 * 1024;

const HELPERS = String.raw`
import sys, os, io, base64, traceback, warnings
from pyodide.code import eval_code_async as _eval
os.makedirs("/work", exist_ok=True)
os.chdir("/work")
sys.path.insert(0, "/work")
warnings.filterwarnings("ignore", message=".*non-interactive.*")
_ns = {"__name__": "__main__"}

def _scan():
    out = {}
    for root, dirs, names in os.walk("/work"):
        dirs[:] = [d for d in dirs if d != "__pycache__" and not d.startswith(".")]
        for n in names:
            p = os.path.join(root, n)
            try:
                s = os.stat(p)
                out[os.path.relpath(p, "/work")] = (s.st_size, s.st_mtime_ns)
            except OSError:
                pass
    return out

def _put(name, data):
    with open(os.path.join("/work", name), "wb") as f:
        f.write(base64.b64decode(data))

async def _run(code):
    before = _scan()
    value = error = ""
    try:
        v = await _eval(code, _ns, filename="<cell>")
        if v is not None:
            _ns["_"] = v
            pd = sys.modules.get("pandas")
            if pd:
                pd.set_option("display.width", 160, "display.max_columns", 24)
            value = str(v) if type(v).__module__.split(".")[0] in ("pandas", "polars", "sympy") else repr(v)
    except SystemExit:
        pass
    except BaseException as e:
        tb = e.__traceback__
        while tb and tb.tb_frame.f_code.co_filename != "<cell>":
            tb = tb.tb_next
        error = "".join(traceback.format_exception(type(e), e, tb) if tb else traceback.format_exception_only(type(e), e)).strip()
    images = []
    plt = sys.modules.get("matplotlib.pyplot")
    if plt:
        for n in plt.get_fignums()[:6]:
            b = io.BytesIO()
            try:
                with warnings.catch_warnings():
                    warnings.simplefilter("ignore")
                    plt.figure(n).savefig(b, format="png", dpi=130, bbox_inches="tight")
                images.append(base64.b64encode(b.getvalue()).decode())
            except Exception as e:
                error = error or f"the figure could not be drawn: {e}"
        plt.close("all")
    sys.stdout.flush(); sys.stderr.flush()
    files, skipped, total = [], [], 0
    for name, sig in sorted(_scan().items()):
        if before.get(name) == sig:
            continue
        if sig[0] > 10_000_000 or total + sig[0] > 20_000_000 or len(files) >= 10:
            skipped.append(name)
            continue
        total += sig[0]
        with open(os.path.join("/work", name), "rb") as f:
            files.append([name, base64.b64encode(f.read()).decode()])
    return [value, error, images, files, skipped]
`;

export const WORKER_JS = `import { loadPyodide } from "/py/pyodide.mjs";
const LIMIT = ${MEMORY_LIMIT};
const grow = WebAssembly.Memory.prototype.grow;
// A refused grow becomes Python's MemoryError instead of taking the computer's memory.
WebAssembly.Memory.prototype.grow = function (pages) {
  if (this.buffer.byteLength + pages * 65536 > LIMIT) throw new RangeError("the sandbox's memory limit");
  return grow.call(this, pages);
};
const decoder = new TextDecoder();
let said = "", sentAt = 0, total = 0;
const flush = () => { if (said) postMessage({ type: "out", text: said }); said = ""; sentAt = Date.now(); };
const write = (bytes) => {
  const text = decoder.decode(bytes, { stream: true });
  if (total < 200000) said += text.slice(0, 200000 - total);
  total += text.length;
  if (said.length > 4000 || Date.now() - sentAt > 150) flush();
  return bytes.length;
};
let failed = null;
const ready = (async () => {
  const py = await loadPyodide({ indexURL: location.origin + "/py/", packageBaseUrl: location.origin + "/py/", env: { HOME: "/work", MPLBACKEND: "AGG" } });
  py.setStdout({ write });
  py.setStderr({ write });
  py.runPython(${JSON.stringify(HELPERS)});
  return py;
})().catch((e) => { failed = String(e && e.message || e); });
onmessage = async (e) => {
  const { code, files } = e.data;
  const py = await ready;
  if (failed) return postMessage({ type: "done", broken: failed });
  total = 0;
  try {
    const put = py.globals.get("_put");
    for (const [name, data] of files) put(name, data);
    put.destroy();
    const missing = [];
    await py.loadPackagesFromImports(code, { messageCallback: () => {}, errorCallback: (m) => missing.push(m) });
    if (/\\b(?:read_excel|to_excel|ExcelWriter)\\b/.test(code)) await py.loadPackage(["openpyxl"], { messageCallback: () => {}, errorCallback: (m) => missing.push(m) });
    postMessage({ type: "running" });
    const run = py.globals.get("_run");
    const result = await run(code);
    const [value, error, images, made, skipped] = result.toJs();
    result.destroy();
    run.destroy();
    flush();
    postMessage({ type: "done", value, error, images, files: made, skipped, missing });
  } catch (err) {
    flush();
    postMessage({ type: "done", broken: String(err && err.message || err) });
  }
};`;

/** The page around the worker. It only passes messages on; the worker can be stopped at any time, even in an endless loop. */
export const HOST_JS = `let worker = null;
window.warm = () => { worker ??= new Worker("/worker.js", { type: "module" }); };
window.run = (job, limits) => new Promise((resolve) => {
  warm();
  const end = (r) => { clearTimeout(timer); worker.onmessage = null; worker.onerror = null; resolve(r); };
  const kill = (why) => { worker.terminate(); end({ stopped: why }); worker = null; };
  let timer = setTimeout(() => kill("load"), limits.load);
  worker.onmessage = (e) => {
    const m = e.data;
    if (m?.type === "out") window.said(job.id, String(m.text));
    else if (m?.type === "running") { clearTimeout(timer); timer = setTimeout(() => kill("time"), limits.run); }
    else if (m?.type === "done") end(m);
  };
  worker.onerror = (e) => { const why = String(e.message || "the worker stopped"); kill(why); };
  worker.postMessage({ code: job.code, files: job.files });
});`;

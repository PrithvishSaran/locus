---
name: verify
description: How to build, run and verify Locus (local AI workspace) — tests, the mock model, browser checks, and the traps found so far.
---

# Verifying Locus

## Fast checks
- `npm test`: vitest, about 12 s; files run in parallel. `code-unit` covers permissions, edits, paths, checkpoints and
  shell; `code-run` drives whole coding runs against the mock. `shared` and `server` cover shared logic, the kernel end to end against the mock model (prefix-cache
  numbers, reflection fork, tool turns, ask_user, stop, compaction), the HTTP guard, the SSRF guard, QuickJS and memory.
- `npm run typecheck`: TypeScript 7 (`tsc`), whole project.
- `npm run build`: the UI to `dist/web` and the server to `dist/server/main.mjs`. The launcher runs the built server: about
  110 MB idle instead of about 270 MB through `tsx`.

## Run against the mock model (no GPU)
1. `npm run dev:mock`: scripted OpenAI-compatible server on :8095. `LOCUS_MOCK_DELAY_MS` sets the speed. Triggers come
   from the user's words: "calculator", "compare/chart/table", "search/latest/news", "app/game/simulation",
   "document/draft/report", "ask me/choose", "compute/sum of". Anything else gets a markdown sample.
   In code mode: "fix", "plan", "break it" (fails the project check), "server", "loop", "wait for" (a background job that wakes the model),
   "look at x.png", "save" with a pasted token. With `writeWebProject()`: "show the page on port N", "restyle", "rename the price", "leave it broken". In chat: a github.com link (install), "connect" with a pasted token, "turn off waking",
   "what did we …" (memory), any image. `LOCUS_MOCK_VISION=0` makes a model without vision. They expect the project
   that `writeProject()` in `test/fixture.ts` writes.
2. Start the server with `LOCUS_LLM_URL=http://127.0.0.1:8095/v1` and `LOCUS_DATA` pointing at a scratch folder (keeps
   test chats out of `data/`): `npx tsx src/server/main.ts`. It serves the built UI on http://127.0.0.1:7420.
3. Real model: start the user's model server. It needs most of the RAM; close big apps first.

## Connectors without an account
- `test/connectors.test.ts` runs against real MCP servers from `test/mcp-fixture.ts` (OAuth with registration, PKCE and
  refresh; stdio; a tool that asks for confirmation).
- By hand: `npx tsx test/mcp-fixture.ts http 8097`, then add `http://127.0.0.1:8097/mcp` under Plugins, Add, Connector by address. With the mock
  model say "check my inbox", "send mail" or "delete all". Browser previews block the sign-in popup for scripted clicks.
- The real Google sign-in needs the user's own client and has to be tried by them.

## Skills, vault, memory
- `test/setup.test.ts` and `test/memory-skills.test.ts`; GitHub is replaced by `fakeGitHub()` in `test/fixture.ts`. Test tokens are
  assembled in code so scanners do not flag them.
- Kernel tests see the real `~/.claude/skills` unless they set `skills.claude` to false.
- Meaning search was only tested with a stand-in embedder; the similarity limits in `memory/history.ts` are untuned.
- The suites are independent: run the files as separate `vitest run` processes to finish in about 13 s.

## Projects, styles, search
- `test/projects.test.ts` (what the model is told, memory scopes, deletion, export) and `test/search.test.ts` (parsing and ranking, offline).
- Mock triggers: "pictures of …" runs a real image search, "in the project files" calls `project_search`.
- DuckDuckGo blocks this address for several minutes after a few quick searches: do not test live search in loops. Its image endpoint always asks for a
  challenge, Brave answers 429 to Node, Mojeek 403; Bing Images and Openverse work.
- `image_search` and `project_search` are not in the fixed tool list: they are defined in the message that needs them (`agent/ondemand.ts`).

## Browser checks
- Files and search: `test/files.test.ts` (Range, path safety, types) and `test/transcript.test.ts`. The viewers themselves have no automated test: open one sample of
  each kind in the *Files* tab. `toDocx`/`toPptx` in `src/web/office.ts`, `openpyxl`, `python-pptx` and `ffmpeg -f lavfi -i testsrc` make samples.
- For many screenshots at once, a script with `playwright-core` and `channel: "msedge"` is quicker than the pane; headless Edge also shows PDFs.
- After stopping a server, check that its port is free: the old process otherwise keeps answering with the old build.
- A reply that starts and ends between two status polls must still appear: `status.runs` keeps finished runs for 30 s.
- Start the mock, API and web servers as separate previews. `npm run dev` inside a preview
  hangs before the API listens; it works in a normal terminal.
- `src/server/main.ts` has no watch mode: restart the server after server edits, and rebuild (`npm run build`) after
  UI edits.
- A URL that only changes the hash does not reload the page; add a query string to force a reload.
- While the browser pane is hidden, ResizeObserver callbacks arrive late. Read sizes after showing the pane.
- To catch something mid-stream (the Stop button), script it in page JS. The mock finishes before a manual click lands.

## Real model
- Start the model server; Qwen4-35B needs about 20 GB of free RAM. Then `npm run bench` (20 tasks, about 10 minutes), or
  `npm run bench -- --repeat 3 plan rename`. It uses Strata's only slot: do not chat at the same time.
- Change a prompt, a tool description or the tool list only with a benchmark run before and after. The mock always makes the right
  call, so it says nothing about how the model behaves.

## Token budget
- `test/tokens.test.ts` holds the limits. A routine tool must be listed (Qwen4 does not call unlisted ones), with a short
  description and few shown parameters. Rare ones belong behind `ToolSearch`.
- Real counts: Qwen4's vocabulary and chat template come with the model
  (`Qwen2TokenizerFast(vocab_file, merges_file)`, template set by hand).
- The mock returns calls to unlisted tools as text, as Strata does.

## Traps found
- This PC hands out random ports from 1024 up, and `fetch` and browsers refuse some of them ("bad port", e.g. 6667), which made
  whole suites fail at random. Test servers use `openPort()` from the mock (20000 to 60000).
- `test/preview.test.ts` and `test/diagnostics.test.ts` use the real Edge, TypeScript server and Pyright.
- A blocked navigation must be fulfilled with 204; aborting it leaves the browser on an error page.
- `start-locus.bat` rebuilds when `scripts/fresh.mjs` finds newer source. It must not set `LOCUS_LLM_URL`: an environment variable
  locks that setting in the app.
- Never start programs by bare name with a project as cwd: Windows searches the cwd first. Use `findExe()`.
- `C:\Windows\System32\bash.exe` is WSL. Code mode uses Git's `bin\bash.exe`.
- With ripgrep the last `-g` wins, so globs that hide secrets must come after the caller's glob.
- Strata's `response_format` appends a directive to the system message, which breaks the prefix cache. Side queries
  must carry their schema in the trailing user turn.
- Qwen4 puts the reasoning effort in the first prompt tokens: an effort change means a full re-read.
- DuckDuckGo answers Node `fetch` with a bot check (TLS fingerprint); the system `curl.exe` (Schannel) gets real
  results, so search falls back to it. Bing returns decoy results to scripts: do not use it.
- `node:sqlite` needs Node >= 22.13 and prints an ExperimentalWarning; `start-locus.bat` silences it with NODE_OPTIONS.
- Charts must keep their measured `<figure ref>` in every render state, or the ResizeObserver never attaches.

# Locus — architecture

Locus is a local-first AI workspace with two modes: **Chat** and **Code** (§10). Both run on
one kernel: an agent runtime, a scheduler for the inference slot, context and memory managers, and stores. A mode
is a profile: a system prompt, a tool set, and a layout.

The starting point was `chat-architecture.md` (claude.ai as seen from the model) and
[CopilotKit/OpenIntelligentUI](https://github.com/CopilotKit/OpenIntelligentUI) (cloned under `../reference/`).
Both assume a fast hosted model. Locus runs on **Qwen4-35B-A3B on Strata on an 8 GB laptop GPU**, so it starts from what that hardware costs.

## 1. Measured constraints that drive the design

| Fact (source) | Consequence |
|---|---|
| Decode 30–41 tok/s; prefill ~800–930 tok/s (Strata `run.log`) | Output tokens cost ~30× more than prompt tokens. Every design choice minimises *generated* tokens. |
| Strata serves **one sequence at a time behind a FIFO** (`serve/server.py` docstring) | A naive background job (title, memory) blocks the user's next answer. Needs a scheduler with priorities and preemption. |
| The slot reuses the **longest common prefix** of the held tokens (`pick_slot`, `server.py:2851`); usage reports `prompt_tokens_details.cached_tokens` | A turn whose prompt extends the previous one only prefills the new tail. Anything that rewrites earlier tokens pays a full re-read (30K tokens ≈ 35 s). |
| Qwen4's template puts `Reasoning effort is set to <word>.` as the **first tokens** of every prompt (`serve/qwen4_dialect.py`) | Changing thinking effort mid-conversation invalidates the *whole* cache. Per-turn effort routing (as an LLM router like Jev would do) is a cache killer here. |
| Template order: effort header → tool schemas → system text → history | Tools and the static system prompt form a prefix shared by every conversation at the same effort. |
| Strata streams `reasoning_content`, `content`, incremental `tool_calls[].function.arguments`, and `prompt_progress` when `return_progress: true` | Live thinking, streaming tool-argument previews and a real prefill progress bar are all possible. |
| `response_format` makes Strata **append its JSON directive to the system message** (`serve/structured.py`, `prepare_format`) | That rewrites the prefix ahead of the whole history. Side queries never use it: their schema goes in the trailing user turn and is validated by Locus (zod). |
| No vision projector configured; 64K context in the launcher | Text-only in v1; context budget 64K, compaction at ~70 %. |
| RAM is the tightest resource (~3.5 GB free with the model loaded) | No second model process (no separate embedding model or router model by default). |

## 2. What the research says, and what Locus takes from it

- **Generative UI** — Google's *Generative UI* paper (Leviathan et al., 2025) shows full HTML/JS pages are strongly
  preferred over markdown, *ignoring generation speed*. At 35 tok/s a 3K-token HTML app takes ~90 s. The
  OpenUI reliability benchmark (2026) puts declarative component formats at ~96 % structural validity, and finds
  that most failures of flat id-reference formats (json-render) are dangling references. A2UI 1.0 (Nov 2026)
  standardises the declarative, catalog-based approach. Fine-tuning work ("Toward frontier-quality declarative
  UI generation at small-model cost", 2026) shows small models handle catalogs of up to ~100 components.
  → **Two tiers.** `render_ui` takes a *nested* (not id-referenced) JSON spec over a fixed catalog of about 25
  components, with local state and a safe formula language. A working calculator costs ~150 tokens instead of ~3K.
  `render_app` is the escape hatch: sandboxed HTML/CSS/JS in the OpenIntelligentUI parameter order
  (`title → height → css → html → js`), shown as a live preview while it streams.
- **Context engineering** — Manus ("design around the KV-cache": stable prefix, append-only, no timestamps up
  front, mask tools rather than remove them), Anthropic (compaction, tool-result clearing, note-taking), LangChain
  Deep Agents (offload results over a threshold to files and keep a preview plus a handle), ACON (2026, compression
  guidelines matter most for *small* models). → A **cache-aware prompt layout** (§4), result offloading, and
  compaction at checkpoints only.
- **Memory** — Mem0 2026 (single-pass ADD-only extraction; fused retrieval over semantic, keyword and entity
  signals beats any one signal); Zep/Graphiti (bi-temporal facts: `valid_from` / `invalid_at` instead of
  deletion); Letta (sleep-time compute: consolidate off the critical path; plain stores are competitive).
  → SQLite FTS5 (BM25), entity overlap, recency and importance fused by reciprocal-rank fusion; temporal
  supersession; a small **core profile**. The profile is rendered deterministically from the stored facts, with no
  model call. Embeddings are not used yet: a second model process does not fit the RAM budget. They would join the
  fusion as one more ranked list.
- **Protocols** — AG-UI is the de facto agent↔app event stream (lifecycle, text, tool-call, state events),
  A2UI covers declarative UI, and MCP Apps covers iframe UIs (`ui/message`, sandboxed postMessage JSON-RPC).
  → Locus's wire events use **AG-UI event names**, and the iframe bridge follows the MCP Apps shape, so either can
  later be swapped for the standard SDKs.
- **Local chat apps** (Open WebUI, LibreChat, Jan, AnythingLLM). Jan v0.8.8 had to add origin checks because
  any web page could call its local API. → Locus binds to 127.0.0.1 and **rejects foreign Host/Origin headers**
  (DNS-rebinding and CSRF guard).

## 3. What changes compared with the two references

| Reference does | Locus does instead | Why |
|---|---|---|
| Separate router model (Jev) classifies every turn | The model picks tools itself; cheap heuristics pick thinking effort only when switching is nearly free | A second call on a 1-slot GPU doubles latency; effort changes break the cache |
| Free-form HTML for charts, calculators, tables | Declarative catalog first, HTML as an escape hatch | ~20× fewer generated tokens and validated output |
| Regenerates whole documents | Artifacts edited with exact-match `old → new` patches, versioned | Output tokens are the bottleneck |
| Checkpoints in process memory (`BoundedMemorySaver`) | SQLite: a message tree (branches), artifacts with versions, memories, blobs | Survives restarts; edit/regenerate create branches |
| Generated-UI state lost on re-render | Bridge `state.get/set` persisted per surface | Tools keep their inputs across reloads |
| Memory off, or extracted by a separate prompt | Extraction runs as a **prefix-forked side query** in idle time | See §5: near-zero prefill and full context |
| Streams that die with the tab | Runs live on the server; SSE with `Last-Event-ID` resumes | A slow local model must not lose a 2-minute answer to a reload |

## 4. Cache-aware prompt layout

```
┌ effort header        (template; fixed per conversation)                        ┐ shared by every
│ tool schemas         (fixed order, never added or removed mid-conversation)    │ conversation at
│ kernel system prompt (static text, no dates)                                   ┘ this effort
│ profile snapshot     (core memory, frozen when the conversation starts)
│ [summary checkpoint] (only after compaction)
│ history              (append-only; each user turn stored exactly as sent)
└ latest user turn  =  <context> date, recalled memories, attachments </context> + text
```

- **Frozen per-conversation snapshot.** The profile is copied into the conversation at its first turn. A
  later consolidation changes only *new* conversations, so existing ones keep their cache. New facts still reach
  every conversation through turn-level recall.
- **Each user turn is stored as sent** (`llm` column), recalled memories included, so the history re-renders
  to the same tokens.
- **Effort is sticky per conversation.** *Auto* chooses effort from the message. After the first turn it
  switches only when the predicted re-read is under ~4 s (`uncached tokens / prefill rate`). The UI shows that
  cost when the user forces a switch.
- **Tool results over ~6K characters are offloaded** to the blob store. The context gets the head, the tail and a
  `blob:` handle that `read_blob` pages through.
- **Compaction happens only at a checkpoint.** When the prompt passes 70 % of the context, an idle-time side query
  writes a structured summary. The next turn starts from `system + summary + recent turns`, so the cache is
  invalidated once instead of every turn.

## 5. Scheduler and prefix-forked side queries

One inference slot, a priority queue (`interactive` < `background`):

- A foreground request **preempts** a running background request: the scheduler aborts it, which cancels the
  HTTP request (Strata drops cancelled requests), and requeues it.
- The composer sends a throttled *typing* heartbeat. Background work does not start while the user is typing, so
  their next message never waits behind it.
- **Side queries are forks of the conversation tail**: the exact prompt of the finished turn plus one extra user
  message ("extract memories / title as JSON"). The slot already holds that prefix, so only the instruction is
  prefilled, and the extractor sees the whole conversation instead of a lossy excerpt. The next real turn shares
  the same prefix up to the last answer, so the chat's cache survives. One reflection per turn returns
  `{title?, memories[], supersedes[]}` in a single call.

## 6. Agent runtime

```
POST /api/chat ──► Run (server-owned, survives the tab)
                    ├─ context.assemble()      prompt per §4
                    ├─ scheduler.acquire(interactive)
                    ├─ provider.stream()       reasoning / text / tool-arg deltas, prefill progress, usage
                    ├─ tools (read-only ones in parallel; ask_user pauses the run without holding the slot)
                    └─ loop ≤ 10 steps ──► persist message ──► schedule reflection
Events (AG-UI names): RUN_STARTED · STEP_STARTED · REASONING_* · TEXT_MESSAGE_* · TOOL_CALL_START/ARGS/END/RESULT
                      · CUSTOM{progress|usage|interrupt|artifact|title} · RUN_FINISHED · RUN_ERROR
```

The reducer that folds events into message parts lives in `src/shared`, and **both** the server (which persists
the parts) and the browser (which renders them live) use it, so what streams is what is stored.

## 7. Tools (chat profile)

| Tool | Notes |
|---|---|
| `web_search` | SearXNG when `LOCUS_SEARXNG_URL` is set, else DuckDuckGo HTML. No keys. DuckDuckGo fingerprints Node's TLS and answers it with a bot check, so after the first refusal the request goes through the system `curl` (an argument array, no shell). Bing was tested and rejected: it returns unrelated decoy results to scripts. |
| `web_fetch` | Readability + Markdown, paged. **Provenance check**: only URLs the user wrote or a tool returned (the claude.ai rule). **SSRF guard**: refuses private, loopback and link-local addresses after DNS resolution. Content is wrapped as untrusted. |
| `run_js` | QuickJS compiled to WASM: no I/O, memory and time limits. For arithmetic and data work that small models get wrong. |
| `render_ui` | Declarative surface (catalog in `src/shared/ui-spec.ts`), validated; errors go back to the model for one self-repair. |
| `render_app` | Sandboxed iframe (`sandbox="allow-scripts"`, CSP, no same-origin). Bridge: `sendPrompt`, `openLink` (https only), `state.get/set`. |
| `artifact_create` / `artifact_edit` / `artifact_read` | Side-panel documents, code, HTML, SVG and CSV. Edits are exact-match patches; every edit is a new version. |
| `memory_search` / `memory_save` | Explicit recall and save; automatic extraction runs in reflection. |
| `python` | CPython in a browser sandbox: data, charts, Office and PDF files (§17). |
| `ask_user` | Interrupt: a card with options (label and what it means), one or several, free text, or skip; also answered from the message box. The run resumes with the answer. |
| `read_blob` | Pages through offloaded tool results. |

## 8. Storage (SQLite via `node:sqlite`, FTS5)

`conversations` (effort, profile snapshot, incognito, current leaf) · `messages` (tree: `parent_id`; `parts` for
display; `llm` for the exact prompt) · `artifacts` + `artifact_versions` · `memories` + `memories_fts`
(`valid_from`, `invalid_at`, `superseded_by`, importance, entities) · `transcript` + `transcript_fts` (§17: every message, call and
result, only added to) · `profile` · `blobs` · `ui_state` · `settings`.

## 9. Security boundaries

Binds 127.0.0.1 only; checks Host and Origin. Generated UI runs in a sandboxed iframe with no same-origin
access, and the bridge validates every call (`event.source`, schema, https-only links, size caps). Fetched web
text is labelled untrusted, fetches need provenance and pass the SSRF filter, and `run_js` runs in WASM with
limits. Incognito conversations neither write nor read memory.

## 10. Code mode

Code mode follows Claude Code's documented architecture on the kernel above. A mode is a `Profile`
(`src/server/agent/profiles.ts`: tools, step limit, compaction prompt); the loop, scheduler, runs and events are shared.

### Evidence behind the choices

| Finding | What Locus does |
|---|---|
| On Qwen4-35B-A3B, sending `reasoning_content` back between steps took a bare loop from 40 % to 67 % on 30 SWE-bench Verified tasks; `edit_file`, error coaching, a todo list, a thinking cap and output trimming all stayed inside noise ([nullhex, Dec 2026](https://nullhex.io/blog/two-lines-of-code)) | Reasoning is stored and replayed exactly. Strata's template keeps it (`preserve_thinking` defaults on). A test asserts it. The harness stays small |
| Same model, 25 harnesses: 18 tie for first, Claude Code at the top with 61.9 % ([leaderboard, Dec 2026](https://beyondcrud.dev/articles/best-harness-qwen-4-35b-a3b)) | Claude Code's tool names and shapes; no invented ones |
| 40 turns cut off runs that were passing; harnesses average 62 to 105 model calls (nullhex) | 120 steps |
| Lower effort can mean more failures and retries in agent work ([model card](https://huggingface.co/Qwen/Qwen4-35B-A3B)) | *Auto* is always `high` in code mode, which also never breaks the cache |
| Clearing old tool results before summarizing is the most efficient order; making cleared text recoverable adds machinery models rarely use ([arXiv 2609.20804](https://arxiv.org/html/2609.20804)) | At 60 % of the window, clear old results in one batch; at 80 %, fold the run into a summary plus the user's request word for word |
| Structured tools and task-specific subagents help most; general subagents and early compression hurt ([arXiv 2609.32459](https://arxiv.org/html/2609.32459v1)) | No subagents: with one inference slot a helper also costs a re-read of the main conversation |
| Checks on finished work with failures sent back and few retries; no verification rituals in the prompt ([claude.dev, Dec 2026](https://claude.dev/blog/unhobbling-agent-harnesses)) | The project check runs when the model stops after an edit, at most three rounds |
| Program allowlists are bypassed through options (`git --output`, `rg --pre`, `sort --compress-program`) ([Trail of Bits](https://blog.trailofbits.com/2025/10/22/prompt-injection-to-rce-in-ai-agents), [advisories](https://github.com/gptme/gptme/security/advisories/GHSA-mfh4-cxj2-jc9p)) | Auto-approval is deny-by-default down to each option; what the parser does not fully understand asks |
| Users approve 93 % of prompts ([OWASP, citing Anthropic](https://cheatsheetseries.owasp.org/cheatsheets/AI_Agent_Security_Cheat_Sheet.html)) | Edits run freely by default because they can be undone; prompts are kept for commands |

### How it maps to Claude Code

| Claude Code | Locus |
|---|---|
| Read, Edit, Write, Glob, Grep, Bash, BashOutput, TodoWrite, Skill, ExitPlanMode | same names (`code/tools.ts`), plus Locus's `web_search`, `web_fetch`, `ask_user`, `read_blob`, `memory_search` |
| Permission modes and deny → ask → allow rules | `code/permissions.ts`; modes `plan`, `default`, `acceptEdits`, `auto` |
| Hooks | `PreToolUse`, `PostToolUse`, `Stop` (`code/session.ts`) |
| CLAUDE.md, nested memory files, skills | `code/workspace.ts`, `code/prompt.ts` |
| Preview servers from `.claude/launch.json` | `code/preview.ts`, `code/preview-tool.ts`: one `Preview` tool |
| Language server errors after edits | `code/diagnostics.ts` |
| Checkpoints | `code/checkpoints.ts`: a private git repository per project, so command side effects are covered too |
| Compaction, system reminders, steering, background tasks | `agent/loop.ts`, `agent/context.ts`, `code/shell.ts` |
| MCP servers and connectors, deferred tools with ToolSearch | `src/server/connectors` (§11) |

Not built: subagents (removed at the user's request), an OS sandbox, worktrees, parallel agents (one inference slot).

### Rules that keep it correct

- **The prompt only grows.** Reminders, mode changes and news about background commands are appended to the newest tool
  result. The tool list is fixed; plan mode is limited by permissions, not by removing tools.
- **One run per project**, or two agents would overwrite each other and mix up checkpoints.
- **Order of a permission decision**: deny rules → plan mode → ask rules → protected files → allow
  rules → mode. Settings, automation and secret files ask in every mode. Grants are stored in the database, where the
  file tools cannot write.
- **Paths** are resolved through links before the project-boundary check; Windows aliases (streams, 8.3 names, trailing
  dots) are refused; `.git` is never writable by file tools.
- **Programs start by absolute path**, because Windows would otherwise run a `git.exe` lying in the project.
- **The API accepts only its own origin.** Any other local page, including a dev server the agent started, is refused.

### Errors after an edit

`Diagnostics` speaks the Language Server Protocol to TypeScript 7's own server (shipped with Locus) or Pyright from PATH. Programs from the
project are never used: checking a file must not run the project's code. Before an edit it takes the errors of that file and of the
last eight files of that kind the model read; afterwards it reports what is new, ignoring line numbers, so old errors
stay out. What a run leaves behind is raised once when the model stops. On this project the first check takes about
0.3 s and later ones about 0.05 s. A server ends after five idle minutes, because the model needs the memory. ESLint is not run: its configuration is code; the project
check covers it.

### Preview

- `start` is judged as the shell command it is, by the same rules. Saving a new entry always asks, because `.claude/` is protected.
- A port that already answers is shown, not taken over, and never stopped.
- The model's page is `playwright-core` on the installed Edge or Chrome. It gets the accessibility tree with a ref per element, plus
  a picture when it can see. Console errors, failed requests and dialogs are collected between looks.
- Requests to Locus's port are blocked, and top-level navigation off this computer is answered with 204, which leaves the page where
  it is. The page itself may load outside resources.
- The user's side is an iframe without top navigation. It is reloaded after edits only when the server has no hot reload.
- Not done: one shared browser for both. It would mean streaming the page into the panel.

### Limits

The risky-command list in `auto` is a best effort, not a boundary: a script the model writes and runs can do anything
you can. An approved command is likewise unrestricted. A real boundary needs an OS sandbox (planned with the Rust shell).

## 11. Connectors (MCP client)

Built on `@modelcontextprotocol/client` 2.6 (spec 2026-07-28, older servers negotiated down): streamable HTTP with
OAuth, or a local program over stdio.

- **One fixed tool instead of hundreds.** `ToolSearch` finds a connected tool and returns its definition; the model then calls it
  by name (§14). Tool lists sit at the very front of Qwen4's prompt, so adding real MCP tools there would re-read every
  conversation whenever a connector changes, and cost thousands of tokens in each. The list of connected apps goes into
  a user turn, only when the conversation does not hold the current one. The same pair serves skills and Locus's own
  controls (§12), so those cost no prompt either.
- **Google.** One OAuth client (the user's own, required by Google) and one token for all chosen services. Three things
  found by probing the live servers on 2026-12-26: they answer `initialize` without a token, so sign-in cannot wait for
  a 401; Gmail's metadata lists `https://mail.google.com/` (everything), so scopes are fixed in `catalog.ts`; a refresh
  token needs `access_type=offline` and `prompt=consent`. Each service's scopes are compared with what was granted.
- **Sign-in.** Authorization code with PKCE. The callback is the only route that accepts cross-site navigation; a
  one-time state token guards it. A client id is bound to the first issuer it is used with and never sent to another,
  and the Google client only ever goes to accounts.google.com.
- **Addresses.** The user picks the server; every address the server names (metadata, token endpoint, redirects) must be
  public https. Credentials do not follow redirects to another origin.
- **Permissions.** Allow, ask or block per tool, stored with a hash of the tool's whole definition: a changed tool asks
  again. `readOnlyHint` is believed only for catalog services. Plan mode allows read-only tools; auto
  mode still asks, because a sent mail has no undo.
- **Questions from servers** (form elicitation, which Google uses for sensitive actions) appear as a card in the run that
  made the call. Calls to one server run one at a time so a question cannot reach the wrong conversation.
- **Secrets** are AES-256-GCM encrypted with a key protected by Windows DPAPI. That protects copies of the data folder,
  not against programs already running as the user.

Not supported yet: MCP resources and prompts, sign-in through client metadata documents.

## 12. Skills, setup and credentials

- **Skills are searched, not listed.** This user has over 200; listing them would cost more than the rest of the prompt.
  `ToolSearch` ranks them by shared words, rare ones counting more. A message that clearly matches one gets a hint in its
  `<context>` (at most three; none is better than a wrong one). Only a project's own skills are in the prompt.
- **Installing** (`skills/store.ts`, `skills/github.ts`): the repository tree is read at one commit, the chosen folders are
  fetched into memory, inspected, shown, and only then written, so what is installed is what was shown. Copies of a skill
  for other tools collapse into one; slash commands become one-file skills. Links in the repository (mode 120000), `..` and Windows
  aliases are dropped. `allowed-tools` is ignored: a skill never widens permissions. The inspection looks for hidden text and
  typical requests; it is a prompt to read, not a guarantee.
- **Locus's own controls** (`setup/tools.ts`) run through `UseTool` as `locus.*`. Each change asks, with no "always".
  Settings that decide what the agent may do alone are not reachable, and saying so is part of the error.
- **Vault** (`setup/vault.ts`): secrets are replaced before a message is stored. `expand` runs only in Edit, Write, Bash, UseTool and
  `add_connector`; any use forces a question even in auto mode. Commands get values as environment variables, with the
  reference quoted to fit where it stands, so nothing shows in a process list. Every tool result, stored blob and card passes
  through `redact`. Limits: detection is by pattern; a script can still print a secret in another encoding.
- **Browser**: `@playwright/mcp` over stdio with `--isolated`. Navigation runs unasked only to addresses already in the
  conversation or on this computer. Locus's own address is refused, or the agent could press its own Allow button.

## 13. Memory of past conversations

Studies from 2026 agree that searching the raw history matches or beats systems that extract facts, and that small
extracting models are the weak point ([arXiv 2610.24671](https://arxiv.org/abs/2610.24671),
[2610.30755](https://arxiv.org/abs/2610.30755)); the exchange, a question with its answer, is the better unit
([2612.34986](https://arxiv.org/abs/2612.34986)). An audit of [MemPalace](https://github.com/MemPalace/mempalace) traces its results to
verbatim storage plus embeddings, not to the palace structure, and names the gaps: exact strings are missed, stale
statements can rank first, entries carry the import date ([2604.21284](https://arxiv.org/abs/2604.21284)).

`memory/history.ts` therefore keeps that design inside SQLite instead of adding a Python service with ChromaDB: exchanges word
for word with the date they were said, filed by project and conversation, cut into 1000-character windows with 130 overlap. BM25 and, when
turned on, 256-number vectors from EmbeddingGemma 2 (q4, CPU) are fused by rank. Results are shown newest first with their dates.
A turn gets at most two passages, only if at least three of its words and most of their weight match. Vectors are made only while the
model is idle. The facts of §8 stay beside it. Private chats are never filed; deleting a chat deletes its entries.

Within one conversation the *transcript* (§17) is searched instead. It also holds tool calls and results and is kept for private chats, which only
they themselves can search.

Images live in their own table; messages hold ids and the provider turns them into `image_url` parts when `/v1/models` reports
vision. Pictures from tools follow the results in a user message, because tool messages carry text only. Old ones are
cleared with old tool results.

## 14. Token budget

The fixed prompt fills a 64K window for good. Counted with Qwen4's tokenizer and chat template on 2026-12-26:

| | First version | Now |
|---|---|---|
| Chat | 4,768 tokens, 15 tools | **1,812**, 14 tools |
| Code | 4,591 tokens, 18 tools | **2,428**, 18 tools |

**How to offer tools was measured on the real model**, because the obvious trick does not work. Right first call for five kinds of
request, three tries each (thinking effort low):

| Offer | Right |
|---|---|
| Not listed; full definition in the message that needs it | 0 of 15 |
| The same, told that it may be called | 8 |
| The same, with an example call | 10 |
| Not listed; through a listed `UseTool` | 3 |
| Listed with a one-line description | **12** |

Qwen4 trusts its list. With the definition in front of it, it searched again and then thought "I can't find the callable tool". After a
`ToolSearch` it is different: `UseTool` ran the found tool in 6 of 6 tries (apps and settings), a direct call in 0 of 6. Hence:

- **What is used routinely is listed, in a short form** (`tools/define.ts`): limits, patterns and formats are left out and checked on
  arrival (one date pattern had cost 380 tokens); rarely used parameters are hidden (`shown`) and mentioned in results.
- **Connected apps, skills and `locus.*` controls** are found with `ToolSearch` and run with `UseTool`. `ToolSearch` does not name the
  listed tools: when it did, the model searched for them instead of calling them.
- **The render_ui catalog** (about 900 tokens) comes with the first message that calls for it.
- **A call written as text** (`llm/undeclared.ts`): Strata returns calls to unlisted tools as text; they are turned into calls while they
  are written. A safety net, since the model rarely makes them.
- **Per step**: search hits name each file once, runs of similar output lines are folded, successful commands get less room than failed
  ones, unchanged lines are not sent twice, a click reports what changed on the page.
- **Per turn**: the permission mode is told only when it changed, connected apps by name only.
- **When clearing** old results anyway, the thoughts of finished turns go too; loaded skills stay.

`test/tokens.test.ts` fails when the fixed prompt grows past its budget.

**Cache, measured.** Within a conversation Strata reuses all but the newest 15 to 25 tokens (first token after 0.25 to 0.6 s). Qwen4 carries a
running state, so a new conversation can only start from a checkpoint; by itself Strata makes one at the end of a first turn of 2,048
tokens or more, which this prompt no longer is. `strata_prefix: {"messages": 1}` pins one at the end of the system prompt: a new chat's first token comes
after 0.45 s instead of 3.3 s.

## 15. Benchmark

`npm run bench` runs 20 tasks through the real kernel on the real model in throwaway folders, approves what is asked, and checks the outcome with
code: tests that must pass, files that must not change, facts that must be in the answer. Results, with every message, go to `bench/results/`.
Sampling is on, so one run of a task proves little: use `--repeat`.

| 2026-12-26, Swift Qwen4 35B-A3B on an RTX 4070 Laptop (8 GB) | Passed | Time | Tokens written |
|---|---|---|---|
| First round | 19 of 20 (editing a document by its id failed) | 10 min | 12,179 |
| After the fixes and the pinned prefix | 20 of 20 | 6 min | 8,974 |

One run per task each, so these are a baseline, not a pass rate.

The round also showed what checks by code miss: a game that "passed" was a blank board, because it used `localStorage`, which throws in a
sandboxed frame. Apps now get a working `localStorage` (kept in their saved state), and `render_app` tries every app for about two seconds in the
user's own frame (`src/shared/app-doc.ts`, `Previews.tryApp`) and returns what it throws to the model.

## 16. Chat mode's interface, generated apps and artifacts

**OpenIntelligentUI, the parts that fit.** The app itself needs Next.js, a Python agent, an OpenAI key and a hosted router, so it is not run.
Its answer layer is ported (MIT, `licenses/OpenIntelligentUI.txt`):

- *Design system* (`src/shared/open-ui.ts`): its colour names, form styles and SVG classes, pointed at Locus's theme; `three`, `d3`, `gsap` and
  `chart.js` importable by name (from esm.sh, so they need the internet).
- *While it is written* the work log shows it, like a file: a line and the code scrolling under it. A preview that grew in place was tried and
  removed on 2026-12-30: the model often writes the markup before its styles, so what showed was loose text.
- *Sizing*: no card, height follows the content. `vh` is rewritten to a share of the intended height, and growth that only echoes our own
  resizing is ignored; otherwise a canvas sized by the window grows without end.
- *Start*: the script waits until the frame has a size. A sandboxed frame can start before layout, and then every measurement is 0.
- *Guidance*: its skills, cut down to `APP_GUIDE`, enter the conversation with the first message that calls for it (`ondemand.ts`).

Not ported: the photo lookup and the trip animation.

**Any file in the side panel** (`FileView.tsx`; types in `src/shared/view.ts`). Attachments, what Python made, pictures, project files, links to paths in
answers, the full text of a tool result, and a file picked from this computer open in the *Files* tab.

| Kind | Shown by |
|---|---|
| PDF, video, audio, pictures | The browser itself |
| Word | `docx-preview`, loaded on first use (75 KB), in a frame without scripts, scaled to the panel |
| Excel, PowerPoint | `src/web/ooxml.ts` (12 KB with `fflate`): cell values with their formats, 2,000 rows a sheet; slides with text, shapes, pictures and tables. Charts and effects are named, not drawn |
| CSV, Markdown, HTML, JSON, code, text | As a table, rendered, or coloured; the first 1 MB. A file without a known ending is shown when it is text |
| Anything else, or what the browser cannot play | Name, type, size, date and a download |

- *Serving* (`src/server/serve.ts`): `GET /api/workspaces/:id/raw?path=` streams from disk and `GET /api/files/:id/raw` reads a slice from the database, both with
  `Range`, `If-Range` and an ETag, so seeking in a video of any size costs no memory. Project paths go through `Workspace.resolve`, as for the file tools.
- *Not trusted*: the type is chosen by name from a short list. Pages and scripts go out as plain text, everything has `nosniff`, and SVG a sandbox policy. HTML runs
  in a frame with its own origin: it reaches neither the app, its storage, nor the API. Office files give text and numbers, not markup, and may unpack to at most 250 MB.
- *From this computer*: the browser reads the file where it is. It is not uploaded, and the model does not get it. Attachments remain limited to 12 MB.

**Bypass permissions** is a mode of one conversation, never kept for the next, in chat and in code. It skips questions about connected apps, edits
and commands. Deny rules, blocked tools, use of saved credentials and changes to Locus itself (`locus.*`) are unaffected.

**Artifacts** of all chats are listed at `GET /api/artifacts` and on their own page. Office files are made in the browser (`src/web/office.ts`):
markdown to Word and PowerPoint (slides split at `---`, `Notes:` becomes speaker notes), CSV to Excel. Each library loads when first used, so the
server's memory does not grow.

**Bundled skills** (`skills/`, `index.json` holds source, pinned commit, when a skill fits, and whether it needs a shell). Three are Locus's own;
the others are Apache-2.0 or MIT with their licence beside them. Skills that run scripts are offered in code mode only. When names are equal,
the first of these wins: the project's, one installed in Locus, a bundled one, `~/.claude/skills`, a Claude plugin's (`Skills.list`).

The prompt is 2,044 tokens (chat, with the python tool of §17) and 2,511 (code). **The changes to tool texts and prompt, and whether Qwen4 follows the pointer to the transcript (§17), were checked on the mock model only**: run
`npm run bench` before relying on them.

## 17. Python, compaction and the context ring

**Python** (`src/server/python/`, chat only; code mode has the shell). Pyodide, CPython compiled to WebAssembly, runs in a worker of a page in the
same hidden Edge or Chrome that code mode's preview uses. In Node it would not be contained: its `js` module reaches the host's globals. In the page
there is a made-up origin, every request is answered or refused by `sandbox.ts`, the CSP allows only that origin, and WebSockets are closed.
`test/python.test.ts` tries to get out: files, loopback, internet, `importScripts`, WebSocket, subprocess, page globals.

- *Limits*: 768 MB (a refused `memory.grow` becomes `MemoryError`), 90 s per call, one interpreter, gone after five minutes without use.
- *Libraries* are fetched on first import, only by a name in the lock file, checked by SHA-256 and kept in `data/python/`. `openpyxl`, `xlsxwriter`,
  `python-docx`, `python-pptx` and `pypdf` are added to Pyodide's own set, pinned (`packages.ts`). Code and data never leave the computer.
- *Files*: attachments (any type, up to 12 MB), the chat's artifacts and files made earlier are put into the working folder; new files and open figures
  go to the user (`files` and `images` tables). Files are served as downloads only.
- *Start*: Python starts when the model begins to write the call, so most of the wait is hidden.

**Compaction.** The model reads a summary instead of older messages; the user keeps seeing everything.

| When | What |
|---|---|
| A reply leaves more than the threshold in use (70 %, `agent.compact_at`) | Summarized in the background, after 0.6 s of quiet; a new message goes first |
| `/compact [what to keep]`, or the ring | Now, with the user's wish added to the instruction |
| 10 points below the threshold, during a run, in both modes | Old tool results are cleared in one batch |
| 10 points above it, during a run | The work so far is folded into a summary and the request repeated |
| Threshold 0 | Only the last two, at 75 % and 88 % |

**The transcript** (`memory/transcript.ts`). Compaction shortens `messages.llm`, which is what the model reads. Before anything is cleared or folded, every user
message with its attachments, answer, tool call and result is in `transcript`, one row each, indexed with FTS5. Rows are only added, and go when the chat is deleted.
A result that was cut for the model is stored whole. (Until 2026-12-30 clearing and folding lost tool results for good; for chats from before, what the cards
still show was taken over.) It replaces the index of visible text that the sidebar used.

- *The user* searches in the *Search* tab (Ctrl Shift F, the chat's menu, or the line below): this chat or all, by who said it; all words must occur, quotes make a
  phrase. A result scrolls to the message, on whichever branch it is, opens a folded tool call and marks the words.
- *The model* uses `memory_search`, whose definition did not change. It also returns passages of this conversation's branch that are no longer in the context;
  `open: "r12"` reads one in full. The pointer to it stands behind the summary and in the text left in place of a cleared result, so the fixed prompt did not grow.
  It works in private chats and with memory off. Conversations summarized before this change are re-read once.

A line in the conversation marks where the summary took over, opens to its text, and undoes it. A summary under 200 characters is refused and the
reason shown. A run does not fold when the conversation is under 5 % of the window: only the fixed prompt would be left to shrink.

**The ring** shows the share of the window in use, live after each step. Its parts (`agent/usage.ts`) are estimated from text length, with
characters per token measured on Qwen's tokenizer, and scaled so that they add up to the count the model server reports. "about" marks an estimate.

## 18. Projects, styles, instructions, research, search and learned skills

**Skills.** The bundled ones are listed in the frozen system snapshot, one line each (about 200 tokens in chat): before that they were only named when a message
contained a trigger word, and a model does not look for what it has never heard of. **Learned skills** come from a side query after a hard task (14 calls, or 5 with
a failure that was overcome). None is kept from incognito chats, from tasks that read pages or apps (a planted text would then hold for every later task), or when
its text trips the installer's warnings.

Modelled on Claude's documented features (support.claude.com: projects, RAG for projects, styles, instructions, research, image results). Left out: sharing,
which needs accounts, and scheduled tasks.

**Standing text** (`standing()` in `store/projects.ts`). Project instructions, the user's instructions and the style hold for a whole conversation but can change
in the middle of it. A new chat gets the first two, and the project's files, in its frozen system snapshot, so chats of one project share a prefix in the model's
cache. After a change, the new wording is added to the next user message, once; a removal is said as "none any more". Moving a chat into a project is the same case.

**Project files.** Up to 15% of the window they are read whole. Beyond it the model gets the file names, the four passages that share the most words with the
message, and the definition of `project_search`. Matching is by words (FTS5), not by meaning.

**Memory scopes.** `memories.project_id` is null for general memory. A project's chats see their own and, if the project allows it, the general memories; other
chats can recall all of them, but a project's never enter their fixed profile. Past conversations are only found from the same side of that border.

**Research** is an instruction added to one message, with up to 40 steps and high effort. There are no parallel agents: the model server has one slot.

**Web search** joins up to four wordings by rank, allows two results per site before the others, and reads the first three pages (4.5 s each at most) for the two
best passages. DuckDuckGo is asked one query at a time with pauses, and not at all for 2 to 30 minutes after a refusal; Locus does not try to get around its bot check, and uses Mwmbl and Wikipedia meanwhile.
A reply that runs out of steps (chat) or goes in circles gets up to three more to finish with what it has.
The listed definition is unchanged; `recency`, `site` and `queries` are mentioned in the results.

**`image_search`** and `project_search` are unlisted (§14). Qwen4 was measured to run such tools only through `UseTool`, so whether it reaches for
`image_search` on its own still has to be checked with the real model. Thumbnails are fetched by the server behind the SSRF guard and stored with the chat.

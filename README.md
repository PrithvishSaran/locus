<p align="center"><img src="docs/site/mark.svg" width="72" alt=""></p>
<h1 align="center">Locus</h1>
<p align="center"><strong>A Claude-style app for the one model on your computer.</strong><br>
Chat, code, projects, memory, documents, research and skills, designed for a single local agent.</p>
<p align="center"><a href="https://prithvishsaran.github.io/locus/">Website</a> &nbsp; <a href="SETUP.md">Setup guide</a> &nbsp; <a href="docs/FEATURES.md">Features</a> &nbsp; <a href="docs/ARCHITECTURE.md">Architecture</a></p>

![Code mode: the agent explains a bug, shows the change and a passing test run, with buttons to review or undo](docs/site/img/code.png)

The big AI apps assume a data centre behind them. A model on your own hardware can usually do one thing at a time, has a small context window and takes a
while to read. Locus is built around that: your messages always go first, background work waits until the model is free, and prompts are laid out so that
the model rarely reads the same text twice. No account and no API key.

## What you get

| | |
|---|---|
| **Chat** | Answers with live calculators, charts, diagrams, simulations and 3D. Python in a sandbox for data and files. |
| **Code** | An agent that works in a folder: it searches, edits, runs commands and checks itself with your tests. Every reply can be reviewed and undone. Reads `CLAUDE.md`, `AGENTS.md`, skills, hooks and permission rules. |
| **Projects** | Chats that share instructions, files and a memory of their own. Large sets of files are searched instead of read whole. |
| **Memory** | Lasting facts and every past exchange word for word, yours to read, change and delete. Incognito chats leave no trace in it. |
| **Documents** | Versions beside the chat. Download as Word, PowerPoint, Excel or PDF. Opens Office files, PDF, pictures, audio and video. |
| **Research and search** | Rounds of searching and reading, then a report with sources. Web and picture search without a key. |
| **Skills** | Twelve included, more from any GitHub link. The model can write down what a hard task taught it. |
| **Connectors** | MCP servers with sign-in, and *allow*, *ask* or *block* for each tool. |
| **Context you can see** | What fills the model's window, when it is summarized, and a way to undo that. |

<table>
<tr>
<td width="50%"><img src="docs/site/img/chat-app.png" alt="An answer with a moving model of two moons"></td>
<td width="50%"><img src="docs/site/img/project.png" alt="A project with chats, instructions, memory and files"></td>
</tr>
<tr>
<td><img src="docs/site/img/document.png" alt="A document open beside the chat"></td>
<td><img src="docs/site/img/memory.png" alt="The memory window"></td>
</tr>
</table>

The chats in the pictures are examples.

## Quick start

You need **Node.js 22.13 or newer** and a model behind an OpenAI-compatible server: **llama.cpp, LM Studio, Ollama, vLLM, SGLang or Strata**. On Windows,
code mode also needs Git for Windows.

```sh
git clone https://github.com/PrithvishSaran/locus
cd locus
node scripts/setup.mjs
```

The setup finds your server, asks the model to call a test tool, and tells you what to change if it cannot. Then run `start-locus.bat` (Windows) or
`./start-locus.sh` (macOS, Linux) and open http://127.0.0.1:7420. [SETUP.md](SETUP.md) has the flags each server needs.

## Know before you rely on it

- **It depends on your model.** Locus was built and tuned on Qwen4-35B-A3B on a laptop with 8 GB of video memory. In the last full run of its own benchmark
  (`npm run bench`, 2026-12-30) 19 of 20 tasks passed, one try each. Smaller models work, but choose the wrong tool more often.
- **Code mode has no operating-system sandbox.** File tools stay inside the project, but a command you allow runs with your rights.
- **One agent, on purpose.** There are no parallel subagents: on a single slot they would only wait for each other.
- **What leaves your computer:** web searches, pages it reads, apps you connect, library downloads. Everything else stays in the `data` folder, and the app
  listens on 127.0.0.1 only.
- It is developed on Windows. macOS and Linux have start scripts but have been tested less.

## Configuration

Most settings are under Settings in the app. An environment variable wins over them.

| Variable | Default | Meaning |
|---|---|---|
| `LOCUS_LLM_URL` | `http://127.0.0.1:8080/v1` | OpenAI-compatible endpoint |
| `LOCUS_LLM_DIALECT` | `auto` | Told from the server: `qwen4-strata`, `qwen-template` (llama.cpp, vLLM, SGLang: thinking is set through the chat template) or `openai` (LM Studio, Ollama, others) |
| `LOCUS_LLM_MODEL` | first listed | model id to request |
| `LOCUS_LLM_KEY` | none | bearer token, if the server wants one |
| `LOCUS_CONTEXT` | as reported | context window; set it for Ollama, which does not report one (32768 is assumed) |
| `LOCUS_LAUNCHER` | none | path shown when the model is offline |
| `LOCUS_SEARXNG_URL` | none | SearXNG instance for search (JSON format enabled) |
| `LOCUS_PORT` | `7420` | API and UI port (bound to 127.0.0.1 only) |
| `LOCUS_DATA` | `./data` | SQLite database location |

## Development

```sh
npm run dev         # server and UI with hot reload, http://127.0.0.1:5173
npm run dev:mock    # a scripted model on port 8095, for working without a GPU
npm test
npm run typecheck
```

To use the mock model, set `LOCUS_LLM_URL=http://127.0.0.1:8095/v1` before `npm run dev`. After changing a prompt or a tool, run `npm run bench` against a real
model: the mock always makes the right call. Issues and pull requests are welcome.

### Layout

```
src/shared   wire protocol (AG-UI event names), event reducer, UI catalog + validator, formula language, partial JSON
src/server/connectors   MCP client: service list, sign-in, encrypted secrets, connections, ToolSearch and UseTool
src/server/skills   skills from GitHub, the project and Claude: finding, checking, installing
src/server/setup    settings, credential vault, the locus.* controls the model can use
src/server/memory   facts, past conversations word for word, the optional text model
src/server/code   code mode: tools, permissions, bash analysis, checkpoints, shell and jobs, projects, hooks, prompt
src/server   kernel, HTTP + SSE, scheduler, model client, agent loop, reflection/compaction, tools, memory, stores, mock model
src/web      React UI: sidebar, header, thread, composer, Environment pane, side panel, plugins, settings, generative UI
test         unit and end-to-end tests against the mock model
```

## Contributors

- [PrithvishSaran](https://github.com/PrithvishSaran): idea, direction and testing
- [Claude](https://claude.com/claude-code), Anthropic's AI model, in Claude Code: code, tests and documentation

## License

[Apache License 2.0](LICENSE). Bundled skills, the font of the website and code taken from other projects keep their own licenses, which are next to them and
in [`licenses/`](licenses).

Locus is an independent project. It is not made by, connected with or endorsed by Anthropic. Claude is a trademark of Anthropic.

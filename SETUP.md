# Setting up Locus

Locus is a chat and coding workspace in the browser that runs on your own model. It needs:

- **Node.js 22.13 or newer** (https://nodejs.org, the LTS version)
- **Your Qwen, running behind an OpenAI-compatible server**: llama.cpp, LM Studio, Ollama, vLLM, SGLang or Strata
- Edge or Chrome, for Python in chat and page previews
- On Windows, Git for Windows, for code mode's commands

## With Claude Code

Open this folder in Claude Code and say: **Set up Locus for me.** It reads `CLAUDE.md` and does the rest.

## By hand

1. Start your model server.
2. Run `setup.bat` (Windows) or `node scripts/setup.mjs` (macOS, Linux). It installs the libraries, finds the server, checks that
   the model can use tools and connects Locus. Anything wrong is marked **FIX** with what to do.
3. Start `start-locus.bat` or `./start-locus.sh` and open http://127.0.0.1:7420.

If the server is not on a usual port: `setup.bat --url http://127.0.0.1:PORT/v1`. For Ollama also say how large the context is:
`setup.bat --context 32768`.

## What your server needs

| Server | Start it with |
|---|---|
| llama.cpp | `llama-server -m qwen.gguf -c 65536 --jinja` (add `--mmproj file.gguf` for images). Without `--jinja`, tools do not work |
| LM Studio | Developer tab, start the server, context length 32768 or more |
| Ollama | `OLLAMA_CONTEXT_LENGTH=32768` in its environment, then restart it. Its default is far too small |
| vLLM | `--enable-auto-tool-choice --tool-call-parser` with the parser for your Qwen version, `--max-model-len 65536` |
| Strata | Nothing special |

Locus was built and tuned on Qwen4-35B-A3B. Smaller or older Qwen models work, but choose the wrong tool more often.

## Good to know

- Everything stays on your computer. Only web searches, page reads, connected apps and library downloads reach the internet.
- Locus listens on 127.0.0.1 only. Chats, memory and settings are in the `data` folder: keep it when you update, delete it to start over.
- In code mode the model runs commands as you, without a sandbox. "Bypass permissions" stops it from asking. Use that with care.
- A server that wants an API key: set `LOCUS_LLM_KEY` in the environment before starting Locus.

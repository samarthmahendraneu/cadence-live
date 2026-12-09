# Recipe: Private Local LLMs with Ollama / LM Studio

Run Cadence **100% locally** with zero cloud API keys using [Ollama](https://ollama.com) or LM Studio.

## 1. Pull a Tool-Calling Capable Local Model

```bash
ollama pull llama3.1
# or: ollama pull qwen2.5:14b
```

Verify Ollama's OpenAI-compatible server is listening on loopback:

```bash
curl -s http://127.0.0.1:11434/api/tags
```

## 2. Configure Cadence (Inside Live or via CLI)

**Inside Ableton Live:**
1. Right-click any Track or Scene → **Cadence: Settings & MCP Bridge**.
2. Set **Provider** to **Ollama (Local LLM)**.
3. Set **Model** to `llama3.1` (or your pulled tag) and **Base URL** to `http://127.0.0.1:11434/v1`.
4. Leave **API Key** empty and click **Save & Test**.

**Via CLI:**

```bash
cadence config set --provider ollama --model llama3.1 --base-url http://127.0.0.1:11434/v1
cadence config test
```

## Tips for Best Results with Local Models

- Use models with strong JSON tool-calling support (`llama3.1`, `qwen2.5`, `mistral-nemo`).
- Cadence automatically caps session/sibling context sizes (`buildSessionContext` / `buildSiblingContext`) so 32k–128k local context windows aren't overwhelmed on large projects.
- For complex multi-track arrangements, give a higher timeout (`--timeout-ms 120000`).

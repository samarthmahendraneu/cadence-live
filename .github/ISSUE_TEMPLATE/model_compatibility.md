---
name: Model compatibility report
about: Share live Ableton Live 12 test results for an AI model beyond gpt-6.2-sol
title: "[Model Test]: <provider>/<model> — <Pass/Partial/Fail>"
labels: model-compatibility, testing
---

> Cadence v2.0 has so far only been tested end-to-end live inside Ableton Live 12 Beta with **`gpt-6.2-sol`**. Reports for Claude, Gemini, OpenAI, OpenRouter, and Ollama models help everyone know which models work reliably with all 50 MCP tools!

**Tested Model & Setup**
- Provider: [openai / anthropic / gemini / openrouter / ollama / custom]
- Model ID:
- Endpoint type: [In-DAW Agent / Web Studio `/studio` / `cadence chat` / External MCP Client (Claude Code / Cursor / Antigravity)]
- Ableton Live version & OS:
- Prompt tested (e.g. from `docs/PROMPT_KIT.md`):

**Tool-Calling & Musical Quality**
- Did it load real sampled Drum Kits / `Simpler` samples instead of `Operator` drums? [yes / no]
- Did it pass multi-step tool calls without HTTP 400 or schema errors? [yes / no]
- Overall result: [Pass / Partial / Fail]

**Notes, Latency & Failure Logs**
...

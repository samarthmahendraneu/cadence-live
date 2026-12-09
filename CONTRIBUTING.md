# Contributing to Cadence

Thank you for helping make **Cadence** better for Ableton Live 12 producers and developers!

## Honest Model & Live-Testing Baseline

> **Important for contributors & testers:** Live Ableton Live 12 Beta sessions (building real sampled Drum Kits, configuring `Simpler` glides, writing 32-bar arrangements, and running MCP studio loops) have **so far only been verified end-to-end with `gpt-6.2-sol`**.
>
> OpenAI-compatible, Anthropic, Gemini, OpenRouter, and Ollama providers are all implemented in `src/providers/` and covered by offline unit/mock tests, but **have not yet been exhaustively live-tested inside Ableton Live**. If you test another model, please submit a [Model Compatibility Report](.github/ISSUE_TEMPLATE/model_compatibility.md)!

## Development Setup

1. Requires **Node.js 22+** (tested on Node v24.10.0).
2. Install dependencies:
   ```bash
   npm install
   ```
3. Run checks before opening a PR:
   ```bash
   npm run typecheck
   npm run lint
   npm test
   npm run package
   bash scripts/bench_and_chaos.sh
   ```

## Architecture Guidelines

- **`src/core/`** must remain 100% independent of `@ableton-extensions/sdk` so every music validator, WAV DSP algorithm, SMF MIDI codec, library indexer, snapshot store, and security guard is cleanly unit-tested without Live running.
- **`src/live/`** wraps Ableton SDK handles behind `LiveHost` (`RealLiveHost` + `InMemoryLiveHost`). Never pass `async` functions into `withinTransaction()`.
- **`src/bridge/`** must keep loopback-only defaults (`127.0.0.1`), constant-time Bearer token checks, Host/Origin validation, and read-only scope enforcement.
- **`src/ui/`** must never contain embedded secrets/tokens (use browser `sessionStorage`) or `TODO`/`FIXME`/`PLACEHOLDER` markers.
- **No silent errors:** every Live command must run inside `withErrorUI` and redact secrets before displaying or logging.

## Community Documents

- [Code of Conduct](CODE_OF_CONDUCT.md)
- [Public Roadmap](ROADMAP.md)
- [Sample Prompt Kit](docs/PROMPT_KIT.md)
- [Security Policy](SECURITY.md)

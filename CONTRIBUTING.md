# Contributing to Cadence

Thank you for helping make **Cadence** better for Ableton Live 12 producers and developers!

## Development Setup

1. Requires **Node.js 22+** (tested on Node 24).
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

- **`src/core/`** must remain 100% independent of `@ableton-extensions/sdk` so every music validator, WAV DSP algorithm, SMF MIDI codec, snapshot store, and security guard is cleanly unit-tested without Live running.
- **`src/live/`** wraps Ableton SDK handles behind `LiveHost` (`RealLiveHost` + `InMemoryLiveHost`). Never pass `async` functions into `withinTransaction()`.
- **`src/bridge/`** must keep loopback-only defaults (`127.0.0.1`), constant-time Bearer token checks, Host/Origin validation, and read-only scope enforcement.
- **No silent errors:** every Live command must run inside `withErrorUI` and redact secrets before displaying or logging.

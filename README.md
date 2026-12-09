# Cadence (`cadence-live`)

> **The AI Production Studio, Pure-TypeScript Audio DSP Mix Doctor, and Loopback MCP (`2025-03-26`) / REST Bridge for Ableton Live 12.**

Built natively on the **Ableton Extensions SDK (`1.0.0-beta.0`)** — **no Max for Live devices, no legacy MIDI Remote Scripts, and zero Python daemon setup.** Drop `Cadence-1.0.0.ablx` into Ableton Live 12 Suite (or connect Claude Desktop, Cursor, Claude Code, or local Ollama via the built-in MCP/REST bridge and `cadence` CLI).

---

## Why Cadence?

- **Multi-Provider & Local-First:** Works with **OpenAI**, **Anthropic Claude**, **Google Gemini**, **OpenRouter**, **Ollama** (100% local/offline), and any OpenAI-compatible server — configurable directly inside Live's **Settings UI** or via `cadence config`.
- **Native In-DAW Superpowers (Full Live 12 SDK Coverage):**
  - **Multi-Track Song Starter:** Creates new MIDI tracks (`song.createMidiTrack`), inserts native Live instruments (`Drift`, `Wavetable`, `Electric`, `Operator`, `Drum Rack`), sets tempo, writes coordinated parts, and places labeled **Cue Points**.
  - **3-Take Comping Variations:** Generates 3 distinct takes onto native Ableton **Take Lanes** (`createTakeLane`) for instant auditioning and comping.
  - **Real Audio "Ears" & Mix Doctor:** Renders pre-FX audio (`renderPreFxAudio`) and analyzes real **RMS dBFS, Peak dBFS, Crest Factor, Clipping, 3-Band Spectral Balance, and Beat-Aligned Transients** in pure TypeScript — then tunes track Volumes, Panning, Sends, Return buses, and Main chain with a **Preview Diff modal**.
  - **Polyphonic & Multi-Meter MIDI Engine:** Preserves chords (no staccato chopping), supports 3/4, 6/8, 5/4, 7/8 time signatures, reads custom **DrumRack** sample names dynamically, and snaps melodies to Live's **Scale Mode**.
  - **Time-Machine Snapshots & `.mid` Export:** Automatically saves SHA-256 verified atomic snapshots before edits with 1-click rollback, plus Standard MIDI File (`.mid`) export/import.
- **Built-in Loopback MCP (`2025-03-26`) + REST API + `cadence` CLI:** Opt-in `127.0.0.1` server with Bearer auth (`admin` and `readonly` guest tokens), Host/Origin CSRF guards, rate limiting, and a `mcp-stdio` proxy.

---

## Architecture

```mermaid
flowchart LR
  User["Producer in Ableton Live 12"] -->|Right-Click Context Menus| UI["WebView Studio Modals<br/>(Prompt / Settings / Preview / Snapshots)"]
  ExtClients["Claude Desktop / Cursor / curl / Scripts"] -->|Streamable HTTP MCP 2025-03-26 / REST / stdio| Bridge["Loopback Bridge (127.0.0.1)<br/>Bearer Auth · Read-Only Scope · CSRF"]
  UI --> Core["Cadence Core Engine<br/>(Polyphonic MIDI · Drum Pads · WAV DSP · .mid · Snapshots)"]
  Bridge --> Core
  Core -->|Model-Agnostic HTTP| Providers["OpenAI · Anthropic · Gemini · OpenRouter · Ollama"]
  Core --> Adapter["LiveHost Adapter<br/>(RealLiveHost / InMemoryLiveHost)"]
  Adapter -->|withinTransaction & SDK 1.0.0| Ableton["Ableton Live 12 Object Model"]
```

---

## 60-Second Quickstart

### Option A: Install `.ablx` Inside Ableton Live 12 Suite

1. Download **`Cadence-1.0.0.ablx`** from Releases (or build locally with `npm install && npm run package`).
2. Open **Ableton Live 12 Suite** → **Settings / Preferences → Extensions** and drag-and-drop `Cadence-1.0.0.ablx`.
3. Right-click any **Track** or **Scene** → **Cadence: Settings & MCP Bridge**.
4. Choose your provider (e.g. OpenAI, Anthropic, Gemini, or local Ollama), paste your API key (not needed for Ollama), and click **Save & Test**.
5. Right-click any **MIDI Track**, **MIDI Clip**, **Audio Track**, **Simpler**, **Drum Rack**, **Scene**, or **Selection** to start creating!

### Option B: Developer Mode & Companion CLI

Requires **Node.js 22+** (tested on Node v24.10.0).

```bash
git clone https://github.com/samarthmahendraneu/AI-Copilot-Extension-Ableton.git
cd AI-Copilot-Extension-Ableton
npm install
npm run build

# Check environment, config & Ableton paths
node dist/cli.mjs doctor

# Start the demo/offline Loopback MCP + REST bridge for external client testing
node dist/cli.mjs bridge start --demo
```

See tested integration guides under `docs/recipes/`:
- [Claude Desktop + MCP (`2025-03-26`)](docs/recipes/claude-desktop.md)
- [Cursor & Claude Code (Admin & Read-Only Guest)](docs/recipes/cursor-and-claude-code.md)
- [Private Local LLMs with Ollama](docs/recipes/ollama-local-llm.md)
- [Shell & REST API Automation (`curl`)](docs/recipes/shell-and-rest-automation.md)

---

## Capabilities Matrix

| Scope in Ableton Live | Context Menu Action | What It Does |
|---|---|---|
| **MIDI Clip** | `Cadence: Edit this clip` | Rewrites notes/grooves preserving chords, scale & sibling tracks |
| **MIDI Clip** | `Cadence: Generate 3 Take variations` | Creates 3 distinct variations on native Ableton **Take Lanes** |
| **MIDI Clip** | `Cadence: Export clip (.mid)` | Exports polyphonic Standard MIDI File (`.mid`) with tempo & meter |
| **MIDI Track** | `Cadence: Generate clip` | Agentically loads Drum Rack kit / instrument, writes MIDI & FX |
| **MIDI Track** | `Cadence: Design sound (full chain)` | Reads, inserts, duplicates, deletes & tunes full instrument + FX chain |
| **Audio Track / Clip** | `Cadence: Analyze Audio (DSP & Transients)` | Renders pre-FX WAV & reports RMS, peak, clipping, 3-band EQ & onsets |
| **Audio Track** | `Cadence: Design FX chain` | Inserts & configures native Live audio FX (`EQ Eight`, `Compressor`, etc.) |
| **Simpler / Drum Rack** | `Cadence: Design sound` | Shapes single-device sound parameters within clamped `[min, max]` |
| **Scene** | `Cadence: Build multi-track song starter` | Creates new MIDI tracks, instruments, coordinated clips & Cue Points |
| **Scene** | `Cadence: Mix & Gain-Stage Doctor` | Reads mixers + Return/Main + WAV DSP, previews & applies mix balance |
| **Scene** | `Cadence: Build arrangement + Cue Points` | Composes full sections, writes clips & places real Live Cue Points |
| **Scene** | `Cadence: Rearrange clips` | Handle-ID safe clip moves with preview diff & automatic rollback |
| **Scene** | `Cadence: Snapshots / Time-Machine` | Browse & restore SHA-256 verified pre-edit session snapshots |
| **Track / Scene** | `Cadence: Settings & MCP Bridge` | Configure LLM provider, web fetch policy, loopback MCP & tokens |
| **Arrangement / Slots** | `Cadence: Fill selection` / `Fill selected slots` | Multi-track fill (or DSP analysis on audio-only selection) |

---

## Verified Benchmarks & Chaos Testing

Measured locally on Apple Silicon macOS (Node v24.10.0) by running `bash scripts/bench_and_chaos.sh`:

| Benchmark / Chaos Check | Measured Result |
|---|---|
| **Polyphonic MIDI Validator (10,000 notes)** | **13.04 ms** (`766,805 notes/sec`) |
| **Pure-TS WAV DSP Analyzer (5s 48kHz stereo PCM, 938 KB)** | **9.25 ms** (`99.0 MB/sec`) |
| **Loopback MCP `tools/call` (100 reqs)** | **p50 = 0.21 ms · p95 = 0.57 ms · p99 = 6.46 ms** (`3,142 req/sec`) |
| **Abrupt socket drop + 429 burst protection** | `PASS` |
| **Bridge `SIGKILL` restart & atomic snapshot integrity** | `PASS` |
| **Corrupt `config.json` & tampered snapshot quarantine** | `PASS` |
| **Malformed LLM JSON tool-call self-healing** | `PASS` |

---

## Security & Honest Caveats

- **Security Model (`SECURITY.md`):** Web fetching (`allowWebFetch`) and the loopback bridge (`bridgeEnabled`) are **disabled by default (fail-closed)**. `safeFetchText` blocks private/reserved IPv4 & IPv6 targets (including `localhost`, RFC1918, link-local metadata `169.254.169.254`, IPv4-mapped IPv6, NAT64, 6to4, and Teredo) and pins DNS-resolved IPs to stop rebinding. Bridge endpoints bind `127.0.0.1`, require constant-time Bearer tokens (`admin` vs `readonly`), validate `Host`/`Origin` headers, and redact secrets from logs and error dialogs.
- **SDK Maturity Caveat:** Built on Ableton's **Extensions SDK `1.0.0-beta.0`**, which requires Ableton Live 12 Suite (12.4.5+ beta / Extensions-enabled builds). Native built-in Live devices can be inserted and controlled; third-party VST/AU plugins cannot be instantiated directly by the SDK. All automated CI tests run against `InMemoryLiveHost`, real `curl`, and real `mcp-stdio` subprocesses; live DAW UI validation requires a running Ableton Live 12 Suite Extension Host.

---

## Development

```bash
npm run typecheck          # Strict TypeScript check across src/, tests/, scripts/
npm run lint               # Version sync & source hygiene checks
npm test                   # Unit, integration, regression & external client tests
npm run build              # Bundle dist/extension.cjs (CJS) + dist/cli.mjs (ESM)
npm run package            # Build production Cadence-1.0.0.ablx archive
bash scripts/bench_and_chaos.sh
```

---

## Attribution & License

- **License:** [MIT](LICENSE) — Copyright (c) 2026 Samarth Mahendra.
- **AI-Assisted Development Disclosure:** The Cadence v1.0 modular architecture, pure-TypeScript DSP/MIDI engines, MCP/REST bridge, test suites, and documentation were developed with AI coding assistance and verified via automated TypeScript checks, unit/integration/external-client tests, security audits, and benchmark/chaos suites.

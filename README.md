# Cadence v2.0 (`cadence-live`)

> **"Claude Code / Antigravity for Ableton Live 12"** — Persistent Multi-Turn Studio Agent, `cadence chat` Terminal TUI, Side-by-Side Web Studio, Pure-TS Broadcast Stereo DSP, Symbolic Music Critic, and Loopback MCP (`2025-03-26`) + Optional `CadenceOSC` Sidecar.

Built natively on the **Ableton Extensions SDK (`1.0.0-beta.0`)** — **no mandatory external daemons or paid APIs required.** Drop `Cadence-2.0.0.ablx` into Ableton Live 12 Suite, open the **Side-by-Side Web Studio** (`http://127.0.0.1:38421/studio`) alongside Live without blocking playback, or run **`cadence chat`** from your terminal — and optionally enable the bundled `CadenceOSC` Python Remote Script to unlock transport play/stop, clip/scene launching, automation envelopes, and Live Browser loading.

> **Honest Live Testing Status:** End-to-end live Ableton Live 12 Beta sessions (building sampled UK Drill beats, `DECAP DTK 1 Kit` racks, mono-glide `Simpler` 808s, and 32-bar arrangements) have **only been verified live with `gpt-6.2-sol` so far**. OpenAI, Anthropic, Gemini, OpenRouter, and Ollama adapters are implemented and pass automated unit/mock tests, but have not yet been live-verified in-DAW — please share test reports in [Issues](.github/ISSUE_TEMPLATE/model_compatibility.md) or [Discussions](docs/COMMUNITY_STARTER.md)!

---

## What Changed in v2.0 (Driven by 20-Producer Deep Simulation)

To push Cadence as close as technically possible to an autonomous **Claude Code / Antigravity workflow for music**, we simulated structured interviews across 20 producer/engineer personas (Electronic/Club, Boom-Bap/Trap/Reggaeton, Pop/R&B Songwriters, Mix/Mastering/Live Engineers, and Local/CLI/AbletonOSC Power Users) and eliminated the core bottlenecks:

- **Persistent Non-Blocking Studio (`cadence chat` + `/studio` Web App):** Move beyond one-shot modal popups. Run `cadence chat` in your terminal or keep `http://127.0.0.1:38421/studio` docked side-by-side with Ableton Live (both token-gated; `readonly` guest tokens allow read-only Q&A, DSP reports, and `.mid` downloads while blocking writes).
- **Live Session Diff Engine & Plan Mode:** Between every chat turn, Cadence diffs Live's tracks, mixers, devices, clips, and cue points—so **manual edits you make inside Ableton Live** are automatically surfaced to the agent, and `/plan` vs `/execute` separates read-only planning from snapshotted execution.
- **`PRODUCER.md` Taste Memory & Portable FX Chains:** Store `~/.cadence/PRODUCER.md` (scales, preferred synths, swing feel, headroom targets) injected into every turn, plus save/apply reusable FX Rack chains (`vocal-clarity`, `drum-bus-glue`, `sub-bass-carve`, `melodic-space`, or custom chains).
- **Broadcast Stereo DSP, Harmony Extraction & Transient WAV Slicer:** Pure-TS ITU-R BS.1770 K-weighted **LUFS**, **4x Catmull-Rom True Peak (`dBTP`)**, **L/R & Mid/Side**, **stereo phase & `<120 Hz` sub-bass correlation**, **6-band spectral energy**, **Goertzel chromagram key/bar-chord detection**, **cross-track masking**, **reference WAV matching**, and **click-free transient WAV slicing** (`slice_audio_clip` -> Drum Rack or chopped Audio clips).
- **Expressive Musicality & Symbolic Music Critic:** Live 12 per-note `probability`, `velocityDeviation`, and `releaseVelocity`; **MPC swing (`50–75%`)**, per-role Dilla `push_pull_ms` timing offsets, multi-bar polymetric `cycle_bars`, **subtractive `variation_bars` (`mute_roles` / `mode: replace`)**, legato `slideMode` 808 glides, `allowBorrowedChords`, and a deterministic **Symbolic Music Critic** (`critique_midi_clip`).
- **Complete Session View, SMF Format 1 & Mix A/B:** Full `clipSlots`/`scenes` MCP tools and snapshot restore, multi-track **SMF Format 1** `.mid` import/export (preserving cue markers `FF 06` and CCs), `cadence midi export-pack`, and instant **Mixer + FX A/B toggle**.
- **Optional Zero-Dep UDP OSC Sidecar (`CadenceOSC`):** Pure-Node OSC 1.0 UDP client (`127.0.0.1:11000/11001`) + bundled `sidecar/CadenceOSC` Live 12 Control Surface (`cadence sidecar install`) unlocking real transport play/stop/loop/playhead, clip/scene launching, clip automation breakpoints, and Live Browser preset/VST search.
- **Sampled Drum Kits, Simpler Samples & 3rd-Party VST3/AU Indexer (`cadence library scan`):** Scans Ableton Core Library `.adg` Drum Kits, WAV/AIF/FLAC samples (Core Library, User Library, Factory Packs, Splice, custom dirs), and installed `.vst3`/`.component` plugins into a sandbox-accessible `library-index.json` so Cadence builds real sampled `Drum Rack` kits, loads one-shots/808s into `Simpler`, and loads 3rd-party VST3/AU plugins via `CadenceOSC`.

---

## Architecture

```mermaid
flowchart LR
  User["Producer in Ableton Live 12"] -->|Context Menus| Modals["In-DAW Modals & Studio Launcher"]
  TUI["cadence chat TUI / CLI"] -->|Loopback HTTP /mcp & /api/v1| Bridge["Loopback Bridge (127.0.0.1:38421)<br/>Bearer Auth · Read-Only Scope · CSRF"]
  Web["Side-by-Side Web Studio (/studio)"] -->|Token in sessionStorage| Bridge
  MCP["Claude Desktop / Cursor / Claude Code"] -->|Streamable HTTP MCP 2025-03-26 / stdio| Bridge
  Bridge --> Agent["CadenceSessionAgent<br/>(Plan/Execute · Live Diff · PRODUCER.md · Compact)"]
  Agent --> Core["Cadence Core Engine<br/>(LUFS/Harmony DSP · Slicer · Critic · SMF Fmt 1 · Chains · Snapshots)"]
  Core -->|Model-Agnostic HTTP + Local Lock| Providers["OpenAI · Anthropic · Gemini · OpenRouter · Ollama"]
  Core --> Adapter["LiveHost Adapter (SDK 1.0.0)"]
  Core -.->|Optional Opt-In UDP 11000/11001| OSC["CadenceOSC / AbletonOSC Sidecar<br/>(Transport · Fire · Automation · Browser)"]
```

---

## 60-Second Quickstart

### Option A: Ableton Live 12 Suite + Persistent Side-by-Side Web Studio

1. Download **`Cadence-2.0.0.ablx`** from Releases (or build locally with `npm install && npm run package`).
2. Drag-and-drop `Cadence-2.0.0.ablx` into **Ableton Live 12 Suite → Settings / Preferences → Extensions**.
3. Right-click any **Track** or **Scene** → **Cadence: Settings & MCP Bridge**:
   - Configure your provider (OpenAI, Anthropic, Gemini, OpenRouter, or local Ollama — enable `Local Compact` for offline-locked Ollama setups).
   - Enable **Loopback MCP / REST Bridge** (`127.0.0.1:38421`).
4. Right-click any Track/Scene → **Cadence: Open Side-by-Side Web Studio** and open `http://127.0.0.1:38421/studio` in your browser next to Live (or connect `cadence chat` in your terminal!).
5. *(Optional)* Unlock Transport Play/Stop, Clip/Scene Fire, Automation & Browser Load:
   ```bash
   cadence sidecar install
   cadence config set --osc-enabled true
   ```
   Then select **`CadenceOSC`** under **Live Settings → Link, Tempo & MIDI → Control Surface**.

### Option B: CLI, TUI & Offline Demo Mode

Requires **Node.js 22+** (tested on Node v24.10.0).

```bash
git clone https://github.com/samarthmahendraneu/AI-Copilot-Extension-Ableton.git
cd AI-Copilot-Extension-Ableton
npm install
npm run build

# Check environment, config, OSC sidecar status & Ableton paths
node dist/cli.mjs doctor

# Index Ableton Core/User/Splice samples, Drum Kits & VST3/AU plugins
node dist/cli.mjs library scan

# Launch interactive Claude Code-style terminal chat (or pass --demo for offline testing)
node dist/cli.mjs chat --demo

# Initialize personal studio memory (~/.cadence/PRODUCER.md)
node dist/cli.mjs producer init

# Analyze any WAV file (LUFS, True Peak, Phase Correlation, Key/Chords, Masking) & slice transients
node dist/cli.mjs audio analyze stem.wav --ref master_ref.wav --bpm 124 --slice-out ./slices

# Start the offline/demo Loopback MCP + REST + Web Studio server
node dist/cli.mjs bridge start --demo
```

See tested integration recipes under `docs/recipes/`:
- [Claude Desktop + MCP (`2025-03-26`)](docs/recipes/claude-desktop.md)
- [Cursor & Claude Code (Admin & Read-Only Guest)](docs/recipes/cursor-and-claude-code.md)
- [Private Local LLMs with Ollama](docs/recipes/ollama-local-llm.md)
- [Shell & REST API Automation (`curl`)](docs/recipes/shell-and-rest-automation.md)

---

## Verified Benchmarks, Tests & Chaos Testing

Measured locally on Apple Silicon macOS (Node v24.10.0) running `npm test` and `bash scripts/bench_and_chaos.sh`:

| Verification Suite / Benchmark | Measured Result |
|---|---|
| **Automated Test Suite (`npm test`)** | **47 / 47 passing** (`0` failed, `0` skipped — unit, DSP, SMF, Library Indexer, OSC UDP, Web Studio, CLI & regression suites) |
| **Polyphonic MIDI Validator (10,000 notes)** | **14.07 ms** (`710,934 notes/sec`) |
| **Broadcast Stereo DSP + Key/Chords (5s 48kHz, 938 KB)** | **60.98 ms** (`15.0 MB/sec`) |
| **Symbolic Music Critic (1,000 clip evaluations)** | **10.97 ms** (`91,151 clips/sec`) |
| **Binary OSC 1.0 Codec (10,000 round-trips)** | **20.49 ms** (`487,952 msgs/sec`) |
| **Loopback MCP `tools/call` (100 reqs)** | **p50 = 0.22 ms · p95 = 0.63 ms · p99 = 13.72 ms** (`2,454 req/sec`) |
| **Chaos Checks (Socket drop + 429 burst, `SIGKILL` recovery, corrupt config/snapshot quarantine, malformed tool self-heal)** | **4 / 4 PASS** |

---

## Security & Honest Caveats

- **Live Model Verification Baseline:** End-to-end live Ableton Live 12 Beta testing has **only been run with `gpt-6.2-sol`**. If you test Claude, Gemini, OpenAI, OpenRouter, or Ollama live inside Ableton, submit a [Model Compatibility Report](.github/ISSUE_TEMPLATE/model_compatibility.md).
- **Fail-Closed Security (`SECURITY.md`):** Web fetch (`allowWebFetch`), Loopback Bridge (`bridgeEnabled`), and UDP OSC (`oscEnabled`) are **disabled by default**. `localCompact` blocks any non-loopback LLM endpoint. `/studio` serves static HTML with zero embedded secrets; Bearer tokens (`cad_adm_*` vs `cad_ro_*`) stay in `sessionStorage` only and never appear in HTML or logs.
- **SDK Boundary & Sidecar Caveat:** Ableton's Extensions SDK (`1.0.0-beta.0`) does not natively expose transport play/stop, automation envelopes, Browser `.adv`/VST loading, or post-FX Master bus capture (`renderPreFxAudio` renders track pre-FX only). Cadence exposes these capabilities **honestly**—via pre-FX audio telemetry natively and via the opt-in `CadenceOSC` / AbletonOSC UDP sidecar when installed and enabled.

---

## Community, Webpage, Prompt Kit & Roadmap

- **Project Website (`docs/index.html`):** Clean KiroCrew-style showcase ready for GitHub Pages (`Settings → Pages → Deploy from branch main /docs`).
- **Sample Prompt Kit ([`docs/PROMPT_KIT.md`](docs/PROMPT_KIT.md)):** Ready-to-copy UK Drill, Boom-Bap, 808 Glide, LUFS/Masking Audit, WAV Slicing, and `PRODUCER.md` templates.
- **Public Roadmap ([`ROADMAP.md`](ROADMAP.md)) & Changelog ([`CHANGELOG.md`](CHANGELOG.md)):** Track v2.1 multi-model verification, sample root pitch detection, and v3.0 Studio Crew milestones.
- **Open-Source Community ([`CONTRIBUTING.md`](CONTRIBUTING.md), [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md), [`docs/COMMUNITY_STARTER.md`](docs/COMMUNITY_STARTER.md)):** Structured Issue Templates, Discussions starter threads, and `good first issue` specs.

---

## Development

```bash
npm run typecheck          # Strict TypeScript check across src/, tests/, scripts/
npm run lint               # Version sync (2.0.0) & source hygiene checks
npm test                   # 47 unit, integration, Library Indexer, OSC UDP, Web Studio & regression tests
npm run build              # Bundle dist/extension.cjs (CJS) + dist/cli.mjs (ESM)
npm run package            # Build production Cadence-2.0.0.ablx archive
bash scripts/bench_and_chaos.sh
```

---

## Attribution & License

- **License:** [MIT](LICENSE) — Copyright (c) 2026 Samarth Mahendra.
- **AI-Assisted Development Disclosure:** Cadence v1.0 and v2.0 architecture, DSP/MIDI engines, Library Indexer, `cadence chat` TUI, Side-by-Side Web Studio, `CadenceOSC` sidecar, test suites, and documentation were developed with AI coding assistance and verified via automated TypeScript checks, 47 passing tests, real external clients, benchmark/chaos suites, and live Ableton Live 12 Beta testing on `gpt-6.2-sol`.

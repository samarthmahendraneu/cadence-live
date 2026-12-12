<div align="center">

# Cadence v2.0: Autonomous AI Production Studio for Ableton Live 12

**Build, hear, and refine editable Ableton Live 12 sessions — with live multimodal audio listening, autonomous stem soloing, real sampled Drum Racks, 11 range-safe FX chains + Master bus, Arrangement automation, and broadcast stereo LUFS DSP.**

*Runs natively inside Ableton Live 12 (`Extensions SDK 1.0.0-beta.0`), exposes a fail-closed Loopback MCP (`2025-03-26`) & Side-by-Side Web Studio, and pairs with the bundled `CadenceOSC` sidecar and macOS `CadenceAudioTap` helper so the AI can press Play, solo stems, hear the live mix, and fix flaws directly inside Live.*

[![Version 2.0.0](https://img.shields.io/badge/Version-2.0.0-FF764D?style=flat-square&labelColor=161618)](manifest.json)
[![Pull Request CI](https://github.com/samarthmahendraneu/cadence-live/actions/workflows/pull-request.yml/badge.svg)](https://github.com/samarthmahendraneu/cadence-live/actions/workflows/pull-request.yml)
[![Ableton SDK 1.0](https://img.shields.io/badge/Ableton_SDK-1.0.0--beta.0-00D1FF?style=flat-square&labelColor=161618)](manifest.json)
[![MCP 2025-03-26](https://img.shields.io/badge/MCP-2025--03--26-4DFFBE?style=flat-square&labelColor=161618)](docs/recipes/claude-desktop.md)
[![Node 22+](https://img.shields.io/badge/Node-%3E%3D22.0.0-DCE0D5?style=flat-square&labelColor=161618)](package.json)
[![MIT License](https://img.shields.io/badge/License-MIT-DCE0D5?style=flat-square&labelColor=161618)](LICENSE)

[60-Second Install](#60-second-install) · [Full Install Guide](docs/INSTALL.md) · [Why Cadence?](#why-cadence) · [How It Compares](#how-cadence-compares) · [MCP & Client Matrix](#client--protocol-compatibility) · [Benchmarks & Chaos](#reproducible-benchmarks--fault-injection) · [Prompt Kit & Skills](#ecosystem-recipes-prompt-kit--artist-skills) · [Project Site](https://samarthmahendraneu.github.io/cadence-live/)

<img src="docs/assets/cadence-hero.svg" alt="Cadence v2.0 Autonomous AI Production Studio for Ableton Live 12" width="880" />

</div>

---

**Development, live-testing baseline, AI attribution & non-affiliation note.** The TypeScript core, DSP/MIDI engines, `cadence chat` CLI/TUI, Side-by-Side Web Studio, Loopback MCP bridge, `CadenceOSC` Python sidecar, macOS `CadenceAudioTap` Swift helper, tests, and documentation in this repository were developed with AI coding assistance under my direction and iterative live studio testing. Cadence is an independent open-source MIT project built for Ableton Live 12 Beta:
- **Live model verification baseline:** End-to-end live Ableton Live 12 Beta sessions (sampled UK Drill, Reggaeton dembow, Neo-Soul, Fred Again.. UKG/stutter house, David Guetta Future Rave, Martin Garrix festival progressive house, and live audio listening + stem-solo mix refinement) have been tested live with **`gpt-6.2-sol`** and **`gpt-6.3-astra`** (including native multimodal audio listening). OpenAI, Anthropic, Gemini, OpenRouter, and Ollama adapters are implemented and pass automated unit/mock tests, but have not yet been verified live in-DAW — please share your test results in [Model Compatibility Issues](.github/ISSUE_TEMPLATE/model_compatibility.md) or [Community Discussions](docs/COMMUNITY_STARTER.md).
- **63 automated TypeScript unit, multimodal audio, DSP, library, OSC, Web Studio & integration tests** running on every PR ([`pull-request.yml`](.github/workflows/pull-request.yml)), plus a `vm.Script` sandbox check verifying Ableton's ExtensionHost loads `dist/extension.cjs` without `URL`/`TextEncoder` globals.
- **External client verification** exercising real `curl`, `mcp-stdio` JSON-RPC subprocess calls, and packaged `Cadence-2.0.0.ablx` archive structure checks (`tests/external/external_clients.test.ts`).
- **One-command benchmark & fault-injection suite** ([`scripts/bench_and_chaos.sh`](scripts/bench_and_chaos.sh)) measuring validator/DSP/critic/OSC/MCP throughput, p99 latency, abrupt socket drops, 429 burst protection, `SIGKILL` snapshot recovery, and malformed tool self-healing.

*Non-affiliation:* `cadence-live` is an independent open-source project and is not affiliated with, endorsed by, or sponsored by Ableton AG, OpenAI, Anthropic, Google, OpenRouter, Ollama, or any artist, label, or plugin vendor referenced in docs or example skills.

---

## 60-Second Install

> Need step-by-step screenshots/paths, macOS audio tap permissions, or troubleshooting? See the **[Complete Installation & Live Listening Guide (`docs/INSTALL.md`)](docs/INSTALL.md)**.

### 1. Install the Ableton Live 12 Extension & Open Web Studio

1. Download **`Cadence-2.0.0.ablx`** from [Releases](https://github.com/samarthmahendraneu/cadence-live/releases) (or build from source with `npm install && npm run package`).
2. Drag-and-drop `Cadence-2.0.0.ablx` into **Ableton Live 12 → Settings (`⌘,`) → Extensions**.
3. Right-click any **Track** or **Scene** → **Cadence: Settings & MCP Bridge**:
   - Configure your provider & model (e.g. `gpt-6.3-astra` for live audio listening, `gpt-6.2-sol`, Anthropic, Gemini, OpenRouter, or local Ollama — toggle **Local Compact** to lock traffic strictly to loopback `127.0.0.1` / `localhost`).
   - Enable **Loopback MCP / REST Bridge** (`127.0.0.1:38421`) and optionally **Allow Web Fetch** so `research_music_style` can look up live production breakdowns.
4. Right-click any Track/Scene → **Cadence: Open Side-by-Side Web Studio** (`http://127.0.0.1:38421/studio`).

### 2. Enable `CadenceOSC` (Transport, Stem Soloing, Automation & VST3 Browser)

```bash
git clone https://github.com/samarthmahendraneu/cadence-live.git
cd cadence-live
npm install && npm run build

# Point CLI to Ableton Live's Extension Data folder on macOS
export CADENCE_STORAGE_DIR="$HOME/Library/Application Support/Ableton/Extensions Data/samarth-mahendra.cadence"

# Install CadenceOSC Remote Script & enable OSC
node dist/cli.mjs sidecar install
node dist/cli.mjs config set --osc-enabled true
```

Select **`CadenceOSC`** in **Ableton Live Settings (`⌘,`) → Link, Tempo & MIDI → Control Surface** and verify with `node dist/cli.mjs sidecar ping`.

### 3. Enable Live Multimodal Audio Listening (macOS 14.2+)

```bash
# Build & install CadenceAudioTap.app (per-process CoreAudio Tap — no virtual drivers)
node dist/cli.mjs audio tap-install

# Index Ableton Core Drum Kits, User/Splice WAVs & VST3/AU plugins
node dist/cli.mjs library scan

# Start the authenticated loopback tap server (for Web Studio / MCP)
node dist/cli.mjs audio tap-serve
```

On first capture, allow **`CadenceAudioTap`** under **macOS System Settings → Privacy & Security → Screen & System Audio Recording → System Audio Recording Only**. *(Alternatively, run `node dist/cli.mjs chat` which starts the tap server automatically.)*

### 4. CLI, Terminal TUI & Offline Demo Mode (`Node 22+`)

```bash
# Check environment, config, OSC sidecar status & Ableton paths
node dist/cli.mjs doctor

# Interactive terminal studio (pass --demo for offline testing without Live)
node dist/cli.mjs chat --demo

# Analyze any WAV stem (LUFS, True Peak, Phase Correlation, Key/Chords, Masking) & slice transients
node dist/cli.mjs audio analyze stem.wav --ref master_ref.wav --bpm 128 --slice-out ./slices

# Start standalone Loopback MCP + REST + Web Studio server (--demo for offline testing)
node dist/cli.mjs bridge start --demo
```

---

## Why Cadence?

Asking a raw chatbot to generate Ableton MIDI usually breaks down immediately: it's completely deaf to what it builds, it synthesizes drums out of harsh oscillators instead of real sampled kits, it appends endless unmixed tracks with empty FX chains, and it guesses generic clichés when asked for specific genres.

Cadence brings an autonomous, listening, Claude Code-style studio loop directly into Live 12:

| Capability | Plain-English Engineering Summary |
|---|---|
| **Live Multimodal Audio Listening & Stem Soloing** | With `gpt-6.3-astra` + `CadenceAudioTap.app` + `CadenceOSC`, `listen_to_audio` jumps to any section or bar range (`section`, `start_bar`, `bars`), presses Play, optionally solos stems (`solo_tracks`, restored automatically in `finally`), captures real post-FX Ableton audio, carries bounded 2-clip audio memory across turns, and fixes audible flaws directly in Live. |
| **11 Range-Safe FX Chains & Master Bus** | Exposes the Master track (`"master"`/`"main"`) alongside Return and regular tracks, returns live parameter min/max ranges from `insert_device`, and ships **11 normalized ratio-scaled FX chains** (`drum-bus-glue`, `trap-808-knock`, `sub-bass-carve`, `melodic-space`, `dark-trap-bell`, `lofi-tape-warmth`, `edm-supersaw-pump`, `rhodes-neo-soul`, `cinematic-pad-wash`, `vocal-clarity`, `master-bus`) with device fallbacks. |
| **Non-Blocking Studio & Live Diff Engine** | Dock `http://127.0.0.1:38421/studio` or `cadence chat` beside Live. Between every turn, Cadence diffs tracks, mixers, devices, clips, and cue points so **manual edits you make inside Live** flow straight into the agent's context, backed by `/plan` vs `/execute`, Mix A/B, and atomic `.json` snapshots. |
| **Online Style Research & Skill Caching** | Before writing a note for artists or niche styles (e.g., *Fred Again..*, *David Guetta Future Rave*, *Martin Garrix STMPD*), `research_music_style` searches Ableton production breakdowns over DNS-pinned SSRF-guarded HTTP (`allowWebFetch`), extracts BPM/devices/tricks, and caches skills via `save_style_skill` into `~/.cadence/skills/`. |
| **Sampled Kits, Simpler & VST3/AU Indexer** | `cadence library scan` indexes Core Library `.adg` Drum Kits, User Library/Splice WAV/AIF/FLAC samples, and macOS `.vst3`/`.component` plugins into `library-index.json`—building real multi-pad `Drum Rack` kits (setting `receivingNote` per chain) and loading 3rd-party plugins via `CadenceOSC`. |
| **Arrangement Automation & In-Place Editing** | Modifies tracks/clips/devices cleanly in-place (`edit_midi_clip`, substring `delete_device`, `clear_track_clips`, `delete_track`, `delete_cue_point`, `verify set_tempo`), writes smooth Session & Arrangement automation envelopes via `CadenceOSC`'s Session-slot bridge, and hardens Live 12.4 Beta Flip mutations with serialized retries. |
| **Broadcast Stereo DSP & WAV Slicer** | Pure-TypeScript ITU-R BS.1770 K-weighted **LUFS**, **4x Catmull-Rom True Peak (`dBTP`)**, L/R & Mid/Side stereo phase correlation, `<120 Hz` sub-bass mono check, 6-band spectral energy, Goertzel chord detection, masking audit, reference matching, and click-free transient WAV slicing. |
| **Expressive Musicality & Symbolic Critic** | Supports Live 12 per-note `probability`, `velocityDeviation`, and `releaseVelocity`; **MPC swing (`50–75%`)**; per-role Dilla `push_pull_ms` timing offsets; polymetric `cycle_bars` with subtractive `variation_bars` (`mute_roles`); legato `slideMode` 808 glides; and deterministic MIDI harmonic/dynamic critique. |
| **Fail-Closed Loopback Security** | Web fetch, Loopback HTTP Bridge, non-loopback binds (`bridgeAllowRemote`), and UDP OSC are all **disabled by default**. All MCP/REST routes require Bearer tokens (`cad_adm_*` vs `cad_ro_*`) plus strict `Host`/`Origin`/JSON/rate-limit enforcement. |

---

## How Cadence Compares

| Feature | **Cadence v2.0 (`cadence-live`)** | **Raw AbletonOSC / Python MCP Wrappers** | **Cloud AI Audio Generators (Suno / Udio)** | **Static MIDI / Chord VST Plugins** |
|---|---|---|---|---|
| **Hears Live Ableton Audio & Self-Corrects** | Per-process macOS CoreAudio Tap + OSC auto-play & stem soloing (`listen_to_audio`) | Blind (no audio listening loop) | Generates baked audio only (cannot hear your DAW) | Blind |
| **Native Ableton Extension UI** | Embedded Live 12 extension + docked `/studio` Web App + CLI/TUI | External Python daemon + manual MIDI script only | Web browser only (no DAW integration) | Plugin window only |
| **Edit Existing Live Tracks, FX & Master** | Full read/write tracks, MIDI/Audio clips, Drum Racks, 11 FX chains, Master bus, automation & Mix A/B | Depends on script endpoints; usually no state diff or snapshots | Audio/stem bounce only (not editable MIDI/synths) | Generates MIDI on one channel |
| **Real Core Kits & Samples** | Scans Core/User/Splice libraries & builds custom Drum Racks cleanly | Manual path lookup or none | Renders baked audio textures | N/A |
| **Live Session Diff & Snapshots** | Detects manual DAW edits between turns + SHA-256 pre-turn `/undo` | Rare / manual | None | None |
| **Broadcast Audio DSP (`LUFS` / Phase)** | Built-in pure-TS ITU-R BS.1770 analyzer + transient slicer | None | None | None |
| **Zero-Cost Local LLM + Offline Lock** | Built-in Ollama support + `localCompact` loopback lock | Depends on external MCP client | Cloud subscription only | Offline fixed algorithms |
| **License** | **MIT** | Varies (MIT / GPL) | Proprietary | Commercial |

### When NOT to Use Cadence Yet

- **Ableton Live 11 or older:** Cadence's core extension targets the **Ableton Live 12 Extensions SDK (`1.0.0-beta.0`)**. Live 11 users can only run offline MIDI/DSP CLI utilities.
- **Live post-FX Master capture on Windows/Linux:** Direct per-process live capture (`CadenceAudioTap.app`) currently requires **macOS 14.2+**. Windows and Linux users can still inspect exported `.wav` mixes via `cadence audio analyze` or `listen_to_audio(source="wav_file")`.
- **Unverified live model providers:** Live in-DAW sessions have so far been verified end-to-end with **`gpt-6.2-sol`** and **`gpt-6.3-astra`**. Expect to test prompts and report quirks when running Claude, Gemini, OpenRouter, or local Ollama live in-DAW.

---

## Client & Protocol Compatibility

| Client / Surface | Transport & Protocol | Scope & Auth | Key Capabilities Verified |
|---|---|---|---|
| **Side-by-Side Web Studio (`/studio`)** | HTTP REST (`/api/v1/*`) on `127.0.0.1:38421` | `Bearer cad_adm_*` or `cad_ro_*` (`sessionStorage` only) | Multi-turn chat, live SSE timeline, `/plan` vs `/execute`, live session diff, `⌘K` actions, Prompt Kit, Mix A/B, WAV DSP report, `.mid` download |
| **Terminal Studio (`cadence chat`)** | CLI -> Bridge `/api/v1/chat` or `--demo` | Local config / loopback token | Full streaming REPL, auto-started audio tap server, `/plan`, `/execute`, `/undo`, `/compact`, `/producer`, `/ab`, `/midi` |
| **Claude Desktop / Cursor / Claude Code** | MCP `2025-03-26` (`POST /mcp` JSON-RPC & `cadence mcp-stdio`) | `admin` or `readonly` token scope | **59 MCP tools** (`22` read-only + `37` write/admin; `readOnlyHint` enforced cleanly — `readonly` blocked from mutations with HTTP `403`) + 4 `cadence://*` resources |
| **Shell Scripts & CI Pipelines** | REST JSON + `audio/midi` (`curl`) | `Bearer` + strict `Host`/`Origin` + `application/json` | Automated clip/session SMF `.mid` export, snapshot save/restore, headless DSP audit |
| **`CadenceOSC` Sidecar (`cadence_osc.py`)** | OSC 1.0 UDP (`127.0.0.1:11000` / `11001`) | Opt-in (`oscEnabled: false` by default, loopback enforced) | Transport play/stop/loop, stem soloing, Session clip/scene fire, Arrangement & Session automation curves, ranked Browser/VST3 load |
| **`CadenceAudioTap` (`main.swift`)** | macOS CoreAudio Process Tap + Loopback HTTP (`127.0.0.1`) | Opt-in macOS `System Audio Recording Only` + Bearer token | Zero-driver live capture of Ableton Live audio (`44.1/48 kHz` native rate detection) for multimodal listening |

---

## System Architecture

<div align="center">
  <img src="docs/assets/cadence-architecture.svg" alt="Cadence v2.0 System Architecture" width="880" />
</div>

- **Core / Adapter Split (`src/core/` vs `src/live/`):** Harmonic theory, SMF Format 1 codec, stereo LUFS DSP, transient WAV slicer, live audio capture orchestration, library indexer, style researcher, 11 FX chain definitions, and snapshot verification are 100% decoupled from Ableton SDK handles and tested headlessly against `InMemoryLiveHost`.
- **Resilient LLM Providers (`src/providers/`):** Shared agent loop (`runAgent`) with exponential backoff retries, malformed JSON tool-argument self-healing, multimodal audio attachment injection + bounded 2-clip cross-turn carryover, automatic `gpt-6.2-sol` `/v1/responses` routing, and `localCompact` offline loopback enforcement.

---

## Reproducible Benchmarks & Fault Injection

Anyone can reproduce throughput, tail latency, and fault-recovery checks locally in one command:

```bash
bash scripts/bench_and_chaos.sh
```

Measured locally on Apple Silicon macOS (Node `v24.10.0`) after the latest build:

| Verification Suite / Benchmark | Measured Result |
|---|---|
| **Automated Test Suite (`npm test`)** | **63 / 63 passing** (`0` failed, `0` skipped — unit, multimodal audio, style research, DSP, SMF, Library Indexer, OSC UDP, Web Studio, CLI & regression suites) |
| **Polyphonic MIDI Validator (`10,000` notes)** | **`12.86 ms`** (`777,396 notes/sec`) |
| **Broadcast Stereo DSP + Key/Chords (`5s 48kHz, 938 KB`)** | **`53.83 ms`** (`17.0 MB/sec`) |
| **Symbolic Music Critic (`1,000` clip evaluations)** | **`9.52 ms`** (`105,023 clips/sec`) |
| **Binary OSC 1.0 Codec (`10,000` round-trips)** | **`19.78 ms`** (`505,584 msgs/sec`) |
| **Loopback MCP `tools/call` (`100` requests)** | **`p50 = 0.24 ms · p95 = 0.58 ms · p99 = 6.57 ms`** (`2,977 req/sec`) |
| **Chaos Check 1 — Socket Drop + 429 Burst Protection** | **PASS** |
| **Chaos Check 2 — `SIGKILL` Restart & Atomic Snapshot Integrity** | **PASS** |
| **Chaos Check 3 — Corrupt Config & Tampered Snapshot Quarantine** | **PASS** |
| **Chaos Check 4 — Malformed LLM Tool-Call Self-Healing** | **PASS** |

---

## Ecosystem Recipes, Prompt Kit & Artist Skills

- **Installation & Troubleshooting:** **[Complete Installation & Live Listening Guide (`docs/INSTALL.md`)](docs/INSTALL.md)**
- **Integration Guides ([`docs/recipes/`](docs/recipes/)):**
  - [Claude Desktop + MCP (`2025-03-26`)](docs/recipes/claude-desktop.md)
  - [Cursor & Claude Code (Admin & Read-Only Guest)](docs/recipes/cursor-and-claude-code.md)
  - [Private Local LLMs with Ollama](docs/recipes/ollama-local-llm.md)
  - [Shell & REST API Automation (`curl`)](docs/recipes/shell-and-rest-automation.md)
- **Researched Artist Skill Packs ([`docs/skills/`](docs/skills/README.md)):**
  - [`fred-again.md`](docs/skills/fred-again.md) — 132–134 BPM UKG+House swing, `Auto Pan-Tremolo` sidechain & `1/16` stutter gating, lo-fi felt piano, `1/32` vocal stutter builds
  - [`david-guetta.md`](docs/skills/david-guetta.md) — 126 BPM Future Rave / mainstage EDM, layered 909 punch, detuned supersaws, rolling 16th bass & 1-beat pre-drop vocal cues
  - [`martin-garrix.md`](docs/skills/martin-garrix.md) — 128 BPM STMPD progressive house, micro-flammed clap+snap backbeat & 4-layer festival drop stack
- **Sample Prompt Kit ([`docs/PROMPT_KIT.md`](docs/PROMPT_KIT.md)):** Copy-paste briefs for UK Drill, Neo-Soul, Future Rave, LUFS/Masking Audits, WAV Slicing, and `PRODUCER.md` profiles.
- **Public Roadmap & Changelog:** [`ROADMAP.md`](ROADMAP.md) · [`CHANGELOG.md`](CHANGELOG.md) · [Live Project Site](https://samarthmahendraneu.github.io/cadence-live/)

---

## Workspace Architecture

```text
.
├── src/
│   ├── agent/          # CadenceSessionAgent (Plan/Execute, session diff engine, 2-clip audio memory, compaction)
│   ├── bridge/         # Loopback HTTP server, 59 MCP tools (2025-03-26), REST v1 + SSE router
│   ├── cli/            # `cadence` binary (chat, doctor, library, bridge, audio, sidecar, midi, config)
│   ├── commands/       # In-DAW Ableton context menu commands & modal/report helpers
│   ├── core/           # Zero-DAW-dep engines (audio DSP/slicer/live-capture, 11 FX chains, music theory/critic,
│   │                   # SMF Fmt 1, library indexer, online style researcher, skill registry, security, snapshots)
│   ├── live/           # Ableton Extensions SDK 1.0 adapter, Flip-serialized mutations, .adg parser & InMemoryLiveHost
│   ├── providers/      # OpenAI (/chat + /responses + multimodal audio), Anthropic, Gemini, OpenRouter, Ollama & retries
│   ├── sidecar/        # Pure-Node binary OSC 1.0 codec + UDP client for CadenceOSC / AbletonOSC
│   ├── skills/         # Built-in genre & engineering skill packs (_core, drums, hiphop, house, reggaeton, melody, bass, sound-design)
│   ├── ui/             # Side-by-Side Web Studio (/studio) & in-DAW dialog HTML templates
│   └── extension.ts    # Ableton ExtensionHost bundle entrypoint (with Beta Flip crash guard)
├── sidecar/
│   ├── CadenceOSC/     # Bundled Ableton Live 12 Python 3 Control Surface Remote Script
│   └── cadence-audio-tap/ # macOS 14.2+ CoreAudio Process Tap Swift helper (CadenceAudioTap.app)
├── docs/               # INSTALL.md, Project website (GitHub Pages /docs), recipes/, PROMPT_KIT.md, skills/, assets/
├── scripts/            # lint.ts (version + hygiene), bench_and_chaos.sh (throughput + 4 chaos suites)
└── tests/              # 63 automated unit, multimodal, integration, external-client, sandbox & regression tests
```

### Development Commands

```bash
npm run typecheck          # Strict TypeScript check across src/, tests/, scripts/
npm run lint               # Version sync (2.0.0) & source hygiene checks
npm test                   # Auto-builds dist/ (pretest) + runs all 63 unit, audio, OSC, Web Studio & CLI tests
npm run build              # Bundle dist/extension.cjs (CJS) + dist/cli.mjs (ESM)
npm run package            # Build production Cadence-2.0.0.ablx archive
bash scripts/bench_and_chaos.sh
```

---

## Contributing, Security & License

See [CONTRIBUTING.md](CONTRIBUTING.md) for development setup and pull request guidelines, [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) for community standards, and [SECURITY.md](SECURITY.md) for reporting vulnerabilities and reviewing Cadence's fail-closed security model.

Licensed under the [MIT License](LICENSE) — Copyright (c) 2026 Samarth Mahendra.

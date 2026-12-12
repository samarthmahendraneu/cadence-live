# Changelog

All notable changes to **Cadence (`cadence-live`)** are documented here.

## [2.0.0] - Live Multimodal Audio Listening, FX Chains & Agentic Studio

### Added
- **Live Multimodal Audio Listening & Autonomous Stem Soloing (`src/core/audio/live-capture.ts`, `sidecar/cadence-audio-tap/`):**
  - Native macOS 14.2+ CoreAudio Process Tap helper (`CadenceAudioTap.app`, installed via `cadence audio tap-install`) plus Bearer-authenticated loopback tap daemon (`cadence audio tap-serve`) for capturing live post-FX Ableton Live audio with zero virtual drivers or mic bleed.
  - Upgraded `listen_to_audio` with autonomous bar/section targeting (`section`, `start_bar`, `bars`), OSC auto-play/loop/restore, non-destructive `solo_tracks` (guaranteed restoration in `finally`), and bounded 2-clip cross-turn multimodal audio memory. Verified live with `gpt-6.3-astra`.
- **11 Range-Safe FX Chains & Master Bus Access (`src/core/chains/store.ts`, `src/bridge/mcp-handler.ts`):**
  - Exposed the Master track (`"master"`/`"main"`) alongside Return and regular tracks, returned live parameter min/max ranges from `insert_device`, and added substring matching to `delete_device`.
  - Expanded built-in FX chains to **11 normalized ratio-scaled chains** with device fallbacks (`drum-bus-glue`, `trap-808-knock`, `sub-bass-carve`, `melodic-space`, `dark-trap-bell`, `lofi-tape-warmth`, `edm-supersaw-pump`, `rhodes-neo-soul`, `cinematic-pad-wash`, `vocal-clarity`, `master-bus`).
- **Redesigned Web Studio (`/studio`), Live SSE Timeline & `cadence chat` TUI:**
  - Warm minimal producer-first studio redesign with live SSE reasoning/step timeline, interactive Arrangement preview, producer-first generation dialogs, honest run outcomes, `⌘K` Command Palette, Execute/Plan-only mode, Prompt Kit, colorized Session Diff, Broadcast DSP panel, Time-Machine snapshot restore, Mix A/B, and live `PRODUCER.md` editor.
  - Raised default agent step limit to 50 (execute) / 10 (plan).
- **Unified Library Indexer, Style Research & 59 MCP (`2025-03-26`) Tools:**
  - `cadence library scan` and `cadence library search` indexing Ableton Core Library `.adg` Drum Kits, User/Splice WAV/AIF/FLAC samples, and installed `.vst3`/`.component` plugins into Ableton's sandbox-readable `Extensions Data` folder.
  - Online artist/style research (`research_music_style` + `save_style_skill`) over SSRF-guarded HTTP, Broadcast Stereo ITU-R BS.1770 LUFS + 4x True Peak + `<120 Hz` phase correlation + Goertzel harmony + masking analysis + transient WAV slicing (`slice_audio_clip`), SMF Format 1 multi-track `.mid` import/export, Symbolic Music Critic, and **59 MCP tools** (22 read-only, 37 admin).
- **Bundled `CadenceOSC` Sidecar & Arrangement Automation (`sidecar/CadenceOSC/cadence_osc.py`):**
  - Pure-Node OSC 1.0 UDP client + Python 3 Control Surface Remote Script supporting transport Play/Stop/Loop/Playhead, stem soloing, Session clip/scene launching, ranked Browser preset/VST3 loading, recursive Rack device resolution, normalized automation scaling, and Session-slot Arrangement clip automation bridging.
- **Documentation & Community Pack:**
  - Step-by-step installation, live audio listening, and troubleshooting guide ([`docs/INSTALL.md`](docs/INSTALL.md)), GitHub Pages landing page (`docs/index.html`), `docs/PROMPT_KIT.md`, researched artist skill packs (`docs/skills/`), `ROADMAP.md`, `CODE_OF_CONDUCT.md`, and `.github/ISSUE_TEMPLATE/` forms.

### Fixed
- **Ableton Live 12.4 Beta `ExtensionHost` Flip Stability:** Added scoped `uncaughtException` guard for transient `onFlipDocumentChanged` errors, serialized Flip mutations with 80ms retry, and skipped redundant per-tool full-session snapshots during agent turns.
- **Arrangement Automation Stale Handle Bug:** Cached track/clip/parameter names before `track.duplicate_clip_to_arrangement` in `CadenceOSC` so successful Arrangement automation no longer raises `Boost.Python.ArgumentError` during logging.
- **Ableton Live 12 VM Sandbox & SDK Compatibility:** Added `node:url` polyfill for `ExtensionHost`, BigInt-safe JSON serialization, accurate `DrumRack.insertChain` `receivingNote` binding, and `gpt-6.2-sol` `/v1/responses` + `reasoning_effort: "none"` routing.
- **CI Clean-Checkout Reliability:** Added `pretest` bundle build in `package.json` and explicit `npm run build` in CI/release workflows (`63 / 63` automated tests passing).

## [1.0.0] - Architecture Rewrite & Loopback MCP/REST Foundation

- Modular separation of `src/core/`, `src/live/`, `src/providers/`, `src/bridge/`, and `src/cli/`.
- Fail-closed loopback Bridge (`127.0.0.1:38421`) with constant-time Bearer scopes, Host/Origin CSRF checks, atomic snapshot rollback, and SSRF-hardened optional web fetch.

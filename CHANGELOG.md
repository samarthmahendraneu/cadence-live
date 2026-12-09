# Changelog

All notable changes to **Cadence (`cadence-live`)** are documented here.

## [2.0.0] — Agentic Studio, Sample/VST3 Indexer & Community Launch

### Added
- **Unified Library, Sample & Plugin Indexer (`src/core/library/indexer.ts`):**
  - `cadence library scan` and `cadence library search` CLI commands indexing Ableton Core Library `.adg` Drum Kits (`138` kits verified on Live 12 Beta), WAV/AIF/FLAC samples (User Library, Factory Packs, Splice, Core Library, custom `extraSampleDirs`), and installed `.vst3`/`.component` plugins into Ableton's sandbox-readable `Extensions Data` folder.
  - Seven new MCP tools: `list_drum_kits`, `load_drum_kit`, `search_samples`, `load_sample_to_simpler`, `build_drum_kit_from_samples`, `list_installed_plugins`, and `load_plugin_or_preset`.
- **Persistent Web Studio (`/studio`) & `cadence chat` TUI:**
  - Redesigned KiroCrew-inspired 3-pane studio interface with `⌘K` Command Palette, Execute/Plan-only mode switch, cue/track filtering, one-click Prompt Kit chips & tab, colorized Session Diff, Broadcast DSP panel, Time-Machine snapshot restore, and live `PRODUCER.md` editor.
- **Session Diff Engine, Broadcast DSP & Expressive MIDI:**
  - Track/device/clip/cue diffing between turns, ITU-R BS.1770 LUFS + 4x True Peak + `<120 Hz` phase correlation + Goertzel harmony + masking analysis + transient WAV slicing (`slice_audio_clip`), SMF Format 1 multi-track `.mid` import/export, Mix A/B toggle, and Symbolic Music Critic.
- **Optional `CadenceOSC` Sidecar:**
  - Pure-Node OSC 1.0 UDP client + bundled `sidecar/CadenceOSC` Remote Script supporting transport Play/Stop/Loop/Playhead, Session clip/scene launching, clip automation, and category-filtered Live Browser loading.
- **Open-Source Community Pack:**
  - Detailed GitHub Pages landing page (`docs/index.html`), `docs/PROMPT_KIT.md`, `ROADMAP.md`, `CODE_OF_CONDUCT.md`, community starter Issues/Discussions guide (`docs/COMMUNITY_STARTER.md`), and expanded `.github/ISSUE_TEMPLATE/` forms.

### Fixed
- **Ableton Live 12 VM Sandbox Compatibility:** Added Node `node:url` import & polyfill so `dist/extension.cjs` loads cleanly under Ableton's `ExtensionHost` VM context.
- **`BigInt` SDK Properties:** Coerced Ableton SDK BigInt values (`receivingNote`, etc.) safely across JSON serialization and MCP responses.
- **`DrumRack.insertChain` Pad Mapping:** Resolved real `DrumChain` handles in `d.chains` by handle ID so `receivingNote` binds accurately on `RealLiveHost`.
- **`gpt-6.2-sol` Tool-Calling Compatibility:** Automatically sets `reasoning_effort: "none"` for OpenAI-compatible function tool calls and retries on reasoning_effort 400 errors.

## [1.0.0] — Architecture Rewrite & Loopback MCP/REST Foundation

- Modular separation of `src/core/`, `src/live/`, `src/providers/`, `src/bridge/`, and `src/cli/`.
- Fail-closed loopback Bridge (`127.0.0.1:38421`) with constant-time Bearer scopes, Host/Origin CSRF checks, atomic snapshot rollback, and SSRF-hardened optional web fetch.

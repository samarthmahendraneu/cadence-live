# Cadence Roadmap

Inspired by persistent agentic workspaces like [KiroCrew](https://github.com/kirodotdev/KiroCrew), Cadence brings non-blocking session awareness, taste memory, safe rollback, and real audio/MIDI tooling to **Ableton Live 12**.

> **Live Testing Disclosure:** End-to-end live Ableton Live 12 Beta sessions (creating sampled Drum Kits, configuring `Simpler` mono-glide 808s, writing 32-bar arrangements, and saving snapshots) have **only been verified live with `gpt-6.2-sol` so far**. Multi-model live verification is our top v2.1 priority.

---

## v2.0 — Shipped (`feat/cadence-v2-agentic-studio`)

- [x] Loopback MCP (`2025-03-26`) & REST bridge (`127.0.0.1:38421`) with fail-closed Bearer auth (`cad_adm_*` vs `cad_ro_*`) & CSRF protection
- [x] Side-by-Side Web Studio (`http://127.0.0.1:38421/studio`) with `⌘K` Command Palette, Plan vs. Execute mode, Cue/Track Filter, Prompt Kit & `PRODUCER.md` editor
- [x] `cadence chat` interactive terminal TUI & full CLI (`cadence doctor`, `library`, `audio`, `midi`, `snapshot`, `sidecar`)
- [x] Unified Local Library Indexer (`cadence library scan`) indexing Ableton Core Library `.adg` Drum Kits (`138` kits), WAV/AIF/FLAC samples (`3,015+` Core/User/Splice/custom), and VST3/AU plugins into Ableton's sandbox-readable `Extensions Data`
- [x] `DrumRack.insertChain` (`DrumChain.receivingNote`) fix + `load_drum_kit`, `load_sample_to_simpler`, `build_drum_kit_from_samples`, `list_installed_plugins`, `load_plugin_or_preset`
- [x] Broadcast Stereo DSP (LUFS, True Peak dBTP, `<120 Hz` stereo phase correlation, Goertzel harmony/chords, cross-track masking) & transient WAV slicer
- [x] Expressive MIDI tooling (`MPC swing`, Dilla micro-timing, `slideMode`, `allowBorrowedChords`, Symbolic Music Critic)
- [x] Optional zero-dep `CadenceOSC` Python Remote Script (transport, clip/scene fire, automation, Live Browser loading)

---

## v2.1 — Multi-Model Live Verification & Sample Ergonomics (`help wanted`)

- [ ] **Community Model Compatibility Matrix** — Live-test and document tool-calling accuracy inside Ableton Live 12 for Claude Sonnet/Opus, Gemini 2.5 Pro/Flash, GPT-4.1/5, OpenRouter models, and Ollama (`qwen`, `llama`, `mistral`) — [open a compatibility report](https://github.com/samarthmahendraneu/AI-Copilot-Extension-Ableton/issues/new?template=model_compatibility.md)
- [ ] **Windows Ableton Live 12 Validation** — Verify `Cadence-2.0.0.ablx`, `cadence library scan`, VST3 scanning, and `CadenceOSC` paths on Windows 11 Live 12 (`good first issue`)
- [ ] **Smart Sample Root Pitch Detection** — Automatically calibrate `Simpler` `Transpose` when loading one-shot basses/keys whose root pitch differs from C3 (`good first issue`)
- [ ] **Preset Browser Search Caching in `CadenceOSC`** — Faster fuzzy lookup of `.adv`/`.adg` presets and nested third-party VST3 racks

---

## v2.2 — Closed-Loop Audio Feedback & Mix Engineering

- [ ] Guided post-FX bounce workflow + reference WAV EQ curve suggestions translated directly into `EQ Eight` band changes (`compare_reference_wav`)
- [ ] Genre & DAW Skill Pack Registry (`skills/*.md`) covering Techno, House, R&B, Afroswing, DnB, and Mastering (`good first issue`)
- [ ] Sidechain ducking macro templates & return track FX chain presets (`save_fx_chain` / `apply_fx_chain`)

---

## v3.0 — Multi-Agent Studio Crew

- [ ] Specialized **Beatmaker**, **Sound Designer**, **Arrangement Producer**, and **Mix Engineer** sub-roles sharing `PRODUCER.md` memory and snapshot guardrails
- [ ] Scheduled/background mix health checks (LUFS drift, clipping detection, masking radar) while you record takes inside Ableton Live

Want to claim an item or propose an idea? Start a thread in [GitHub Discussions](https://github.com/samarthmahendraneu/AI-Copilot-Extension-Ableton/discussions) or open a [Feature Request](https://github.com/samarthmahendraneu/AI-Copilot-Extension-Ableton/issues/new?template=feature_request.md).

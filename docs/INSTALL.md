# Cadence v2.0 — Complete Installation & Live Listening Guide

This guide walks you through installing **Cadence v2.0** inside **Ableton Live 12**, enabling the optional **`CadenceOSC`** Remote Script (for transport, stem soloing, Arrangement automation, and Browser/VST3 loading), and setting up **live multimodal audio listening** (`CadenceAudioTap.app`) on macOS so models like `gpt-6.3-astra` can actually hear and refine your mix.

---

## Prerequisites

| Requirement | Notes |
|---|---|
| **Ableton Live 12** | Required for the native `Extensions SDK 1.0.0-beta.0` plugin (`Cadence-2.0.0.ablx`). Live 11 users can only run offline CLI MIDI/DSP tools. |
| **Node.js `>= 22.0.0`** | Required for `cadence` CLI, building from source, `CadenceOSC` install, and the local audio tap daemon. |
| **macOS 14.2+ & Xcode CLI Tools (`swiftc`)** | Only needed if you want **live CoreAudio Process Tap listening** (`CadenceAudioTap.app`). Install with `xcode-select --install` if `swiftc` is missing. |

---

## Step 1 — Install the Ableton Live 12 Extension

### Option A: Download Pre-Built `.ablx` (Fastest)
1. Download **`Cadence-2.0.0.ablx`** from [GitHub Releases](https://github.com/samarthmahendraneu/cadence-live/releases).
2. Open **Ableton Live 12 → Settings (`⌘,`) → Extensions**.
3. Drag and drop `Cadence-2.0.0.ablx` into the Extensions window (restart Live if prompted).

### Option B: Build & Package From Source
```bash
git clone https://github.com/samarthmahendraneu/cadence-live.git
cd cadence-live
npm install
npm run package
```
This creates `Cadence-2.0.0.ablx` in the repo root. Drag and drop it into **Ableton Live 12 → Settings (`⌘,`) → Extensions**.

---

## Step 2 — Configure AI Provider & Loopback Bridge

1. Inside Ableton Live 12, right-click any **Track** or **Scene** → **Cadence: Settings & MCP Bridge**.
2. Choose your AI provider & model:
   - **OpenAI-compatible:** e.g. `gpt-6.3-astra` (recommended for live audio listening & refinement) or `gpt-6.2-sol`
   - **Anthropic, Gemini, OpenRouter, or local Ollama** (toggle **Local Compact** to lock traffic strictly to `127.0.0.1` / `localhost`)
3. Enable **Loopback MCP / REST Bridge** (`127.0.0.1:38421`).
4. *(Optional)* Enable **Allow Web Fetch** so `research_music_style` can search Ableton production breakdowns over SSRF-guarded HTTP.
5. Click **Save** (or **Save & Test**).

---

## Step 3 — Share Ableton's Storage Directory With the CLI

Ableton Live stores Cadence's config, tokens, snapshots, library index, and audio captures inside its **Extensions Data** directory. Point your shell to that same folder so `cadence` CLI commands stay in sync with Live:

```bash
export CADENCE_STORAGE_DIR="$HOME/Library/Application Support/Ableton/Extensions Data/samarth-mahendra.cadence"
```

*(Tip: Add that `export` line to your `~/.zshrc` so you never have to re-type it.)*

Verify everything is wired up:
```bash
node dist/cli.mjs doctor
```

---

## Step 4 — Install & Enable `CadenceOSC` (Transport, Stem Soloing, Automation & VST3)

`CadenceOSC` is a lightweight Python 3 Control Surface Remote Script bundled with Cadence. It unlocks:
- Autonomous transport **Play / Stop / Loop** and bar/section jumping during `listen_to_audio`
- Non-destructive **track soloing** (`solo_tracks`) so the AI can isolate Drums + 808 vs. Melodics and restore your mix automatically
- Smooth **Arrangement & Session clip automation** (`osc_write_automation`)
- Live **Browser preset & VST3/AU loading**

Install and enable it:
```bash
node dist/cli.mjs sidecar install
node dist/cli.mjs config set --osc-enabled true
```

Then inside **Ableton Live 12**:
1. Open **Settings (`⌘,`) → Link, Tempo & MIDI**.
2. In an empty **Control Surface** slot, select **`CadenceOSC`**.
3. Verify the live UDP connection from your terminal:
   ```bash
   node dist/cli.mjs sidecar ping
   ```

> **Hot-Reload Tip (No Ableton Restart):** Whenever you update `CadenceOSC`, toggle **Control Surface: `CadenceOSC` → `None` → `CadenceOSC`** in Live Settings to reload the Python script in ~1 second without restarting Ableton Live.

---

## Step 5 — Enable Live Multimodal Audio Listening (macOS 14.2+)

Cadence captures live post-FX Master & soloed-stem audio directly from Ableton Live using macOS's native per-process **CoreAudio Tap** (`CadenceAudioTap.app`) — no BlackHole/Loopback drivers and no microphone bleed from other apps.

1. Compile and install the helper app into Ableton's Extension Data folder:
   ```bash
   node dist/cli.mjs audio tap-install
   ```
2. Grant macOS audio capture permission on first run:
   - Open **macOS System Settings → Privacy & Security → Screen & System Audio Recording**.
   - Scroll to **System Audio Recording Only** and enable **`CadenceAudioTap`**.
3. Start the authenticated local tap helper if you are using **Web Studio (`/studio`)** or external **MCP clients** (Claude Desktop / Cursor):
   ```bash
   node dist/cli.mjs audio tap-serve
   ```
   *(Ableton's `ExtensionHost` sandbox restricts direct subprocess spawning, so `tap-serve` provides a Bearer-authenticated `127.0.0.1` loopback bridge. If you use `node dist/cli.mjs chat` in the terminal, it starts the tap server automatically.)*

> **Windows / Linux Note:** Live CoreAudio Process Tap capture is macOS 14.2+ only. On Windows/Linux, you can still run full broadcast DSP (`LUFS`, True Peak, phase correlation, masking) and multimodal listening on any exported `.wav` bounce using `cadence audio analyze <file.wav>` or `listen_to_audio(source="wav_file", wav_path="...")`.

---

## Step 6 — Scan Your Library & Launch Cadence Studio

Index your Ableton Core `.adg` Drum Kits, User/Splice WAV/AIF/FLAC samples, and installed VST3/AU plugins:
```bash
node dist/cli.mjs library scan
```

Now launch either interface:
- **Side-by-Side Web Studio:** Right-click any Track/Scene in Ableton → **Cadence: Open Side-by-Side Web Studio**, or open `http://127.0.0.1:38421/studio` in your browser.
- **Terminal Chat TUI:**
  ```bash
  node dist/cli.mjs chat
  ```
- **Offline Demo Mode (No Ableton Required):**
  ```bash
  node dist/cli.mjs chat --demo
  # or
  node dist/cli.mjs bridge start --demo
  ```

---

## Step 7 — Updating From Source

To pull the latest fixes and features without losing your config or tokens:

```bash
git pull
npm install
npm run build
```

Then sync your installed Ableton extension & `CadenceOSC` script:
```bash
# Reinstall CadenceOSC Remote Script
node dist/cli.mjs sidecar install

# Either re-package .ablx and drag into Live Settings -> Extensions:
npm run package

# Or sync dist/extension.cjs directly on macOS:
cp dist/extension.cjs "$HOME/Library/Application Support/Ableton/Extensions/samarth-mahendra.cadence/dist/extension.cjs"
```

---

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `listen_to_audio` returns silence (`-96 dBFS`, `isSilent: true`) | Either Ableton's transport wasn't playing (`CadenceOSC` not active) or macOS blocked audio tap permission. | 1. Verify `CadenceOSC` is selected in **Live Settings → Link, Tempo & MIDI → Control Surface** (`node dist/cli.mjs sidecar ping`).<br>2. Enable **`CadenceAudioTap`** under **System Settings → Privacy & Security → Screen & System Audio Recording → System Audio Recording Only**. |
| `OSC sidecar is disabled` in Web Studio | `oscEnabled` is still `false` in Ableton's `config.json`. | Export `CADENCE_STORAGE_DIR` (Step 3), run `node dist/cli.mjs config set --osc-enabled true`, and reload Live (or toggle `CadenceOSC` in Control Surface). |
| `listen_to_audio` fails with `Use --allow-fs-write` | Ableton's `ExtensionHost` sandbox blocks direct filesystem/subprocess capture unless `tap-serve` is running. | Run `node dist/cli.mjs audio tap-serve` in a terminal tab (with `CADENCE_STORAGE_DIR` exported), or use `node dist/cli.mjs chat`. |
| Web Studio prompts for Token or returns `401` | Loopback bridge requires your `cad_adm_*` (or `cad_ro_*`) Bearer token. | Copy the **Admin Token** from **Ableton → Right-click Track → Cadence: Settings & MCP Bridge** and paste it into Web Studio's Token dialog. |
| CLI config changes don't show up in Ableton Live | CLI wrote to default `~/.cadence` instead of Ableton's Extension Data directory. | Set `export CADENCE_STORAGE_DIR="$HOME/Library/Application Support/Ableton/Extensions Data/samarth-mahendra.cadence"` before running `node dist/cli.mjs ...`. |
| `Cannot find module .../dist/cli.mjs` | Repo hasn't been built yet after cloning. | Run `npm run build` (note: `npm test` also builds `dist/` automatically via `pretest`). |

# Community Starter Kit — GitHub Pages, Issues & Discussions

Because GitHub Discussions and Repository Pages settings live in GitHub's web UI (and `gh` CLI is not required by contributors), use this checklist right after pushing to launch the community cleanly in ~2 minutes.

---

## 1. Enable GitHub Pages (Serves `docs/index.html`)

1. Open **Settings → Pages** in your GitHub repository.
2. Under **Build and deployment**:
   - Source: **Deploy from a branch**
   - Branch: **`main`** · Folder: **`/docs`**
3. Save — GitHub will publish `docs/index.html` at `https://samarthmahendraneu.github.io/AI-Copilot-Extension-Ableton/`.

---

## 2. Enable GitHub Discussions & Seed First 3 Threads

Enable **Settings → General → Features → Discussions**, then create these 3 pinned starter threads:

### Discussion 1 (Announcements): `Welcome to Cadence v2.0 — Claude Code / Antigravity for Ableton Live 12`
- Explain Cadence's mission (persistent multi-turn studio workflows inspired by workspace agents like [KiroCrew](https://github.com/kirodotdev/KiroCrew), real Core/User/Splice samples, broadcast DSP, and fail-closed security).
- State clearly: **end-to-end live Ableton Live 12 Beta testing has only been verified with `gpt-6.2-sol` so far** — ask community members to test Claude, Gemini, OpenAI, OpenRouter, and Ollama models and post findings.
- Link to `docs/PROMPT_KIT.md` and `ROADMAP.md`.

### Discussion 2 (Polls / Ideas): `v2.1 Roadmap Voting — What Should We Build Next?`
- Poll options:
  1. Multi-model live verification & tailored adapters (`Claude`, `Gemini`, `Ollama`)
  2. Automatic sample root-pitch detection in `Simpler`
  3. Windows 11 Ableton Live 12 validation + installer polish
  4. Deeper `CadenceOSC` 3rd-party VST3/AU parameter & preset control
  5. Multi-agent Studio Crew (`Beatmaker` + `Mix Engineer` + `Arrangement Producer`)

### Discussion 3 (Show and Tell): `Share Your Tracks & Prompt Kits Built Inside Ableton Live`
- Invite producers to share BPM, key, kit/plugin choices, and prompts from `docs/PROMPT_KIT.md`.

---

## 3. Seed Starter GitHub Issues (`good first issue` / `help wanted`)

1. **`[Model Test]: Community Live Verification Matrix (Claude, Gemini, OpenAI, Ollama)`** — Labels: `help wanted`, `testing`, `model-compatibility`
   - Currently only `gpt-6.2-sol` is live-verified end-to-end inside Ableton Live 12 Beta. Track pass/partial/fail reports per model across all 50 MCP tools.
2. **`[Good First Issue]: Auto-detect audio sample root key in Simpler (avoid manual Octave Transpose)`** — Labels: `good first issue`, `enhancement`
   - Read filename tokens (`C1`, `C3`, `C4`, `F#2`) or run pitch autocorrelation when `load_sample_to_simpler` loads melodic/808 samples so MIDI `C3 (60)` aligns with musical octave cleanly.
3. **`[Good First Issue]: Verify Cadence .ablx & library scan paths on Windows 11 Ableton Live 12`** — Labels: `good first issue`, `help wanted`
   - Confirm `ExtensionHost`, `Core Library`, `C:\Program Files\Common Files\VST3`, and `Extensions Data` sync paths on Windows 11.
4. **`[Good First Issue]: Add genre Skill Packs (Techno, House, R&B, Afroswing, DnB)`** — Labels: `good first issue`, `documentation`, `community`
   - Contribute markdown packs via `.github/ISSUE_TEMPLATE/prompt_or_skill.md`.

# Researched Artist & Subgenre Skill Packs

Cadence automatically loads matching Markdown skill packs from `~/.cadence/skills/` (or Ableton's `Extensions Data/samarth-mahendra.cadence/skills/`) whenever a user prompt matches the comma-separated `keywords:` header line.

## Included Starter Packs

| Skill File | Trigger Keywords | Focus |
|---|---|---|
| [`fred-again.md`](fred-again.md) | `fred again`, `actual life`, `stutter house`, `emotional uk garage`, `delilah`, `marea` | 132–134 BPM UKG+House bounce, `Auto Pan-Tremolo` sidechain & `1/16` stutter gating, felt piano, `1/32` vocal stutter builds, *Actual Life* found-sound layers |
| [`david-guetta.md`](david-guetta.md) | `david guetta`, `future rave`, `morten`, `titanium`, `mainstage edm`, `big room house` | 126 BPM `Am → F → C → G`, 909 layered punch, detuned supersaw stabs, rolling 16th Future Rave bass, bendy unison lead, 1-beat pre-drop vocal cutouts |
| [`martin-garrix.md`](martin-garrix.md) | `martin garrix`, `stmpd`, `high on life`, `carry you`, `festival progressive house`, `matisse sadko` | 128 BPM `D → E → F#m → A`, STMPD micro-flammed clap+snap backbeat, 4-layer drop stack (Transient Piano + Pluck Body + Stereo Supersaws + Unison Lead), risers & downlifters |

## Install Locally

```bash
mkdir -p ~/.cadence/skills
cp docs/skills/*.md ~/.cadence/skills/
```

When `allowWebFetch` is enabled (`cadence config set --allow-web true`), Cadence can also research new artists or styles live via `research_music_style` and persist new skill files automatically with `save_style_skill`.

# Cadence Sample Prompt Kit

Ready-to-paste prompts for **`/studio`**, **`cadence chat`**, or MCP clients (**Claude Desktop**, **Cursor**, **Claude Code**).

> **Note:** End-to-end live Ableton Live 12 Beta generation and audio listening for these prompts have been tested with **`gpt-6.2-sol`** and **`gpt-6.3-astra`**. If you test them on Claude, Gemini, OpenAI, OpenRouter, or Ollama, please share your results using the [Model Compatibility Issue Form](../.github/ISSUE_TEMPLATE/model_compatibility.yml).

---

## Before You Start

Index your local Core Library kits, Splice/User samples, and installed VST3/AU plugins once:

```bash
node dist/cli.mjs library scan
```

---

## 1. Full 32-Bar UK Drill Beat (142 BPM · C Minor)

```text
Set tempo to 142 BPM and build a complete 32-bar UK Drill beat in C Minor (Intro, Hook 1, Verse, Hook 2) with cue markers.
Load a real sampled drum kit via load_drum_kit (e.g. "DECAP DTK 1 Kit" or "Control Kit" — do NOT use Operator for drums).
Program a UK Drill 3-3-2 hi-hat bounce with 32nd-note hat rolls, shifted snares across bars, and syncopated kicks.
Search 808 samples, load a clean C 808 into Simpler on a bass track, set Voices=1, Glide Mode=Glide, Retrigger=Off, and write overlapping octave/fifth 808 slides with Saturator soft clipping.
Add Dark E-Piano chords + top melody (auto-filtered warm, EQ Eight HPF ~180 Hz), Pizzicato counter-melody, Dark Choir Pad, and Vocal Chant turnaround hits.
Score Hook 1 with critique_midi_clip and balance mixer levels + Glue Compressor / Limiter on Main.
```

---

## 2. 90s Dusty Boom-Bap Beat (92 BPM · G Minor)

```text
Create a 92 BPM 90s Boom-Bap hip-hop beat in G Minor.
Load "DECAP DTK 1 Kit" onto a Drums track with Drum Buss warmth and program an 8-bar drum pattern with 58% MPC swing and subtle rimshot ghosts.
Load "E-Piano Suitcase C3" into Simpler, add Auto Filter dark low-pass + Reverb, and write soulful Gmin9 -> Ebmaj7 -> Cmin9 -> D7#9 chords.
Add a mono sub bassline locking to the kick, carve <180 Hz mud off the keys, and set mixer headroom around -6 dBFS peak.
```

---

## 3. Search & Configure Sliding 808 + Kick Separation

```text
Use search_samples to find a clean C-tuned 808 sample, load it into Simpler on a new MIDI track called "808 Sub", and set Voices=1, Glide Mode=Glide, Glide Time=0.42, Retrigger=0.
Add Saturator (Bass Shaper, Post Clip Soft Clip) and EQ Eight, then add EQ Eight high-pass cuts around 180 Hz on melodic/pad tracks so the kick and 808 hit cleanly without sub mud.
```

---

## 4. Plan-Only Arrangement Expansion (Zero Risk)

```text
Switch mentally to planning first (do not mutate clips yet): inspect my current 8-bar loop via get_session_overview and get_clip_notes, then propose a 32-bar Intro -> Hook 1 -> Verse -> Hook 2 arrangement with exact cue points, subtractive drum drops (muting kick/hat roles in Verse A), and turnaround fills. Wait for my approval before writing clips.
```

---

## 5. Broadcast LUFS, True Peak & Masking Mix Audit

```text
Run batch_analyze_audio across my audio tracks to inspect integrated LUFS, True Peak dBTP, <120 Hz stereo phase correlation, and cross-track frequency masking. Give me a track-by-track EQ Eight, panning, and Drum Buss / Glue Compressor checklist, save a Mix A/B snapshot, and apply only gentle corrective cuts.
```

---

## 6. Transient WAV Chopping into Sampled Drum Rack

```text
Analyze the audio clip on my vocal/break audio track, chop it cleanly at transients into a playable sampled Drum Rack via slice_audio_clip (max_slices=12), and write a syncopated 4-bar MPC-style chopped groove from those slices.
```

---

## 7. 3rd-Party VST3 / AU Plugin Loading (`CadenceOSC`)

```text
Check osc_status and list_installed_plugins to see which VST3 and AU instruments/effects are installed on this machine.
Load my chosen plugin onto a new track via load_plugin_or_preset, add EQ Eight after it, and save the effect chain as a reusable preset with save_fx_chain.
```

---

## 8. `PRODUCER.md` Starter Template (Paste in `/studio` → `PRODUCER.md`)

```markdown
# Producer Studio Memory
- Preferred genres: UK Drill (140–144 BPM), Boom-Bap (88–94 BPM), Dark Trap (132–148 BPM)
- Scales: C Minor, F Minor, G Harmonic Minor
- Drums rule: ALWAYS load sampled Drum Kits (.adg) or real WAV samples; never use raw Operator noise snares
- 808 rule: Always set Simpler Voices=1 + Glide Mode=Glide and verify sample fundamental octave
- Mix target: Leave -6 dBFS headroom on Main pre-limiter; keep <120 Hz mono-compatible
```

---

## 9. Compare MIDI Octaves

```text
Check whether the bass clip in the chorus sits too high or low. Use
critique_midi_clip and compare its register options in context. Explain the
recommended octave shift and leave the clip alone until I choose. Keep the
notes' pitch classes, voicing, timing, and velocities when shifting the phrase.
```

To apply a chosen octave, ask Cadence to use `edit_midi_clip` with
`octave_shift` on the existing clip. An octave up is `1` and an octave down
is `-1`. For a new pitched part with an open register, ask for
`fit_register: true`.

---

## 10. Audition Instruments on One MIDI Phrase

```text
Find the Lead track's chorus clip. Audition two or three available instrument
sounds on that exact phrase at the same octave. Explain how their attack, body,
and tail differ. Tell me which fits the lead and wait for my choice before
loading anything on the Lead track.
```

Cadence uses `list_browser_presets` to find exact preset names and
`audition_instrument_candidates` to make level-matched previews. Each candidate
has a `name` and can include a category such as `native` or `instruments`.
When ready to commit a Browser preset, use `load_plugin_or_preset` with the
chosen name and `exact: true`.

Instrument auditions need connected CadenceOSC, the native audio tap on macOS
or Windows, and stopped Ableton transport before the audition starts.

---

## 11. Compare Samples Before Loading

```text
Find three short snare samples for this beat. Search for auditionable files and
compare their attack, body, and tail with audition_samples. Recommend a sample
that leaves room for the kick. Run this as a preview only and wait for me to
pick a file before changing the set.
```

Use `search_samples` with `auditionable_only: true` to find WAV and PCM AIFF
candidates. `audition_samples` compares short file excerpts without launching
Ableton's native audio capture. Audio-capable models receive the labeled
preview and other models can use the measured dynamics and spectrum. If a
sample is silent or cannot be decoded, try a different candidate. After
choosing, ask Cadence to load the winning file into Simpler or map it to the
intended Drum Rack pad.

---

## 12. Community Genre Prompts

These examples are starting points for Live 12. They still need hands-on
verification. If you try one, share your model, Live version, and what worked
in the [community verification matrix](https://github.com/samarthmahendraneu/cadence-live/issues/1).

### Techno

```text
Build a 16-bar techno loop at 130 BPM in A minor. Use a sampled Drum Rack
with a kick on every beat, offbeat open hats, and a short clap on the backbeat.
Add a rolling synth bass and a short minor stab. Open the stab filter over
the build and pull the bass out briefly before the kick returns.
```

### House

```text
Build an 8-bar house groove at 124 BPM in D minor. Use a sampled four-on-the-floor
kick, offbeat hats, and short bass stabs between kicks. Add syncopated electric
piano chords with a short delay. Keep the low end clear when the kick and bass play.
```

### R&B

```text
Build a laid-back R&B loop at 85 BPM in E minor. Use a sampled kit with a soft
backbeat and lightly swung hats. Play Em9, Am9, Cmaj9, and B7 on electric piano.
Add a warm bass with space between chord changes, then a sparse call-and-response
melody. Check that the melodic parts sit in distinct registers.
```

### Afroswing

```text
Build an 8-bar Afroswing loop with a syncopated kick, a light clap, and a few
offbeat percussion accents. Use short electric piano chords, a G minor pentatonic
lead, and a bass pattern that leaves room for the kick. Vary the percussion
between the first and second four-bar phrases.
```

### Drum and Bass

```text
Build a 4-bar drum and bass loop at 174 BPM in C-sharp minor. If a break is
available in my sample library, slice it into a Drum Rack. Otherwise use a
sampled kit. Keep the kick and snare anchors clear, add a rolling Reese bass,
and use a sparse pad so the break stays audible.
```

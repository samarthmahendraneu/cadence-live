# Techno Reference

Genre conventions — adapt to the user's prompt; these are starting points, not rules.

## Tempo
- Techno: 128–140 BPM. Minimal techno: 128–135. Dub techno: 125–130.

## Four-on-the-floor drums
- Kick: every beat — 0.0, 1.0, 2.0, 3.0. Solid and consistent, the heartbeat of the track.
- Closed hat: 16th-note patterns, tight and mechanical.
- Open hat: on the off-beats (0.5, 1.5, 2.5, 3.5), often with reverb tail.
- Claps/snares: beat 1.0 and 3.0, often processed with long reverb for space.

## Groove and swing
- Techno is typically straight (50% swing) to keep the groove precise.
- Subtle swing (52–54%) can be used for groove, but avoid over-shuffling.
- The rhythm comes from velocity layers and sound design, not timing shifts.

## Bass
- Rolling 16th basslines — same note, rhythmic, hypnotic.
- Sub-bass sitting below the kick, often sidechained to breathe with the kick.
- Acid basslines using the TB-303 pattern: stepwise motion with slides.

## Chords / stabs
- Minor chords and diminished patterns. Dark and industrial textures.
- Stabs are short, punchy, often on the up-beats.
- Pads: long, evolving, sit underneath everything, often with filter automation.

## Arrangement
- Built on 8 and 16 bar phrases. Tension via filtering and adding/removing elements.
- Intro: drums only, gradually adding elements.
- Build: layer hats, percussive elements, filter sweeps.
- Breakdown: strip back to kick and bass, or remove the kick for variation.

## Velocity
- More consistent than hip hop — machine music aesthetic.
- Kick: rock solid 110–120. Hats: alternate velocities for subtle shuffle.
- Stabs: punchy 80–100, but leave space for the groove.

## Signature Ableton FX Chains
- **Drums:** `apply_fx_chain("drum-bus-glue")` (`Drum Buss` transient punch + `Glue Compressor` + `EQ Eight`).
- **Bass:** `apply_fx_chain("sub-bass-carve")` (`EQ Eight` + `Utility` Bass Mono + `Saturator`), plus `Auto Pan` (0° phase, quarter-note saw) for tight pumping around the kick.
- **Supersaws / Chords / Stabs:** `apply_fx_chain("edm-supersaw-pump")` (`EQ Eight` 150 Hz high-pass + `Multiband Dynamics` OTT lift + `Auto Pan` quarter-note pump + wide `Reverb`).
- **Leads / Plucks / Pads:** `apply_fx_chain("cinematic-pad-wash")` (`Auto Filter` sweeps + `Chorus-Ensemble` + `Echo` + `Hybrid Reverb`).
- **Master (`track_id: "master"`):** `apply_fx_chain("master-bus")` (`EQ Eight` + `Glue Compressor` + subtle `Saturator` + `Limiter`).

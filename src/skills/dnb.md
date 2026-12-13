# DnB (Drum and Bass) Reference

Genre conventions — adapt to the user's prompt; these are starting points, not rules.

## Tempo
- DnB: 168–180 BPM. Liquid DnB: 170–174 BPM. Neuro/Dark DnB: 174–180 BPM.

## The Drums
- **Breakbeats:** Classic amen or jungle breakbeats, sliced and rearranged. The "amen break" is the most iconic.
- **Kick:** Every 1st and 3rd beat (or every beat at faster tempos), tight and punchy with sub-friendly fundamental.
- **Snare/Clap:** On beats 2 and 4 (or every 2nd bar depending on sub-genre), often with long reverb or clap sample for width.
- **Hi-hats:** 16th-note patterns with rapid-fire closed hats, often with swing/subdivision variation.
- **Crashes/Rides:** On the last 16th of bars or for build-ups.

## Bass
- **Liquid DnB:** Rolling, melodic basslines with smooth filter cutoff movement, often harmonic and musical.
- **Neuro/Dark DnB:** Distorted, Reese-type basslines with heavy saturation and frequency modulation.
- **Sub-bass:** Fundamental root note locked to the kick, sidechained aggressively for a pumping feel.
- Basslines typically move in semiquavers (1/16 notes) or quavers (1/8 notes) following the chord progression.

## Atmosphere / Pads
- Long, evolving pads with filter automation and reverb/delay tails.
- Textural elements: risers, impacts, whooshes for build-ups.
- Stereo widening on pads and ambient elements.

## Arrangement
- Built on 4 and 8 bar phrases with intense build-ups and drops.
- Energy flows: intro → build → climax (drop) → breakdown → second build → climax.
- Variation via bassline rhythm changes, filter automation, and percussion layering.

## Velocity
- Drums have significant velocity variation to keep the programmed breakbeats from sounding robotic.
- Bass notes accented on the downbeat, softer on off-beats.
- Hat velocity alternates or randomizes slightly for human feel.

## Signature Ableton FX Chains
- **Drums:** `apply_fx_chain("drum-bus-glue")` (`Drum Buss` transient punch + `Glue Compressor` + `EQ Eight`).
- **Bass:** `apply_fx_chain("sub-bass-carve")` (`EQ Eight` + `Utility` Bass Mono + `Saturator`), plus `Auto Pan` (fast 1/8-note pump) or `Drum Buss` with Drive for distorted bass.
- **Leads / Plucks:** `apply_fx_chain("edm-supersaw-pump")` (`EQ Eight` 150 Hz high-pass + `Multiband Dynamics` OTT lift + `Auto Pan` quarter-note pump + wide `Reverb`).
- **Master (`track_id: "master"`):** `apply_fx_chain("master-bus")` (`EQ Eight` + `Glue Compressor` + subtle `Saturator` + `Limiter`).

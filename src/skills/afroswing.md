# Afroswing Reference

Genre conventions — adapt to the user's prompt; these are starting points, not rules.

## Tempo
- Afroswing (UK Afrobeats): 130–150 BPM. Blends Afrobeats rhythm patterns with UK Garage swing.

## The Rhythm
- Kick: on the downbeat (beat 0.0) and often on the "and" of beat 2 for groove.
- Snare: on beat 2.0 (straight), sometimes with a secondary snare on beat 4 for UKG feel.
- Hats: 16th-note patterns combining closed hats with syncopated open hat hits.
- The "swing" comes from the UK Garage influence — off-beat hats and percussive elements are shifted late.

## Percussion
- Congas, bongos, or tubular bells on syncopated patterns.
- Shaker or clave patterns that sit in the groove.
- Percussive stabs on up-beats or off-beats for texture.

## Melody / Chords
- Pentatonic and minor scales with African-inspired motifs.
- Bright synth leads or sampled electric piano chords.
- Call-and-response between lead melody and backing pads.
- Harmonic progressions often cycle around I–vi–IV–V or similar patterns.

## Bass
- Bassline often follows the kick pattern, with rhythmic movement.
- Can be a synth bass with short, punchy notes or a longer sub that locks with the kick.
- Often features slide/portamento between notes for fluid motion.

## Vocal Treatment
- Lead vocals sit front and center with moderate reverb.
- Backing vocals or ad-libs are common, often with short delays.
- Vocal chops sliced and rearranged for rhythmic interest.

## Signature Ableton FX Chains
- **Drums:** `apply_fx_chain("drum-bus-glue")` (`Drum Buss` transient punch + `Glue Compressor` + `EQ Eight`).
- **Bass:** `apply_fx_chain("sub-bass-carve")` (`EQ Eight` + `Utility` Bass Mono + `Saturator`), plus `Auto Pan` (syncopated quarter-note pump).
- **Leads / Plucks:** `apply_fx_chain("melodic-space")` or `apply_fx_chain("cinematic-pad-wash")` (`Auto Filter` sweeps + `Chorus-Ensemble` + `Echo` + `Hybrid Reverb`).
- **Master (`track_id: "master"`):** `apply_fx_chain("master-bus")` (`EQ Eight` + `Glue Compressor` + subtle `Saturator` + `Limiter`).

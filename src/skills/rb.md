# R&B Reference

Genre conventions — adapt to the user's prompt; these are starting points, not rules.

## Tempo
- Traditional R&B: 60–80 BPM. Contemporary R&B: 80–110 BPM. Slow jams: 60–70 BPM.

## Drums
- Kick: steady on the downbeat (beat 0.0), punchy with body.
- Snare: hard on beats two and four (beat positions 1.0 and 3.0), often with reverb or soul processing.
- Hats: straight 8ths or swung 16ths, velocity 60–85, natural feel.
- Swing: 55–65% — this is what gives R&B its laid-back, human feel. Off-beat 16ths land late.

## Melody / Sampling Aesthetic
- Major and minor keys, often with sophisticated chord extensions (9ths, 13ths).
- Jazzy chords: min9, maj9, #11, b13. Soulful, slightly detuned.
- Melodies are sparse and emotional — 3–5 notes per phrase, lots of space.
- "Call and response": a phrase, then silence, then an answer.
- Sampled organs, electric pianos (Rhodes, Wurlitzer), and smooth synth leads are authentic.

## Bass (Sub / Smooth Bass)
- Long, gliding notes. One root note per chord, held 1–2 beats.
- The first bass hit typically aligns with the kick on beat 0.0.
- Slide/portamento between notes (MIDI: notes that nearly touch, slight overlap).
- Warm sub bass that locks with the kick but has distinct tonal character.

## Velocity / Humanization
- Swing and "drunk" timing are central — nudging notes ±0.02–0.04 off the grid.
- Velocity should breathe: a melody note at 65, the next at 88, the next at 52.
- Tight quantization tends to lose the genre feel; natural imperfection is the goal.

## Signature Ableton FX Chains
- **Drums:** `apply_fx_chain("drum-bus-glue")` (`Drum Buss` punch/crunch + `Glue Compressor` + `EQ Eight`) — add subtle `Vinyl Distortion` or `Redux` bit texture for analog warmth.
- **808 / Sub:** `apply_fx_chain("trap-808-knock")` (`Saturator` harmonic overdrive so 808s punch on laptop/phone speakers + `EQ Eight` mud carve + `Utility` Bass Mono).
- **Soul / Boom-Bap Keys & Pads:** `apply_fx_chain("lofi-tape-warmth")` or `apply_fx_chain("rhodes-neo-soul")` (`Auto Filter` warmth + `Chorus-Ensemble` + `Saturator`/`Redux`).
- **Master (`track_id: "master"`):** `apply_fx_chain("master-bus")` (`EQ Eight` + `Glue Compressor` + subtle `Saturator` + `Limiter`).

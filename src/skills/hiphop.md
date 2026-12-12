# Hip-Hop / Boom Bap / Trap Reference

Genre conventions — adapt to the user's prompt; these are starting points, not rules.

## Tempo feel
- Boom bap: 80–95 BPM. Trap: 130–150 BPM (but the half-time feel = 65–75).
- Lo-fi hip hop: 70–85 BPM, heavy swing, dusty velocities.

## Boom bap drums
- Kick: beat 0.0, and a syncopated second kick around 1.5 or 2.5 (the "boom-bap").
- Snare: hard on beat 1.0 and 3.0 (the "bap"). Slightly behind the grid (+0.02) for a laid-back feel.
- Hats: straight 8ths or swung 16ths, velocity 60–85, never robotic.
- Swing: 55–62% — this is what gives boom bap its soul. Off-beat 16ths land late.

## Trap drums
- Kick: syncopated, often follows the 808 bassline.
- Snare/clap: beat 1.0 and 3.0 — hard backbeat.
- Hats: fast rolls are the signature — 1/16, 1/32, triplet bursts with velocity ramps.
  - Example roll on beat 3: hats at 3.0, 3.125, 3.25, 3.375 with rising velocity 70→110.
- 808: the kick and bass are often the same note. Tuning the 808 to the song key helps.

## Melody / sampling aesthetic
- Minor keys dominate (natural minor, harmonic minor, Dorian, Phrygian).
- Jazzy 7th and 9th chords (Cmin7, Fmin9, etc.). Soulful, slightly detuned.
- Melodies tend to be sparse and emotional — 3–5 notes per bar, lots of space.
- "Call and response": a phrase, then silence, then an answer.

## Velocity / humanization
- Swing and "drunk" timing are central to the feel — nudging notes ±0.02–0.04 off the grid.
- Velocity should breathe: a melody note at 65, the next at 88, the next at 52.
- Tight quantization tends to lose the genre feel; natural imperfection is the goal.

## Bass (808 / sub)
- Long, gliding notes. One root note per chord, held 1–2 beats.
- The first 808 hit typically aligns with the kick on beat 0.0.
- Slide/portamento between notes (in MIDI: notes that nearly touch, slight overlap).

## Signature Ableton FX Chains
- **Drums:** `apply_fx_chain("drum-bus-glue")` (`Drum Buss` punch/crunch + `Glue Compressor` + `EQ Eight`) — for boom-bap/lo-fi add subtle `Vinyl Distortion` or `Redux` bit texture.
- **808 / Sub:** `apply_fx_chain("trap-808-knock")` (`Saturator` harmonic overdrive so 808s punch on laptop/phone speakers + `EQ Eight` mud carve + `Utility` Bass Mono).
- **Dark Trap Bells / Plucks:** `apply_fx_chain("dark-trap-bell")` (`EQ Eight` high-pass + `Chorus-Ensemble` detune + `Echo` dotted wash + `Reverb`).
- **Soul / Boom-Bap Keys & Pads:** `apply_fx_chain("lofi-tape-warmth")` or `apply_fx_chain("rhodes-neo-soul")` (`Auto Filter` warmth + `Chorus-Ensemble` + `Saturator`/`Redux`).
- **Master (`track_id: "master"`):** `apply_fx_chain("master-bus")` (`EQ Eight` + `Glue Compressor` + subtle `Saturator` + `Limiter`).

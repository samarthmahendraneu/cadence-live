import type { MidiNote, TrackRole } from "./theory.js";

const REGISTER_RANGES = {
  bass: { median: [34, 52], notes: [24, 64] },
  chords: { median: [52, 72], notes: [40, 88] },
  melody: { median: [60, 82], notes: [45, 96] },
} as const;

function distanceFromRange(pitch: number, [low, high]: readonly [number, number]): number {
  return Math.max(low - pitch, pitch - high, 0);
}

/** Transpose the whole clip, preserving voicings, rhythm and note expression. */
export function transposeMidiOctaves(notes: MidiNote[], octaves: number): MidiNote[] | null {
  const semitones = octaves * 12;
  if (!Number.isInteger(octaves) || notes.some(({ pitch }) =>
    !Number.isInteger(pitch) || pitch < 0 || pitch > 127 || pitch + semitones < 0 || pitch + semitones > 127
  )) return null;
  return octaves === 0 ? notes : notes.map((note) => ({ ...note, pitch: note.pitch + semitones }));
}

/** Compare whole-clip octave placements against a part's register and simultaneous notes. */
export function compareMidiRegisters(notes: MidiNote[], role: TrackRole, siblingNotes: MidiNote[] = []) {
  if ((role !== "bass" && role !== "chords" && role !== "melody") || !transposeMidiOctaves(notes, 0)) return null;
  const active = notes.filter((note) => !note.muted);
  if (!active.length) return null;

  const range = REGISTER_RANGES[role];
  const pitches = active.map((note) => note.pitch).sort((a, b) => a - b);
  const mid = Math.floor(pitches.length / 2);
  const median = (pitches[mid]! + pitches[Math.floor((pitches.length - 1) / 2)]!) / 2;
  const lowest = notes.reduce((lowest, note) => Math.min(lowest, note.pitch), 127);
  const highest = notes.reduce((highest, note) => Math.max(highest, note.pitch), 0);
  const minShift = Math.ceil(-lowest / 12);
  const maxShift = Math.floor((127 - highest) / 12);

  // For a widely misplaced part, compare octaves near its intended range.
  const up = Math.ceil((range.median[0] - median) / 12);
  const down = Math.floor((range.median[1] - median) / 12);
  const target = Math.max(minShift, Math.min(maxShift, up > 0 ? up : Math.min(0, down)));
  const direction = Math.sign(target);
  const alternatives = Math.abs(target) > 1
    ? [target, target + direction, target - direction]
    : [1, -1, 2, -2];
  const shifts = [0, ...alternatives.filter((shift) => shift >= minShift && shift <= maxShift).slice(0, 2)];

  const audibleSiblings = siblingNotes.filter((note) => !note.muted);
  const candidates = shifts.map((octaveShift) => {
    const semitones = octaveShift * 12;
    const medianPitch = median + semitones;
    const medianDistance = distanceFromRange(medianPitch, range.median);
    const rangeDistances = pitches.map((pitch) => distanceFromRange(pitch + semitones, range.notes));
    const outOfRangeNotes = rangeDistances.filter((distance) => distance > 0).length;
    const averageRangeDistance = rangeDistances.reduce((sum, distance) => sum + distance, 0) / active.length;
    const overlappingNotes = active.filter((note) => audibleSiblings.some((sibling) =>
      Math.abs(note.pitch + semitones - sibling.pitch) <= 3 &&
      note.startTime < sibling.startTime + sibling.duration - 0.05 &&
      sibling.startTime < note.startTime + note.duration - 0.05
    )).length;
    const cost = 2 * medianDistance + averageRangeDistance +
      6 * overlappingNotes / active.length + 2 * Math.abs(octaveShift);
    return { octaveShift, medianPitch, outOfRangeNotes, overlappingNotes, cost };
  });
  const recommended = candidates.reduce((best, candidate) => candidate.cost < best.cost ? candidate : best);
  return {
    recommendedOctaveShift: recommended.octaveShift,
    candidates: candidates.map(({ cost, ...candidate }) => ({ ...candidate, cost: Number(cost.toFixed(2)) })),
  };
}

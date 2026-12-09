export interface TimeSignature {
  numerator: number;
  denominator: number;
}

export interface MidiNote {
  pitch: number;
  startTime: number;
  duration: number;
  velocity?: number;
  muted?: boolean;
  probability?: number;
  velocityDeviation?: number;
  releaseVelocity?: number;
  selected?: boolean;
}

export const NOTE_NAMES = [
  "C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B",
] as const;

export const DEFAULT_TIME_SIGNATURE: TimeSignature = { numerator: 4, denominator: 4 };

export function normalizeTimeSignature(sig?: Partial<TimeSignature>): TimeSignature {
  const num = sig?.numerator && Number.isFinite(sig.numerator) && sig.numerator >= 1
    ? Math.round(sig.numerator)
    : 4;
  const den = sig?.denominator && Number.isFinite(sig.denominator) && [1, 2, 4, 8, 16].includes(sig.denominator)
    ? sig.denominator
    : 4;
  return { numerator: num, denominator: den };
}

/** Number of Ableton quarter-note beats per bar for any time signature (e.g. 3/4 -> 3, 6/8 -> 3, 7/8 -> 3.5). */
export function beatsPerBar(sig?: Partial<TimeSignature>): number {
  const norm = normalizeTimeSignature(sig);
  return norm.numerator * (4 / norm.denominator);
}

export function formatBarBeat(beats: number, sig?: Partial<TimeSignature>): string {
  const bpb = beatsPerBar(sig);
  const safeBeats = Math.max(0, beats);
  const bar = Math.floor(safeBeats / bpb) + 1;
  const beat = (safeBeats % bpb) + 1;
  return `bar ${bar} beat ${beat.toFixed(1)}`;
}

/** Ableton Live convention: middle C = C3 = MIDI 60. */
export function pitchToName(midi: number): string {
  const clamped = Math.max(0, Math.min(127, Math.round(midi)));
  const pc = ((clamped % 12) + 12) % 12;
  const octave = Math.floor(clamped / 12) - 2;
  return `${NOTE_NAMES[pc]}${octave}`;
}

/** Format a pitch class 0..11 (e.g. song.rootNote) without octave shift. */
export function pitchClassToName(pitchClass: number): string {
  const pc = ((Math.round(pitchClass) % 12) + 12) % 12;
  return NOTE_NAMES[pc]!;
}

export function getScalePitchClasses(params: {
  scaleMode: boolean;
  scaleName?: string;
  rootNote?: number;
  scaleIntervals?: number[];
}): Set<number> | null {
  if (!params.scaleMode || !params.scaleName) return null;
  const root = params.rootNote ?? 0;
  const intervals =
    params.scaleIntervals && params.scaleIntervals.length > 0
      ? params.scaleIntervals
      : [0, 2, 4, 5, 7, 9, 11];
  return new Set(intervals.map((i) => (((root + i) % 12) + 12) % 12));
}

export interface OnsetCluster {
  startTime: number;
  notes: MidiNote[];
}

/** Group simultaneous / near-simultaneous notes (chords) into onset clusters. */
export function clusterByOnset(notes: MidiNote[], toleranceBeats = 0.02): OnsetCluster[] {
  if (notes.length === 0) return [];
  const sorted = [...notes].sort((a, b) => a.startTime - b.startTime || a.pitch - b.pitch);
  const clusters: OnsetCluster[] = [];

  for (const n of sorted) {
    const last = clusters[clusters.length - 1];
    if (last && Math.abs(n.startTime - last.startTime) <= toleranceBeats) {
      last.notes.push(n);
    } else {
      clusters.push({ startTime: n.startTime, notes: [n] });
    }
  }
  return clusters;
}

export const CLIP_COLORS = {
  drums: 0xff8c00,
  bass: 0x0f6fff,
  chords: 0xaa44ff,
  melody: 0x00c264,
  audio: 0x26c6da,
  default: 0xff8c00,
} as const;

export type TrackRole = "drums" | "bass" | "chords" | "melody" | "unknown";

export function inferTrackRole(trackName: string, isDrum: boolean): TrackRole {
  if (isDrum) return "drums";
  const n = trackName.toLowerCase();
  if (/bass|808|sub/.test(n)) return "bass";
  if (/chord|pad|keys|piano|organ|rhodes|stab|strings/.test(n)) return "chords";
  if (/lead|melody|hook|top|arp|riff|pluck|synth|vox|vocal/.test(n)) return "melody";
  return "unknown";
}

export function clipColorForTrack(trackName: string, isDrum: boolean): number {
  const role = inferTrackRole(trackName, isDrum);
  if (role === "drums") return CLIP_COLORS.drums;
  if (role === "bass") return CLIP_COLORS.bass;
  if (role === "chords") return CLIP_COLORS.chords;
  if (role === "melody") return CLIP_COLORS.melody;
  return CLIP_COLORS.default;
}

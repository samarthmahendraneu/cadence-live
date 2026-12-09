import {
  beatsPerBar,
  DEFAULT_TIME_SIGNATURE,
  type MidiNote,
  type TimeSignature,
} from "./theory.js";

export type DrumPadRole =
  | "kick"
  | "snare"
  | "clap"
  | "rim"
  | "hat_closed"
  | "hat_open"
  | "tom"
  | "cymbal"
  | "perc"
  | "other";

export interface DrumHit {
  pitch: number;
  beat: number;
  velocity: number;
}

export interface DrumPatternResult {
  base_pattern: { hits: DrumHit[] };
  variation_bars: Array<{ bar_index: number; hits: DrumHit[] }>;
  reasoning?: string;
}

export function classifyDrumPad(label: string): DrumPadRole {
  const s = label.toLowerCase();
  if (/\b(kick|bd|bass\s*drum|808\s*kick|sub\s*kick)\b/.test(s)) return "kick";
  if (/\b(clap|clp|handclap)\b/.test(s)) return "clap";
  if (/\b(rim|rimshot|side\s*stick|stick|cross\s*stick)\b/.test(s)) return "rim";
  if (/\b(snare|snr|sd)\b/.test(s)) return "snare";
  if (/\b(closed\s*hat|chh|hh\s*cl|hi.?hat\s*closed|pedal\s*hat|phh)\b/.test(s)) return "hat_closed";
  if (/\b(open\s*hat|ohh|hh\s*op|hi.?hat\s*open)\b/.test(s)) return "hat_open";
  if (/\b(hat|hihat|hi-hat|hh)\b/.test(s)) return "hat_closed";
  if (/\b(crash|splash|china|ride|cymbal|cym)\b/.test(s)) return "cymbal";
  if (/\b(tom|floor\s*tom)\b/.test(s)) return "tom";
  if (/\b(shaker|tamb|conga|bongo|perc|cowbell|clave|maraca|cabasa|wood|agogo)\b/.test(s)) return "perc";
  return "other";
}

const SNARE_FAMILY_ROLES = new Set<DrumPadRole>(["snare", "clap", "rim"]);
const GM_SNARE_PITCHES = new Set<number>([37, 38, 39, 40]);

/**
 * Expand a 1-bar drum pattern across `totalBeats` respecting the real time signature.
 * Uses actual DrumRack pad roles when known so custom kits mapped to MIDI 37-40 are
 * not falsely deduplicated; falls back to GM snare pitches only if no pad roles exist.
 * Preserves intentional flam/slam offsets >= 0.008 beats (e.g. 2.000 + 2.010).
 */
export function expandDrumPattern(
  result: DrumPatternResult,
  totalBeats: number,
  timeSignature: TimeSignature = DEFAULT_TIME_SIGNATURE,
  padRoles?: Map<number, DrumPadRole>,
): MidiNote[] {
  const barLen = beatsPerBar(timeSignature);
  const totalBars = Math.max(1, Math.round(totalBeats / barLen));
  const notes: MidiNote[] = [];

  const isSnareFamily = (pitch: number): boolean => {
    const rounded = Math.round(pitch);
    if (padRoles && padRoles.size > 0) {
      const role = padRoles.get(rounded);
      return role !== undefined && SNARE_FAMILY_ROLES.has(role);
    }
    return GM_SNARE_PITCHES.has(rounded);
  };

  for (let bar = 0; bar < totalBars; bar++) {
    const variation = (result.variation_bars ?? []).find((v) => v.bar_index === bar);
    const rawHits = variation
      ? [...(result.base_pattern?.hits ?? []), ...(variation.hits ?? [])]
      : [...(result.base_pattern?.hits ?? [])];

    // Deduplicate identical pitch+beat hits, keeping highest velocity
    const deduped = new Map<string, DrumHit>();
    for (const hit of rawHits) {
      if (
        typeof hit.pitch !== "number" ||
        typeof hit.beat !== "number" ||
        typeof hit.velocity !== "number" ||
        !Number.isFinite(hit.pitch) ||
        !Number.isFinite(hit.beat) ||
        !Number.isFinite(hit.velocity)
      ) {
        continue;
      }
      const clampedBeat = Math.max(0, Math.min(barLen - 0.01, hit.beat));
      const p = Math.max(0, Math.min(127, Math.round(hit.pitch)));
      const key = `${p}_${clampedBeat.toFixed(3)}`;
      const existing = deduped.get(key);
      if (!existing || existing.velocity < hit.velocity) {
        deduped.set(key, { pitch: p, beat: clampedBeat, velocity: hit.velocity });
      }
    }

    // Snare-family stacking guard (within < 0.008 beats — preserves 0.01-beat intentional flams)
    const kept = [...deduped.values()].sort((a, b) => a.beat - b.beat || b.velocity - a.velocity);
    const filtered: DrumHit[] = [];
    for (const hit of kept) {
      if (!isSnareFamily(hit.pitch)) {
        filtered.push(hit);
        continue;
      }
      const clashIdx = filtered.findIndex(
        (prev) => isSnareFamily(prev.pitch) && Math.abs(prev.beat - hit.beat) < 0.008,
      );
      if (clashIdx === -1) {
        filtered.push(hit);
      } else if (hit.velocity > filtered[clashIdx]!.velocity) {
        filtered[clashIdx] = hit;
      }
    }

    for (const hit of filtered) {
      const startTime = bar * barLen + hit.beat;
      if (startTime >= totalBeats) continue;
      notes.push({
        pitch: hit.pitch,
        startTime,
        duration: 0.125,
        velocity: Math.max(1, Math.min(127, Math.round(hit.velocity))),
        muted: false,
      });
    }
  }

  return notes.sort((a, b) => a.startTime - b.startTime || a.pitch - b.pitch);
}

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
  probability?: number;
  velocityDeviation?: number;
  releaseVelocity?: number;
}

export interface DrumVariationBar {
  bar_index: number;
  mode?: "add" | "replace";
  mute_roles?: DrumPadRole[];
  hits: DrumHit[];
}

export interface DrumPatternResult {
  base_pattern: { hits: DrumHit[] };
  variation_bars: DrumVariationBar[];
  swing_pct?: number;
  push_pull_ms?: Partial<Record<DrumPadRole, number>>;
  cycle_bars?: number;
  reasoning?: string;
}

export function classifyDrumPad(label: string): DrumPadRole {
  const s = label.toLowerCase();
  if (/\b(kick|bd|bass\s*drum|808\s*kick|sub\s*kick|808|sub)\b/.test(s)) return "kick";
  if (/\b(clap|clp|handclap|snap)\b/.test(s)) return "clap";
  if (/\b(rim|rimshot|side\s*stick|stick|cross\s*stick|palito)\b/.test(s)) return "rim";
  if (/\b(snare|snr|sd)\b/.test(s)) return "snare";
  if (/\b(closed\s*hat|chh|hh\s*cl|hi.?hat\s*closed|pedal\s*hat|phh)\b/.test(s)) return "hat_closed";
  if (/\b(open\s*hat|ohh|hh\s*op|hi.?hat\s*open)\b/.test(s)) return "hat_open";
  if (/\b(hat|hihat|hi-hat|hh)\b/.test(s)) return "hat_closed";
  if (/\b(crash|splash|china|ride|cymbal|cym)\b/.test(s)) return "cymbal";
  if (/\b(tom|floor\s*tom|log\s*drum)\b/.test(s)) return "tom";
  if (
    /\b(shaker|tamb|conga|bongo|perc|cowbell|clave|maraca|cabasa|wood|agogo|shekere|guiro|timbale)\b/.test(
      s,
    )
  ) {
    return "perc";
  }
  return "other";
}

const SNARE_FAMILY_ROLES = new Set<DrumPadRole>(["snare", "clap", "rim"]);
const GM_SNARE_PITCHES = new Set<number>([37, 38, 39, 40]);

function inferPadRole(pitch: number, padRoles?: Map<number, DrumPadRole>): DrumPadRole {
  const rounded = Math.round(pitch);
  if (padRoles && padRoles.size > 0) {
    return padRoles.get(rounded) ?? "other";
  }
  if (rounded === 35 || rounded === 36) return "kick";
  if (rounded === 38 || rounded === 40) return "snare";
  if (rounded === 39) return "clap";
  if (rounded === 37) return "rim";
  if (rounded === 42 || rounded === 44) return "hat_closed";
  if (rounded === 46) return "hat_open";
  if (rounded === 41 || rounded === 43 || rounded === 45 || rounded === 47 || rounded === 48 || rounded === 50) {
    return "tom";
  }
  if (rounded === 49 || rounded === 51 || rounded === 52 || rounded === 55 || rounded === 57 || rounded === 59) {
    return "cymbal";
  }
  return "perc";
}

/**
 * Apply MPC-style 16th-note swing: shifts odd 16th subdivisions (0.25, 0.75, 1.25, ...)
 * proportionally when swing_pct is in (50, 75]. At 50%, offbeats stay straight at 0.25;
 * at 66.7%, offbeats land on the triplet at 0.333.
 */
function applyMpcSwing(beat: number, swingPct: number): number {
  const clamped = Math.max(50, Math.min(75, swingPct));
  if (clamped <= 50.1) return beat;

  const halfBeat = 0.5;
  const subIndex = Math.floor(beat / halfBeat);
  const subOffset = beat - subIndex * halfBeat;
  const quarterBeat = 0.25;
  // Target hits lying close to the odd 16th-note center (0.25 within a 0.5-beat pair)
  if (Math.abs(subOffset - quarterBeat) <= 0.06) {
    const swungOffset = (clamped / 100) * halfBeat;
    return subIndex * halfBeat + swungOffset + (subOffset - quarterBeat);
  }
  return beat;
}

/**
 * Expand a 1-bar (or multi-bar cycle) drum pattern across `totalBeats` respecting
 * time signature, pad roles, MPC swing, per-role Dilla push/pull ms offsets,
 * subtractive bar dropouts (`mute_roles` / `mode: "replace"`), and Live 12 expression fields.
 */
export function expandDrumPattern(
  result: DrumPatternResult,
  totalBeats: number,
  timeSignature: TimeSignature = DEFAULT_TIME_SIGNATURE,
  padRoles?: Map<number, DrumPadRole>,
  bpm = 120,
): MidiNote[] {
  const barLen = beatsPerBar(timeSignature);
  const totalBars = Math.max(1, Math.round(totalBeats / barLen));
  const cycleBars =
    result.cycle_bars !== undefined && Number.isFinite(result.cycle_bars) && result.cycle_bars >= 1
      ? Math.round(result.cycle_bars)
      : totalBars;
  const safeBpm = Number.isFinite(bpm) && bpm > 0 ? bpm : 120;
  const swingPct =
    result.swing_pct !== undefined && Number.isFinite(result.swing_pct) ? result.swing_pct : 50;
  const pushPull = result.push_pull_ms ?? {};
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
    const cycleBarIdx = bar % cycleBars;
    const variation = (result.variation_bars ?? []).find(
      (v) => v.bar_index === bar || v.bar_index === cycleBarIdx,
    );

    const mutedRoles = new Set<DrumPadRole>(variation?.mute_roles ?? []);
    const baseHits = (result.base_pattern?.hits ?? []).filter(
      (h) => !mutedRoles.has(inferPadRole(h.pitch, padRoles)),
    );

    const rawHits =
      variation?.mode === "replace"
        ? [...(variation.hits ?? [])]
        : variation
          ? [...baseHits, ...(variation.hits ?? [])]
          : [...baseHits];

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
      const p = Math.max(0, Math.min(127, Math.round(hit.pitch)));
      const role = inferPadRole(p, padRoles);
      let adjustedBeat = applyMpcSwing(hit.beat, swingPct);
      const msOffset = pushPull[role];
      if (typeof msOffset === "number" && Number.isFinite(msOffset)) {
        const clampedMs = Math.max(-80, Math.min(80, msOffset));
        adjustedBeat += (clampedMs / 1000) * (safeBpm / 60);
      }
      const clampedBeat = Math.max(0, Math.min(barLen - 0.01, adjustedBeat));
      const key = `${p}_${clampedBeat.toFixed(3)}`;
      const existing = deduped.get(key);
      if (!existing || existing.velocity < hit.velocity) {
        deduped.set(key, {
          pitch: p,
          beat: clampedBeat,
          velocity: hit.velocity,
          ...(hit.probability !== undefined ? { probability: hit.probability } : {}),
          ...(hit.velocityDeviation !== undefined ? { velocityDeviation: hit.velocityDeviation } : {}),
          ...(hit.releaseVelocity !== undefined ? { releaseVelocity: hit.releaseVelocity } : {}),
        });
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
        ...(hit.probability !== undefined
          ? { probability: Math.max(0, Math.min(1, hit.probability)) }
          : {}),
        ...(hit.velocityDeviation !== undefined
          ? { velocityDeviation: Math.max(-127, Math.min(127, Math.round(hit.velocityDeviation))) }
          : {}),
        ...(hit.releaseVelocity !== undefined
          ? { releaseVelocity: Math.max(0, Math.min(127, Math.round(hit.releaseVelocity))) }
          : {}),
      });
    }
  }

  return notes.sort((a, b) => a.startTime - b.startTime || a.pitch - b.pitch);
}

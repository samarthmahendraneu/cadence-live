import {
  beatsPerBar,
  clusterByOnset,
  DEFAULT_TIME_SIGNATURE,
  getScalePitchClasses,
  type MidiNote,
  type TimeSignature,
  type TrackRole,
} from "./theory.js";

export function sanitizeNotes(notes: MidiNote[], clipDuration?: number): MidiNote[] {
  const out: MidiNote[] = [];
  for (const raw of notes) {
    if (
      typeof raw.pitch !== "number" ||
      typeof raw.startTime !== "number" ||
      typeof raw.duration !== "number" ||
      !Number.isFinite(raw.pitch) ||
      !Number.isFinite(raw.startTime) ||
      !Number.isFinite(raw.duration)
    ) {
      continue;
    }

    const startTime = Math.max(0, raw.startTime);
    if (clipDuration !== undefined && startTime >= clipDuration) continue;

    const maxAllowedDur = clipDuration !== undefined ? Math.max(0.0625, clipDuration - startTime) : raw.duration;
    const duration = Math.min(maxAllowedDur, Math.max(0.0625, raw.duration));

    out.push({
      pitch: Math.max(0, Math.min(127, Math.round(raw.pitch))),
      startTime,
      duration,
      velocity: Math.max(1, Math.min(127, Math.round(raw.velocity ?? 90))),
      muted: Boolean(raw.muted),
      ...(raw.probability !== undefined && Number.isFinite(raw.probability)
        ? { probability: Math.max(0, Math.min(1, raw.probability)) }
        : {}),
      ...(raw.velocityDeviation !== undefined && Number.isFinite(raw.velocityDeviation)
        ? { velocityDeviation: Math.max(-127, Math.min(127, Math.round(raw.velocityDeviation))) }
        : {}),
      ...(raw.releaseVelocity !== undefined && Number.isFinite(raw.releaseVelocity)
        ? { releaseVelocity: Math.max(0, Math.min(127, Math.round(raw.releaseVelocity))) }
        : {}),
    });
  }
  return out.sort((a, b) => a.startTime - b.startTime || a.pitch - b.pitch);
}

/**
 * Polyphonic-safe gap enforcer:
 * - Simultaneous notes in the same chord onset cluster NEVER shorten each other.
 * - Notes in cluster `i` only trim if they bleed past `cluster[i+1].startTime - minGapBeats`
 *   when `minGapBeats > 0` and `slideMode` is false (slideMode keeps intentional 808/Reese legato overlap).
 * - Same-pitch notes ALWAYS prevent overlap with the next occurrence of the same pitch.
 */
export function enforceGaps(
  notes: MidiNote[],
  minGapBeats = 0.0625,
  slideMode = false,
): MidiNote[] {
  if (notes.length <= 1) return notes.map((n) => ({ ...n }));

  const clusters = clusterByOnset(
    notes.map((n) => ({ ...n })),
    0.02,
  );

  // Trim cluster-to-cluster bleed (skipped when slideMode is enabled so legato glides overlap cleanly)
  if (minGapBeats > 0 && !slideMode) {
    for (let i = 0; i < clusters.length - 1; i++) {
      const current = clusters[i]!;
      const next = clusters[i + 1]!;
      const isChordCluster = current.notes.length > 1;
      if (!isChordCluster) {
        const note = current.notes[0]!;
        const gap = next.startTime - (note.startTime + note.duration);
        if (gap < minGapBeats) {
          const maxDur = next.startTime - minGapBeats - note.startTime;
          note.duration = Math.max(0.125, maxDur);
        }
      }
    }
  }

  // Per-pitch safety: same MIDI pitch never overlaps its own re-trigger
  const flat = clusters.flatMap((c) => c.notes);
  const byPitch = new Map<number, MidiNote[]>();
  for (const note of flat) {
    const arr = byPitch.get(note.pitch) ?? [];
    arr.push(note);
    byPitch.set(note.pitch, arr);
  }
  for (const voiceNotes of byPitch.values()) {
    voiceNotes.sort((a, b) => a.startTime - b.startTime);
    for (let i = 0; i < voiceNotes.length - 1; i++) {
      const prev = voiceNotes[i]!;
      const next = voiceNotes[i + 1]!;
      const minVoiceGap = Math.max(0.03125, minGapBeats);
      if (prev.startTime + prev.duration > next.startTime - minVoiceGap) {
        prev.duration = Math.max(0.0625, next.startTime - minVoiceGap - prev.startTime);
      }
    }
  }

  return flat.sort((a, b) => a.startTime - b.startTime || a.pitch - b.pitch);
}

export function snapToScale(notes: MidiNote[], allowed: Set<number> | null): MidiNote[] {
  if (!allowed || allowed.size === 0) return notes;

  return notes.map((n) => {
    const pc = ((n.pitch % 12) + 12) % 12;
    if (allowed.has(pc)) return n;

    for (let dist = 1; dist <= 6; dist++) {
      if (allowed.has((pc + dist) % 12)) {
        return { ...n, pitch: Math.min(127, n.pitch + dist) };
      }
      if (allowed.has((pc - dist + 12) % 12)) {
        return { ...n, pitch: Math.max(0, n.pitch - dist) };
      }
    }
    return n;
  });
}

export function humanizeVelocities(
  notes: MidiNote[],
  range: [number, number] = [55, 115],
): MidiNote[] {
  const clusters = clusterByOnset(
    notes.map((n) => ({ ...n })),
    0.02,
  );

  let prevLeadVel = -1;
  for (const cluster of clusters) {
    let maxVel = 0;
    for (const n of cluster.notes) {
      const v = n.velocity ?? 90;
      if (v > maxVel) maxVel = v;
    }
    const clampedBase = Math.max(range[0], Math.min(range[1], maxVel));
    let delta = 0;
    if (clampedBase === prevLeadVel) {
      const nudge = (Math.round(cluster.startTime * 1000) % 7) - 3;
      const adjusted = Math.max(range[0], Math.min(range[1], clampedBase + (nudge === 0 ? 4 : nudge)));
      delta = adjusted - clampedBase;
    }
    prevLeadVel = clampedBase + delta;

    for (let idx = 0; idx < cluster.notes.length; idx++) {
      const note = cluster.notes[idx]!;
      const rawVel = Math.max(range[0], Math.min(range[1], note.velocity ?? 90));
      // Subtle voicing variation inside chords (within ±3) while preserving relative balance
      const voiceOffset = cluster.notes.length > 1 ? ((idx % 3) - 1) * 2 : 0;
      note.velocity = Math.max(range[0], Math.min(range[1], rawVel + delta + voiceOffset));
    }
  }

  return clusters.flatMap((c) => c.notes).sort((a, b) => a.startTime - b.startTime || a.pitch - b.pitch);
}

/**
 * Onset-cluster-aware density clamp:
 * Counts rhythmic onset events per bar (so a 4-note chord counts as 1 onset, never shredding chords).
 */
export function clampMelodyDensity(
  notes: MidiNote[],
  maxOnsetsPerBar = 8,
  timeSignature: TimeSignature = DEFAULT_TIME_SIGNATURE,
): MidiNote[] {
  const bpb = beatsPerBar(timeSignature);
  const clusters = clusterByOnset(notes, 0.02);
  const byBar = new Map<number, typeof clusters>();

  for (const cluster of clusters) {
    const bar = Math.floor(cluster.startTime / bpb);
    const list = byBar.get(bar) ?? [];
    list.push(cluster);
    byBar.set(bar, list);
  }

  const maxNoteVel = (c: { notes: MidiNote[] }): number => {
    let m = 0;
    for (const n of c.notes) {
      const v = n.velocity ?? 0;
      if (v > m) m = v;
    }
    return m;
  };

  const kept: MidiNote[] = [];
  for (const barClusters of byBar.values()) {
    const chosen =
      barClusters.length <= maxOnsetsPerBar
        ? barClusters
        : [...barClusters]
            .sort((a, b) => {
              const aDown = Math.abs(a.startTime % 1) < 0.02 ? 1000 : 0;
              const bDown = Math.abs(b.startTime % 1) < 0.02 ? 1000 : 0;
              return (bDown + maxNoteVel(b)) - (aDown + maxNoteVel(a));
            })
            .slice(0, maxOnsetsPerBar);

    for (const c of chosen) {
      for (const n of c.notes) kept.push(n);
    }
  }

  return kept.sort((a, b) => a.startTime - b.startTime || a.pitch - b.pitch);
}

export interface MelodyValidationOptions {
  scaleMode: boolean;
  scaleName?: string;
  rootNote?: number;
  scaleIntervals?: number[];
  timeSignature?: TimeSignature;
  clipDuration?: number;
  maxOnsetsPerBar?: number;
  velRange?: [number, number];
  minGap?: number;
  slideMode?: boolean;
  allowBorrowedChords?: boolean;
  role?: TrackRole;
}

export interface MelodyValidationResult {
  notes: MidiNote[];
  report: string;
  stats: {
    inputCount: number;
    sanitizedCount: number;
    densityDropped: number;
    scaleSnapped: number;
    outputCount: number;
  };
}

function defaultVelocityRange(role?: TrackRole): [number, number] {
  if (role === "drums") return [25, 125];
  if (role === "bass") return [50, 124];
  return [40, 122];
}

export function runMelodyValidators(
  rawNotes: MidiNote[],
  opts: MelodyValidationOptions,
): MelodyValidationResult {
  const sanitized = sanitizeNotes(rawNotes, opts.clipDuration);
  const sig = opts.timeSignature ?? DEFAULT_TIME_SIGNATURE;
  const defaultMaxOnsets = opts.role === "bass" ? 16 : 8;
  const afterDensity = clampMelodyDensity(
    sanitized,
    opts.maxOnsetsPerBar ?? defaultMaxOnsets,
    sig,
  );
  const densityDropped = sanitized.length - afterDensity.length;

  const allowed = opts.allowBorrowedChords
    ? null
    : getScalePitchClasses({
        scaleMode: opts.scaleMode,
        scaleName: opts.scaleName,
        rootNote: opts.rootNote,
        scaleIntervals: opts.scaleIntervals,
      });

  let scaleSnapped = 0;
  let notes = afterDensity;
  if (allowed) {
    scaleSnapped = notes.filter((n) => !allowed.has(((n.pitch % 12) + 12) % 12)).length;
    notes = snapToScale(notes, allowed);
  }

  notes = enforceGaps(notes, opts.minGap ?? 0.0625, Boolean(opts.slideMode));
  notes = humanizeVelocities(notes, opts.velRange ?? defaultVelocityRange(opts.role));

  const report =
    `validators: ${rawNotes.length} notes -> ${notes.length} ` +
    `(density-dropped ${densityDropped}, scale-snapped ${scaleSnapped}, ` +
    `${opts.slideMode ? "legato-slide" : "polyphonic-safe"} gaps, humanized)`;

  return {
    notes,
    report,
    stats: {
      inputCount: rawNotes.length,
      sanitizedCount: sanitized.length,
      densityDropped,
      scaleSnapped,
      outputCount: notes.length,
    },
  };
}

import {
  beatsPerBar,
  clusterByOnset,
  DEFAULT_TIME_SIGNATURE,
  getScalePitchClasses,
  type MidiNote,
  type TimeSignature,
  type TrackRole,
} from "./theory.js";

export type CriticSeverity = "info" | "warn" | "error";

export interface CriticIssue {
  category:
    | "scale_fit"
    | "harmonic_clash"
    | "kick_bass_lock"
    | "register_separation"
    | "voice_leading"
    | "breathing_room"
    | "dynamics"
    | "range_sanity";
  severity: CriticSeverity;
  message: string;
}

export interface MidiCritiqueInput {
  notes: MidiNote[];
  role: TrackRole;
  totalBeats: number;
  timeSignature?: TimeSignature;
  scaleConstraint?: {
    scaleMode: boolean;
    scaleName?: string;
    rootNote?: number;
    scaleIntervals?: number[];
  };
  siblingNotes?: MidiNote[];
  kickBeats?: number[];
}

export interface MidiCritiqueReport {
  score: number;
  passed: boolean;
  metrics: {
    noteCount: number;
    inScaleRatio: number;
    harmonicClashCount: number;
    kickAlignedRatio: number | null;
    medianPitch: number | null;
    siblingMedianPitch: number | null;
    avgLeapSemitones: number;
    maxRestBeats: number;
    velocitySpread: number;
  };
  issues: CriticIssue[];
  suggestions: string[];
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]!
    : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/**
 * Deterministic Symbolic Music Critic:
 * Scores harmonic fit, sibling clashes, kick-bass rhythmic lock, register separation,
 * voice-leading leaps, phrase breathing room, and velocity dynamics in pure TypeScript.
 */
export function critiqueMidiClip(input: MidiCritiqueInput): MidiCritiqueReport {
  const activeNotes = input.notes.filter((n) => !n.muted);
  const sig = input.timeSignature ?? DEFAULT_TIME_SIGNATURE;
  const bpb = beatsPerBar(sig);
  const totalBeats = Math.max(bpb, input.totalBeats);
  const issues: CriticIssue[] = [];
  const suggestions: string[] = [];

  if (activeNotes.length === 0) {
    return {
      score: 0,
      passed: false,
      metrics: {
        noteCount: 0,
        inScaleRatio: 0,
        harmonicClashCount: 0,
        kickAlignedRatio: null,
        medianPitch: null,
        siblingMedianPitch: null,
        avgLeapSemitones: 0,
        maxRestBeats: totalBeats,
        velocitySpread: 0,
      },
      issues: [{ category: "breathing_room", severity: "error", message: "Clip contains zero active MIDI notes." }],
      suggestions: ["Add notes before committing this clip."],
    };
  }

  let score = 100;

  // 1. Scale / Harmonic Fit
  const allowed = input.scaleConstraint ? getScalePitchClasses(input.scaleConstraint) : null;
  let inScaleRatio = 1;
  if (allowed && input.role !== "drums") {
    const inScale = activeNotes.filter((n) => allowed.has(((Math.round(n.pitch) % 12) + 12) % 12)).length;
    inScaleRatio = inScale / activeNotes.length;
    if (inScaleRatio < 0.85) {
      const pct = Math.round(inScaleRatio * 100);
      score -= inScaleRatio < 0.65 ? 24 : 12;
      issues.push({
        category: "scale_fit",
        severity: inScaleRatio < 0.65 ? "error" : "warn",
        message: `Only ${pct}% of notes fit the active key/scale.`,
      });
      suggestions.push("Align non-chord tones with the session scale unless intentional chromatic passing tones.");
    }
  }

  // 2. Sibling Harmonic Clash Detection (simultaneous minor 2nd / sharp dissonance < 2 semitones)
  let harmonicClashCount = 0;
  const activeSiblings = (input.siblingNotes ?? []).filter((n) => !n.muted);
  if (activeSiblings.length > 0 && input.role !== "drums") {
    for (const note of activeNotes) {
      const nEnd = note.startTime + note.duration;
      for (const sib of activeSiblings) {
        const sEnd = sib.startTime + sib.duration;
        const overlaps = note.startTime < sEnd - 0.05 && nEnd > sib.startTime + 0.05;
        if (!overlaps) continue;
        const absDiff = Math.abs(Math.round(note.pitch) - Math.round(sib.pitch));
        // True tight minor-2nd (1 semitone) or harsh minor-9th (13 semitones) clash across tracks;
        // do not false-positive on lush octave-separated Major 7ths (11 / 23 semitones) in Jazz/Neo-Soul.
        if (absDiff === 1 || absDiff === 13) {
          harmonicClashCount++;
          break;
        }
      }
    }
    const clashRate = harmonicClashCount / activeNotes.length;
    if (harmonicClashCount > 0 && clashRate > 0.15) {
      score -= clashRate > 0.35 ? 22 : 12;
      issues.push({
        category: "harmonic_clash",
        severity: clashRate > 0.35 ? "error" : "warn",
        message: `Detected ${harmonicClashCount} minor-2nd harmonic clash(es) against sibling tracks.`,
      });
      suggestions.push("Shift clashing notes by +/-1 or 2 semitones to match the active sibling harmony.");
    }
  }

  // 3. Kick-Bass Rhythmic Lock (bass tracks only when kick beats are known)
  let kickAlignedRatio: number | null = null;
  if (input.role === "bass" && input.kickBeats && input.kickBeats.length > 0) {
    const bassClusters = clusterByOnset(activeNotes, 0.02);
    let lockedCount = 0;
    for (const kickBeat of input.kickBeats) {
      if (bassClusters.some((c) => Math.abs(c.startTime - kickBeat) <= 0.125)) {
        lockedCount++;
      }
    }
    kickAlignedRatio = lockedCount / input.kickBeats.length;
    if (kickAlignedRatio < 0.4) {
      score -= 12;
      issues.push({
        category: "kick_bass_lock",
        severity: "warn",
        message: `Only ${Math.round(kickAlignedRatio * 100)}% of kick hits have a locking or rebounding bass onset.`,
      });
      suggestions.push("Lock bass downbeats or offbeat rebounds to the kick pattern for tighter low-end pocket.");
    }
  }

  // 4. Register Separation vs Siblings
  const medianPitch = median(activeNotes.map((n) => n.pitch));
  const siblingMedianPitch = median(activeSiblings.map((n) => n.pitch));
  if (
    medianPitch !== null &&
    siblingMedianPitch !== null &&
    input.role !== "drums" &&
    Math.abs(medianPitch - siblingMedianPitch) < 4
  ) {
    score -= 8;
    issues.push({
      category: "register_separation",
      severity: "warn",
      message: `Median pitch (${medianPitch.toFixed(0)}) overlaps sibling register (${siblingMedianPitch.toFixed(0)}).`,
    });
    suggestions.push("Compare whole-octave shifts to separate the parts while staying within the instrument's range.");
  }

  // 5. Voice-Leading Smoothness
  const clusters = clusterByOnset(activeNotes, 0.02);
  let totalLeap = 0;
  let leapCount = 0;
  let bigLeaps = 0;
  if (input.role !== "drums" && clusters.length > 1) {
    const leadPitches = clusters.map((c) => Math.max(...c.notes.map((n) => n.pitch)));
    for (let i = 1; i < leadPitches.length; i++) {
      const leap = Math.abs(leadPitches[i]! - leadPitches[i - 1]!);
      totalLeap += leap;
      leapCount++;
      if (leap > 14) bigLeaps++;
    }
  }
  const avgLeapSemitones = leapCount > 0 ? Number((totalLeap / leapCount).toFixed(2)) : 0;
  if (input.role !== "drums" && leapCount >= 4 && avgLeapSemitones > 9.5 && bigLeaps >= 2) {
    score -= 10;
    issues.push({
      category: "voice_leading",
      severity: "warn",
      message: `Choppy voice-leading: average leap ${avgLeapSemitones} st (${bigLeaps} jumps > 14 st).`,
    });
    suggestions.push("Use closer chord inversions or stepwise neighbor motion between phrases.");
  }

  // 6. Breathing Room & Coverage
  let maxRestBeats = clusters.length > 0 ? clusters[0]!.startTime : totalBeats;
  for (let i = 0; i < clusters.length - 1; i++) {
    const currEnd = Math.max(...clusters[i]!.notes.map((n) => n.startTime + n.duration));
    const rest = clusters[i + 1]!.startTime - currEnd;
    if (rest > maxRestBeats) maxRestBeats = rest;
  }
  if (clusters.length > 0) {
    const lastEnd = Math.max(...clusters[clusters.length - 1]!.notes.map((n) => n.startTime + n.duration));
    const tailRest = Math.max(0, totalBeats - lastEnd);
    if (tailRest > maxRestBeats) maxRestBeats = tailRest;
  }
  if (input.role === "melody" && totalBeats >= 8 && maxRestBeats < 0.25 && clusters.length >= 12) {
    score -= 10;
    issues.push({
      category: "breathing_room",
      severity: "warn",
      message: `No phrase rests detected across ${totalBeats} beats (max rest ${maxRestBeats.toFixed(2)} beats).`,
    });
    suggestions.push("Leave >= 1 beat of rest at the end of 2-bar phrases so motifs breathe.");
  }

  // 7. Dynamics & Range Sanity
  const velocities = activeNotes.map((n) => n.velocity ?? 90);
  const velocitySpread = velocities.length > 0 ? Math.max(...velocities) - Math.min(...velocities) : 0;
  if (activeNotes.length >= 8 && velocitySpread < 4) {
    score -= 8;
    issues.push({
      category: "dynamics",
      severity: "warn",
      message: `Robotic flat velocity (spread=${velocitySpread}).`,
    });
    suggestions.push("Accent downbeats and add softer ghost notes / phrase swells.");
  }

  const minPitch = Math.min(...activeNotes.map((n) => n.pitch));
  const maxPitch = Math.max(...activeNotes.map((n) => n.pitch));
  if (input.role === "bass" && maxPitch > 72) {
    score -= 10;
    issues.push({
      category: "range_sanity",
      severity: "warn",
      message: `Bass track goes above MIDI ${maxPitch} (> C4), thinning low end.`,
    });
    suggestions.push("Keep bass notes primarily in MIDI 28–55 (E0–G2).");
  }
  if (input.role !== "drums" && minPitch < 21) {
    score -= 8;
    issues.push({
      category: "range_sanity",
      severity: "warn",
      message: `Notes below sub-audible range (MIDI ${minPitch}).`,
    });
  }

  const finalScore = Math.max(0, Math.min(100, Math.round(score)));
  const passed = finalScore >= 70 && !issues.some((i) => i.severity === "error");

  return {
    score: finalScore,
    passed,
    metrics: {
      noteCount: activeNotes.length,
      inScaleRatio: Number(inScaleRatio.toFixed(3)),
      harmonicClashCount,
      kickAlignedRatio: kickAlignedRatio !== null ? Number(kickAlignedRatio.toFixed(3)) : null,
      medianPitch,
      siblingMedianPitch,
      avgLeapSemitones,
      maxRestBeats: Number(maxRestBeats.toFixed(3)),
      velocitySpread,
    },
    issues,
    suggestions,
  };
}

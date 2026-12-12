import {
  classifyDrumPad,
  type DrumPadRole,
} from "../core/music/drums.js";
import {
  beatsPerBar,
  DEFAULT_TIME_SIGNATURE,
  formatBarBeat,
  getScalePitchClasses,
  normalizeTimeSignature,
  pitchClassToName,
  pitchToName,
  type MidiNote,
  type TimeSignature,
} from "../core/music/theory.js";
import type {
  LiveChain,
  LiveDevice,
  LiveMidiClip,
  LiveSong,
  LiveTrack,
} from "./adapter.js";

export function getSongTimeSignature(song: LiveSong): TimeSignature {
  const firstScene = song.scenes[0];
  if (!firstScene) return DEFAULT_TIME_SIGNATURE;
  return normalizeTimeSignature({
    numerator: firstScene.signatureNumerator,
    denominator: firstScene.signatureDenominator,
  });
}

export function findDrumRack(devices: LiveDevice[], depth = 0): LiveDevice | null {
  if (depth > 4) return null;
  for (const device of devices) {
    if (device.kind === "drum_rack") return device;
    if (device.chains) {
      for (const chain of device.chains) {
        const found = findDrumRack(chain.devices, depth + 1);
        if (found) return found;
      }
    }
  }
  return null;
}

export function isDrumTrack(track: LiveTrack): boolean {
  return findDrumRack(track.devices) !== null;
}

function findPadSampleName(devices: LiveDevice[], depth = 0): string | null {
  if (depth > 3) return null;
  for (const device of devices) {
    if (device.kind === "simpler" && device.sampleFilePath) {
      const file = device.sampleFilePath.split(/[\\/]/).pop() ?? "";
      const base = file.replace(/\.[^.]+$/, "").trim();
      if (base) return base;
    }
    if (device.chains) {
      for (const chain of device.chains) {
        const found = findPadSampleName(chain.devices, depth + 1);
        if (found) return found;
      }
    }
  }
  return null;
}

export function describeDrumPad(chain: LiveChain): string {
  const sampleName = findPadSampleName(chain.devices);
  if (sampleName) return sampleName;
  const devName = (chain.devices[0]?.name ?? "").trim();
  return devName || "(empty pad)";
}

export function readDrumPadRoles(track: LiveTrack): Map<number, DrumPadRole> {
  const map = new Map<number, DrumPadRole>();
  const rack = findDrumRack(track.devices);
  if (!rack?.chains) return map;

  for (const chain of rack.chains) {
    if (chain.devices.length === 0 || chain.receivingNote === undefined) continue;
    const label = describeDrumPad(chain);
    map.set(chain.receivingNote, classifyDrumPad(label));
  }
  return map;
}

export const GM_DRUM_MAP = [
  "Standard MIDI drum pitches (General MIDI fallback — no DrumRack pads found):",
  "  36 (C1 ) = Kick       38 (D1 ) = Snare      39 (D#1) = Clap",
  "  42 (F#1) = Closed Hat 46 (A#1) = Open Hat   49 (C#2) = Crash",
  "  51 (D#2) = Ride       41/45/47 = Toms       37 (C#1) = Rimshot",
].join("\n");

export function readDrumPadMap(track: LiveTrack): string {
  const rack = findDrumRack(track.devices);
  if (!rack?.chains || rack.chains.length === 0) {
    return GM_DRUM_MAP;
  }

  const populated = rack.chains.filter(
    (c) => c.devices.length > 0 && c.receivingNote !== undefined,
  );
  if (populated.length === 0) return GM_DRUM_MAP;

  const sorted = [...populated].sort((a, b) => (a.receivingNote ?? 0) - (b.receivingNote ?? 0));
  const lines = [
    "Pad map (read directly from YOUR DrumRack — use THESE exact pitches, ignore GM defaults):",
  ];
  for (const chain of sorted) {
    const note = chain.receivingNote!;
    const label = describeDrumPad(chain);
    const role = classifyDrumPad(label);
    lines.push(`  ${String(note).padStart(3)} (${pitchToName(note).padEnd(4)}) [${role}] = ${label}`);
  }
  return lines.join("\n");
}

export function notesToSummary(notes: MidiNote[], maxNotes = 64): string {
  const shown = notes.slice(0, maxNotes);
  const lines = shown.map(
    (n) =>
      `  ${pitchToName(n.pitch).padEnd(4)} t=${n.startTime.toFixed(2).padStart(5)} ` +
      `dur=${n.duration.toFixed(2).padStart(5)} vel=${String(n.velocity ?? 100).padStart(3)}` +
      (n.muted ? " [muted]" : ""),
  );
  if (notes.length > maxNotes) {
    lines.push(`  … +${notes.length - maxNotes} more notes`);
  }
  return lines.join("\n");
}

export function buildScaleConstraint(song: LiveSong): string {
  const allowed = getScalePitchClasses({
    scaleMode: song.scaleMode,
    scaleName: song.scaleName,
    rootNote: song.rootNote,
    scaleIntervals: song.scaleIntervals,
  });
  if (!allowed) return "";

  const inKeyNames = [...allowed]
    .sort((a, b) => a - b)
    .map((pc) => pitchClassToName(pc))
    .join(", ");

  return [
    "",
    "╔══ KEY / SCALE CONSTRAINT (Live Scale Mode is ON) ════════",
    `║  Active scale : ${pitchClassToName(song.rootNote)} ${song.scaleName}`,
    `║  In-key notes : ${inKeyNames}`,
    `║  Use ONLY these pitch classes for melody/bass/chords.`,
    `║  NEVER apply scale constraints to drum pads.`,
    "╚══════════════════════════════════════════════════════════",
    "",
  ].join("\n");
}

const MAX_SESSION_CTX_CHARS = 18_000;
const MAX_SIBLING_CTX_CHARS = 16_000;

export function buildSessionContext(song: LiveSong): string {
  const sig = getSongTimeSignature(song);
  const bpb = beatsPerBar(sig);
  const key = song.scaleName
    ? `${pitchClassToName(song.rootNote)} ${song.scaleName}`
    : "No scale set";

  const lines: string[] = [
    "╔══ SESSION OVERVIEW ══════════════════════════════════════",
    `║  Tempo:          ${song.tempo.toFixed(1)} BPM`,
    `║  Time Signature: ${sig.numerator}/${sig.denominator} (${bpb} beats/bar)`,
    `║  Key / Scale:    ${key} (scale mode ${song.scaleMode ? "on" : "off"})`,
    `║  Tracks:         ${song.tracks.length}  (Returns: ${song.returnTracks.length})`,
    `║  Scenes:         ${song.scenes.length}  |  Cue Points: ${song.cuePoints.length}`,
    "╚══════════════════════════════════════════════════════════",
  ];

  if (song.cuePoints.length > 0) {
    lines.push("Cue Points:");
    for (const cp of [...song.cuePoints].sort((a, b) => a.time - b.time).slice(0, 32)) {
      lines.push(`  • "${cp.name || "(unnamed)"}" @ ${formatBarBeat(cp.time, sig)} (beat ${cp.time})`);
    }
  }

  let charCount = lines.join("\n").length;
  let truncatedTracks = 0;

  for (const track of song.tracks) {
    if (charCount >= MAX_SESSION_CTX_CHARS) {
      truncatedTracks++;
      continue;
    }
    const trackLines: string[] = [];
    const typeLabel = track.kind === "midi" ? "MIDI" : track.kind === "audio" ? "Audio" : "Track";
    const flags = [
      track.mute ? "muted" : null,
      track.solo ? "soloed" : null,
      track.arm ? "armed" : null,
    ]
      .filter(Boolean)
      .join(", ");
    const devices = track.devices.map((d) => d.name).join(" -> ") || "none";
    trackLines.push(`\n┌─ [${typeLabel}] "${track.name}" (id=${track.handleId}) ${flags ? `(${flags})` : ""}`);
    trackLines.push(`│  Devices: ${devices} | Sends: ${track.mixer.sends.length} | Take Lanes: ${track.takeLanes.length}`);

    const arrClips = track.arrangementClips;
    if (arrClips.length === 0) {
      trackLines.push("│  Arrangement: (no clips)");
    } else {
      trackLines.push(`│  Arrangement clips (${arrClips.length}):`);
      for (const clip of arrClips.slice(0, 12)) {
        const bars = (clip.duration / bpb).toFixed(1);
        trackLines.push(
          `│    • "${clip.name}" @ ${formatBarBeat(clip.startTime, sig)} len=${clip.duration.toFixed(1)}b (${bars} bars)`,
        );
        if (clip.kind === "midi") {
          const notes = (clip as LiveMidiClip).notes; // Read SDK getter once
          if (notes.length > 0) {
            const pitchSet = new Set<string>();
            for (const n of notes) {
              pitchSet.add(pitchToName(n.pitch));
              if (pitchSet.size >= 12) break;
            }
            trackLines.push(`│      Notes: ${notes.length} [${[...pitchSet].join(" ")}]`);
          }
        }
      }
      if (arrClips.length > 12) {
        trackLines.push(`│    … +${arrClips.length - 12} more clips`);
      }
    }
    const block = trackLines.join("\n");
    lines.push(block);
    charCount += block.length + 1;
  }

  if (truncatedTracks > 0) {
    lines.push(`\n… +${truncatedTracks} additional track(s) omitted to fit context budget`);
  }

  if (song.returnTracks.length > 0) {
    lines.push("\nReturn Tracks:");
    for (const rt of song.returnTracks.slice(0, 8)) {
      lines.push(`  • "${rt.name}" (id=${rt.handleId}) devices=[${rt.devices.map((d) => d.name).join(", ") || "none"}]`);
    }
  }
  lines.push(
    `Main Track (id=${song.mainTrack.handleId}, alias="master") devices: [${song.mainTrack.devices.map((d) => d.name).join(", ") || "none"}]`,
  );

  return lines.join("\n");
}

export function buildSiblingContext(
  song: LiveSong,
  targetTrackHandleId: string,
  regionStart: number,
  regionEnd: number,
): string {
  const sig = getSongTimeSignature(song);
  const bpb = beatsPerBar(sig);
  const regionBars = Math.max(1, Math.round((regionEnd - regionStart) / bpb));

  const lines: string[] = [
    "╔══ EXISTING CONTENT ON OTHER TRACKS ══════════════════════",
    `║  Scanned: beat ${regionStart}–${regionEnd} (${regionBars} bars @ ${sig.numerator}/${sig.denominator})`,
    "╠══════════════════════════════════════════════════════════",
  ];

  let hasAny = false;
  let charCount = lines.join("\n").length;
  let omittedTracks = 0;

  for (const track of song.tracks) {
    // Compare by unique Handle ID — never by track name!
    if (track.handleId === targetTrackHandleId) continue;

    if (charCount >= MAX_SIBLING_CTX_CHARS) {
      omittedTracks++;
      continue;
    }

    const overlapping = track.arrangementClips.filter(
      (c) => c.startTime < regionEnd && c.endTime > regionStart,
    );
    const sessionClips: LiveMidiClip[] = [];
    for (const cs of track.clipSlots) {
      const c = cs.clip;
      if (c && c.kind === "midi" && sessionClips.length < 4) {
        const mc = c as LiveMidiClip;
        if (mc.notes.length > 0) sessionClips.push(mc);
      }
    }

    if (overlapping.length === 0 && sessionClips.length === 0) continue;

    const trackLines: string[] = [];
    if (track.kind === "audio") {
      hasAny = true;
      trackLines.push(`║  [Audio] "${track.name}"`);
      for (const clip of overlapping.slice(0, 6)) {
        trackLines.push(
          `║    • "${clip.name}" @ ${formatBarBeat(clip.startTime, sig)} len=${clip.duration.toFixed(1)}b`,
        );
      }
    } else {
      const drum = isDrumTrack(track);
      for (const clip of overlapping.slice(0, 6)) {
        if (clip.kind !== "midi") continue;
        const notes = (clip as LiveMidiClip).notes; // Read SDK getter once
        if (notes.length === 0) continue;
        hasAny = true;
        trackLines.push(`║  [${drum ? "Drums" : "MIDI"}] "${track.name}" (arrangement "${clip.name}")`);
        const shown = notes.slice(0, 24);
        trackLines.push(
          `║    Notes: ${shown.map((n) => `${pitchToName(n.pitch)}@${(n.startTime + clip.startTime - regionStart).toFixed(2)}`).join(" ")}`,
        );
      }

      for (const clip of sessionClips) {
        const notes = clip.notes;
        hasAny = true;
        trackLines.push(`║  [${drum ? "Drums" : "MIDI"}] "${track.name}" (session "${clip.name}")`);
        const shown = notes.slice(0, 16);
        trackLines.push(
          `║    Notes: ${shown.map((n) => `${pitchToName(n.pitch)}@${n.startTime.toFixed(2)}`).join(" ")}`,
        );
      }
    }

    if (trackLines.length > 0) {
      const block = trackLines.join("\n");
      lines.push(block);
      charCount += block.length + 1;
    }
  }

  if (omittedTracks > 0) {
    lines.push(`║  … +${omittedTracks} sibling track(s) omitted to fit context budget`);
  }

  if (!hasAny) {
    lines.push("║  (No existing content on other tracks — starting fresh)");
  }
  lines.push("╚══════════════════════════════════════════════════════════");
  return lines.join("\n");
}

/** Return playable sibling notes on the candidate's timeline, or within its Session scene. */
export function readSiblingMidi(
  song: LiveSong,
  targetTrackId: string | undefined,
  startBeat: number,
  duration: number,
  slotIndex?: number,
): { siblingNotes: MidiNote[]; kickBeats: number[] } {
  const siblingNotes: MidiNote[] = [];
  const kickBeats: number[] = [];
  const endBeat = startBeat + duration;
  for (const track of song.tracks) {
    if (track.handleId === targetTrackId || track.kind !== "midi" || track.mute || track.mutedViaSolo) continue;
    const clips = slotIndex !== undefined
      ? [track.clipSlots[slotIndex]?.clip]
      : track.arrangementClips.filter((clip) => clip.startTime < endBeat && clip.endTime > startBeat);
    const drum = isDrumTrack(track);
    for (const clip of clips) {
      if (clip?.kind !== "midi" || clip.muted) continue;
      const offset = slotIndex === undefined ? clip.startTime - startBeat : 0;
      for (const note of (clip as LiveMidiClip).notes) {
        const startTime = note.startTime + offset;
        if (note.muted || startTime >= duration || startTime + note.duration <= 0) continue;
        if (!drum) siblingNotes.push({ ...note, startTime });
        else if ((note.pitch === 35 || note.pitch === 36) && startTime >= 0) kickBeats.push(startTime);
      }
    }
  }
  return { siblingNotes, kickBeats };
}

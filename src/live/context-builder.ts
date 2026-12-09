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
    for (const cp of [...song.cuePoints].sort((a, b) => a.time - b.time)) {
      lines.push(`  • "${cp.name || "(unnamed)"}" @ ${formatBarBeat(cp.time, sig)} (beat ${cp.time})`);
    }
  }

  for (const track of song.tracks) {
    const typeLabel = track.kind === "midi" ? "MIDI" : track.kind === "audio" ? "Audio" : "Track";
    const flags = [
      track.mute ? "muted" : null,
      track.solo ? "soloed" : null,
      track.arm ? "armed" : null,
    ]
      .filter(Boolean)
      .join(", ");
    const devices = track.devices.map((d) => d.name).join(" -> ") || "none";
    lines.push(`\n┌─ [${typeLabel}] "${track.name}" (id=${track.handleId}) ${flags ? `(${flags})` : ""}`);
    lines.push(`│  Devices: ${devices} | Sends: ${track.mixer.sends.length} | Take Lanes: ${track.takeLanes.length}`);

    if (track.arrangementClips.length === 0) {
      lines.push("│  Arrangement: (no clips)");
    } else {
      lines.push(`│  Arrangement clips (${track.arrangementClips.length}):`);
      for (const clip of track.arrangementClips) {
        const bars = (clip.duration / bpb).toFixed(1);
        lines.push(
          `│    • "${clip.name}" @ ${formatBarBeat(clip.startTime, sig)} len=${clip.duration.toFixed(1)}b (${bars} bars)`,
        );
        if (clip.kind === "midi") {
          const midi = clip as LiveMidiClip;
          if (midi.notes.length > 0) {
            const pitches = [...new Set(midi.notes.map((n) => pitchToName(n.pitch)))].slice(0, 12).join(" ");
            lines.push(`│      Notes: ${midi.notes.length} [${pitches}]`);
          }
        }
      }
    }
  }

  if (song.returnTracks.length > 0) {
    lines.push("\nReturn Tracks:");
    for (const rt of song.returnTracks) {
      lines.push(`  • "${rt.name}" devices=[${rt.devices.map((d) => d.name).join(", ") || "none"}]`);
    }
  }
  lines.push(`Main Track devices: [${song.mainTrack.devices.map((d) => d.name).join(", ") || "none"}]`);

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

  for (const track of song.tracks) {
    // Compare by unique Handle ID — never by track name!
    if (track.handleId === targetTrackHandleId) continue;

    const overlapping = track.arrangementClips.filter(
      (c) => c.startTime < regionEnd && c.endTime > regionStart,
    );
    const sessionClips = track.clipSlots
      .map((cs) => cs.clip)
      .filter((c): c is LiveMidiClip => c !== null && c.kind === "midi" && (c as LiveMidiClip).notes.length > 0);

    if (overlapping.length === 0 && sessionClips.length === 0) continue;

    if (track.kind === "audio") {
      hasAny = true;
      lines.push(`║  [Audio] "${track.name}"`);
      for (const clip of overlapping) {
        lines.push(
          `║    • "${clip.name}" @ ${formatBarBeat(clip.startTime, sig)} len=${clip.duration.toFixed(1)}b`,
        );
      }
      continue;
    }

    const drum = isDrumTrack(track);
    for (const clip of overlapping) {
      if (clip.kind !== "midi") continue;
      const midi = clip as LiveMidiClip;
      if (midi.notes.length === 0) continue;
      hasAny = true;
      lines.push(`║  [${drum ? "Drums" : "MIDI"}] "${track.name}" (arrangement "${clip.name}")`);
      const shown = midi.notes.slice(0, 32);
      lines.push(
        `║    Notes: ${shown.map((n) => `${pitchToName(n.pitch)}@${(n.startTime + clip.startTime - regionStart).toFixed(2)}`).join(" ")}`,
      );
    }

    for (const clip of sessionClips) {
      hasAny = true;
      lines.push(`║  [${drum ? "Drums" : "MIDI"}] "${track.name}" (session "${clip.name}")`);
      const shown = clip.notes.slice(0, 24);
      lines.push(
        `║    Notes: ${shown.map((n) => `${pitchToName(n.pitch)}@${n.startTime.toFixed(2)}`).join(" ")}`,
      );
    }
  }

  if (!hasAny) {
    lines.push("║  (No existing content on other tracks — starting fresh)");
  }
  lines.push("╚══════════════════════════════════════════════════════════");
  return lines.join("\n");
}

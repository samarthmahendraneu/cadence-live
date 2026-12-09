import * as crypto from "node:crypto";
import type { SessionSnapshot } from "../core/snapshots/store.js";
import type { LiveHost, LiveMidiClip, LiveTrack } from "../live/adapter.js";

export interface LightClipState {
  handleId?: string;
  name: string;
  startTime: number;
  duration: number;
  noteCount: number;
  digest: string;
}

export interface LightSlotState {
  slotIndex: number;
  name: string;
  noteCount: number;
  digest: string;
}

export interface LightTrackState {
  handleId: string;
  name: string;
  kind: "midi" | "audio" | "other";
  mute: boolean;
  solo: boolean;
  volume: number;
  panning: number;
  sends: number[];
  devices: Array<{ name: string; paramDigest: string }>;
  arrangementClips: LightClipState[];
  sessionClips: LightSlotState[];
}

export interface LightSessionState {
  tempo: number;
  tracks: LightTrackState[];
  cuePoints: Array<{ name: string; time: number }>;
}

export interface TrackDiffEntry {
  trackName: string;
  handleId: string;
  changes: string[];
}

export interface SessionDiff {
  hasChanges: boolean;
  tempoChange?: { from: number; to: number };
  addedTracks: string[];
  removedTracks: string[];
  trackChanges: TrackDiffEntry[];
  cuePointsAdded: string[];
  cuePointsRemoved: string[];
}

function hashNotesDigest(notes: Array<{ pitch: number; startTime: number; duration: number; velocity?: number; muted?: boolean }>): string {
  const payload = notes
    .map((n) => `${n.pitch}:${n.startTime.toFixed(3)}:${n.duration.toFixed(3)}:${n.velocity ?? 90}:${n.muted ? 1 : 0}`)
    .join("|");
  return crypto.createHash("sha256").update(payload).digest("hex").slice(0, 12);
}

async function captureTrackLight(track: LiveTrack): Promise<LightTrackState> {
  const volume = Number((await track.mixer.volume.getValue()).toFixed(3));
  const panning = Number((await track.mixer.panning.getValue()).toFixed(3));
  const sends = await Promise.all(
    track.mixer.sends.map(async (s) => Number((await s.getValue()).toFixed(3))),
  );

  const devices = await Promise.all(
    track.devices.map(async (d) => {
      const vals = await Promise.all(
        d.parameters.slice(0, 48).map(async (p) => {
          try {
            return `${p.name}=${(await p.getValue()).toFixed(3)}`;
          } catch {
            return p.name;
          }
        }),
      );
      return {
        name: d.name,
        paramDigest: crypto.createHash("sha256").update(vals.join(";")).digest("hex").slice(0, 10),
      };
    }),
  );

  const arrangementClips: LightClipState[] = track.arrangementClips.map((c) => {
    const notes = c.kind === "midi" ? (c as LiveMidiClip).notes : [];
    return {
      handleId: c.handleId,
      name: c.name,
      startTime: Number(c.startTime.toFixed(3)),
      duration: Number(c.duration.toFixed(3)),
      noteCount: notes.length,
      digest: c.kind === "midi" ? hashNotesDigest(notes) : `${c.kind}:${c.startTime}:${c.duration}`,
    };
  });

  const sessionClips: LightSlotState[] = [];
  for (let i = 0; i < track.clipSlots.length; i++) {
    const c = track.clipSlots[i]?.clip;
    if (!c) continue;
    const notes = c.kind === "midi" ? (c as LiveMidiClip).notes : [];
    sessionClips.push({
      slotIndex: i,
      name: c.name,
      noteCount: notes.length,
      digest: c.kind === "midi" ? hashNotesDigest(notes) : `${c.kind}:${c.duration}`,
    });
  }

  return {
    handleId: track.handleId,
    name: track.name,
    kind: track.kind,
    mute: track.mute,
    solo: track.solo,
    volume,
    panning,
    sends,
    devices,
    arrangementClips,
    sessionClips,
  };
}

export async function captureLightState(host: LiveHost): Promise<LightSessionState> {
  const tracks = await Promise.all(host.song.tracks.map((t) => captureTrackLight(t)));
  return {
    tempo: Number(host.song.tempo.toFixed(2)),
    tracks,
    cuePoints: host.song.cuePoints.map((cp) => ({
      name: cp.name,
      time: Number(cp.time.toFixed(2)),
    })),
  };
}

export function snapshotToLightState(snap: SessionSnapshot): LightSessionState {
  const regularTracks = snap.tracks.filter((t) => (t.group ?? "regular") === "regular");
  return {
    tempo: Number(snap.tempo.toFixed(2)),
    tracks: regularTracks.map((t) => ({
      handleId: t.handleId,
      name: t.name,
      kind: t.kind,
      mute: t.mute,
      solo: t.solo,
      volume: Number((t.mixer?.volume ?? 0.85).toFixed(3)),
      panning: Number((t.mixer?.panning ?? 0).toFixed(3)),
      sends: (t.mixer?.sends ?? []).map((v) => Number(v.toFixed(3))),
      devices: t.devices.map((d) => ({
        name: d.name,
        paramDigest: crypto
          .createHash("sha256")
          .update(d.params.slice(0, 48).map((p) => `${p.name}=${p.value.toFixed(3)}`).join(";"))
          .digest("hex")
          .slice(0, 10),
      })),
      arrangementClips: t.arrangementClips.map((c) => ({
        handleId: c.handleId,
        name: c.name,
        startTime: Number(c.startTime.toFixed(3)),
        duration: Number(c.duration.toFixed(3)),
        noteCount: c.notes.length,
        digest: hashNotesDigest(c.notes),
      })),
      sessionClips: (t.clipSlots ?? [])
        .filter((s) => s.clip !== null)
        .map((s) => ({
          slotIndex: s.slotIndex,
          name: s.clip!.name,
          noteCount: s.clip!.notes.length,
          digest: hashNotesDigest(s.clip!.notes),
        })),
    })),
    cuePoints: snap.cuePoints.map((cp) => ({
      name: cp.name,
      time: Number(cp.time.toFixed(2)),
    })),
  };
}

export function diffSessionStates(before: LightSessionState, after: LightSessionState): SessionDiff {
  const tempoChange =
    Math.abs(before.tempo - after.tempo) > 0.05 ? { from: before.tempo, to: after.tempo } : undefined;

  const addedTracks: string[] = [];
  const removedTracks: string[] = [];
  const trackChanges: TrackDiffEntry[] = [];

  const matchedBefore = new Set<string>();
  for (const afterTrk of after.tracks) {
    const beforeTrk =
      before.tracks.find((b) => b.handleId === afterTrk.handleId) ??
      before.tracks.find((b) => b.name === afterTrk.name && !matchedBefore.has(b.handleId));
    if (!beforeTrk) {
      addedTracks.push(`${afterTrk.name} (${afterTrk.kind})`);
      continue;
    }
    matchedBefore.add(beforeTrk.handleId);

    const changes: string[] = [];
    if (beforeTrk.name !== afterTrk.name) changes.push(`renamed "${beforeTrk.name}" -> "${afterTrk.name}"`);
    if (beforeTrk.mute !== afterTrk.mute) changes.push(`mute ${beforeTrk.mute} -> ${afterTrk.mute}`);
    if (beforeTrk.solo !== afterTrk.solo) changes.push(`solo ${beforeTrk.solo} -> ${afterTrk.solo}`);
    if (Math.abs(beforeTrk.volume - afterTrk.volume) >= 0.01) {
      changes.push(`volume ${beforeTrk.volume.toFixed(2)} -> ${afterTrk.volume.toFixed(2)}`);
    }
    if (Math.abs(beforeTrk.panning - afterTrk.panning) >= 0.02) {
      changes.push(`pan ${beforeTrk.panning.toFixed(2)} -> ${afterTrk.panning.toFixed(2)}`);
    }
    if (beforeTrk.sends.join(",") !== afterTrk.sends.join(",")) {
      changes.push(`sends [${beforeTrk.sends.join(",")}] -> [${afterTrk.sends.join(",")}]`);
    }

    const beforeDevSig = beforeTrk.devices.map((d) => `${d.name}:${d.paramDigest}`).join("|");
    const afterDevSig = afterTrk.devices.map((d) => `${d.name}:${d.paramDigest}`).join("|");
    if (beforeDevSig !== afterDevSig) {
      changes.push(
        `devices [${beforeTrk.devices.map((d) => d.name).join(", ")}] -> [${afterTrk.devices.map((d) => d.name).join(", ")}]`,
      );
    }

    // Arrangement clip delta
    const beforeClipsKey = beforeTrk.arrangementClips.map((c) => `${c.startTime}:${c.duration}:${c.digest}`);
    const afterClipsKey = afterTrk.arrangementClips.map((c) => `${c.startTime}:${c.duration}:${c.digest}`);
    for (const ac of afterTrk.arrangementClips) {
      const k = `${ac.startTime}:${ac.duration}:${ac.digest}`;
      if (!beforeClipsKey.includes(k)) {
        const samePos = beforeTrk.arrangementClips.find((bc) => Math.abs(bc.startTime - ac.startTime) < 0.05);
        if (samePos) {
          changes.push(`clip "${ac.name}" @ ${ac.startTime}b edited (${samePos.noteCount} -> ${ac.noteCount} notes)`);
        } else {
          changes.push(`+ clip "${ac.name}" @ ${ac.startTime}b (${ac.noteCount} notes)`);
        }
      }
    }
    for (const bc of beforeTrk.arrangementClips) {
      const k = `${bc.startTime}:${bc.duration}:${bc.digest}`;
      if (!afterClipsKey.includes(k)) {
        const samePos = afterTrk.arrangementClips.find((ac) => Math.abs(ac.startTime - bc.startTime) < 0.05);
        if (!samePos) {
          changes.push(`- clip "${bc.name}" @ ${bc.startTime}b`);
        }
      }
    }

    // Session slot delta
    for (const aslot of afterTrk.sessionClips) {
      const bslot = beforeTrk.sessionClips.find((s) => s.slotIndex === aslot.slotIndex);
      if (!bslot) {
        changes.push(`+ session slot ${aslot.slotIndex + 1} "${aslot.name}" (${aslot.noteCount} notes)`);
      } else if (bslot.digest !== aslot.digest) {
        changes.push(`~ session slot ${aslot.slotIndex + 1} "${aslot.name}" (${bslot.noteCount} -> ${aslot.noteCount} notes)`);
      }
    }
    for (const bslot of beforeTrk.sessionClips) {
      if (!afterTrk.sessionClips.some((s) => s.slotIndex === bslot.slotIndex)) {
        changes.push(`- session slot ${bslot.slotIndex + 1} "${bslot.name}"`);
      }
    }

    if (changes.length > 0) {
      trackChanges.push({ trackName: afterTrk.name, handleId: afterTrk.handleId, changes });
    }
  }

  for (const beforeTrk of before.tracks) {
    if (!matchedBefore.has(beforeTrk.handleId)) {
      removedTracks.push(`${beforeTrk.name} (${beforeTrk.kind})`);
    }
  }

  const beforeCues = new Set(before.cuePoints.map((c) => `${c.time}:${c.name}`));
  const afterCues = new Set(after.cuePoints.map((c) => `${c.time}:${c.name}`));
  const cuePointsAdded = [...afterCues].filter((c) => !beforeCues.has(c));
  const cuePointsRemoved = [...beforeCues].filter((c) => !afterCues.has(c));

  const hasChanges = Boolean(
    tempoChange ||
      addedTracks.length > 0 ||
      removedTracks.length > 0 ||
      trackChanges.length > 0 ||
      cuePointsAdded.length > 0 ||
      cuePointsRemoved.length > 0,
  );

  return {
    hasChanges,
    ...(tempoChange ? { tempoChange } : {}),
    addedTracks,
    removedTracks,
    trackChanges,
    cuePointsAdded,
    cuePointsRemoved,
  };
}

export function formatSessionDiff(diff: SessionDiff): string {
  if (!diff.hasChanges) return "No session changes.";
  const lines: string[] = [];
  if (diff.tempoChange) {
    lines.push(`~ Tempo: ${diff.tempoChange.from} BPM -> ${diff.tempoChange.to} BPM`);
  }
  for (const t of diff.addedTracks) lines.push(`+ Track: ${t}`);
  for (const t of diff.removedTracks) lines.push(`- Track: ${t}`);
  for (const tc of diff.trackChanges) {
    lines.push(`~ Track "${tc.trackName}":`);
    for (const c of tc.changes) lines.push(`    ${c}`);
  }
  for (const cp of diff.cuePointsAdded) lines.push(`+ Cue Point: ${cp}`);
  for (const cp of diff.cuePointsRemoved) lines.push(`- Cue Point: ${cp}`);
  return lines.join("\n");
}

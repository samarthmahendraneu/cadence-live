import {
  type SessionSnapshot,
  type SnapshotStore,
  type TrackStateSnapshot,
} from "../core/snapshots/store.js";
import type {
  LiveDevice,
  LiveHost,
  LiveMidiClip,
  LiveTrack,
} from "./adapter.js";
import { getSongTimeSignature } from "./context-builder.js";

export interface ParamChange {
  device_name: string;
  param_name: string;
  value: number;
}

export async function readDeviceParamsSnapshot(device: LiveDevice) {
  const results = await Promise.all(
    device.parameters.map(async (p) => {
      try {
        const currentValue = await p.getValue();
        return {
          name: p.name,
          min: p.min,
          max: p.max,
          currentValue,
          defaultValue: p.defaultValue,
          isQuantized: p.isQuantized,
          valueItems: p.valueItems.map((v) => v.name),
        };
      } catch {
        return null;
      }
    }),
  );
  return results.filter((x): x is NonNullable<typeof x> => x !== null);
}

export async function applyDeviceParamChanges(
  changes: ParamChange[],
  devices: LiveDevice[],
): Promise<{ applied: number; warnings: string[] }> {
  let applied = 0;
  const warnings: string[] = [];

  for (const ch of changes) {
    const device = devices.find((d) => d.name.toLowerCase() === ch.device_name.toLowerCase());
    if (!device) {
      warnings.push(`Device "${ch.device_name}" not found`);
      continue;
    }
    const param = device.parameters.find((p) => p.name.toLowerCase() === ch.param_name.toLowerCase());
    if (!param) {
      warnings.push(`Parameter "${ch.param_name}" not found on "${device.name}"`);
      continue;
    }
    const clamped = Math.max(param.min, Math.min(param.max, ch.value));
    try {
      await param.setValue(clamped);
      applied++;
    } catch (err) {
      warnings.push(`Failed setting "${device.name}.${param.name}": ${(err as Error).message}`);
    }
  }

  return { applied, warnings };
}

export async function captureSessionSnapshot(
  host: LiveHost,
  store: SnapshotStore,
  command: string,
  summary: string,
): Promise<SessionSnapshot> {
  const song = host.song;
  const tracks: TrackStateSnapshot[] = [];

  for (const t of song.tracks) {
    if (t.kind !== "midi" && t.kind !== "audio") continue;
    const devices = await Promise.all(
      t.devices.map(async (d) => ({
        name: d.name,
        params: (await readDeviceParamsSnapshot(d)).map((p) => ({
          name: p.name,
          value: p.currentValue,
        })),
      })),
    );

    tracks.push({
      handleId: t.handleId,
      name: t.name,
      kind: t.kind,
      mute: t.mute,
      solo: t.solo,
      arm: t.arm,
      arrangementClips: t.arrangementClips
        .filter((c) => c.kind === "midi")
        .map((c) => {
          const mc = c as LiveMidiClip;
          return {
            handleId: mc.handleId,
            name: mc.name,
            startTime: mc.startTime,
            duration: mc.duration,
            color: mc.color,
            looping: mc.looping,
            muted: mc.muted,
            notes: mc.notes.map((n) => ({ ...n })),
          };
        }),
      devices,
    });
  }

  return store.save({
    command,
    summary,
    tempo: song.tempo,
    timeSignature: getSongTimeSignature(song),
    tracks,
    cuePoints: song.cuePoints.map((cp) => ({ name: cp.name, time: cp.time })),
  });
}

export async function restoreSessionSnapshot(
  host: LiveHost,
  snap: SessionSnapshot,
): Promise<{ restoredTracks: number; restoredClips: number }> {
  const song = host.song;
  song.tempo = snap.tempo;

  let restoredTracks = 0;
  let restoredClips = 0;

  for (const tSnap of snap.tracks) {
    const track: LiveTrack | undefined =
      song.tracks.find((t) => t.handleId === tSnap.handleId) ??
      song.tracks.find((t) => t.name === tSnap.name && t.kind === tSnap.kind);
    if (!track) continue;

    track.mute = tSnap.mute;
    track.solo = tSnap.solo;
    track.arm = tSnap.arm;
    restoredTracks++;

    if (track.kind === "midi" && track.createMidiClip) {
      // Clear current MIDI arrangement clips and recreate exact snapshot clips
      for (const existing of [...track.arrangementClips]) {
        if (existing.kind === "midi") {
          await track.deleteClip(existing);
        }
      }
      for (const cSnap of tSnap.arrangementClips) {
        const clip = await track.createMidiClip(cSnap.startTime, cSnap.duration);
        clip.name = cSnap.name;
        clip.color = cSnap.color;
        clip.looping = cSnap.looping;
        clip.muted = cSnap.muted;
        clip.notes = cSnap.notes.map((n) => ({ ...n }));
        restoredClips++;
      }
    }
  }

  // Restore cue points
  for (const cp of [...song.cuePoints]) {
    await song.deleteCuePoint(cp);
  }
  for (const cpSnap of snap.cuePoints) {
    const cp = await song.createCuePoint(cpSnap.time);
    cp.name = cpSnap.name;
  }

  return { restoredTracks, restoredClips };
}

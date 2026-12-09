import {
  type SessionSlotSnapshot,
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
    if (
      !ch ||
      typeof ch.device_name !== "string" ||
      typeof ch.param_name !== "string" ||
      typeof ch.value !== "number" ||
      !Number.isFinite(ch.value)
    ) {
      warnings.push("Skipped invalid device parameter change entry");
      continue;
    }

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

async function snapshotTrack(
  t: LiveTrack,
  group: "regular" | "return" | "main",
): Promise<TrackStateSnapshot> {
  const devices = await Promise.all(
    t.devices.map(async (d) => ({
      handleId: d.handleId,
      name: d.name,
      params: (await readDeviceParamsSnapshot(d)).map((p) => ({
        name: p.name,
        value: p.currentValue,
      })),
    })),
  );

  const volume = await t.mixer.volume.getValue();
  const panning = await t.mixer.panning.getValue();
  const sends = await Promise.all(t.mixer.sends.map((s) => s.getValue()));

  const clipSlots: SessionSlotSnapshot[] = [];
  for (let sIdx = 0; sIdx < t.clipSlots.length; sIdx++) {
    const c = t.clipSlots[sIdx]?.clip;
    if (!c) {
      clipSlots.push({ slotIndex: sIdx, clip: null });
    } else if (c.kind === "midi") {
      const mc = c as LiveMidiClip;
      clipSlots.push({
        slotIndex: sIdx,
        clip: {
          handleId: mc.handleId,
          name: mc.name,
          startTime: mc.startTime,
          duration: mc.duration,
          color: mc.color,
          looping: mc.looping,
          muted: mc.muted,
          notes: mc.notes.map((n) => ({ ...n })),
        },
      });
    }
  }

  return {
    handleId: t.handleId,
    group,
    name: t.name,
    kind: t.kind,
    mute: t.mute,
    solo: t.solo,
    arm: t.arm,
    mixer: { volume, panning, sends },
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
    ...(clipSlots.some((s) => s.clip !== null) ? { clipSlots } : {}),
    devices,
  };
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
    tracks.push(await snapshotTrack(t, "regular"));
  }
  for (const rt of song.returnTracks) {
    tracks.push(await snapshotTrack(rt, "return"));
  }
  tracks.push(await snapshotTrack(song.mainTrack, "main"));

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
): Promise<{
  restoredTracks: number;
  restoredClips: number;
  restoredSessionClips: number;
  restoredParams: number;
  restoredCuePoints: number;
  skippedTracks: string[];
}> {
  const song = host.song;
  song.tempo = snap.tempo;

  let restoredTracks = 0;
  let restoredClips = 0;
  let restoredSessionClips = 0;
  let restoredParams = 0;
  let restoredCuePoints = 0;
  const skippedTracks: string[] = [];
  const matchedTrackIds = new Set<string>();

  for (const tSnap of snap.tracks) {
    const group = tSnap.group ?? "regular";
    const pool: LiveTrack[] =
      group === "main"
        ? [song.mainTrack]
        : group === "return"
          ? song.returnTracks
          : song.tracks;

    // Match by handleId first; only fall back to name if that surviving track wasn't already matched!
    const track: LiveTrack | undefined =
      pool.find((t) => t.handleId === tSnap.handleId && !matchedTrackIds.has(t.handleId)) ??
      pool.find(
        (t) =>
          t.name === tSnap.name &&
          t.kind === tSnap.kind &&
          !matchedTrackIds.has(t.handleId),
      );

    if (!track) {
      skippedTracks.push(tSnap.name);
      continue;
    }
    matchedTrackIds.add(track.handleId);

    if (group !== "main") {
      track.name = tSnap.name;
    }
    track.mute = tSnap.mute;
    track.solo = tSnap.solo;
    if (track.kind !== "other") {
      track.arm = tSnap.arm;
    }
    restoredTracks++;

    // Restore mixer parameters
    if (tSnap.mixer) {
      try {
        await track.mixer.volume.setValue(
          Math.max(track.mixer.volume.min, Math.min(track.mixer.volume.max, tSnap.mixer.volume)),
        );
        await track.mixer.panning.setValue(
          Math.max(track.mixer.panning.min, Math.min(track.mixer.panning.max, tSnap.mixer.panning)),
        );
        for (let i = 0; i < Math.min(track.mixer.sends.length, tSnap.mixer.sends.length); i++) {
          const send = track.mixer.sends[i]!;
          await send.setValue(Math.max(send.min, Math.min(send.max, tSnap.mixer.sends[i]!)));
        }
      } catch {
        // Ignore read-only mixer parameters
      }
    }

    // Restore device parameter values (match by handleId or index+name)
    const matchedDevIds = new Set<string>();
    for (let di = 0; di < tSnap.devices.length; di++) {
      const dSnap = tSnap.devices[di]!;
      const dev =
        track.devices.find((d) => dSnap.handleId && d.handleId === dSnap.handleId && !matchedDevIds.has(d.handleId)) ??
        (track.devices[di]?.name === dSnap.name && !matchedDevIds.has(track.devices[di]!.handleId)
          ? track.devices[di]
          : track.devices.find((d) => d.name === dSnap.name && !matchedDevIds.has(d.handleId)));
      if (!dev) continue;
      matchedDevIds.add(dev.handleId);

      for (const pSnap of dSnap.params) {
        const param = dev.parameters.find((p) => p.name === pSnap.name);
        if (!param) continue;
        try {
          await param.setValue(Math.max(param.min, Math.min(param.max, pSnap.value)));
          restoredParams++;
        } catch {
          // ignore read-only param
        }
      }
    }

    // Restore MIDI arrangement clips non-destructively: capture existing list, create replacements, then delete old ones
    if (track.kind === "midi" && track.createMidiClip) {
      const previousClips = [...track.arrangementClips].filter((c) => c.kind === "midi");
      const createdNew: LiveMidiClip[] = [];
      try {
        for (const cSnap of tSnap.arrangementClips) {
          const clip = await track.createMidiClip(cSnap.startTime, cSnap.duration);
          clip.name = cSnap.name;
          clip.color = cSnap.color;
          clip.looping = cSnap.looping;
          clip.muted = cSnap.muted;
          clip.notes = cSnap.notes.map((n) => ({ ...n }));
          createdNew.push(clip);
          restoredClips++;
        }
        for (const oldClip of previousClips) {
          await track.deleteClip(oldClip);
        }
      } catch (err) {
        // Roll back newly created clips so existing clips are preserved intact
        for (const nc of createdNew) {
          try {
            await track.deleteClip(nc);
          } catch {
            // ignore
          }
        }
        throw err;
      }
    }

    // Restore Session View MIDI clipSlots if recorded
    if (track.kind === "midi" && tSnap.clipSlots) {
      for (const slotSnap of tSnap.clipSlots) {
        const slot = track.clipSlots[slotSnap.slotIndex];
        if (!slot) continue;
        if (slot.clip) {
          await slot.deleteClip();
        }
        if (slotSnap.clip) {
          const sc = await slot.createMidiClip(Math.max(0.25, slotSnap.clip.duration));
          sc.name = slotSnap.clip.name;
          sc.color = slotSnap.clip.color;
          sc.looping = slotSnap.clip.looping;
          sc.muted = slotSnap.clip.muted;
          sc.notes = slotSnap.clip.notes.map((n) => ({ ...n }));
          restoredSessionClips++;
        }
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
    restoredCuePoints++;
  }

  return {
    restoredTracks,
    restoredClips,
    restoredSessionClips,
    restoredParams,
    restoredCuePoints,
    skippedTracks,
  };
}

export interface MixABTrackState {
  handleId: string;
  name: string;
  mute: boolean;
  solo: boolean;
  volume: number;
  panning: number;
  sends: number[];
  devices: Array<{
    handleId: string;
    name: string;
    params: Array<{ name: string; value: number }>;
  }>;
}

export interface MixABState {
  label: string;
  capturedAt: string;
  tracks: MixABTrackState[];
}

export async function captureMixABState(host: LiveHost, label = "State"): Promise<MixABState> {
  const all = [...host.song.tracks, ...host.song.returnTracks, host.song.mainTrack];
  const tracks: MixABTrackState[] = [];
  for (const t of all) {
    const devices = await Promise.all(
      t.devices.map(async (d) => ({
        handleId: d.handleId,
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
      mute: t.mute,
      solo: t.solo,
      volume: await t.mixer.volume.getValue(),
      panning: await t.mixer.panning.getValue(),
      sends: await Promise.all(t.mixer.sends.map((s) => s.getValue())),
      devices,
    });
  }
  return { label, capturedAt: new Date().toISOString(), tracks };
}

export async function applyMixABState(
  host: LiveHost,
  state: MixABState,
): Promise<{ appliedTracks: number; appliedParams: number }> {
  const all = [...host.song.tracks, ...host.song.returnTracks, host.song.mainTrack];
  let appliedTracks = 0;
  let appliedParams = 0;

  for (const ts of state.tracks) {
    const trk = all.find((t) => t.handleId === ts.handleId) ?? all.find((t) => t.name === ts.name);
    if (!trk) continue;
    trk.mute = ts.mute;
    trk.solo = ts.solo;
    await trk.mixer.volume.setValue(Math.max(trk.mixer.volume.min, Math.min(trk.mixer.volume.max, ts.volume)));
    await trk.mixer.panning.setValue(Math.max(trk.mixer.panning.min, Math.min(trk.mixer.panning.max, ts.panning)));
    for (let i = 0; i < Math.min(trk.mixer.sends.length, ts.sends.length); i++) {
      const s = trk.mixer.sends[i]!;
      await s.setValue(Math.max(s.min, Math.min(s.max, ts.sends[i]!)));
    }
    for (const dSnap of ts.devices) {
      const dev =
        trk.devices.find((d) => d.handleId === dSnap.handleId) ??
        trk.devices.find((d) => d.name === dSnap.name);
      if (!dev) continue;
      for (const pSnap of dSnap.params) {
        const param = dev.parameters.find((p) => p.name === pSnap.name);
        if (!param) continue;
        try {
          await param.setValue(Math.max(param.min, Math.min(param.max, pSnap.value)));
          appliedParams++;
        } catch {
          // ignore read-only param
        }
      }
    }
    appliedTracks++;
  }
  return { appliedTracks, appliedParams };
}

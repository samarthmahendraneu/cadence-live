import { analyzeWavFile } from "../core/audio/wav-analyzer.js";
import { encodeMidiFile } from "../core/midi/smf.js";
import { clipColorForTrack, type MidiNote } from "../core/music/theory.js";
import { runMelodyValidators } from "../core/music/validators.js";
import type { SnapshotStore } from "../core/snapshots/store.js";
import type { LiveAudioClip, LiveHost, LiveMidiClip } from "../live/adapter.js";
import { buildSessionContext, getSongTimeSignature, isDrumTrack } from "../live/context-builder.js";
import { captureSessionSnapshot, restoreSessionSnapshot } from "../live/mutations.js";
import type { AuthScope } from "./mcp-handler.js";

export interface RestResponse {
  status: number;
  contentType?: string;
  body: unknown;
}

export async function handleRestRequest(opts: {
  method: string;
  pathname: string;
  body: Record<string, unknown>;
  host: LiveHost;
  snapshots: SnapshotStore;
  scope: AuthScope;
}): Promise<RestResponse> {
  const { method, pathname, body, host, snapshots, scope } = opts;
  const song = host.song;

  const requireAdmin = (): RestResponse | null => {
    if (scope !== "admin") {
      return { status: 403, body: { error: "Forbidden: read-only token cannot perform write operations" } };
    }
    return null;
  };

  if (method === "GET" && pathname === "/api/v1/session") {
    return {
      status: 200,
      body: {
        tempo: song.tempo,
        timeSignature: getSongTimeSignature(song),
        scaleMode: song.scaleMode,
        scaleName: song.scaleName,
        rootNote: song.rootNote,
        trackCount: song.tracks.length,
        cuePoints: song.cuePoints.map((cp) => ({ handleId: cp.handleId, name: cp.name, time: cp.time })),
        overview: buildSessionContext(song),
      },
    };
  }

  if (method === "GET" && pathname === "/api/v1/tracks") {
    return {
      status: 200,
      body: {
        tracks: song.tracks.map((t) => ({
          handleId: t.handleId,
          name: t.name,
          kind: t.kind,
          isDrum: isDrumTrack(t),
          mute: t.mute,
          solo: t.solo,
          arm: t.arm,
          devices: t.devices.map((d) => ({ handleId: d.handleId, name: d.name, kind: d.kind })),
          clips: t.arrangementClips.map((c) => ({
            handleId: c.handleId,
            name: c.name,
            kind: c.kind,
            startTime: c.startTime,
            duration: c.duration,
          })),
        })),
      },
    };
  }

  if (method === "POST" && pathname === "/api/v1/tracks") {
    const denied = requireAdmin();
    if (denied) return denied;
    const kind = body.kind === "audio" ? "audio" : "midi";
    const track = kind === "audio" ? await song.createAudioTrack() : await song.createMidiTrack();
    if (typeof body.name === "string" && body.name.trim()) track.name = body.name.trim();
    if (typeof body.instrument === "string" && body.instrument.trim()) {
      await track.insertDevice(body.instrument.trim(), 0);
    }
    return { status: 201, body: { handleId: track.handleId, name: track.name, kind: track.kind } };
  }

  const clipsMatch = pathname.match(/^\/api\/v1\/tracks\/([^/]+)\/clips$/);
  if (clipsMatch) {
    const trackId = decodeURIComponent(clipsMatch[1]!);
    const track = song.tracks.find((t) => t.handleId === trackId);
    if (!track) return { status: 404, body: { error: `Track "${trackId}" not found` } };

    if (method === "GET") {
      return {
        status: 200,
        body: {
          clips: track.arrangementClips.map((c) => ({
            handleId: c.handleId,
            name: c.name,
            kind: c.kind,
            startTime: c.startTime,
            duration: c.duration,
            notes: c.kind === "midi" ? (c as LiveMidiClip).notes : undefined,
          })),
        },
      };
    }

    if (method === "POST") {
      const denied = requireAdmin();
      if (denied) return denied;
      if (!track.createMidiClip) return { status: 400, body: { error: "Track is not a MIDI track" } };

      const rawStart = body.startTime !== undefined ? Number(body.startTime) : 0;
      const rawDur = body.duration !== undefined ? Number(body.duration) : 16;
      if (!Number.isFinite(rawStart) || !Number.isFinite(rawDur)) {
        return { status: 400, body: { error: "startTime and duration must be finite numbers" } };
      }
      await captureSessionSnapshot(host, snapshots, "rest:create_clip", `Before REST clip on "${track.name}"`);
      const startTime = Math.max(0, rawStart);
      const duration = Math.max(0.25, rawDur);
      const rawNotes = (Array.isArray(body.notes) ? body.notes : []) as MidiNote[];
      const drum = isDrumTrack(track);
      const notes =
        drum || body.validateScale === false
          ? rawNotes
          : runMelodyValidators(rawNotes, {
              scaleMode: song.scaleMode,
              scaleName: song.scaleName,
              rootNote: song.rootNote,
              scaleIntervals: song.scaleIntervals,
              timeSignature: getSongTimeSignature(song),
              clipDuration: duration,
            }).notes;

      const clip = await track.createMidiClip(startTime, duration);
      if (typeof body.name === "string" && body.name.trim()) clip.name = body.name.trim();
      clip.notes = notes;
      clip.color = clipColorForTrack(track.name, drum);
      return { status: 201, body: { handleId: clip.handleId, name: clip.name, noteCount: clip.notes.length } };
    }
  }

  const audioMatch = pathname.match(/^\/api\/v1\/tracks\/([^/]+)\/audio-analysis$/);
  if (method === "GET" && audioMatch) {
    const trackId = decodeURIComponent(audioMatch[1]!);
    const track = song.tracks.find((t) => t.handleId === trackId);
    if (!track || track.kind !== "audio") {
      return { status: 404, body: { error: `Audio track "${trackId}" not found` } };
    }
    const first = track.arrangementClips[0];
    if (!first) return { status: 400, body: { error: "Audio track has no clips" } };
    try {
      const wavPath = await host.resources.renderPreFxAudio(track, first.startTime, first.endTime);
      return { status: 200, body: analyzeWavFile(wavPath, song.tempo) };
    } catch (err) {
      const ac = first as LiveAudioClip;
      if (ac.filePath) return { status: 200, body: analyzeWavFile(ac.filePath, song.tempo) };
      return { status: 500, body: { error: (err as Error).message } };
    }
  }

  if (method === "GET" && pathname === "/api/v1/mixer") {
    const all = [...song.tracks, ...song.returnTracks, song.mainTrack];
    const mixer = await Promise.all(
      all.map(async (t) => ({
        handleId: t.handleId,
        name: t.name,
        kind: t.kind,
        volume: await t.mixer.volume.getValue(),
        panning: await t.mixer.panning.getValue(),
        sends: await Promise.all(t.mixer.sends.map((s) => s.getValue())),
      })),
    );
    return { status: 200, body: { mixer } };
  }

  const mixerMatch = pathname.match(/^\/api\/v1\/mixer\/([^/]+)$/);
  if (method === "POST" && mixerMatch) {
    const denied = requireAdmin();
    if (denied) return denied;
    const trackId = decodeURIComponent(mixerMatch[1]!);
    const all = [...song.tracks, ...song.returnTracks, song.mainTrack];
    const track = all.find((t) => t.handleId === trackId);
    if (!track) return { status: 404, body: { error: `Track "${trackId}" not found` } };
    if (body.volume !== undefined) {
      const v = Number(body.volume);
      if (!Number.isFinite(v)) return { status: 400, body: { error: "volume must be finite" } };
      await track.mixer.volume.setValue(v);
    }
    if (body.panning !== undefined) {
      const p = Number(body.panning);
      if (!Number.isFinite(p)) return { status: 400, body: { error: "panning must be finite" } };
      await track.mixer.panning.setValue(p);
    }
    if (body.sendA !== undefined && track.mixer.sends[0]) {
      const s = Number(body.sendA);
      if (!Number.isFinite(s)) return { status: 400, body: { error: "sendA must be finite" } };
      await track.mixer.sends[0].setValue(s);
    }
    return {
      status: 200,
      body: {
        handleId: track.handleId,
        volume: await track.mixer.volume.getValue(),
        panning: await track.mixer.panning.getValue(),
      },
    };
  }

  if (method === "GET" && pathname === "/api/v1/cue-points") {
    return {
      status: 200,
      body: { cuePoints: song.cuePoints.map((cp) => ({ handleId: cp.handleId, name: cp.name, time: cp.time })) },
    };
  }

  if (method === "POST" && pathname === "/api/v1/cue-points") {
    const denied = requireAdmin();
    if (denied) return denied;
    const rawTime = body.time !== undefined ? Number(body.time) : 0;
    if (!Number.isFinite(rawTime)) return { status: 400, body: { error: "time must be finite" } };
    const cp = await song.createCuePoint(Math.max(0, rawTime));
    cp.name = String(body.name ?? "Marker");
    return { status: 201, body: { handleId: cp.handleId, name: cp.name, time: cp.time } };
  }

  if (method === "GET" && pathname === "/api/v1/snapshots") {
    return { status: 200, body: { snapshots: snapshots.list() } };
  }

  const restoreMatch = pathname.match(/^\/api\/v1\/snapshots\/([^/]+)\/restore$/);
  if (method === "POST" && restoreMatch) {
    const denied = requireAdmin();
    if (denied) return denied;
    const snapId = decodeURIComponent(restoreMatch[1]!);
    const snap = snapshots.get(snapId);
    if (!snap) return { status: 404, body: { error: `Snapshot "${snapId}" not found` } };
    const result = await restoreSessionSnapshot(host, snap);
    return { status: 200, body: result };
  }

  const midiExportMatch = pathname.match(/^\/api\/v1\/clips\/([^/]+)\/([^/]+)\/midi$/);
  if (method === "GET" && midiExportMatch) {
    const trackId = decodeURIComponent(midiExportMatch[1]!);
    const clipId = decodeURIComponent(midiExportMatch[2]!);
    const track = song.tracks.find((t) => t.handleId === trackId);
    if (!track) return { status: 404, body: { error: "Track not found" } };
    const clip = track.arrangementClips.find((c) => c.handleId === clipId);
    if (!clip || clip.kind !== "midi") return { status: 404, body: { error: "MIDI clip not found" } };
    const mc = clip as LiveMidiClip;
    const bytes = encodeMidiFile({
      notes: mc.notes,
      bpm: song.tempo,
      timeSignature: getSongTimeSignature(song),
      trackName: mc.name,
    });
    return { status: 200, contentType: "audio/midi", body: bytes };
  }

  return { status: 404, body: { error: `Unknown endpoint: ${method} ${pathname}` } };
}

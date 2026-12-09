import { analyzeWavFile } from "../core/audio/wav-analyzer.js";
import { encodeMidiFile } from "../core/midi/smf.js";
import { clipColorForTrack, inferTrackRole, type MidiNote } from "../core/music/theory.js";
import { runMelodyValidators } from "../core/music/validators.js";
import type { SnapshotStore } from "../core/snapshots/store.js";
import type { LiveAudioClip, LiveHost, LiveMidiClip } from "../live/adapter.js";
import {
  buildSessionContext,
  getSongTimeSignature,
  isDrumTrack,
} from "../live/context-builder.js";
import {
  applyDeviceParamChanges,
  captureSessionSnapshot,
  readDeviceParamsSnapshot,
  restoreSessionSnapshot,
  type ParamChange,
} from "../live/mutations.js";

export type AuthScope = "admin" | "readonly";

interface McpToolSpec {
  name: string;
  description: string;
  readOnly: boolean;
  inputSchema: Record<string, unknown>;
  execute: (args: Record<string, unknown>, ctx: McpContext) => Promise<unknown>;
}

export interface McpContext {
  host: LiveHost;
  snapshots: SnapshotStore;
  scope: AuthScope;
}

const TOOLS: McpToolSpec[] = [
  {
    name: "get_session_overview",
    description: "Read the current Ableton Live session tempo, time signature, key/scale, tracks, clips, and cue points.",
    readOnly: true,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    execute: async (_args, { host }) => ({
      tempo: host.song.tempo,
      timeSignature: getSongTimeSignature(host.song),
      scaleMode: host.song.scaleMode,
      scaleName: host.song.scaleName,
      rootNote: host.song.rootNote,
      overview: buildSessionContext(host.song),
    }),
  },
  {
    name: "list_tracks",
    description: "List all tracks (MIDI, Audio, Return, Main) with IDs, mute/solo/arm state, devices, and clip counts.",
    readOnly: true,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    execute: async (_args, { host }) => {
      const mapTrack = (t: (typeof host.song.tracks)[number], group: string) => ({
        group,
        handleId: t.handleId,
        name: t.name,
        kind: t.kind,
        isDrum: isDrumTrack(t),
        mute: t.mute,
        solo: t.solo,
        arm: t.arm,
        devices: t.devices.map((d) => ({ handleId: d.handleId, name: d.name, kind: d.kind })),
        arrangementClips: t.arrangementClips.map((c) => ({
          handleId: c.handleId,
          name: c.name,
          kind: c.kind,
          startTime: c.startTime,
          duration: c.duration,
        })),
      });
      return {
        tracks: host.song.tracks.map((t) => mapTrack(t, "regular")),
        returnTracks: host.song.returnTracks.map((t) => mapTrack(t, "return")),
        mainTrack: mapTrack(host.song.mainTrack, "main"),
      };
    },
  },
  {
    name: "get_clip_notes",
    description: "Read all MIDI notes of an arrangement clip by track_id and clip_id.",
    readOnly: true,
    inputSchema: {
      type: "object",
      required: ["track_id", "clip_id"],
      properties: {
        track_id: { type: "string" },
        clip_id: { type: "string" },
      },
    },
    execute: async (args, { host }) => {
      const track = host.song.tracks.find((t) => t.handleId === String(args.track_id));
      if (!track) throw new Error(`Track "${args.track_id}" not found`);
      const clip = track.arrangementClips.find((c) => c.handleId === String(args.clip_id));
      if (!clip || clip.kind !== "midi") throw new Error(`MIDI clip "${args.clip_id}" not found`);
      const mc = clip as LiveMidiClip;
      return { handleId: mc.handleId, name: mc.name, startTime: mc.startTime, duration: mc.duration, notes: mc.notes };
    },
  },
  {
    name: "get_device_params",
    description: "Read all parameters and ranges for devices on a track (regular, return, or main).",
    readOnly: true,
    inputSchema: {
      type: "object",
      required: ["track_id"],
      properties: { track_id: { type: "string" } },
    },
    execute: async (args, { host }) => {
      const all = [...host.song.tracks, ...host.song.returnTracks, host.song.mainTrack];
      const track = all.find((t) => t.handleId === String(args.track_id));
      if (!track) throw new Error(`Track "${args.track_id}" not found`);
      const devices = await Promise.all(
        track.devices.map(async (d) => ({
          handleId: d.handleId,
          name: d.name,
          kind: d.kind,
          params: await readDeviceParamsSnapshot(d),
        })),
      );
      return { trackName: track.name, devices };
    },
  },
  {
    name: "get_mixer_state",
    description: "Read volume, panning, and sends across all tracks, return tracks, and Main.",
    readOnly: true,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    execute: async (_args, { host }) => {
      const all = [...host.song.tracks, ...host.song.returnTracks, host.song.mainTrack];
      const items = await Promise.all(
        all.map(async (t) => ({
          handleId: t.handleId,
          name: t.name,
          kind: t.kind,
          volume: await t.mixer.volume.getValue(),
          panning: await t.mixer.panning.getValue(),
          sends: await Promise.all(t.mixer.sends.map((s) => s.getValue())),
        })),
      );
      return { mixer: items };
    },
  },
  {
    name: "analyze_audio_track",
    description: "Render pre-FX audio for an AudioTrack and return RMS dBFS, Peak dBFS, Crest Factor, clipping, 3-band balance, and beat-aligned transients.",
    readOnly: true,
    inputSchema: {
      type: "object",
      required: ["track_id"],
      properties: {
        track_id: { type: "string" },
        start_beat: { type: "number" },
        end_beat: { type: "number" },
      },
    },
    execute: async (args, { host }) => {
      const track = host.song.tracks.find((t) => t.handleId === String(args.track_id));
      if (!track || track.kind !== "audio") throw new Error(`AudioTrack "${args.track_id}" not found`);
      const firstClip = track.arrangementClips[0];
      const start = args.start_beat !== undefined ? Number(args.start_beat) : (firstClip?.startTime ?? 0);
      const end = args.end_beat !== undefined ? Number(args.end_beat) : (firstClip?.endTime ?? start + 16);
      try {
        const wavPath = await host.resources.renderPreFxAudio(track, start, end);
        return analyzeWavFile(wavPath, host.song.tempo);
      } catch (err) {
        const ac = firstClip as LiveAudioClip | undefined;
        if (ac?.filePath) return analyzeWavFile(ac.filePath, host.song.tempo);
        throw err;
      }
    },
  },
  {
    name: "list_cue_points",
    description: "List arrangement cue points.",
    readOnly: true,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    execute: async (_args, { host }) => ({
      cuePoints: host.song.cuePoints.map((cp) => ({ handleId: cp.handleId, name: cp.name, time: cp.time })),
    }),
  },
  {
    name: "list_snapshots",
    description: "List saved Cadence session snapshots.",
    readOnly: true,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    execute: async (_args, { snapshots }) => ({ snapshots: snapshots.list() }),
  },
  {
    name: "export_clip_midi_base64",
    description: "Export a MIDI clip as a Standard MIDI File (.mid) encoded in base64.",
    readOnly: true,
    inputSchema: {
      type: "object",
      required: ["track_id", "clip_id"],
      properties: { track_id: { type: "string" }, clip_id: { type: "string" } },
    },
    execute: async (args, { host }) => {
      const track = host.song.tracks.find((t) => t.handleId === String(args.track_id));
      if (!track) throw new Error(`Track "${args.track_id}" not found`);
      const clip = track.arrangementClips.find((c) => c.handleId === String(args.clip_id));
      if (!clip || clip.kind !== "midi") throw new Error(`MIDI clip "${args.clip_id}" not found`);
      const mc = clip as LiveMidiClip;
      const buf = encodeMidiFile({
        notes: mc.notes,
        bpm: host.song.tempo,
        timeSignature: getSongTimeSignature(host.song),
        trackName: mc.name,
      });
      const safeName = (mc.name || "clip").replace(/[^a-zA-Z0-9_-]+/g, "_").replace(/^_+|_+$/g, "") || "clip";
      return { filename: `${safeName}.mid`, byteLength: buf.length, base64: buf.toString("base64") };
    },
  },
  {
    name: "set_tempo",
    description: "Set song tempo in BPM (20–400).",
    readOnly: false,
    inputSchema: {
      type: "object",
      required: ["tempo"],
      properties: { tempo: { type: "number" } },
    },
    execute: async (args, { host }) => {
      const rawTempo = Number(args.tempo);
      if (!Number.isFinite(rawTempo)) throw new Error("tempo must be a finite number");
      const bpm = Math.max(20, Math.min(400, rawTempo));
      host.song.tempo = bpm;
      return { tempo: host.song.tempo };
    },
  },
  {
    name: "create_midi_track",
    description: "Create a new MIDI track in the Live Set.",
    readOnly: false,
    inputSchema: {
      type: "object",
      properties: { name: { type: "string" }, instrument: { type: "string" } },
    },
    execute: async (args, { host, snapshots }) => {
      await captureSessionSnapshot(host, snapshots, "mcp:create_midi_track", "Before creating MIDI track");
      const track = await host.song.createMidiTrack();
      if (typeof args.name === "string" && args.name.trim()) track.name = args.name.trim();
      if (typeof args.instrument === "string" && args.instrument.trim()) {
        await track.insertDevice(args.instrument.trim(), 0);
      }
      return { handleId: track.handleId, name: track.name, devices: track.devices.map((d) => d.name) };
    },
  },
  {
    name: "create_audio_track",
    description: "Create a new Audio track in the Live Set.",
    readOnly: false,
    inputSchema: {
      type: "object",
      properties: { name: { type: "string" } },
    },
    execute: async (args, { host }) => {
      const track = await host.song.createAudioTrack();
      if (typeof args.name === "string" && args.name.trim()) track.name = args.name.trim();
      return { handleId: track.handleId, name: track.name };
    },
  },
  {
    name: "create_midi_clip",
    description: "Create a MIDI clip on a MIDI track with validated notes.",
    readOnly: false,
    inputSchema: {
      type: "object",
      required: ["track_id", "start_beat", "duration_beats", "notes"],
      properties: {
        track_id: { type: "string" },
        name: { type: "string" },
        start_beat: { type: "number" },
        duration_beats: { type: "number" },
        notes: {
          type: "array",
          items: {
            type: "object",
            required: ["pitch", "startTime", "duration"],
            properties: {
              pitch: { type: "number" },
              startTime: { type: "number" },
              duration: { type: "number" },
              velocity: { type: "number" },
              muted: { type: "boolean" },
            },
          },
        },
        validate_scale: { type: "boolean" },
      },
    },
    execute: async (args, { host, snapshots }) => {
      const track = host.song.tracks.find((t) => t.handleId === String(args.track_id));
      if (!track || !track.createMidiClip) throw new Error(`MIDI track "${args.track_id}" not found`);
      const rawStart = Number(args.start_beat);
      const rawDur = Number(args.duration_beats);
      if (!Number.isFinite(rawStart) || !Number.isFinite(rawDur)) {
        throw new Error("start_beat and duration_beats must be finite numbers");
      }
      if (!Array.isArray(args.notes)) throw new Error("notes must be an array");
      await captureSessionSnapshot(host, snapshots, "mcp:create_midi_clip", `Before clip on "${track.name}"`);

      const start = Math.max(0, rawStart);
      const dur = Math.max(0.25, rawDur);
      const rawNotes = args.notes as MidiNote[];
      const drum = isDrumTrack(track);
      const role = inferTrackRole(track.name, drum);
      const finalNotes =
        drum || args.validate_scale === false
          ? rawNotes
          : runMelodyValidators(rawNotes, {
              scaleMode: host.song.scaleMode,
              scaleName: host.song.scaleName,
              rootNote: host.song.rootNote,
              scaleIntervals: host.song.scaleIntervals,
              timeSignature: getSongTimeSignature(host.song),
              clipDuration: dur,
              maxOnsetsPerBar: role === "chords" ? 16 : role === "bass" ? 10 : 8,
            }).notes;

      const clip = await track.createMidiClip(start, dur);
      if (typeof args.name === "string" && args.name.trim()) clip.name = args.name.trim();
      clip.notes = finalNotes;
      clip.color = clipColorForTrack(track.name, drum);
      return { handleId: clip.handleId, name: clip.name, noteCount: clip.notes.length };
    },
  },
  {
    name: "create_take_lane_clip",
    description: "Create a new Take Lane on a track and write a MIDI take clip.",
    readOnly: false,
    inputSchema: {
      type: "object",
      required: ["track_id", "start_beat", "duration_beats", "notes"],
      properties: {
        track_id: { type: "string" },
        lane_name: { type: "string" },
        start_beat: { type: "number" },
        duration_beats: { type: "number" },
        notes: {
          type: "array",
          items: {
            type: "object",
            required: ["pitch", "startTime", "duration"],
            properties: {
              pitch: { type: "number" },
              startTime: { type: "number" },
              duration: { type: "number" },
              velocity: { type: "number" },
              muted: { type: "boolean" },
            },
          },
        },
      },
    },
    execute: async (args, { host }) => {
      const track = host.song.tracks.find((t) => t.handleId === String(args.track_id));
      if (!track) throw new Error(`Track "${args.track_id}" not found`);
      const rawStart = Number(args.start_beat);
      const rawDur = Number(args.duration_beats);
      if (!Number.isFinite(rawStart) || !Number.isFinite(rawDur)) {
        throw new Error("start_beat and duration_beats must be finite numbers");
      }
      if (!Array.isArray(args.notes)) throw new Error("notes must be an array");
      const lane = await track.createTakeLane();
      if (typeof args.lane_name === "string" && args.lane_name.trim()) lane.name = args.lane_name.trim();
      const clip = await lane.createMidiClip(Math.max(0, rawStart), Math.max(0.25, rawDur));
      clip.notes = (args.notes as MidiNote[]).filter(
        (n) => n && Number.isFinite(n.pitch) && Number.isFinite(n.startTime) && Number.isFinite(n.duration),
      );
      return { laneId: lane.handleId, laneName: lane.name, clipId: clip.handleId, noteCount: clip.notes.length };
    },
  },
  {
    name: "insert_device",
    description: "Insert a built-in Ableton Live device onto a track.",
    readOnly: false,
    inputSchema: {
      type: "object",
      required: ["track_id", "device_name"],
      properties: {
        track_id: { type: "string" },
        device_name: { type: "string" },
        index: { type: "number" },
      },
    },
    execute: async (args, { host }) => {
      const all = [...host.song.tracks, ...host.song.returnTracks, host.song.mainTrack];
      const track = all.find((t) => t.handleId === String(args.track_id));
      if (!track) throw new Error(`Track "${args.track_id}" not found`);
      const idx =
        args.index === undefined || !Number.isFinite(Number(args.index)) || Number(args.index) < 0
          ? track.devices.length
          : Math.round(Number(args.index));
      const dev = await track.insertDevice(String(args.device_name), idx);
      return { handleId: dev.handleId, name: dev.name };
    },
  },
  {
    name: "set_device_params",
    description: "Adjust parameters on devices in a track chain.",
    readOnly: false,
    inputSchema: {
      type: "object",
      required: ["track_id", "changes"],
      properties: {
        track_id: { type: "string" },
        changes: {
          type: "array",
          items: {
            type: "object",
            required: ["device_name", "param_name", "value"],
            properties: {
              device_name: { type: "string" },
              param_name: { type: "string" },
              value: { type: "number" },
            },
          },
        },
      },
    },
    execute: async (args, { host }) => {
      const all = [...host.song.tracks, ...host.song.returnTracks, host.song.mainTrack];
      const track = all.find((t) => t.handleId === String(args.track_id));
      if (!track) throw new Error(`Track "${args.track_id}" not found`);
      if (!Array.isArray(args.changes)) throw new Error("changes must be an array");
      return applyDeviceParamChanges(args.changes as ParamChange[], track.devices);
    },
  },
  {
    name: "set_mixer",
    description: "Update mixer volume, panning, or send_a on any track.",
    readOnly: false,
    inputSchema: {
      type: "object",
      required: ["track_id"],
      properties: {
        track_id: { type: "string" },
        volume: { type: "number" },
        panning: { type: "number" },
        send_a: { type: "number" },
      },
    },
    execute: async (args, { host }) => {
      const all = [...host.song.tracks, ...host.song.returnTracks, host.song.mainTrack];
      const track = all.find((t) => t.handleId === String(args.track_id));
      if (!track) throw new Error(`Track "${args.track_id}" not found`);
      if (args.volume !== undefined) {
        const v = Number(args.volume);
        if (!Number.isFinite(v)) throw new Error("volume must be finite");
        await track.mixer.volume.setValue(v);
      }
      if (args.panning !== undefined) {
        const p = Number(args.panning);
        if (!Number.isFinite(p)) throw new Error("panning must be finite");
        await track.mixer.panning.setValue(p);
      }
      if (args.send_a !== undefined && track.mixer.sends[0]) {
        const s = Number(args.send_a);
        if (!Number.isFinite(s)) throw new Error("send_a must be finite");
        await track.mixer.sends[0].setValue(s);
      }
      return {
        volume: await track.mixer.volume.getValue(),
        panning: await track.mixer.panning.getValue(),
      };
    },
  },
  {
    name: "create_cue_point",
    description: "Create a named Cue Point at a beat position in the arrangement.",
    readOnly: false,
    inputSchema: {
      type: "object",
      required: ["time_beats", "name"],
      properties: { time_beats: { type: "number" }, name: { type: "string" } },
    },
    execute: async (args, { host }) => {
      const rawTime = Number(args.time_beats);
      if (!Number.isFinite(rawTime)) throw new Error("time_beats must be a finite number");
      const cp = await host.song.createCuePoint(Math.max(0, rawTime));
      cp.name = String(args.name ?? "");
      return { handleId: cp.handleId, name: cp.name, time: cp.time };
    },
  },
  {
    name: "restore_snapshot",
    description: "Restore a previously saved session snapshot by snapshot_id.",
    readOnly: false,
    inputSchema: {
      type: "object",
      required: ["snapshot_id"],
      properties: { snapshot_id: { type: "string" } },
    },
    execute: async (args, { host, snapshots }) => {
      const snap = snapshots.get(String(args.snapshot_id));
      if (!snap) throw new Error(`Snapshot "${args.snapshot_id}" not found`);
      return restoreSessionSnapshot(host, snap);
    },
  },
];

export interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

export async function handleMcpJsonRpc(
  req: JsonRpcRequest,
  ctx: McpContext,
): Promise<{ status: number; body: unknown | null }> {
  if (!req || req.jsonrpc !== "2.0" || typeof req.method !== "string") {
    return {
      status: 400,
      body: { jsonrpc: "2.0", id: req?.id ?? null, error: { code: -32600, message: "Invalid JSON-RPC 2.0 request" } },
    };
  }

  const id = req.id ?? null;

  // JSON-RPC 2.0 notifications (any request without an id) produce no body (202 Accepted)
  if (req.id === undefined) {
    return { status: 202, body: null };
  }

  switch (req.method) {
    case "initialize":
      return {
        status: 200,
        body: {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: "2025-03-26",
            capabilities: { tools: {}, resources: {} },
            serverInfo: { name: "cadence-live", version: "1.0.0" },
          },
        },
      };

    case "ping":
      return { status: 200, body: { jsonrpc: "2.0", id, result: {} } };

    case "tools/list": {
      const visible =
        ctx.scope === "readonly" ? TOOLS.filter((t) => t.readOnly) : TOOLS;
      return {
        status: 200,
        body: {
          jsonrpc: "2.0",
          id,
          result: {
            tools: visible.map((t) => ({
              name: t.name,
              description: t.description,
              inputSchema: t.inputSchema,
              annotations: { readOnlyHint: t.readOnly },
            })),
          },
        },
      };
    }

    case "tools/call": {
      const name = String(req.params?.name ?? "");
      const args = (req.params?.arguments as Record<string, unknown>) ?? {};
      const tool = TOOLS.find((t) => t.name === name);
      if (!tool) {
        return {
          status: 200,
          body: { jsonrpc: "2.0", id, error: { code: -32602, message: `Unknown tool: ${name}` } },
        };
      }
      if (!tool.readOnly && ctx.scope !== "admin") {
        return {
          status: 403,
          body: {
            jsonrpc: "2.0",
            id,
            error: { code: -32003, message: `Read-only token cannot invoke mutating tool "${name}"` },
          },
        };
      }
      try {
        const result = await tool.execute(args, ctx);
        return {
          status: 200,
          body: {
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
              isError: false,
            },
          },
        };
      } catch (err) {
        return {
          status: 200,
          body: {
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: (err as Error).message }],
              isError: true,
            },
          },
        };
      }
    }

    case "resources/list":
      return {
        status: 200,
        body: {
          jsonrpc: "2.0",
          id,
          result: {
            resources: [
              { uri: "cadence://session", name: "Session Overview", mimeType: "text/plain" },
              { uri: "cadence://tracks", name: "Tracks & Devices JSON", mimeType: "application/json" },
              { uri: "cadence://snapshots", name: "Saved Snapshots", mimeType: "application/json" },
            ],
          },
        },
      };

    case "resources/read": {
      const uri = String(req.params?.uri ?? "");
      if (uri === "cadence://session") {
        return {
          status: 200,
          body: {
            jsonrpc: "2.0",
            id,
            result: { contents: [{ uri, mimeType: "text/plain", text: buildSessionContext(ctx.host.song) }] },
          },
        };
      }
      if (uri === "cadence://tracks") {
        const listTool = TOOLS.find((t) => t.name === "list_tracks")!;
        const data = await listTool.execute({}, ctx);
        return {
          status: 200,
          body: {
            jsonrpc: "2.0",
            id,
            result: { contents: [{ uri, mimeType: "application/json", text: JSON.stringify(data, null, 2) }] },
          },
        };
      }
      if (uri === "cadence://snapshots") {
        return {
          status: 200,
          body: {
            jsonrpc: "2.0",
            id,
            result: {
              contents: [{ uri, mimeType: "application/json", text: JSON.stringify(ctx.snapshots.list(), null, 2) }],
            },
          },
        };
      }
      return {
        status: 200,
        body: { jsonrpc: "2.0", id, error: { code: -32602, message: `Resource not found: ${uri}` } },
      };
    }

    default:
      return {
        status: 200,
        body: { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${req.method}` } },
      };
  }
}

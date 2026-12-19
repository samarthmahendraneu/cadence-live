import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  captureLightState,
  diffSessionStates,
  formatSessionDiff,
  snapshotToLightState,
} from "../agent/session-diff.js";
import {
  captureAbletonAudio,
  captureReferenceAudio,
  isAudioTapInstalled,
} from "../core/audio/live-capture.js";
import { combineAuditionAudio, prepareSampleAudition, samplePreviewFormat } from "../core/audio/audition.js";
import { sliceWavFileToDirectory } from "../core/audio/slicer.js";
import {
  analyzeWavFile,
  compareWavAnalyses,
  detectTrackMasking,
  type WavAnalysis,
} from "../core/audio/wav-analyzer.js";
import { FxChainStore } from "../core/chains/store.js";
import type { CadenceConfig } from "../core/config.js";
import {
  loadLibraryIndex,
  rescanLibrary,
  searchDrumKits,
  searchPlugins,
  searchPresets,
  searchSamples,
  type PluginRole,
} from "../core/library/indexer.js";
import {
  formatStyleSkillMarkdown,
  researchMusicStyleOnline,
} from "../core/research/style-researcher.js";
import { SkillRegistry } from "../core/skills/registry.js";
import {
  decodeMidiFile,
  encodeMidiFile,
  encodeMultiTrackMidiFile,
} from "../core/midi/smf.js";
import { critiqueMidiClip } from "../core/music/critic.js";
import { compareMidiRegisters, transposeMidiOctaves } from "../core/music/register.js";
import {
  clipColorForTrack,
  DEFAULT_TIME_SIGNATURE,
  inferTrackRole,
  calculateSimplerTranspose,
  noteNameAndOctaveToMidi,
  noteNameToPitchClass,
  type MidiNote,
  type TrackRole,
} from "../core/music/theory.js";
import { runMelodyValidators } from "../core/music/validators.js";
import { assertPathInside } from "../core/security.js";
import type { SnapshotStore } from "../core/snapshots/store.js";
import { CADENCE_VERSION } from "../core/version.js";
import type { LiveAudioClip, LiveHost, LiveMidiClip, LiveSong, LiveTrack } from "../live/adapter.js";
import {
  buildSessionContext,
  getSongTimeSignature,
  isDrumTrack,
  readDrumPadMap,
  readSiblingMidi,
} from "../live/context-builder.js";
import { buildPadsIntoRack } from "../live/drum-kits.js";
import {
  auditionInstrumentCandidates,
  BROWSER_PRESET_CATEGORIES,
  INSTRUMENT_CATEGORIES,
} from "../live/instrument-audition.js";
import {
  applyDeviceParamChanges,
  applyMixABState,
  captureMixABState,
  captureSessionSnapshot,
  readDeviceParamsSnapshot,
  restoreSessionSnapshot,
  type MixABState,
  type ParamChange,
} from "../live/mutations.js";
import type { AbletonOscSidecar } from "../sidecar/osc-client.js";
import { createProvider, type LLMProvider } from "../providers/index.js";
import { supportsNativeAudioModel } from "../providers/openai-compat.js";

export type AuthScope = "admin" | "readonly";

export interface MixABController {
  current: "A" | "B";
  stateA: MixABState | null;
  stateB: MixABState | null;
}

export interface McpToolSpec {
  name: string;
  description: string;
  readOnly: boolean;
  compactInclude?: boolean;
  inputSchema: Record<string, unknown>;
  execute: (args: Record<string, unknown>, ctx: McpContext) => Promise<unknown>;
}

export interface McpContext {
  host: LiveHost;
  snapshots: SnapshotStore;
  scope: AuthScope;
  config?: Partial<CadenceConfig> & Pick<CadenceConfig, "allowWebFetch" | "webAllowlist" | "timeoutMs">;
  skills?: SkillRegistry;
  chains?: FxChainStore;
  osc?: AbletonOscSidecar;
  storageDir?: string;
  abState?: MixABController;
  providerOverride?: LLMProvider;
  inlineAudioForAgent?: boolean;
  signal?: AbortSignal;
  /** Optional progress hook invoked sequentially before and after each sub-action inside batch_actions */
  onBatchAction?: (ev: {
    phase: "start" | "end";
    index: number;
    total: number;
    tool: string;
    args: Record<string, unknown>;
    readOnly: boolean;
    ok?: boolean;
    durationMs?: number;
    error?: string;
    summary?: string;
  }) => void;
  /** Test hook for an Ableton audition without native audio capture. */
  _instrumentCaptureOverride?: Parameters<typeof captureAbletonAudio>[0]["_captureOverride"];
  /** Skip redundant per-tool full-session snapshots when caller already captured a pre-turn snapshot */
  skipPerToolSnapshot?: boolean;
  /** Test hook: override reference audio capture execution in unit tests */
  _referenceCaptureFn?: (req: {
    outPath: string;
    durationSec: number;
    processHint: string;
    excludeProcess?: string;
  }) => Promise<{ mode?: string }>;
}

const MIDI_NOTE_ITEM_SCHEMA = {
  type: "object",
  required: ["pitch", "startTime", "duration"],
  properties: {
    pitch: { type: "number" },
    startTime: { type: "number" },
    duration: { type: "number" },
    velocity: { type: "number" },
    muted: { type: "boolean" },
    probability: { type: "number" },
    velocityDeviation: { type: "number" },
    releaseVelocity: { type: "number" },
  },
};

const FIT_REGISTER_SCHEMA = {
  type: "boolean",
  description: "Compare whole-clip octaves and apply the best register for a generated bass, chord or melody part. Omit for deliberately specified pitches, drum pads and sample triggers.",
};

function findMidiClip(track: LiveTrack, clipId: string): { clip: LiveMidiClip; slotIndex?: number } {
  const arrangementClip = track.arrangementClips.find((clip) => clip.handleId === clipId);
  if (arrangementClip?.kind === "midi") return { clip: arrangementClip as LiveMidiClip };
  const slotIndex = track.clipSlots.findIndex((slot) => slot.clip?.handleId === clipId);
  const sessionClip = track.clipSlots[slotIndex]?.clip;
  if (sessionClip?.kind === "midi") return { clip: sessionClip as LiveMidiClip, slotIndex };
  throw new Error(`MIDI clip "${clipId}" not found on "${track.name}"`);
}

function prepareMidiWrite(
  args: Record<string, unknown>,
  song: LiveSong,
  track: LiveTrack,
  rawNotes: MidiNote[],
  timing: { startBeat: number; duration: number; slotIndex?: number },
) {
  const drum = isDrumTrack(track);
  const role = inferTrackRole(track.name, drum);
  let notes = rawNotes;
  if (Array.isArray(args.notes) && !drum && args.validate_scale !== false) {
    notes = runMelodyValidators(rawNotes, {
      scaleMode: song.scaleMode,
      scaleName: song.scaleName,
      rootNote: song.rootNote,
      scaleIntervals: song.scaleIntervals,
      timeSignature: getSongTimeSignature(song),
      clipDuration: timing.duration,
      role,
      slideMode: Boolean(args.slide_mode),
      allowBorrowedChords: Boolean(args.allow_borrowed_chords),
      maxOnsetsPerBar: role === "chords" || role === "bass" ? 16 : 8,
    }).notes;
  }

  let octaveShift: number | undefined;
  if (args.octave_shift !== undefined) {
    if (args.fit_register === true || Array.isArray(args.notes)) {
      throw new Error("Use octave_shift by itself to transpose existing MIDI notes.");
    }
    if (drum) throw new Error("Drum Rack notes address specific pads and cannot be shifted by octave.");
    if (typeof args.octave_shift !== "number" || !Number.isInteger(args.octave_shift) || Math.abs(args.octave_shift) > 10) {
      throw new Error("octave_shift must be an integer from -10 to 10.");
    }
    const shifted = transposeMidiOctaves(notes, args.octave_shift);
    if (!shifted) throw new Error("This octave shift would move notes outside MIDI pitches 0–127.");
    notes = shifted;
    octaveShift = args.octave_shift;
  } else if (args.fit_register === true) {
    octaveShift = 0;
    if (role !== "drums" && role !== "unknown") {
      const { siblingNotes } = readSiblingMidi(song, track.handleId, timing.startBeat, timing.duration, timing.slotIndex);
      octaveShift = compareMidiRegisters(notes, role, siblingNotes)?.recommendedOctaveShift ?? 0;
      if (octaveShift !== 0) notes = transposeMidiOctaves(notes, octaveShift) ?? notes;
    }
  }

  return { notes, drum, ...(octaveShift !== undefined ? { register: { octaveShift } } : {}) };
}

function getChainsStore(ctx: McpContext): FxChainStore {
  if (ctx.chains) return ctx.chains;
  if (ctx.storageDir) return new FxChainStore(ctx.storageDir);
  return new FxChainStore(path.dirname(ctx.snapshots.snapshotsDir));
}

function getSkillRegistry(ctx: McpContext): SkillRegistry {
  if (ctx.skills) return ctx.skills;
  if (ctx.storageDir) return new SkillRegistry(ctx.storageDir);
  return new SkillRegistry(path.dirname(ctx.snapshots.snapshotsDir));
}

function getAbController(ctx: McpContext): MixABController {
  if (!ctx.abState) {
    ctx.abState = { current: "A", stateA: null, stateB: null };
  }
  return ctx.abState;
}

function resolveRegularTrack(host: LiveHost, trackRef: unknown) {
  const ref = String(trackRef ?? "").trim();
  if (!ref) return undefined;
  const lower = ref.toLowerCase();
  const tracks = host.song.tracks;
  return (
    tracks.find((t) => t.handleId === ref) ??
    tracks.find((t) => t.name.toLowerCase() === lower) ??
    tracks.find((t) => t.name.toLowerCase().includes(lower))
  );
}

function resolveAnyTrack(host: LiveHost, trackRef: unknown) {
  const ref = String(trackRef ?? "").trim();
  if (!ref) return undefined;
  const lower = ref.toLowerCase();
  if (lower === "master" || lower === "main" || lower === "main track" || lower === "master track") {
    return host.song.mainTrack;
  }
  const all = [...host.song.tracks, ...host.song.returnTracks, host.song.mainTrack];
  return (
    all.find((t) => t.handleId === ref) ??
    all.find((t) => t.name.toLowerCase() === lower) ??
    all.find((t) => t.name.toLowerCase().includes(lower))
  );
}

const TOOLS: McpToolSpec[] = [
  {
    name: "get_session_overview",
    description: "Read the current Ableton Live session tempo, time signature, key/scale, tracks, clips, and cue points.",
    readOnly: true,
    compactInclude: true,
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
    compactInclude: true,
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
        sessionClipCount: t.clipSlots.filter((s) => s.clip !== null).length,
      });
      return {
        tracks: host.song.tracks.map((t) => mapTrack(t, "regular")),
        returnTracks: host.song.returnTracks.map((t) => mapTrack(t, "return")),
        mainTrack: mapTrack(host.song.mainTrack, "main"),
      };
    },
  },
  {
    name: "list_clip_slots",
    description: "List Session View scenes and clip slots across all tracks.",
    readOnly: true,
    compactInclude: true,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    execute: async (_args, { host }) => ({
      scenes: host.song.scenes.map((sc, idx) => ({
        index: idx,
        handleId: sc.handleId,
        name: sc.name,
        tempo: sc.tempo,
      })),
      tracks: host.song.tracks.map((t, trackIdx) => ({
        trackIndex: trackIdx,
        handleId: t.handleId,
        name: t.name,
        kind: t.kind,
        slots: t.clipSlots.map((slot, slotIndex) => ({
          slotIndex,
          handleId: slot.handleId,
          clip: slot.clip
            ? {
                handleId: slot.clip.handleId,
                name: slot.clip.name,
                kind: slot.clip.kind,
                duration: slot.clip.duration,
                noteCount: slot.clip.kind === "midi" ? (slot.clip as LiveMidiClip).notes.length : undefined,
              }
            : null,
        })),
      })),
    }),
  },
  {
    name: "get_clip_notes",
    description: "Read all MIDI notes of an arrangement or Session View clip by track_id and clip_id.",
    readOnly: true,
    compactInclude: true,
    inputSchema: {
      type: "object",
      required: ["track_id", "clip_id"],
      properties: {
        track_id: { type: "string" },
        clip_id: { type: "string" },
      },
    },
    execute: async (args, { host }) => {
      const track = resolveRegularTrack(host, args.track_id);
      if (!track) throw new Error(`Track "${args.track_id}" not found`);
      const clip =
        track.arrangementClips.find((c) => c.handleId === String(args.clip_id)) ??
        track.clipSlots.map((s) => s.clip).find((c) => c && c.handleId === String(args.clip_id));
      if (!clip || clip.kind !== "midi") throw new Error(`MIDI clip "${args.clip_id}" not found`);
      const mc = clip as LiveMidiClip;
      return { handleId: mc.handleId, name: mc.name, startTime: mc.startTime, duration: mc.duration, notes: mc.notes };
    },
  },
  {
    name: "get_device_params",
    description: "Read all parameters and ranges for devices on a track (regular, return, or main).",
    readOnly: true,
    compactInclude: true,
    inputSchema: {
      type: "object",
      required: ["track_id"],
      properties: { track_id: { type: "string" } },
    },
    execute: async (args, { host }) => {
      const track = resolveAnyTrack(host, args.track_id);
      if (!track) throw new Error(`Track "${args.track_id}" not found`);
      const devices = await Promise.all(
        track.devices.map(async (d) => ({
          handleId: d.handleId,
          name: d.name,
          kind: d.kind,
          params: await readDeviceParamsSnapshot(d),
        })),
      );
      return { trackName: track.name, drumPads: readDrumPadMap(track), devices };
    },
  },
  {
    name: "get_mixer_state",
    description: "Read volume, panning, sends, mute, and solo across all tracks, return tracks, and Main.",
    readOnly: true,
    compactInclude: true,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    execute: async (_args, { host }) => {
      const all = [...host.song.tracks, ...host.song.returnTracks, host.song.mainTrack];
      const items = await Promise.all(
        all.map(async (t) => ({
          handleId: t.handleId,
          name: t.name,
          kind: t.kind,
          mute: t.mute,
          solo: t.solo,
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
    description:
      "Render pre-FX audio for an AudioTrack and return LUFS, True Peak (dBTP), stereo correlation, 6-band spectral energy, estimated key/chords, and beat-aligned transients.",
    readOnly: true,
    compactInclude: true,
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
      const track = resolveRegularTrack(host, args.track_id);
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
    name: "batch_analyze_audio",
    description: "Analyze all AudioTracks in the session and detect pairwise spectral frequency masking.",
    readOnly: true,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    execute: async (_args, { host }) => {
      const analyzed: Array<{ trackId: string; name: string; analysis: WavAnalysis }> = [];
      for (const track of host.song.tracks) {
        if (track.kind !== "audio") continue;
        const firstClip = track.arrangementClips[0];
        if (!firstClip) continue;
        try {
          const wavPath = await host.resources.renderPreFxAudio(track, firstClip.startTime, firstClip.endTime);
          analyzed.push({ trackId: track.handleId, name: track.name, analysis: analyzeWavFile(wavPath, host.song.tempo) });
        } catch {
          const ac = firstClip as LiveAudioClip;
          if (ac.filePath) {
            analyzed.push({ trackId: track.handleId, name: track.name, analysis: analyzeWavFile(ac.filePath, host.song.tempo) });
          }
        }
      }
      const masking = detectTrackMasking(analyzed.map((a) => ({ name: a.name, analysis: a.analysis })));
      return {
        tracks: analyzed.map((t) => ({
          trackId: t.trackId,
          name: t.name,
          lufsIntegrated: t.analysis.lufsIntegrated,
          truePeakDbtp: t.analysis.truePeakDbtp,
          stereo: t.analysis.stereo,
          sixBandEnergy: t.analysis.sixBandEnergy,
          harmony: t.analysis.harmony,
          summary: t.analysis.summary,
        })),
        masking,
      };
    },
  },
  {
    name: "listen_to_audio",
    description:
      "Capture Ableton Live audio via macOS CoreAudio Tap or Windows WASAPI per-process loopback, render an Audio track, or read a WAV/MP3 file. Analyze LUFS, spectrum, and key, and send audio to a multimodal audio model. Automatically selects the Drop/densest section if start_bar/section is omitted, automatically jumps the playhead, loops, and presses Play/Stop when CadenceOSC is connected, and supports non-destructive temporary soloing (`solo_tracks`) to isolate drums/bass/melody stems and restore solo states right after.",
    readOnly: true,
    compactInclude: true,
    inputSchema: {
      type: "object",
      properties: {
        source: { type: "string", enum: ["auto", "ableton_live", "audio_track", "file"] },
        track_id: { type: "string" },
        file_path: { type: "string" },
        start_beat: { type: "number", description: "0-indexed beat position to start listening from." },
        start_bar: { type: "number", description: "1-indexed bar number to start listening from (e.g. 9 for Bar 9 / Drop 1). Auto-selected if omitted." },
        bars: { type: "number", description: "Number of bars to audition (e.g. 4 or 8). Converted to seconds using session tempo and time signature." },
        section: { type: "string", description: "Cue Point section name to audition (e.g. 'Drop', 'Build', 'Intro', 'Chorus')." },
        solo_tracks: {
          type: "array",
          items: { type: "string" },
          description: "Optional track IDs or names to temporarily solo during capture (e.g. ['Drums', 'Bass'] to audit kick/bass separation). Automatically restored after capture; requires execute/admin scope.",
        },
        loop_region: {
          type: "boolean",
          description: "When CadenceOSC is connected, loop the target bar window during capture so playback never runs into silence (default: true).",
        },
        duration_sec: { type: "number" },
        question: { type: "string" },
        mono: { type: "boolean" },
      },
    },
    execute: async (args, ctx) => {
      const soloTracks = Array.isArray(args.solo_tracks)
        ? args.solo_tracks.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
        : undefined;
      if (soloTracks && soloTracks.length > 0 && ctx.scope === "readonly") {
        throw new Error(
          "Temporary track soloing (`solo_tracks`) requires execute/admin scope (read-only/plan mode cannot toggle Live track solo states). Omit `solo_tracks` to listen to the current mix.",
        );
      }

      const storageDir = ctx.storageDir ?? path.dirname(ctx.snapshots.snapshotsDir);
      const res = await captureAbletonAudio({
        host: ctx.host,
        osc: ctx.osc,
        storageDir,
        source: typeof args.source === "string"
          ? (args.source as "auto" | "ableton_live" | "audio_track" | "file")
          : "auto",
        trackId: typeof args.track_id === "string" ? args.track_id : undefined,
        filePath: typeof args.file_path === "string" ? args.file_path : undefined,
        startBeat: args.start_beat !== undefined ? Number(args.start_beat) : undefined,
        startBar: args.start_bar !== undefined ? Number(args.start_bar) : undefined,
        bars: args.bars !== undefined ? Number(args.bars) : undefined,
        section: typeof args.section === "string" ? args.section : undefined,
        soloTracks,
        loopRegion: args.loop_region !== undefined ? Boolean(args.loop_region) : undefined,
        durationSec: args.duration_sec !== undefined ? Number(args.duration_sec) : undefined,
        mono: args.mono !== undefined ? Boolean(args.mono) : true,
        bridgeAdminToken: ctx.config?.bridgeAdminToken,
      });

      const question =
        typeof args.question === "string" && args.question.trim()
          ? args.question.trim()
          : "Critique the mix balance, low-end punch, drum pocket, harmonic tuning, timbre realism, and any harshness or muddiness. Give concrete Ableton device/MIDI/mixer fixes.";

      let perceptualCritique: string | undefined;
      let listenerModel: string | undefined;

      const cfg = ctx.config;
      const canInlineCritique =
        !ctx.inlineAudioForAgent &&
        !res.prepared.isSilent &&
        (ctx.providerOverride ||
          (cfg?.provider &&
            cfg?.model &&
            supportsNativeAudioModel(cfg.provider, cfg.model) &&
            (cfg.apiKey || cfg.provider === "ollama" || cfg.provider === "custom")));

      if (canInlineCritique) {
        const listener = ctx.providerOverride ?? createProvider(cfg as CadenceConfig);
        listenerModel = listener.model;
        const prompt = [
          question,
          res.dsp ? `\nMeasured DSP telemetry: ${res.dsp.summary}` : "",
        ]
          .filter(Boolean)
          .join("");
        const reply = await listener.complete({
          messages: [
            {
              role: "system",
              content:
                "You are an expert mixing/mastering engineer and Ableton Live producer listening directly to a captured clip. Be specific and actionable.",
            },
            {
              role: "user",
              content: prompt,
              audioAttachments: [res.prepared.attachment],
            },
          ],
        });
        perceptualCritique = reply.message.content ?? undefined;
      }

      return {
        captureSource: res.captureSource,
        ...(res.captureMode ? { captureMode: res.captureMode } : {}),
        wavPath: res.wavPath,
        audioTapInstalled: isAudioTapInstalled(storageDir),
        ...(res.listenedRange ? { listenedRange: res.listenedRange } : {}),
        dsp: res.dsp
          ? {
              lufsIntegrated: res.dsp.lufsIntegrated,
              truePeakDbtp: res.dsp.truePeakDbtp,
              crestFactorDb: res.dsp.crestFactorDb,
              stereo: res.dsp.stereo,
              sixBandEnergy: res.dsp.sixBandEnergy,
              harmony: {
                estimatedKey: res.dsp.harmony.estimatedKey,
                estimatedScale: res.dsp.harmony.estimatedScale,
                confidence: res.dsp.harmony.confidence,
              },
              summary: res.dsp.summary,
            }
          : null,
        audioMeta: {
          format: res.prepared.attachment.format,
          sampleRate: res.prepared.sampleRate,
          channels: res.prepared.channels,
          durationSec: res.prepared.durationSec,
          bytes: res.prepared.bytes,
          peakDb: res.prepared.peakDb,
          rmsDb: res.prepared.rmsDb,
          isSilent: res.prepared.isSilent,
        },
        ...(res.warning ? { warning: res.warning } : {}),
        ...(perceptualCritique ? { listenerModel, perceptualCritique } : {}),
        ...(ctx.inlineAudioForAgent && !res.prepared.isSilent
          ? { __audioAttachment: res.prepared.attachment }
          : {}),
      };
    },
  },
  {
    name: "listen_to_reference",
    description:
      "Capture live reference audio from a browser or music app (YouTube in Google Chrome/Safari/Arc/Brave/Firefox, Spotify, Apple Music, or System Audio excluding Ableton Live) via macOS CoreAudio Process Tap, analyze broadcast LUFS/6-band spectrum/stereo width/key, and send the real reference audio to a multimodal audio model so you can build an original Ableton track inspired by its groove, vibe, and tonal balance — and A/B mix-match against it.",
    readOnly: true,
    compactInclude: true,
    inputSchema: {
      type: "object",
      properties: {
        app: {
          type: "string",
          description:
            "Use an explicit app name such as 'Google Chrome', 'Safari', or 'Spotify' when known. 'auto' requires one detectable active app outside Ableton Live. Use 'system' for all output outside Ableton Live only when the user explicitly requests system audio.",
        },
        duration_sec: {
          type: "number",
          description: "Seconds of reference audio to capture (default: 12, range: 3–20).",
        },
        question: {
          type: "string",
          description: "Optional focus question for perceptual reference analysis.",
        },
        mono: {
          type: "boolean",
          description: "Downmix model attachment to mono (default: true; stereo correlation is still measured from the raw stereo WAV).",
        },
      },
    },
    execute: async (args, ctx) => {
      const storageDir = ctx.storageDir ?? path.dirname(ctx.snapshots.snapshotsDir);
      const app = typeof args.app === "string" && args.app.trim() ? args.app.trim() : "auto";
      const durationSec = args.duration_sec !== undefined ? Number(args.duration_sec) : 12;

      const res = await captureReferenceAudio({
        storageDir,
        app,
        durationSec,
        mono: args.mono !== undefined ? Boolean(args.mono) : true,
        fallbackBpm: ctx.host.song.tempo || 120,
        bridgeAdminToken: ctx.config?.bridgeAdminToken,
        _captureFn: ctx._referenceCaptureFn,
      });

      const question =
        typeof args.question === "string" && args.question.trim()
          ? args.question.trim()
          : "Analyze this reference track's tempo feel, rhythmic pocket/swing, drum layering, bass weight, harmonic mood, synth/instrument timbre, stereo width, and tonal balance so we can build an original Ableton Live 12 session inspired by this vibe (without copying melodies verbatim).";

      let perceptualCritique: string | undefined;
      let listenerModel: string | undefined;

      const cfg = ctx.config;
      const canInlineCritique =
        !ctx.inlineAudioForAgent &&
        !res.prepared.isSilent &&
        (ctx.providerOverride ||
          (cfg?.provider &&
            cfg?.model &&
            supportsNativeAudioModel(cfg.provider, cfg.model) &&
            (cfg.apiKey || cfg.provider === "ollama" || cfg.provider === "custom")));

      if (canInlineCritique) {
        const listener = ctx.providerOverride ?? createProvider(cfg as CadenceConfig);
        listenerModel = listener.model;
        const prompt = [
          question,
          res.dsp ? `\nMeasured DSP telemetry: ${res.dsp.summary}` : "",
        ]
          .filter(Boolean)
          .join("");
        const reply = await listener.complete({
          messages: [
            {
              role: "system",
              content:
                "You are an expert Ableton Live 12 producer and mix engineer listening to a live reference track. Extract its musical DNA (groove, tempo feel, drum bounce, bass weight, harmony color, sound design palette, and spectral/mix balance) cleanly so an original inspired arrangement can be built.",
            },
            {
              role: "user",
              content: prompt,
              audioAttachments: [res.prepared.attachment],
            },
          ],
        });
        perceptualCritique = reply.message.content ?? undefined;
      }

      return {
        captureSource: res.captureSource,
        app: res.app,
        tapMode: res.tapMode,
        wavPath: res.wavPath,
        audioTapInstalled: isAudioTapInstalled(storageDir),
        dsp: res.dsp
          ? {
              lufsIntegrated: res.dsp.lufsIntegrated,
              truePeakDbtp: res.dsp.truePeakDbtp,
              crestFactorDb: res.dsp.crestFactorDb,
              stereo: res.dsp.stereo,
              sixBandEnergy: res.dsp.sixBandEnergy,
              harmony: {
                estimatedKey: res.dsp.harmony.estimatedKey,
                estimatedScale: res.dsp.harmony.estimatedScale,
                confidence: res.dsp.harmony.confidence,
              },
              summary: res.dsp.summary,
            }
          : null,
        audioMeta: {
          format: res.prepared.attachment.format,
          sampleRate: res.prepared.sampleRate,
          channels: res.prepared.channels,
          durationSec: res.prepared.durationSec,
          bytes: res.prepared.bytes,
          peakDb: res.prepared.peakDb,
          rmsDb: res.prepared.rmsDb,
          isSilent: res.prepared.isSilent,
        },
        ...(res.warning ? { warning: res.warning } : {}),
        ...(perceptualCritique ? { listenerModel, perceptualCritique } : {}),
        ...(ctx.inlineAudioForAgent && !res.prepared.isSilent
          ? { __audioAttachment: res.prepared.attachment }
          : {}),
      };
    },
  },
  {
    name: "compare_reference_wav",
    description: "Compare an AudioTrack (or target WAV file path) against a commercial reference WAV path.",
    readOnly: true,
    inputSchema: {
      type: "object",
      required: ["reference_wav_path"],
      properties: {
        track_id: { type: "string" },
        target_wav_path: { type: "string" },
        reference_wav_path: { type: "string" },
      },
    },
    execute: async (args, { host }) => {
      const refPath = path.resolve(String(args.reference_wav_path));
      const refAnalysis = analyzeWavFile(refPath, host.song.tempo);
      let targetAnalysis: WavAnalysis;
      if (typeof args.target_wav_path === "string" && args.target_wav_path.trim()) {
        targetAnalysis = analyzeWavFile(path.resolve(args.target_wav_path), host.song.tempo);
      } else if (args.track_id !== undefined) {
        const track = resolveRegularTrack(host, args.track_id);
        if (!track || track.kind !== "audio") throw new Error(`AudioTrack "${args.track_id}" not found`);
        const first = track.arrangementClips[0] as LiveAudioClip | undefined;
        if (!first) throw new Error(`AudioTrack "${track.name}" has no clips`);
        try {
          const wav = await host.resources.renderPreFxAudio(track, first.startTime, first.endTime);
          targetAnalysis = analyzeWavFile(wav, host.song.tempo);
        } catch {
          targetAnalysis = analyzeWavFile(first.filePath, host.song.tempo);
        }
      } else {
        throw new Error("Provide either track_id or target_wav_path");
      }
      return {
        target: targetAnalysis.summary,
        reference: refAnalysis.summary,
        comparison: compareWavAnalyses(targetAnalysis, refAnalysis),
      };
    },
  },
  {
    name: "critique_midi_clip",
    description:
      "Check scale fit, groove, harmony, dynamics and register on a MIDI clip or candidate notes. For tonal parts, registerComparison compares up to three playable octave placements and returns recommendedOctaveShift. This is a MIDI analysis and does not play audio.",
    readOnly: true,
    compactInclude: true,
    inputSchema: {
      type: "object",
      properties: {
        track_id: { type: "string" },
        clip_id: { type: "string" },
        role: { type: "string", enum: ["drums", "bass", "chords", "melody", "unknown"] },
        start_beat: { type: "number", description: "Arrangement beat of candidate notes, for comparison against simultaneous tracks." },
        slot_index: { type: "integer", minimum: 0, description: "Session scene index of candidate notes, when comparing Session clips." },
        duration_beats: { type: "number" },
        notes: { type: "array", items: MIDI_NOTE_ITEM_SCHEMA },
      },
    },
    execute: async (args, { host }) => {
      let notes: MidiNote[] = [];
      let totalBeats = Number(args.duration_beats ?? 16);
      let startBeat = Number(args.start_beat ?? 0);
      let slotIndex = typeof args.slot_index === "number" ? args.slot_index : undefined;
      let role: TrackRole = (args.role as TrackRole) ?? "melody";
      const track = args.track_id ? resolveRegularTrack(host, args.track_id) : undefined;

      if (Array.isArray(args.notes)) {
        notes = args.notes as MidiNote[];
      } else if (track && args.clip_id) {
        const location = findMidiClip(track, String(args.clip_id));
        const { clip } = location;
        notes = clip.notes;
        totalBeats = clip.duration;
        startBeat = clip.startTime;
        slotIndex = location.slotIndex;
      } else {
        throw new Error("Provide notes[] or track_id + clip_id");
      }
      if (!Number.isFinite(startBeat) || !Number.isFinite(totalBeats) || totalBeats <= 0) {
        throw new Error("Provide a finite start beat and positive duration.");
      }
      if (slotIndex !== undefined && (!Number.isInteger(slotIndex) || slotIndex < 0)) {
        throw new Error("slot_index must be a non-negative integer.");
      }

      if (track) {
        if (isDrumTrack(track)) role = "drums";
        else if (!args.role) role = inferTrackRole(track.name, false);
      }

      const { siblingNotes, kickBeats } = readSiblingMidi(host.song, track?.handleId, startBeat, totalBeats, slotIndex);
      const report = critiqueMidiClip({
        notes,
        role,
        totalBeats,
        timeSignature: getSongTimeSignature(host.song),
        scaleConstraint: {
          scaleMode: host.song.scaleMode,
          scaleName: host.song.scaleName,
          rootNote: host.song.rootNote,
          scaleIntervals: host.song.scaleIntervals,
        },
        siblingNotes,
        kickBeats,
      });
      return { ...report, registerComparison: compareMidiRegisters(notes, role, siblingNotes) };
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
    compactInclude: true,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    execute: async (_args, { snapshots }) => ({ snapshots: snapshots.list() }),
  },
  {
    name: "get_session_diff",
    description: "Compare current Live session state against a saved snapshot_id (defaults to the most recent snapshot).",
    readOnly: true,
    compactInclude: true,
    inputSchema: {
      type: "object",
      properties: { snapshot_id: { type: "string" } },
    },
    execute: async (args, { host, snapshots }) => {
      const list = snapshots.list();
      const targetId = args.snapshot_id ? String(args.snapshot_id) : list[0]?.id;
      if (!targetId) {
        return { hasChanges: false, formatted: "No snapshots available to diff against." };
      }
      const snap = snapshots.get(targetId);
      if (!snap) throw new Error(`Snapshot "${targetId}" not found`);
      const before = snapshotToLightState(snap);
      const after = await captureLightState(host);
      const diff = diffSessionStates(before, after);
      return {
        snapshotId: snap.id,
        snapshotCreatedAt: snap.createdAt,
        diff,
        formatted: formatSessionDiff(diff),
      };
    },
  },
  {
    name: "list_fx_chains",
    description: "List built-in and user-saved FX Rack chain presets.",
    readOnly: true,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    execute: async (_args, ctx) => ({
      chains: getChainsStore(ctx).list().map((c) => ({
        slug: c.slug,
        name: c.name,
        description: c.description,
        trackKind: c.trackKind,
        builtIn: Boolean(c.builtIn),
        devices: c.devices.map((d) => d.name),
      })),
    }),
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
      const track = resolveRegularTrack(host, args.track_id);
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
    name: "export_session_midi_base64",
    description: "Export all MIDI tracks & cue markers in the session as a multi-track SMF Format 1 .mid file (base64).",
    readOnly: true,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    execute: async (_args, { host }) => {
      const midiTracks = host.song.tracks
        .filter((t) => t.kind === "midi")
        .map((t, idx) => {
          const mergedNotes: MidiNote[] = [];
          for (const clip of t.arrangementClips) {
            if (clip.kind !== "midi") continue;
            for (const n of (clip as LiveMidiClip).notes) {
              mergedNotes.push({ ...n, startTime: clip.startTime + n.startTime });
            }
          }
          return {
            name: t.name,
            notes: mergedNotes,
            channel: isDrumTrack(t) ? 9 : idx % 15,
          };
        });
      const buf = encodeMultiTrackMidiFile({
        tracks: midiTracks,
        bpm: host.song.tempo,
        timeSignature: getSongTimeSignature(host.song),
        cuePoints: host.song.cuePoints.map((cp) => ({ name: cp.name, time: cp.time })),
      });
      return {
        filename: "cadence_session.mid",
        format: 1,
        trackCount: midiTracks.length,
        byteLength: buf.length,
        base64: buf.toString("base64"),
      };
    },
  },
  {
    name: "osc_status",
    description: "Check whether the optional CadenceOSC / AbletonOSC UDP sidecar is enabled and reachable.",
    readOnly: true,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    execute: async (_args, { osc }) => {
      if (!osc) {
        return { enabled: false, connected: false, error: "OSC sidecar not initialized" };
      }
      return osc.ping(800);
    },
  },
  // ─── Write / Mutating Tools (require admin scope) ────────────────────────────
  {
    name: "set_tempo",
    description: "Set song tempo in BPM (20–400).",
    readOnly: false,
    compactInclude: true,
    inputSchema: {
      type: "object",
      required: ["tempo"],
      properties: { tempo: { type: "number" } },
    },
    execute: async (args, { host, osc }) => {
      const rawTempo = Number(args.tempo);
      if (!Number.isFinite(rawTempo)) throw new Error("tempo must be a finite number");
      const bpm = Math.max(20, Math.min(400, rawTempo));
      host.song.tempo = bpm;
      if (osc?.isEnabled()) {
        try {
          await osc.setTempo(bpm);
        } catch {
          // Ignore OSC tempo error if native set succeeded
        }
      }
      const actualTempo = host.song.tempo;
      return {
        requestedTempo: bpm,
        tempo: actualTempo,
        verified: Math.abs(actualTempo - bpm) < 0.1,
      };
    },
  },
  {
    name: "create_midi_track",
    description: "Create a new MIDI track in the Live Set.",
    readOnly: false,
    compactInclude: true,
    inputSchema: {
      type: "object",
      properties: { name: { type: "string" }, instrument: { type: "string" } },
    },
    execute: async (args, { host, snapshots, skipPerToolSnapshot }) => {
      if (!skipPerToolSnapshot) {
        await captureSessionSnapshot(host, snapshots, "mcp:create_midi_track", "Before creating MIDI track");
      }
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
    name: "set_track_state",
    description: "Set track name, mute, solo, or arm flags.",
    readOnly: false,
    compactInclude: true,
    inputSchema: {
      type: "object",
      required: ["track_id"],
      properties: {
        track_id: { type: "string" },
        name: { type: "string" },
        mute: { type: "boolean" },
        solo: { type: "boolean" },
        arm: { type: "boolean" },
      },
    },
    execute: async (args, { host }) => {
      const all = [...host.song.tracks, ...host.song.returnTracks, host.song.mainTrack];
      const track = all.find((t) => t.handleId === String(args.track_id));
      if (!track) throw new Error(`Track "${args.track_id}" not found`);
      if (typeof args.name === "string" && args.name.trim()) track.name = args.name.trim();
      if (typeof args.mute === "boolean") track.mute = args.mute;
      if (typeof args.solo === "boolean") track.solo = args.solo;
      if (typeof args.arm === "boolean" && track.kind !== "other") track.arm = args.arm;
      return { handleId: track.handleId, name: track.name, mute: track.mute, solo: track.solo, arm: track.arm };
    },
  },
  {
    name: "delete_track",
    description: "Delete a regular or return track from the Live Set (captures a rollback snapshot first).",
    readOnly: false,
    compactInclude: true,
    inputSchema: {
      type: "object",
      required: ["track_id"],
      properties: { track_id: { type: "string" } },
    },
    execute: async (args, { host, snapshots, skipPerToolSnapshot }) => {
      const targetId = String(args.track_id);
      const track = [...host.song.tracks, ...host.song.returnTracks].find((t) => t.handleId === targetId);
      if (!track) throw new Error(`Deletable track "${targetId}" not found`);
      const deletedName = track.name;
      if (!skipPerToolSnapshot) {
        await captureSessionSnapshot(host, snapshots, "mcp:delete_track", `Before deleting track "${deletedName}"`);
      }
      await host.song.deleteTrack(track);
      return { deleted: true, trackId: targetId, name: deletedName };
    },
  },
  {
    name: "create_midi_clip",
    description: "Create an Arrangement MIDI clip with validated notes and optional register fitting (supports probability, velocityDeviation, slide_mode, allow_borrowed_chords, fit_register).",
    readOnly: false,
    compactInclude: true,
    inputSchema: {
      type: "object",
      required: ["track_id", "start_beat", "duration_beats", "notes"],
      properties: {
        track_id: { type: "string" },
        name: { type: "string" },
        start_beat: { type: "number" },
        duration_beats: { type: "number" },
        notes: { type: "array", items: MIDI_NOTE_ITEM_SCHEMA },
        validate_scale: { type: "boolean" },
        slide_mode: { type: "boolean" },
        allow_borrowed_chords: { type: "boolean" },
        fit_register: FIT_REGISTER_SCHEMA,
      },
    },
    execute: async (args, { host, snapshots, skipPerToolSnapshot }) => {
      const track = resolveRegularTrack(host, args.track_id);
      if (!track || !track.createMidiClip) throw new Error(`MIDI track "${args.track_id}" not found`);
      const rawStart = Number(args.start_beat);
      const rawDur = Number(args.duration_beats);
      if (!Number.isFinite(rawStart) || !Number.isFinite(rawDur)) {
        throw new Error("start_beat and duration_beats must be finite numbers");
      }
      if (!Array.isArray(args.notes)) throw new Error("notes must be an array");
      if (!skipPerToolSnapshot) {
        await captureSessionSnapshot(host, snapshots, "mcp:create_midi_clip", `Before clip on "${track.name}"`);
      }

      const start = Math.max(0, rawStart);
      const dur = Math.max(0.25, rawDur);
      const { notes, drum, register } = prepareMidiWrite(args, host.song, track, args.notes as MidiNote[], {
        startBeat: start,
        duration: dur,
      });

      const clip = await track.createMidiClip(start, dur);
      if (typeof args.name === "string" && args.name.trim()) clip.name = args.name.trim();
      clip.notes = notes;
      clip.color = clipColorForTrack(track.name, drum);
      return { handleId: clip.handleId, name: clip.name, noteCount: clip.notes.length, ...(register ? { register } : {}) };
    },
  },
  {
    name: "edit_midi_clip",
    description: "Edit an existing Arrangement or Session MIDI clip in place. Rename, mute, replace notes, fit the register, or move existing notes by whole octaves while preserving expression and timing.",
    readOnly: false,
    compactInclude: true,
    inputSchema: {
      type: "object",
      required: ["track_id", "clip_id"],
      properties: {
        track_id: { type: "string" },
        clip_id: { type: "string" },
        name: { type: "string" },
        muted: { type: "boolean" },
        notes: { type: "array", items: MIDI_NOTE_ITEM_SCHEMA },
        validate_scale: { type: "boolean" },
        slide_mode: { type: "boolean" },
        allow_borrowed_chords: { type: "boolean" },
        fit_register: FIT_REGISTER_SCHEMA,
        octave_shift: { type: "integer", minimum: -10, maximum: 10, description: "Transpose existing tonal notes by signed octaves. Omit notes and fit_register when using this." },
      },
    },
    execute: async (args, { host, snapshots, skipPerToolSnapshot }) => {
      const track = resolveRegularTrack(host, args.track_id);
      if (!track || track.kind !== "midi") throw new Error(`MIDI track "${args.track_id}" not found`);
      const { clip: midiClip, slotIndex } = findMidiClip(track, String(args.clip_id));
      const hasReplacement = Array.isArray(args.notes);
      const prepared = hasReplacement || args.octave_shift !== undefined || args.fit_register === true
        ? prepareMidiWrite(args, host.song, track, hasReplacement ? args.notes as MidiNote[] : midiClip.notes, {
            startBeat: midiClip.startTime,
            duration: midiClip.duration,
            slotIndex,
          })
        : undefined;
      if (!skipPerToolSnapshot) {
        await captureSessionSnapshot(host, snapshots, "mcp:edit_midi_clip", `Before editing "${midiClip.name}" on "${track.name}"`);
      }

      if (typeof args.name === "string" && args.name.trim()) midiClip.name = args.name.trim();
      if (typeof args.muted === "boolean") midiClip.muted = args.muted;
      if (prepared && (hasReplacement || prepared.register?.octaveShift)) {
        midiClip.notes = prepared.notes;
      }
      return {
        handleId: midiClip.handleId,
        name: midiClip.name,
        noteCount: midiClip.notes.length,
        muted: midiClip.muted,
        ...(prepared?.register ? { register: prepared.register } : {}),
      };
    },
  },
  {
    name: "delete_clip",
    description: "Delete a single Arrangement clip from a track (captures rollback snapshot first).",
    readOnly: false,
    compactInclude: true,
    inputSchema: {
      type: "object",
      required: ["track_id", "clip_id"],
      properties: { track_id: { type: "string" }, clip_id: { type: "string" } },
    },
    execute: async (args, { host, snapshots, skipPerToolSnapshot }) => {
      const track = resolveRegularTrack(host, args.track_id);
      if (!track) throw new Error(`Track "${args.track_id}" not found`);
      const clip = track.arrangementClips.find((c) => c.handleId === String(args.clip_id));
      if (!clip) throw new Error(`Clip "${args.clip_id}" not found`);
      const name = clip.name;
      if (!skipPerToolSnapshot) {
        await captureSessionSnapshot(host, snapshots, "mcp:delete_clip", `Before deleting clip "${name}"`);
      }
      await track.deleteClip(clip);
      return { deleted: true, clipId: String(args.clip_id), name };
    },
  },
  {
    name: "clear_track_clips",
    description: "Clear all Arrangement clips on a track (or within an optional start_beat..end_beat range).",
    readOnly: false,
    inputSchema: {
      type: "object",
      required: ["track_id"],
      properties: {
        track_id: { type: "string" },
        start_beat: { type: "number" },
        end_beat: { type: "number" },
      },
    },
    execute: async (args, { host, snapshots, skipPerToolSnapshot }) => {
      const track = resolveRegularTrack(host, args.track_id);
      if (!track) throw new Error(`Track "${args.track_id}" not found`);
      if (!skipPerToolSnapshot) {
        await captureSessionSnapshot(host, snapshots, "mcp:clear_track_clips", `Before clearing clips on "${track.name}"`);
      }
      if (args.start_beat !== undefined && args.end_beat !== undefined) {
        const s = Math.max(0, Number(args.start_beat));
        const e = Math.max(s, Number(args.end_beat));
        await track.clearClipsInRange(s, e);
      } else {
        for (const c of [...track.arrangementClips]) {
          await track.deleteClip(c);
        }
      }
      return { cleared: true, trackName: track.name, remainingClips: track.arrangementClips.length };
    },
  },
  {
    name: "create_session_midi_clip",
    description: "Create a Session View MIDI clip in a specific track's clip slot (0-based slot_index) with optional register fitting.",
    readOnly: false,
    compactInclude: true,
    inputSchema: {
      type: "object",
      required: ["track_id", "slot_index", "duration_beats", "notes"],
      properties: {
        track_id: { type: "string" },
        slot_index: { type: "number" },
        name: { type: "string" },
        duration_beats: { type: "number" },
        notes: { type: "array", items: MIDI_NOTE_ITEM_SCHEMA },
        validate_scale: { type: "boolean" },
        slide_mode: { type: "boolean" },
        allow_borrowed_chords: { type: "boolean" },
        fit_register: FIT_REGISTER_SCHEMA,
      },
    },
    execute: async (args, { host, snapshots, skipPerToolSnapshot }) => {
      const track = resolveRegularTrack(host, args.track_id);
      if (!track || track.kind !== "midi") throw new Error(`MIDI track "${args.track_id}" not found`);
      const slotIdx = Math.round(Number(args.slot_index));
      if (!Array.isArray(args.notes)) throw new Error("notes must be an array");
      const rawDuration = Number(args.duration_beats);
      if (!Number.isFinite(rawDuration)) throw new Error("duration_beats must be a finite number");
      const dur = Math.max(0.25, rawDuration);
      const { notes, drum, register } = prepareMidiWrite(args, host.song, track, args.notes as MidiNote[], {
        startBeat: 0,
        duration: dur,
        slotIndex: slotIdx,
      });
      while (track.clipSlots.length <= slotIdx && slotIdx >= 0 && slotIdx < 32) {
        await host.song.createScene(host.song.scenes.length);
      }
      const slot = track.clipSlots[slotIdx];
      if (!slot) throw new Error(`Clip slot index ${slotIdx} out of range`);

      if (!skipPerToolSnapshot) {
        await captureSessionSnapshot(host, snapshots, "mcp:create_session_midi_clip", `Before Session clip on "${track.name}" slot ${slotIdx + 1}`);
      }
      if (slot.clip) await slot.deleteClip();
      const clip = await slot.createMidiClip(dur);
      if (typeof args.name === "string" && args.name.trim()) clip.name = args.name.trim();
      clip.notes = notes;
      clip.color = clipColorForTrack(track.name, drum);
      return { slotIndex: slotIdx, handleId: clip.handleId, name: clip.name, noteCount: clip.notes.length, ...(register ? { register } : {}) };
    },
  },
  {
    name: "create_audio_clip",
    description: "Place a real audio file (.wav/.aif/.flac, such as an FX riser, sweep, impact, or stem) on an Audio track in Arrangement view.",
    readOnly: false,
    compactInclude: true,
    inputSchema: {
      type: "object",
      required: ["track_id", "file_path", "start_beat"],
      properties: {
        track_id: { type: "string" },
        file_path: { type: "string" },
        start_beat: { type: "number" },
        duration_beats: { type: "number" },
        is_warped: { type: "boolean" },
        name: { type: "string" },
      },
    },
    execute: async (args, { host, snapshots }) => {
      const track = resolveRegularTrack(host, args.track_id);
      if (!track || track.kind !== "audio" || !track.createAudioClip) {
        throw new Error(`Audio track "${args.track_id}" not found`);
      }
      const filePath = String(args.file_path ?? "").trim();
      if (!filePath) throw new Error("file_path is required");
      const startTime = Number(args.start_beat);
      if (!Number.isFinite(startTime) || startTime < 0) {
        throw new Error("start_beat must be a finite non-negative number");
      }
      let duration: number | undefined;
      if (args.duration_beats !== undefined) {
        duration = Number(args.duration_beats);
        if (!Number.isFinite(duration) || duration <= 0) {
          throw new Error("duration_beats must be a positive finite number");
        }
      }
      await captureSessionSnapshot(
        host,
        snapshots,
        "mcp:create_audio_clip",
        `Before placing audio clip on "${track.name}"`,
      );
      const clip = await track.createAudioClip({
        filePath,
        startTime,
        ...(duration !== undefined ? { duration } : {}),
        ...(args.is_warped !== undefined ? { isWarped: Boolean(args.is_warped) } : { isWarped: false }),
      });
      if (typeof args.name === "string" && args.name.trim()) {
        clip.name = args.name.trim();
      }
      return {
        handleId: clip.handleId,
        name: clip.name,
        trackName: track.name,
        filePath,
        startTime: clip.startTime,
        duration: clip.duration,
      };
    },
  },
  {
    name: "delete_session_clip",
    description: "Delete a clip from a Session View clip slot.",
    readOnly: false,
    inputSchema: {
      type: "object",
      required: ["track_id", "slot_index"],
      properties: { track_id: { type: "string" }, slot_index: { type: "number" } },
    },
    execute: async (args, { host }) => {
      const track = resolveRegularTrack(host, args.track_id);
      if (!track) throw new Error(`Track "${args.track_id}" not found`);
      const slotIdx = Math.round(Number(args.slot_index));
      const slot = track.clipSlots[slotIdx];
      if (!slot) throw new Error(`Slot ${slotIdx} out of range`);
      await slot.deleteClip();
      return { ok: true, slotIndex: slotIdx };
    },
  },
  {
    name: "create_scene",
    description: "Create a new Session View scene.",
    readOnly: false,
    inputSchema: {
      type: "object",
      properties: { name: { type: "string" }, index: { type: "number" } },
    },
    execute: async (args, { host }) => {
      const idx =
        args.index !== undefined && Number.isFinite(Number(args.index))
          ? Math.max(0, Math.min(host.song.scenes.length, Math.round(Number(args.index))))
          : host.song.scenes.length;
      const scene = await host.song.createScene(idx);
      if (typeof args.name === "string" && args.name.trim()) scene.name = args.name.trim();
      return { handleId: scene.handleId, name: scene.name, index: idx };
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
        notes: { type: "array", items: MIDI_NOTE_ITEM_SCHEMA },
      },
    },
    execute: async (args, { host }) => {
      const track = resolveRegularTrack(host, args.track_id);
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
    name: "import_midi_file_base64",
    description: "Import a base64-encoded Standard MIDI File (.mid Format 0 or Format 1) onto a target MIDI track or create tracks automatically.",
    readOnly: false,
    inputSchema: {
      type: "object",
      required: ["base64"],
      properties: {
        base64: { type: "string" },
        track_id: { type: "string" },
        start_beat: { type: "number" },
        apply_tempo: { type: "boolean" },
      },
    },
    execute: async (args, { host, snapshots }) => {
      const buf = Buffer.from(String(args.base64), "base64");
      const decoded = decodeMidiFile(buf);
      await captureSessionSnapshot(host, snapshots, "mcp:import_midi", "Before MIDI file import");
      const startBeat = Math.max(0, Number(args.start_beat ?? 0));
      if (args.apply_tempo) {
        host.song.tempo = Math.max(20, Math.min(400, decoded.bpm));
      }

      if (args.track_id) {
        const track = resolveRegularTrack(host, args.track_id);
        if (!track || !track.createMidiClip) throw new Error(`MIDI track "${args.track_id}" not found`);
        const maxEnd = decoded.notes.reduce((m, n) => Math.max(m, n.startTime + n.duration), 4);
        const clip = await track.createMidiClip(startBeat, Math.max(1, maxEnd));
        clip.name = decoded.trackName || "Imported MIDI";
        clip.notes = decoded.notes;
        return { importedTracks: 1, clips: [{ trackId: track.handleId, clipId: clip.handleId, noteCount: clip.notes.length }] };
      }

      const sourceTracks =
        decoded.tracks.length > 0
          ? decoded.tracks.filter((t) => t.notes.length > 0)
          : [{ name: decoded.trackName || "Imported MIDI", notes: decoded.notes, cc: decoded.cc }];

      const created: Array<{ trackId: string; name: string; clipId: string; noteCount: number }> = [];
      for (const st of sourceTracks) {
        const trk = await host.song.createMidiTrack();
        trk.name = st.name || "Imported MIDI";
        const maxEnd = st.notes.reduce((m, n) => Math.max(m, n.startTime + n.duration), 4);
        const clip = await trk.createMidiClip!(startBeat, Math.max(1, maxEnd));
        clip.name = trk.name;
        clip.notes = st.notes;
        created.push({ trackId: trk.handleId, name: trk.name, clipId: clip.handleId, noteCount: clip.notes.length });
      }
      return { format: decoded.format, bpm: decoded.bpm, importedTracks: created.length, clips: created };
    },
  },
  {
    name: "slice_audio_clip",
    description: "Slice an AudioClip's WAV by transient onsets into playable WAV slices on a new Drum Rack or arranged AudioTrack.",
    readOnly: false,
    inputSchema: {
      type: "object",
      required: ["track_id"],
      properties: {
        track_id: { type: "string" },
        clip_id: { type: "string" },
        mode: { type: "string", enum: ["drum_rack", "audio_clips"] },
        max_slices: { type: "number" },
      },
    },
    execute: async (args, { host, snapshots, storageDir }) => {
      const track = resolveRegularTrack(host, args.track_id);
      if (!track || track.kind !== "audio") throw new Error(`AudioTrack "${args.track_id}" not found`);
      const clip = (
        args.clip_id
          ? track.arrangementClips.find((c) => c.handleId === String(args.clip_id))
          : track.arrangementClips[0]
      ) as LiveAudioClip | undefined;
      if (!clip || !clip.filePath) throw new Error(`AudioClip with filePath not found on "${track.name}"`);

      await captureSessionSnapshot(host, snapshots, "mcp:slice_audio", `Before slicing "${clip.name}"`);
      const baseOut = path.join(storageDir ?? path.dirname(snapshots.snapshotsDir), "slices", `${Date.now()}`);
      const { slices } = sliceWavFileToDirectory(clip.filePath, baseOut, {
        bpm: host.song.tempo,
        maxSlices: Number(args.max_slices ?? 16),
      });

      const mode = args.mode === "audio_clips" ? "audio_clips" : "drum_rack";
      if (mode === "drum_rack") {
        const midiTrack = await host.song.createMidiTrack();
        midiTrack.name = `${track.name} Slices`;
        await buildPadsIntoRack(
          midiTrack,
          slices.map((s, idx) => ({
            note: 36 + idx,
            label: `Slice ${idx + 1}`,
            samplePath: s.filePath,
          })),
        );
        const totalDur = Math.max(4, slices.reduce((m, s) => Math.max(m, s.startBeat + s.durationBeats), 4));
        const patClip = await midiTrack.createMidiClip!(0, totalDur);
        patClip.name = `${clip.name} Sliced`;
        patClip.notes = slices.map((s, idx) => ({
          pitch: 36 + idx,
          startTime: s.startBeat,
          duration: Math.max(0.125, s.durationBeats),
          velocity: 105,
          muted: false,
        }));
        return { mode, sliceCount: slices.length, trackId: midiTrack.handleId, clipId: patClip.handleId, outputDir: baseOut };
      }

      const choppedTrack = await host.song.createAudioTrack();
      choppedTrack.name = `${track.name} Chopped`;
      for (const s of slices) {
        if (choppedTrack.createAudioClip) {
          await choppedTrack.createAudioClip({
            filePath: s.filePath,
            startTime: s.startBeat,
            duration: s.durationBeats,
            isWarped: true,
          });
        }
      }
      return { mode, sliceCount: slices.length, trackId: choppedTrack.handleId, outputDir: baseOut };
    },
  },
  {
    name: "insert_device",
    description:
      "Insert a built-in Ableton Live instrument or Audio FX device onto any track (regular, return, or Master via track_id='master' or handleId) and return its key parameter ranges so you can dial it in immediately. Native FX include: Drum Buss, Glue Compressor, Compressor, Multiband Dynamics, Limiter, Saturator, Roar, Pedal, Overdrive, Redux, Erosion, Vinyl Distortion, EQ Eight, Auto Filter, Auto Pan, Chorus-Ensemble, Phaser-Flanger, Shifter, Utility, Hybrid Reverb, Reverb, Echo, Delay, Grain Delay, Beat Repeat.",
    readOnly: false,
    compactInclude: true,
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
      const track = resolveAnyTrack(host, args.track_id);
      if (!track) throw new Error(`Track "${args.track_id}" not found`);
      const idx =
        args.index === undefined || !Number.isFinite(Number(args.index)) || Number(args.index) < 0
          ? track.devices.length
          : Math.round(Number(args.index));
      const dev = await track.insertDevice(String(args.device_name), idx);
      const snap = await readDeviceParamsSnapshot(dev);
      const params = snap.slice(0, 24).map((p) => ({
        name: p.name,
        min: p.min,
        max: p.max,
        currentValue: p.currentValue,
        ...(p.valueItems.length > 0 ? { valueItems: p.valueItems.slice(0, 10) } : {}),
      }));
      return { handleId: dev.handleId, name: dev.name, trackName: track.name, params };
    },
  },
  {
    name: "delete_device",
    description: "Delete a device from a track by device_id or device_name (exact or substring match).",
    readOnly: false,
    inputSchema: {
      type: "object",
      required: ["track_id"],
      properties: { track_id: { type: "string" }, device_id: { type: "string" }, device_name: { type: "string" } },
    },
    execute: async (args, { host }) => {
      const track = resolveAnyTrack(host, args.track_id);
      if (!track) throw new Error(`Track "${args.track_id}" not found`);
      const nameNeedle = String(args.device_name ?? "").trim().toLowerCase();
      const dev = args.device_id
        ? track.devices.find((d) => d.handleId === String(args.device_id))
        : (track.devices.find((d) => d.name.toLowerCase() === nameNeedle) ??
          (nameNeedle ? track.devices.find((d) => d.name.toLowerCase().includes(nameNeedle)) : undefined));
      if (!dev) {
        const names = track.devices.map((d) => `"${d.name}" (${d.handleId})`).join(", ");
        throw new Error(`Matching device not found on "${track.name}". Current devices: ${names || "(none)"}`);
      }
      await track.deleteDevice(dev);
      return { deleted: dev.name, trackName: track.name };
    },
  },
  {
    name: "duplicate_device",
    description: "Duplicate an existing device on a track.",
    readOnly: false,
    inputSchema: {
      type: "object",
      required: ["track_id"],
      properties: { track_id: { type: "string" }, device_id: { type: "string" }, device_name: { type: "string" } },
    },
    execute: async (args, { host }) => {
      const track = resolveAnyTrack(host, args.track_id);
      if (!track) throw new Error(`Track "${args.track_id}" not found`);
      const nameNeedle = String(args.device_name ?? "").trim().toLowerCase();
      const dev = args.device_id
        ? track.devices.find((d) => d.handleId === String(args.device_id))
        : (track.devices.find((d) => d.name.toLowerCase() === nameNeedle) ??
          (nameNeedle ? track.devices.find((d) => d.name.toLowerCase().includes(nameNeedle)) : undefined));
      if (!dev) throw new Error("Matching device not found on track");
      const copy = await track.duplicateDevice(dev);
      return { handleId: copy.handleId, name: copy.name };
    },
  },
  {
    name: "set_device_params",
    description: "Adjust parameters on devices in a track chain (supports regular, return, and Master via track_id='master').",
    readOnly: false,
    compactInclude: true,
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
      const track = resolveAnyTrack(host, args.track_id);
      if (!track) throw new Error(`Track "${args.track_id}" not found`);
      if (!Array.isArray(args.changes)) throw new Error("changes must be an array");
      return applyDeviceParamChanges(args.changes as ParamChange[], track.devices);
    },
  },
  {
    name: "save_fx_chain",
    description: "Save a track's current device + parameter chain as a reusable portable FX Chain preset.",
    readOnly: false,
    inputSchema: {
      type: "object",
      required: ["track_id", "slug"],
      properties: {
        track_id: { type: "string" },
        slug: { type: "string" },
        name: { type: "string" },
        description: { type: "string" },
      },
    },
    execute: async (args, ctx) => {
      const track = resolveAnyTrack(ctx.host, args.track_id);
      if (!track) throw new Error(`Track "${args.track_id}" not found`);
      return getChainsStore(ctx).captureTrackChain(
        track,
        String(args.slug),
        typeof args.name === "string" ? args.name : undefined,
        typeof args.description === "string" ? args.description : undefined,
      );
    },
  },
  {
    name: "apply_fx_chain",
    description:
      "Apply a saved or built-in range-safe FX Chain preset (`drum-bus-glue`, `trap-808-knock`, `sub-bass-carve`, `melodic-space`, `dark-trap-bell`, `lofi-tape-warmth`, `edm-supersaw-pump`, `rhodes-neo-soul`, `cinematic-pad-wash`, `vocal-clarity`, `master-bus`) onto any track (including Master via track_id='master').",
    readOnly: false,
    compactInclude: true,
    inputSchema: {
      type: "object",
      required: ["track_id", "slug"],
      properties: {
        track_id: { type: "string" },
        slug: { type: "string" },
        clear_existing_effects: { type: "boolean" },
      },
    },
    execute: async (args, ctx) => {
      const track = resolveAnyTrack(ctx.host, args.track_id);
      if (!track) throw new Error(`Track "${args.track_id}" not found`);
      const preset = getChainsStore(ctx).get(String(args.slug));
      if (!preset) throw new Error(`FX chain "${args.slug}" not found`);
      if (!ctx.skipPerToolSnapshot) {
        await captureSessionSnapshot(ctx.host, ctx.snapshots, "mcp:apply_fx_chain", `Before applying chain "${preset.slug}"`);
      }
      return getChainsStore(ctx).applyChainToTrack(track, preset, {
        clearExistingEffects: Boolean(args.clear_existing_effects),
      });
    },
  },
  {
    name: "set_mixer",
    description: "Update mixer volume, panning, sends[] (all return buses A/B/C...), or mute/solo on any track.",
    readOnly: false,
    compactInclude: true,
    inputSchema: {
      type: "object",
      required: ["track_id"],
      properties: {
        track_id: { type: "string" },
        volume: { type: "number" },
        panning: { type: "number" },
        send_a: { type: "number" },
        sends: { type: "array", items: { type: "number" } },
        mute: { type: "boolean" },
        solo: { type: "boolean" },
      },
    },
    execute: async (args, { host }) => {
      const track = resolveAnyTrack(host, args.track_id);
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
      if (Array.isArray(args.sends)) {
        for (let i = 0; i < Math.min(track.mixer.sends.length, args.sends.length); i++) {
          const val = Number(args.sends[i]);
          if (Number.isFinite(val)) {
            await track.mixer.sends[i]!.setValue(val);
          }
        }
      } else if (args.send_a !== undefined && track.mixer.sends[0]) {
        const s = Number(args.send_a);
        if (!Number.isFinite(s)) throw new Error("send_a must be finite");
        await track.mixer.sends[0].setValue(s);
      }
      if (typeof args.mute === "boolean") track.mute = args.mute;
      if (typeof args.solo === "boolean") track.solo = args.solo;
      return {
        volume: await track.mixer.volume.getValue(),
        panning: await track.mixer.panning.getValue(),
        sends: await Promise.all(track.mixer.sends.map((s) => s.getValue())),
        mute: track.mute,
        solo: track.solo,
      };
    },
  },
  {
    name: "toggle_mix_ab",
    description: "Capture or A/B toggle lightweight mixer + device parameter state for rapid mix comparison without recreating clips.",
    readOnly: false,
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["capture_a", "capture_b", "toggle"] },
      },
    },
    execute: async (args, ctx) => {
      const ab = getAbController(ctx);
      const action = String(args.action ?? "toggle");
      if (action === "capture_a") {
        ab.stateA = await captureMixABState(ctx.host, "A");
        ab.current = "A";
        return { active: ab.current, hasA: true, hasB: Boolean(ab.stateB) };
      }
      if (action === "capture_b") {
        ab.stateB = await captureMixABState(ctx.host, "B");
        ab.current = "B";
        return { active: ab.current, hasA: Boolean(ab.stateA), hasB: true };
      }
      if (!ab.stateA) {
        ab.stateA = await captureMixABState(ctx.host, "A");
        ab.current = "A";
        return { active: "A", note: "Captured baseline Mix A. Adjust mix and call toggle_mix_ab again to capture/switch to B.", hasA: true, hasB: false };
      }
      if (ab.current === "A") {
        if (!ab.stateB) {
          ab.stateB = await captureMixABState(ctx.host, "B");
        }
        await applyMixABState(ctx.host, ab.stateB);
        ab.current = "B";
        return { active: "B", hasA: true, hasB: true };
      }
      ab.stateB = await captureMixABState(ctx.host, "B");
      await applyMixABState(ctx.host, ab.stateA);
      ab.current = "A";
      return { active: "A", hasA: true, hasB: true };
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
    name: "delete_cue_point",
    description: "Delete an Arrangement cue marker by cue_point_id or exact name.",
    readOnly: false,
    inputSchema: {
      type: "object",
      properties: { cue_point_id: { type: "string" }, name: { type: "string" } },
    },
    execute: async (args, { host, snapshots, skipPerToolSnapshot }) => {
      const id = typeof args.cue_point_id === "string" ? args.cue_point_id : "";
      const name = typeof args.name === "string" ? args.name.trim().toLowerCase() : "";
      const cp = host.song.cuePoints.find(
        (c) => (id && c.handleId === id) || (name && c.name.trim().toLowerCase() === name),
      );
      if (!cp) throw new Error(`Cue point not found (id="${id}", name="${name}")`);
      const removedName = cp.name;
      if (!skipPerToolSnapshot) {
        await captureSessionSnapshot(host, snapshots, "mcp:delete_cue_point", `Before deleting cue "${removedName}"`);
      }
      await host.song.deleteCuePoint(cp);
      return { deleted: true, name: removedName };
    },
  },
  {
    name: "restore_snapshot",
    description: "Restore a previously saved session snapshot by snapshot_id.",
    readOnly: false,
    compactInclude: true,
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
  {
    name: "osc_transport",
    description:
      "Control Ableton transport via optional CadenceOSC / AbletonOSC UDP sidecar (play, continue, stop, stop_all, set_playhead, set_loop, play_range, back_to_arranger).",
    readOnly: false,
    inputSchema: {
      type: "object",
      required: ["action"],
      properties: {
        action: {
          type: "string",
          enum: ["play", "continue", "stop", "stop_all", "set_playhead", "set_loop", "play_range", "back_to_arranger"],
        },
        beat: { type: "number" },
        loop_enabled: { type: "boolean" },
        loop_start: { type: "number" },
        loop_length: { type: "number" },
      },
    },
    execute: async (args, { osc }) => {
      if (!osc) throw new Error("OSC sidecar not initialized");
      const action = String(args.action);
      if (action === "play") await osc.play();
      else if (action === "continue") await osc.continuePlaying();
      else if (action === "stop") await osc.stop();
      else if (action === "stop_all") await osc.stopAllClips();
      else if (action === "set_playhead") await osc.setPlayhead(Number(args.beat ?? 0));
      else if (action === "back_to_arranger") await osc.backToArranger();
      else if (action === "play_range") {
        await osc.playRange(
          Number(args.loop_start ?? args.beat ?? 0),
          Number(args.loop_length ?? 4),
          Boolean(args.loop_enabled ?? true),
        );
      } else if (action === "set_loop") {
        await osc.setLoop(
          Boolean(args.loop_enabled ?? true),
          args.loop_start !== undefined ? Number(args.loop_start) : undefined,
          args.loop_length !== undefined ? Number(args.loop_length) : undefined,
        );
      } else {
        throw new Error(`Unsupported transport action "${action}"`);
      }
      return { ok: true, action };
    },
  },
  {
    name: "osc_fire_clip",
    description: "Trigger or stop a Session View clip slot via optional CadenceOSC / AbletonOSC UDP sidecar.",
    readOnly: false,
    inputSchema: {
      type: "object",
      required: ["track_index", "clip_index"],
      properties: {
        track_index: { type: "number" },
        clip_index: { type: "number" },
        stop: { type: "boolean" },
      },
    },
    execute: async (args, { osc }) => {
      if (!osc) throw new Error("OSC sidecar not initialized");
      const ti = Math.round(Number(args.track_index));
      const ci = Math.round(Number(args.clip_index));
      if (args.stop) await osc.stopClip(ti, ci);
      else await osc.fireClip(ti, ci);
      return { ok: true, trackIndex: ti, clipIndex: ci, stopped: Boolean(args.stop) };
    },
  },
  {
    name: "osc_fire_scene",
    description: "Fire a Session View scene via optional CadenceOSC / AbletonOSC UDP sidecar.",
    readOnly: false,
    inputSchema: {
      type: "object",
      required: ["scene_index"],
      properties: { scene_index: { type: "number" } },
    },
    execute: async (args, { osc }) => {
      if (!osc) throw new Error("OSC sidecar not initialized");
      const si = Math.round(Number(args.scene_index));
      await osc.fireScene(si);
      return { ok: true, sceneIndex: si };
    },
  },
  {
    name: "osc_write_automation",
    description:
      "Write smooth clip automation envelope ramps (Arrangement MIDI clips via Session-slot bridge or Session View clips) via CadenceOSC sidecar. Regular tracks only (Master/Main and Return tracks do not support clip automation in Ableton Live). Supports device parameters AND Track Mixer parameters via device_name='mixer' with param_name='volume' | 'panning' | 'send a' | 'send b' | 'send 0'.",
    readOnly: false,
    inputSchema: {
      type: "object",
      required: ["clip_index", "points"],
      properties: {
        view: { type: "string", enum: ["arrangement", "session"] },
        track_id: { type: "string", description: "Track handleId or name (preferred over track_index)." },
        track_index: { type: "number" },
        clip_index: { type: "number" },
        device_index: { type: "number" },
        param_index: { type: "number" },
        device_name: { type: "string", description: "Device name (exact or substring), or 'mixer' for track volume/panning/sends." },
        param_name: { type: "string", description: "Parameter name, or 'volume', 'panning', 'send a', 'send b', 'send 0' when device_name='mixer'." },
        points: {
          type: "array",
          items: {
            type: "object",
            required: ["time", "value"],
            properties: { time: { type: "number" }, value: { type: "number" } },
          },
        },
      },
    },
    execute: async (args, { host, osc }) => {
      if (!osc) throw new Error("OSC sidecar not initialized");
      if (!Array.isArray(args.points) || args.points.length === 0) {
        throw new Error("points must be a non-empty array");
      }
      let trackIdx = args.track_index !== undefined ? Number(args.track_index) : -1;
      if (typeof args.track_id === "string" && args.track_id.trim()) {
        const resolved = resolveAnyTrack(host, args.track_id);
        if (!resolved) throw new Error(`Track "${args.track_id}" not found`);
        trackIdx = host.song.tracks.findIndex((t) => t.handleId === resolved.handleId);
        if (trackIdx < 0) {
          throw new Error(`Track "${resolved.name}" is not a regular track with clip automation slots`);
        }
      }
      if (!Number.isInteger(trackIdx) || trackIdx < 0) {
        throw new Error("Provide a valid track_id or non-negative track_index");
      }
      const pts = args.points as Array<{ time: number; value: number }>;
      const useArr =
        args.view === "arrangement" ||
        (args.view !== "session" &&
          (typeof args.device_name === "string" || typeof args.param_name === "string"));
      const devRef: number | string =
        typeof args.device_name === "string" && args.device_name.trim()
          ? args.device_name.trim()
          : Number(args.device_index ?? 0);
      const paramRef: number | string =
        typeof args.param_name === "string" && args.param_name.trim()
          ? args.param_name.trim()
          : Number(args.param_index ?? 0);
      const res = useArr
        ? await osc.writeArrangementAutomation(trackIdx, Number(args.clip_index), devRef, paramRef, pts)
        : await osc.writeClipAutomation(trackIdx, Number(args.clip_index), devRef, paramRef, pts);
      if (!res.ok) {
        throw new Error(res.error || "CadenceOSC could not write clip automation");
      }
      if (useArr) {
        const refreshedTrack = host.song.tracks[trackIdx];
        const refreshedClip = refreshedTrack?.arrangementClips[Number(args.clip_index)];
        if (refreshedClip) {
          return { ...res, clipId: refreshedClip.handleId };
        }
      }
      return res;
    },
  },
  {
    name: "osc_load_browser_item",
    description: "Search Live Browser (plugins VST3/AU, drums, instruments, effects, samples, user_library) and load onto a track via CadenceOSC sidecar.",
    readOnly: false,
    inputSchema: {
      type: "object",
      required: ["track_id", "query"],
      properties: {
        track_id: { type: "string" },
        query: { type: "string" },
        category: {
          type: "string",
          enum: ["all", "plugins", "drums", "instruments", "audio_effects", "midi_effects", "samples", "user_library", "packs"],
        },
      },
    },
    execute: async (args, { host, osc }) => {
      if (!osc) throw new Error("OSC sidecar not initialized");
      const rawId = String(args.track_id);
      const idxFromId = host.song.tracks.findIndex((t) => t.handleId === rawId);
      const trackIdx = idxFromId >= 0 ? idxFromId : Number(args.track_id);
      if (!Number.isInteger(trackIdx) || trackIdx < 0) {
        throw new Error(`Invalid track_id "${args.track_id}"`);
      }
      return osc.loadBrowserItem(
        trackIdx,
        String(args.query),
        typeof args.category === "string" ? args.category : "all",
      );
    },
  },
  {
    name: "list_drum_kits",
    description: "List available real sampled Drum Rack presets (.adg) from Ableton Core Library & User Library index.",
    readOnly: true,
    compactInclude: true,
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        limit: { type: "number" },
      },
    },
    execute: async (args, ctx) => {
      const storageDir = ctx.storageDir ?? path.dirname(ctx.snapshots.snapshotsDir);
      const idx = loadLibraryIndex(storageDir);
      const matches = searchDrumKits(idx, typeof args.query === "string" ? args.query : "", Number(args.limit ?? 30));
      return {
        totalKits: idx.kits.length,
        scannedAt: idx.scannedAt || null,
        kits: matches.map((k) => ({
          name: k.name,
          slug: k.slug,
          category: k.category,
          source: k.source,
          ...(k.pack ? { pack: k.pack } : {}),
          padCount: k.pads.length,
          samplePads: k.pads.slice(0, 8).map((p) => `${p.note}:${p.label}`),
        })),
      };
    },
  },
  {
    name: "load_drum_kit",
    description: "Load a real sampled Ableton Drum Rack kit preset onto a MIDI track by kit name or query (populates Drum Rack + Simpler pads with real WAV/AIF samples).",
    readOnly: false,
    compactInclude: true,
    inputSchema: {
      type: "object",
      required: ["track_id", "kit_name"],
      properties: {
        track_id: { type: "string" },
        kit_name: { type: "string" },
        replace_existing: { type: "boolean" },
      },
    },
    execute: async (args, ctx) => {
      const track = resolveRegularTrack(ctx.host, args.track_id);
      if (!track || track.kind !== "midi") throw new Error(`MIDI track "${args.track_id}" not found`);
      const storageDir = ctx.storageDir ?? path.dirname(ctx.snapshots.snapshotsDir);
      const idx = loadLibraryIndex(storageDir);
      const q = String(args.kit_name).trim().toLowerCase().replace(/\.adg$/, "");
      const exact = idx.kits.find((k) => k.name.toLowerCase() === q || k.slug === q);
      const match = exact ?? searchDrumKits(idx, q, 1)[0];
      if (!match) {
        throw new Error(
          `Drum kit "${args.kit_name}" not found (indexed kits=${idx.kits.length}). Run "cadence library scan" if Library index is empty.`,
        );
      }

      if (!ctx.skipPerToolSnapshot) {
        await captureSessionSnapshot(ctx.host, ctx.snapshots, "mcp:load_drum_kit", `Before loading kit "${match.name}" on "${track.name}"`);
      }
      if (args.replace_existing !== false) {
        for (const dev of [...track.devices]) {
          if (dev.kind === "drum_rack" && match.source !== "factory_packs" && match.pads.length > 0) continue;
          try {
            await track.deleteDevice(dev);
          } catch {
            // ignore non-removable devices
          }
        }
      }

      const regularIdx = ctx.host.song.tracks.findIndex((t) => t.handleId === track.handleId);
      if ((match.source === "factory_packs" || match.pads.length === 0) && ctx.osc?.isEnabled() && regularIdx >= 0) {
        try {
          const oscRes = await ctx.osc.loadBrowserItem(regularIdx, match.name, "packs", 6000);
          if (oscRes.ok) {
            return {
              kitName: match.name,
              ...(match.pack ? { pack: match.pack } : {}),
              loadedVia: "CadenceOSC",
              loadedName: oscRes.loadedName,
              padCount: match.pads.length,
            };
          }
        } catch {
          // Fall back to sample-pad construction below if available
        }
      }
      if (match.pads.length === 0) {
        throw new Error(
          `Drum kit "${match.name}" is a synthesized/Pack kit with no standalone WAV pads; enable CadenceOSC in Ableton Live to load it via Live's Browser.`,
        );
      }

      const log = await buildPadsIntoRack(track, match.pads);
      return {
        kitName: match.name,
        ...(match.pack ? { pack: match.pack } : {}),
        padCount: match.pads.length,
        results: log,
        padMap: readDrumPadMap(track),
      };
    },
  },
  {
    name: "search_samples",
    description: "Search real WAV/AIF/FLAC samples across Ableton Core Library, User Library, Factory Packs, Splice, and configured extra sample folders. Use auditionable_only to find WAV or AIFF candidates for audition_samples.",
    readOnly: true,
    compactInclude: true,
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        category: {
          type: "string",
          enum: ["all", "kick", "snare", "hihat", "clap", "rim", "tom", "cymbal", "808", "bass", "vocal", "perc", "synth", "fx", "loop", "other"],
        },
        limit: { type: "number" },
        auditionable_only: { type: "boolean", description: "Filter to file extensions supported by audition_samples. File contents are checked when auditioning." },
      },
    },
    execute: async (args, ctx) => {
      const storageDir = ctx.storageDir ?? path.dirname(ctx.snapshots.snapshotsDir);
      const idx = loadLibraryIndex(storageDir);
      const searchIndex = args.auditionable_only === true
        ? { ...idx, samples: idx.samples.filter((sample) => samplePreviewFormat(sample.path) !== null) }
        : idx;
      const hits = searchSamples(
        searchIndex,
        typeof args.query === "string" ? args.query : "",
        typeof args.category === "string" ? args.category : undefined,
        Number(args.limit ?? 35),
      );
      return {
        totalSamples: idx.samples.length,
        scannedAt: idx.scannedAt || null,
        matches: hits.map((sample) => ({ ...sample, previewFormat: samplePreviewFormat(sample.path) })),
      };
    },
  },
  {
    name: "audition_samples",
    description: "Compare two or three indexed sample files from search_samples before committing a sample. Returns timing, dynamics, and spectral measurements. Audio-capable models hear the level-matched A/B/C preview as one WAV, with no edits to the Live set.",
    readOnly: true,
    compactInclude: true,
    inputSchema: {
      type: "object",
      required: ["sample_paths"],
      properties: {
        sample_paths: { type: "array", minItems: 2, maxItems: 3, uniqueItems: true, items: { type: "string" } },
        question: { type: "string", description: "Production goal to judge against, including the sample's musical role and any sounds it needs to complement." },
      },
      additionalProperties: false,
    },
    execute: async (args, ctx) => {
      const paths = args.sample_paths;
      if (!Array.isArray(paths) || paths.length < 2 || paths.length > 3 ||
        paths.some((p) => typeof p !== "string" || !path.isAbsolute(p)) || new Set(paths.map((p) => path.resolve(p))).size !== paths.length) {
        throw new Error("Provide two or three distinct sample_paths from search_samples");
      }

      const storageDir = ctx.storageDir ?? path.dirname(ctx.snapshots.snapshotsDir);
      const indexed = new Map(loadLibraryIndex(storageDir).samples.map((s) => [s.path, s]));
      const previews: Parameters<typeof combineAuditionAudio>[0] = [];
      const candidates = paths.map((candidatePath, i) => {
        const label = ["A", "B", "C"][i];
        const sample = indexed.get(candidatePath);
        if (!sample) {
          return { label, path: candidatePath, status: "unavailable", warning: "Sample is missing from the library index. Use a path from search_samples." };
        }
        const { name, path: samplePath, category, source } = sample;
        const candidate = { label, name, path: samplePath, category, source };
        try {
          const { attachment, dsp, isSilent } = prepareSampleAudition(samplePath, label);
          if (isSilent) {
            return { ...candidate, status: "silent", dsp, warning: "The opening excerpt is near-silent. Choose another candidate for this comparison." };
          }
          previews.push({ label, attachment });
          return { ...candidate, status: "ready", dsp };
        } catch (err) {
          return { ...candidate, status: "unavailable", warning: err instanceof Error ? err.message : String(err) };
        }
      });

      const question = typeof args.question === "string" && args.question.trim()
        ? args.question.trim()
        : "Which sample best fits the part based on attack, body, tone and tail?";
      const cfg = ctx.config;
      let listener: LLMProvider | undefined;
      if (ctx.inlineAudioForAgent === undefined && previews.length >= 2) {
        listener = ctx.providerOverride;
        if (!listener && cfg?.provider && cfg.model && supportsNativeAudioModel(cfg.provider, cfg.model) &&
          (cfg.apiKey || cfg.provider === "ollama" || cfg.provider === "custom")) {
          listener = createProvider(cfg as CadenceConfig);
        }
      }
      const audio = previews.length >= 2 && (ctx.inlineAudioForAgent || listener)
        ? combineAuditionAudio(previews, { levelMatch: true })
        : undefined;
      const ranges = new Map(audio?.ranges.map((range) => [range.label, range]));
      const timedCandidates = candidates.map((candidate) => ({ ...candidate, ...ranges.get(candidate.label) }));

      let perceptualCritique: string | undefined;
      let warning: string | undefined;
      if (audio && listener) {
        try {
          const reply = await listener.complete({
            messages: [{
              role: "user",
              content: `${question}\nCompare the labeled sample excerpts attached in order. Measurements are from the original excerpts before preview level matching.\n${JSON.stringify(timedCandidates)}`,
              audioAttachments: [audio.attachment],
            }],
          });
          perceptualCritique = reply.message.content?.trim() || undefined;
        } catch {
          warning = "The configured audio listener failed. The sample measurements are available for comparison.";
        }
      }
      if (previews.length < 2) warning = "Fewer than two audible samples. Replace unavailable or silent candidates and try again.";
      const audioDelivered = Boolean(audio && (ctx.inlineAudioForAgent || perceptualCritique));

      return {
        question,
        candidates: audioDelivered ? timedCandidates : candidates,
        audioDelivered,
        comparisonBasis: audioDelivered ? "audio" : previews.length >= 2 ? "dsp" : "unavailable",
        ...(warning ? { warning } : {}),
        ...(perceptualCritique ? { listenerModel: listener?.model, perceptualCritique } : {}),
        ...(audio && ctx.inlineAudioForAgent ? { __audioAttachment: audio.attachment } : {}),
      };
    },
  },
  {
    name: "load_sample_to_simpler",
    description: "Insert or reuse Simpler on a MIDI track and load a real audio sample (.wav/.aif/.flac) into it cleanly.",
    readOnly: false,
    compactInclude: true,
    inputSchema: {
      type: "object",
      required: ["track_id", "sample_path"],
      properties: {
        track_id: { type: "string" },
        sample_path: { type: "string" },
        replace_existing_instruments: { type: "boolean" },
      },
    },
    execute: async (args, ctx) => {
      const track = resolveRegularTrack(ctx.host, args.track_id);
      if (!track || track.kind !== "midi") throw new Error(`MIDI track "${args.track_id}" not found`);
      const samplePath = String(args.sample_path ?? "").trim();
      if (!samplePath) throw new Error("sample_path is required");

      if (!ctx.skipPerToolSnapshot) {
        await captureSessionSnapshot(ctx.host, ctx.snapshots, "mcp:load_sample_to_simpler", `Before loading sample onto "${track.name}"`);
      }
      if (args.replace_existing_instruments !== false) {
        for (const dev of [...track.devices]) {
          if (dev.kind !== "simpler") {
            try {
              await track.deleteDevice(dev);
            } catch {
              // ignore
            }
          }
        }
      }

      let simpler = track.devices.find((d) => d.kind === "simpler");
      if (!simpler) {
        simpler = await track.insertDevice("Simpler", 0);
      }
      if (!simpler.replaceSample) {
        throw new Error(`Device "${simpler.name}" does not support replaceSample`);
      }
      await simpler.replaceSample(samplePath);

      // Auto-detect sample root key from filename and calibrate Simpler Transpose
      // so that MIDI C3 (60) plays at the sample's natural pitch.
      // Supports filename patterns like: C4, C#3, Db3, C (defaults to C1)
      const basename = path.basename(samplePath);
      const nameWithoutExt = basename.replace(/\.[^/.]+$/, "");
      const pitchRegex = /([A-Ga-g])(?:#|b)?(-?\d+)?$/i;
      const pitchMatch = nameWithoutExt.match(pitchRegex);

      if (pitchMatch) {
        const noteLetter = pitchMatch[1].toUpperCase();
        const accidental = pitchMatch[2]; // "#" or "b" or undefined
        const octaveStr = pitchMatch[3];
        const octave = octaveStr !== undefined ? Number(octaveStr) : 1; // default to C1 per issue convention

        // Construct full note name for pitch class lookup (e.g. "C#", "Db")
        const fullNoteName = accidental ? `${noteLetter}${accidental}` : noteLetter;
        let rootMidi: number | undefined;
        try {
          rootMidi = noteNameAndOctaveToMidi(fullNoteName, octave);
        } catch {
          // If note name mapping fails, skip transpose calibration
          rootMidi = undefined;
        }

        if (rootMidi !== undefined) {
          const transpose = calculateSimplerTranspose(rootMidi);

          // Find the Transpose parameter on the Simpler device and set it
          const transposeParam = simpler.parameters.find(
            (p: { name: string }) => p.name === "Transpose",
          );
          if (transposeParam) {
            const clamped = Math.max(
              transposeParam.min,
              Math.min(transposeParam.max, transpose),
            );
            await transposeParam.setValue(clamped);
          }
        }
      }

      return {
        trackName: track.name,
        deviceName: simpler.name,
        sampleFilePath: samplePath,
      };
    },
  },
  {
    name: "build_drum_kit_from_samples",
    description: "Build a custom Drum Rack on a MIDI track populated with specific sample paths per pad note (e.g. kick=36, snare=38, hat=42).",
    readOnly: false,
    inputSchema: {
      type: "object",
      required: ["track_id", "pads"],
      properties: {
        track_id: { type: "string" },
        pads: {
          type: "array",
          items: {
            type: "object",
            required: ["note", "sample_path"],
            properties: {
              note: { type: "number" },
              sample_path: { type: "string" },
              label: { type: "string" },
            },
          },
        },
        replace_existing: { type: "boolean" },
      },
    },
    execute: async (args, ctx) => {
      const track = resolveRegularTrack(ctx.host, args.track_id);
      if (!track || track.kind !== "midi") throw new Error(`MIDI track "${args.track_id}" not found`);
      if (!Array.isArray(args.pads) || args.pads.length === 0) {
        throw new Error("pads must be a non-empty array");
      }

      if (!ctx.skipPerToolSnapshot) {
        await captureSessionSnapshot(ctx.host, ctx.snapshots, "mcp:build_drum_kit", `Before building custom kit on "${track.name}"`);
      }
      if (args.replace_existing !== false) {
        for (const dev of [...track.devices]) {
          if (dev.kind === "drum_rack") continue;
          try {
            await track.deleteDevice(dev);
          } catch {
            // ignore
          }
        }
      }

      const kitsInput = (args.pads as Array<{ note: number; sample_path: string; label?: string }>).map((p) => ({
        note: Math.round(Number(p.note)),
        samplePath: String(p.sample_path),
        label: p.label?.trim() || path.basename(String(p.sample_path)).replace(/\.[^.]+$/, ""),
      }));
      const lines = await buildPadsIntoRack(track, kitsInput);
      return { padCount: kitsInput.length, results: logLinesSafe(lines), padMap: readDrumPadMap(track) };
    },
  },
  {
    name: "list_browser_presets",
    description: "Find exact loadable instrument, plugin, or drum preset names in Ableton Live's Browser via CadenceOSC. Use these names to audition alternatives on the same MIDI phrase.",
    readOnly: true,
    compactInclude: true,
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Short sound or instrument search, such as 'electric piano'." },
        category: { type: "string", enum: [...BROWSER_PRESET_CATEGORIES] },
        limit: { type: "integer", minimum: 1, maximum: 30 },
      },
    },
    execute: async (args, ctx) => {
      const { osc } = ctx;
      if (!osc?.isEnabled()) throw new Error("Browser presets require CadenceOSC connected to Ableton Live.");
      const category = typeof args.category === "string" ? args.category : "instruments";
      const query = typeof args.query === "string" ? args.query.trim() : "";
      const rawLimit = Number(args.limit ?? 12);
      const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(30, Math.round(rawLimit))) : 12;
      const names = await osc.listBrowserItems(category, query, limit);
      const merged = new Set<string>(names.filter(Boolean));
      if (
        merged.size < limit &&
        (category === "packs" ||
          category === "all" ||
          category === "instruments" ||
          category === "drums" ||
          category === "audio_effects" ||
          category === "midi_effects")
      ) {
        const storageDir = ctx.storageDir ?? path.dirname(ctx.snapshots.snapshotsDir);
        const idx = loadLibraryIndex(storageDir);
        const kindFilter =
          category === "instruments"
            ? "instrument"
            : category === "drums"
              ? "drum_kit"
              : category === "audio_effects"
                ? "audio_effect"
                : category === "midi_effects"
                  ? "midi_effect"
                  : "all";
        for (const p of searchPresets(idx, query, { kind: kindFilter, limit })) {
          merged.add(p.name);
          if (merged.size >= limit) break;
        }
      }
      return { category, presets: [...merged].slice(0, limit) };
    },
  },
  {
    name: "search_pack_presets",
    description:
      "Instantly search indexed Ableton Factory Pack presets (.adg/.adv instruments, drum kits, audio/MIDI FX racks) on disk across all installed Packs without waiting for Live Browser walks.",
    readOnly: true,
    compactInclude: true,
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search keywords (e.g. 'grand piano', 'cello', 'string quartet', 'wood', 'brush', 'reverb')." },
        kind: {
          type: "string",
          enum: ["all", "instrument", "drum_kit", "audio_effect", "midi_effect"],
        },
        pack: { type: "string", description: "Optional Pack name filter (e.g. 'Grand Piano', 'Spitfire', 'Drum Essentials', 'Lost and Found')." },
        limit: { type: "integer", minimum: 1, maximum: 60 },
      },
    },
    execute: async (args, ctx) => {
      const storageDir = ctx.storageDir ?? path.dirname(ctx.snapshots.snapshotsDir);
      const idx = loadLibraryIndex(storageDir);
      const allPresets = Array.isArray(idx.presets) ? idx.presets : [];
      const query = typeof args.query === "string" ? args.query.trim() : "";
      const kind = typeof args.kind === "string" ? args.kind : "all";
      const pack = typeof args.pack === "string" ? args.pack.trim() : undefined;
      const rawLimit = Number(args.limit ?? 25);
      const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(60, Math.round(rawLimit))) : 25;
      const matches = searchPresets(idx, query, { kind, pack, limit });
      const installedPacks = [...new Set(allPresets.map((p) => p.pack))].sort();
      return {
        totalPresets: allPresets.length,
        packs: installedPacks,
        presets: matches.map((p) => ({
          name: p.name,
          pack: p.pack,
          kind: p.kind,
          category: p.category,
        })),
        loadHint:
          "Use load_plugin_or_preset(track_id, query=name, category='packs') for instruments/FX or load_drum_kit(track_id, kit_name=name) for drum kits.",
      };
    },
  },
  {
    name: "audition_instrument_candidates",
    description: "Audition 2–3 real instruments, Browser presets, or sampled Drum Rack kits on the same existing MIDI phrase. Also compares octave registers of the same sound. Returns level-matched, labeled A/B/C audio and actual matches; temporary tracks are removed. Requires connected CadenceOSC, CadenceAudioTap, and stopped Ableton transport. Commit the winner separately.",
    readOnly: false,
    compactInclude: true,
    inputSchema: {
      type: "object",
      required: ["track_id", "candidates"],
      properties: {
        track_id: { type: "string", description: "Source MIDI track containing the phrase to audition." },
        clip_id: { type: "string", description: "Arrangement or Session View MIDI clip handle. Defaults to the first playable clip." },
        bars: { type: "number", exclusiveMinimum: 0, maximum: 4, description: "Bars from the clip start. Defaults to 2, with at most 4.6 seconds of MIDI per candidate." },
        candidates: {
          type: "array", minItems: 2, maxItems: 3,
          items: {
            type: "object",
            required: ["name"],
            properties: {
              name: { type: "string", description: "Native device name, exact Browser name from list_browser_presets, or exact kit name/slug from list_drum_kits." },
              category: { type: "string", enum: [...INSTRUMENT_CATEGORIES], description: "Use 'native' for a native device and 'drum_kit' for an indexed sampled kit. If omitted, tries a native instrument, then the Live Instruments Browser." },
              octave_shift: { type: "integer", minimum: -2, maximum: 2, description: "Whole octaves above or below the source pitches. Defaults to 0. Keep drum pad pitches at 0." },
            },
            additionalProperties: false,
          },
        },
      },
      additionalProperties: false,
    },
    execute: async (args, ctx) => {
      const track = resolveAnyTrack(ctx.host, args.track_id);
      if (!track) throw new Error(`Track "${args.track_id}" not found`);
      const { comparison, ...results } = await auditionInstrumentCandidates({
        host: ctx.host,
        osc: ctx.osc,
        storageDir: ctx.storageDir ?? path.dirname(ctx.snapshots.snapshotsDir),
        track,
        clipId: typeof args.clip_id === "string" ? args.clip_id : undefined,
        bars: args.bars === undefined ? undefined : Number(args.bars),
        candidates: args.candidates,
        bridgeAdminToken: ctx.config?.bridgeAdminToken,
        signal: ctx.signal,
        _captureOverride: ctx._instrumentCaptureOverride,
      });
      return {
        ...results,
        ...(comparison ? { comparisonRanges: comparison.ranges } : {}),
        ...(ctx.inlineAudioForAgent && comparison ? { __audioAttachment: comparison.attachment } : {}),
      };
    },
  },
  {
    name: "list_installed_plugins",
    description:
      "List installed 3rd-party VST3, Audio Unit (AU), and VST2 plugins from the local library index (and live CadenceOSC browser if connected). Filter by format or role ('instrument', 'audio_effect', 'midi_effect').",
    readOnly: true,
    compactInclude: true,
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        format: { type: "string", enum: ["vst3", "au", "vst2", "browser"] },
        role: { type: "string", enum: ["all", "instrument", "audio_effect", "midi_effect", "unknown"] },
        limit: { type: "number" },
      },
    },
    execute: async (args, ctx) => {
      const storageDir = ctx.storageDir ?? path.dirname(ctx.snapshots.snapshotsDir);
      const idx = loadLibraryIndex(storageDir);
      const fmt =
        args.format === "vst3" || args.format === "au" || args.format === "vst2" || args.format === "browser"
          ? args.format
          : undefined;
      const role =
        args.role === "all" ||
        args.role === "instrument" ||
        args.role === "audio_effect" ||
        args.role === "midi_effect" ||
        args.role === "unknown"
          ? (args.role as PluginRole | "all")
          : undefined;
      const matches = searchPlugins(
        idx,
        typeof args.query === "string" ? args.query : "",
        fmt,
        Number(args.limit ?? 50),
        role,
      );
      let browserPlugins: string[] | null = null;
      if (ctx.osc?.isEnabled()) {
        try {
          browserPlugins = await ctx.osc.listBrowserItems(
            "plugins",
            typeof args.query === "string" ? args.query : "",
            Number(args.limit ?? 30),
            1200,
          );
        } catch {
          browserPlugins = null;
        }
      }
      return {
        totalPlugins: idx.plugins.length,
        indexedPlugins: matches,
        liveBrowserPlugins: browserPlugins,
        note: "Load any 3rd-party VST3/AU/VST2 plugin onto a track with load_plugin_or_preset(track_id, query=name, category='plugins'). Requires CadenceOSC enabled.",
      };
    },
  },
  {
    name: "rescan_library",
    description:
      "Re-index the user's installed 3rd-party VST3/AU/VST2 plugins, Ableton Audio/MIDI Effects, Factory Packs, Drum Kits, and samples (using local disk scan and live CadenceOSC Browser inventory when connected).",
    readOnly: false,
    compactInclude: true,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    execute: async (_args, ctx) => {
      const storageDir = ctx.storageDir ?? path.dirname(ctx.snapshots.snapshotsDir);
      const { index, usedLiveBrowser } = await rescanLibrary({
        storageDir,
        extraSampleDirs: ctx.config?.extraSampleDirs,
        osc: ctx.osc,
      });
      const presets = index.presets ?? [];
      const packs = [...new Set(presets.filter((p) => p.source === "factory_packs").map((p) => p.pack))].sort();
      return {
        scannedAt: index.scannedAt,
        usedLiveBrowser,
        plugins: index.plugins.length,
        presets: presets.length,
        audioEffects: presets.filter((p) => p.kind === "audio_effect").length,
        kits: index.kits.length,
        samples: index.samples.length,
        packs,
      };
    },
  },
  {
    name: "load_plugin_or_preset",
    description: "Load a 3rd-party VST3/AU plugin, Ableton .adg/.adv preset, or native Live device onto a track (uses CadenceOSC Live Browser when enabled, or native insertDevice fallback).",
    readOnly: false,
    compactInclude: true,
    inputSchema: {
      type: "object",
      required: ["track_id", "query"],
      properties: {
        track_id: { type: "string" },
        query: { type: "string" },
        exact: { type: "boolean", description: "Use exact CadenceOSC Browser matching when committing an auditioned preset. Requires an updated CadenceOSC sidecar." },
        category: {
          type: "string",
          enum: ["all", "plugins", "drums", "instruments", "audio_effects", "midi_effects", "samples", "user_library", "packs"],
        },
      },
    },
    execute: async (args, ctx) => {
      const track = resolveAnyTrack(ctx.host, args.track_id);
      if (!track) throw new Error(`Track "${args.track_id}" not found`);
      const query = String(args.query ?? "").trim();
      if (!query) throw new Error("query is required");

      const regularIdx = ctx.host.song.tracks.findIndex((t) => t.handleId === track.handleId);
      const isMaster = track.handleId === ctx.host.song.mainTrack.handleId;
      const oscTrackIdx = isMaster ? -1 : regularIdx;
      const category = typeof args.category === "string" ? args.category : "all";
      if (args.exact === true) {
        if (!ctx.osc?.isEnabled() || (regularIdx < 0 && !isMaster)) {
          throw new Error("Exact preset loading requires CadenceOSC and a regular track or Master.");
        }
        try {
          const res = await ctx.osc.loadBrowserItem(oscTrackIdx, query, category, 6000, { trackName: track.name });
          if (res.ok) {
            return { loadedVia: "CadenceOSC", loadedName: res.loadedName, trackName: track.name };
          }
        } catch {
          // Fall back once to non-exact Browser matching (e.g. older CadenceOSC sidecar or slow pack scan)
        }
        try {
          const fallback = await ctx.osc.loadBrowserItem(oscTrackIdx, query, category, 6000);
          if (fallback.ok) {
            return { loadedVia: "CadenceOSC", loadedName: fallback.loadedName, trackName: track.name, exactFallback: true };
          }
        } catch (err) {
          throw new Error(`Exact Browser loading failed. Update CadenceOSC and check its connection. ${(err as Error).message}`);
        }
        throw new Error(`Exact Browser preset "${query}" could not be loaded on "${track.name}".`);
      }
      let oscConnected = false;
      if (ctx.osc?.isEnabled() && (regularIdx >= 0 || isMaster)) {
        try {
          const res = await ctx.osc.loadBrowserItem(oscTrackIdx, query, category, 6000);
          oscConnected = true;
          if (res.ok) return { loadedVia: "CadenceOSC", loadedName: res.loadedName, trackName: track.name };
        } catch {
          // OSC unreachable -> fall back below
        }
      }

      const storageDir = ctx.storageDir ?? path.dirname(ctx.snapshots.snapshotsDir);
      const idx = loadLibraryIndex(storageDir);
      const exactPlugin = searchPlugins(idx, query, undefined, 5).filter(
        (p) => p.name.toLowerCase() === query.toLowerCase(),
      );
      if (args.category === "plugins" || exactPlugin.length > 0) {
        const hints = (exactPlugin.length ? exactPlugin : searchPlugins(idx, query, undefined, 5)).map(
          (p) => `${p.name} (${p.format})`,
        );
        if (oscConnected) {
          throw new Error(
            `Plugin "${query}" was not found in Ableton Live's Browser via CadenceOSC` +
              (hints.length ? ` (indexed local plugins: ${hints.join(", ")}).` : "."),
          );
        }
        throw new Error(
          `3rd-party plugin "${query}" cannot be loaded natively by Live SDK 1.0 ` +
            (hints.length ? `(found: ${hints.join(", ")}). ` : "") +
            `Run \`cadence sidecar install && cadence config set --osc-enabled true\` and select CadenceOSC in Live Preferences -> MIDI -> Control Surface.`,
        );
      }

      // Native Live device fallback
      try {
        const dev = await track.insertDevice(query, track.devices.length);
        return { loadedVia: "NativeSDK", handleId: dev.handleId, loadedName: dev.name };
      } catch {
        if (oscConnected && ctx.osc) {
          const tokens = query.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
          const fallbackToken = tokens[tokens.length - 1] ?? query;
          const suggestions = await ctx.osc
            .listBrowserItems(category, fallbackToken, 6, 1200)
            .catch(() => [] as string[]);
          throw new Error(
            `Preset "${query}" was not found in Ableton Live's Browser` +
              (suggestions.length > 0
                ? `. Closest Live Browser matches: ${suggestions.join(", ")}.`
                : ". Try a shorter query or load a native instrument (`Drift`, `Wavetable`, `Electric`, `Analog`)."),
          );
        }
        const pluginHints = searchPlugins(idx, query, undefined, 5).map((p) => `${p.name} (${p.format})`);
        throw new Error(
          `Could not load "${query}" natively (Live SDK 1.0 cannot load 3rd-party VST3/AU plugins or Browser presets directly). ` +
            (pluginHints.length ? `Found matching local plugins: ${pluginHints.join(", ")}. ` : "") +
            `Run \`cadence sidecar install && cadence config set --osc-enabled true\` and select CadenceOSC in Live Preferences -> MIDI -> Control Surface.`,
        );
      }
    },
  },
  {
    name: "research_music_style",
    description:
      "Research an artist, subgenre, or track style online (Ableton breakdowns, BPM, drum bounce, harmony, sound design, FX chains) and inspect matching cached skills before composing.",
    readOnly: true,
    compactInclude: false,
    inputSchema: {
      type: "object",
      required: ["style"],
      properties: {
        style: { type: "string" },
        focus: { type: "string" },
        max_sources: { type: "number" },
        fetch_articles: { type: "boolean" },
      },
    },
    execute: async (args, ctx) => {
      const style = String(args.style ?? "").trim();
      if (!style) throw new Error("style is required");

      const registry = getSkillRegistry(ctx);
      const customSkills = registry.listCustom();
      const matchedCustom = customSkills.find((s) => s.keywords.test(style));
      const cachedSkill = matchedCustom
        ? { id: matchedCustom.id, content: matchedCustom.content }
        : null;

      if (!ctx.config?.allowWebFetch) {
        return {
          style,
          cachedSkill,
          onlineResearchAvailable: false,
          hint:
            "Online style research is disabled (allowWebFetch=false). Enable 'Allow web fetch' in Cadence Settings or run `cadence config set --allow-web true` so Cadence can research artist/subgenre production techniques online.",
        };
      }

      const research = await researchMusicStyleOnline(
        {
          style,
          focus: typeof args.focus === "string" ? args.focus : undefined,
          maxSources: args.max_sources !== undefined ? Number(args.max_sources) : undefined,
          fetchArticles: args.fetch_articles !== undefined ? Boolean(args.fetch_articles) : true,
        },
        {
          allowWebFetch: ctx.config.allowWebFetch,
          allowlist: ctx.config.webAllowlist,
          timeoutMs: ctx.config.timeoutMs,
        },
      );

      return {
        style,
        cachedSkill,
        onlineResearchAvailable: true,
        research,
      };
    },
  },
  {
    name: "save_style_skill",
    description:
      "Save a distilled artist or subgenre production guide into ~/.cadence/skills/<slug>.md so future matching prompts load it automatically.",
    readOnly: false,
    inputSchema: {
      type: "object",
      required: ["slug", "keywords", "content"],
      properties: {
        slug: { type: "string" },
        style: { type: "string" },
        keywords: { type: "array", items: { type: "string" } },
        content: { type: "string" },
        sources: { type: "array", items: { type: "string" } },
      },
    },
    execute: async (args, ctx) => {
      const slug = String(args.slug ?? "").trim();
      const content = String(args.content ?? "").trim();
      if (!slug) throw new Error("slug is required");
      if (!content) throw new Error("content is required");

      const keywords = Array.isArray(args.keywords)
        ? args.keywords.filter((k): k is string => typeof k === "string" && k.trim().length > 0)
        : [slug];
      const sources = Array.isArray(args.sources)
        ? args.sources.filter((s): s is string => typeof s === "string" && s.trim().length > 0)
        : [];
      const style = typeof args.style === "string" && args.style.trim() ? args.style.trim() : slug;

      const markdown = formatStyleSkillMarkdown({ style, keywords, content, sources });
      const savedPath = getSkillRegistry(ctx).installCustomSkill(slug, markdown);
      return { saved: true, slug, path: savedPath };
    },
  },
  {
    name: "batch_actions",
    description:
      "Execute multiple Cadence tool actions sequentially in a single call (up to 60 actions) to dramatically reduce steps and tokens. Ideal for creating multiple cue points, tracks, MIDI clips, FX chains, mixer edits, device param tweaks, or library searches.",
    readOnly: false,
    compactInclude: true,
    inputSchema: {
      type: "object",
      required: ["actions"],
      properties: {
        actions: {
          type: "array",
          maxItems: 60,
          items: {
            type: "object",
            required: ["tool"],
            properties: {
              tool: { type: "string", description: "Name of the Cadence tool to execute." },
              args: { type: "object", description: "Arguments object for that tool." },
            },
          },
        },
        stop_on_error: {
          type: "boolean",
          description: "If true, stop executing remaining actions on the first failure (default: false).",
        },
      },
    },
    execute: async (args, ctx) => {
      if (!Array.isArray(args.actions) || args.actions.length === 0) {
        throw new Error("actions must be a non-empty array");
      }
      if (args.actions.length > 60) {
        throw new Error("batch_actions supports at most 60 actions per call");
      }
      const stopOnError = Boolean(args.stop_on_error);
      const actions = args.actions as Array<{ tool?: unknown; args?: unknown }>;

      if (!ctx.skipPerToolSnapshot) {
        const hasMutation = actions.some((a) => {
          const spec = TOOLS.find((t) => t.name === String(a?.tool ?? ""));
          return spec && !spec.readOnly;
        });
        if (hasMutation) {
          await captureSessionSnapshot(
            ctx.host,
            ctx.snapshots,
            "mcp:batch_actions",
            `Before batch_actions (${actions.length} actions)`,
          );
        }
      }

      const childCtx: McpContext = { ...ctx, skipPerToolSnapshot: true, onBatchAction: undefined };
      const results: Array<{ index: number; tool: string; ok: boolean; result?: unknown; error?: string }> = [];
      let succeeded = 0;
      let failed = 0;

      for (let i = 0; i < actions.length; i++) {
        if (ctx.signal?.aborted) {
          throw new Error("Request aborted");
        }
        const item = actions[i];
        const toolName = typeof item?.tool === "string" ? item.tool.trim() : "";
        const toolArgs =
          item?.args && typeof item.args === "object" && !Array.isArray(item.args)
            ? (item.args as Record<string, unknown>)
            : {};
        const subSpec = TOOLS.find((t) => t.name === toolName);
        const readOnly = Boolean(subSpec?.readOnly);

        ctx.onBatchAction?.({
          phase: "start",
          index: i,
          total: actions.length,
          tool: toolName || "unknown",
          args: toolArgs,
          readOnly,
        });
        const itemT0 = performance.now();

        if (!toolName) {
          const errMsg = "Action is missing a valid tool name";
          const durationMs = Number((performance.now() - itemT0).toFixed(2));
          failed++;
          results.push({ index: i, tool: "", ok: false, error: errMsg });
          ctx.onBatchAction?.({
            phase: "end",
            index: i,
            total: actions.length,
            tool: "unknown",
            args: toolArgs,
            readOnly: false,
            ok: false,
            durationMs,
            error: errMsg,
            summary: errMsg,
          });
          if (stopOnError) break;
          continue;
        }
        if (toolName === "batch_actions") {
          const errMsg = "Nested batch_actions is not allowed";
          const durationMs = Number((performance.now() - itemT0).toFixed(2));
          failed++;
          results.push({ index: i, tool: toolName, ok: false, error: errMsg });
          ctx.onBatchAction?.({
            phase: "end",
            index: i,
            total: actions.length,
            tool: toolName,
            args: toolArgs,
            readOnly: false,
            ok: false,
            durationMs,
            error: errMsg,
            summary: errMsg,
          });
          if (stopOnError) break;
          continue;
        }

        try {
          const raw = await executeMcpTool(toolName, toolArgs, childCtx);
          let clean: unknown = raw;
          if (raw && typeof raw === "object" && !Array.isArray(raw) && "__audioAttachment" in raw) {
            const { __audioAttachment: _stripped, ...rest } = raw as Record<string, unknown>;
            clean = rest;
          }
          const durationMs = Number((performance.now() - itemT0).toFixed(2));
          const json = JSON.stringify(clean);
          const summary = json.length > 160 ? `${json.slice(0, 157)}…` : json;
          succeeded++;
          results.push({ index: i, tool: toolName, ok: true, result: clean });
          ctx.onBatchAction?.({
            phase: "end",
            index: i,
            total: actions.length,
            tool: toolName,
            args: toolArgs,
            readOnly,
            ok: true,
            durationMs,
            summary,
          });
        } catch (err) {
          const errMsg = (err as Error).message;
          const durationMs = Number((performance.now() - itemT0).toFixed(2));
          failed++;
          results.push({ index: i, tool: toolName, ok: false, error: errMsg });
          ctx.onBatchAction?.({
            phase: "end",
            index: i,
            total: actions.length,
            tool: toolName,
            args: toolArgs,
            readOnly,
            ok: false,
            durationMs,
            error: errMsg,
            summary: errMsg,
          });
          if (stopOnError) break;
        }
      }

      return {
        total: actions.length,
        succeeded,
        failed,
        results,
      };
    },
  },
];

function logLinesSafe(lines: string[]): string[] {
  return lines.slice(0, 64);
}

// Validate safe path export in case future callers pass relative paths cleanly
void fs;
void os;
void assertPathInside;

export function listMcpTools(scope: AuthScope, compact = false): McpToolSpec[] {
  return TOOLS.filter((t) => {
    if (scope === "readonly" && !t.readOnly) return false;
    if (compact && !t.compactInclude) return false;
    return true;
  });
}

export async function executeMcpTool(
  name: string,
  args: Record<string, unknown>,
  ctx: McpContext,
): Promise<unknown> {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) {
    throw new Error(`Unknown tool "${name}"`);
  }
  if (!tool.readOnly && ctx.scope !== "admin") {
    throw new Error(`Read-only scope cannot invoke mutating tool "${name}"`);
  }
  return tool.execute(args, ctx);
}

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
            serverInfo: { name: "cadence-live", version: CADENCE_VERSION },
          },
        },
      };

    case "ping":
      return { status: 200, body: { jsonrpc: "2.0", id, result: {} } };

    case "tools/list": {
      const visible = listMcpTools(ctx.scope);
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
              content: [
                {
                  type: "text",
                  text: JSON.stringify(result, (_k, v) => (typeof v === "bigint" ? Number(v) : v), 2),
                },
              ],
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
              { uri: "cadence://chains", name: "FX Chain Presets", mimeType: "application/json" },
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
      if (uri === "cadence://chains") {
        return {
          status: 200,
          body: {
            jsonrpc: "2.0",
            id,
            result: {
              contents: [{ uri, mimeType: "application/json", text: JSON.stringify(getChainsStore(ctx).list(), null, 2) }],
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

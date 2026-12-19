import * as path from "node:path";
import type { URLSearchParams } from "node:url";
import { CadenceSessionAgent, type AgentMode } from "../agent/session-agent.js";
import {
  captureLightState,
  diffSessionStates,
  formatSessionDiff,
  snapshotToLightState,
} from "../agent/session-diff.js";
import { analyzeWavFile } from "../core/audio/wav-analyzer.js";
import { FxChainStore } from "../core/chains/store.js";
import type { CadenceConfig } from "../core/config.js";
import { loadLibraryIndex, rescanLibrary, inferPluginRole } from "../core/library/indexer.js";
import { loadProducerProfile, saveProducerProfile } from "../core/memory/producer-profile.js";
import { encodeMidiFile } from "../core/midi/smf.js";
import { clipColorForTrack, type MidiNote } from "../core/music/theory.js";
import { runMelodyValidators } from "../core/music/validators.js";
import { SkillRegistry } from "../core/skills/registry.js";
import type { SnapshotStore } from "../core/snapshots/store.js";
import type { LiveAudioClip, LiveHost, LiveMidiClip } from "../live/adapter.js";
import { buildSessionContext, getSongTimeSignature, isDrumTrack } from "../live/context-builder.js";
import { captureSessionSnapshot, restoreSessionSnapshot } from "../live/mutations.js";
import type { LLMProvider } from "../providers/types.js";
import type { AbletonOscSidecar } from "../sidecar/osc-client.js";
import { executeMcpTool, type AuthScope, type MixABController } from "./mcp-handler.js";

export interface RestResponse {
  status: number;
  contentType?: string;
  body: unknown;
}

export async function handleRestRequest(opts: {
  method: string;
  pathname: string;
  searchParams?: URLSearchParams;
  body: Record<string, unknown>;
  host: LiveHost;
  snapshots: SnapshotStore;
  scope: AuthScope;
  config?: CadenceConfig;
  getConfig?: () => CadenceConfig;
  storageDir?: string;
  chains?: FxChainStore;
  skills?: SkillRegistry;
  osc?: AbletonOscSidecar;
  agents?: Map<string, CadenceSessionAgent>;
  abState?: MixABController;
  providerOverride?: LLMProvider;
}): Promise<RestResponse> {
  const { method, pathname, body, host, snapshots, scope } = opts;
  const song = host.song;
  const storageDir = opts.storageDir ?? path.dirname(snapshots.snapshotsDir);
  const chains = opts.chains ?? new FxChainStore(storageDir);
  const skills = opts.skills ?? new SkillRegistry(storageDir);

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
          clips: t.arrangementClips.map((c) => {
            if (c.kind === "midi") {
              const notes = (c as LiveMidiClip).notes;
              const maxPreview = 120;
              const step = notes.length > maxPreview ? notes.length / maxPreview : 1;
              // [startTime, pitch, duration, velocity] — velocity appended as 4th element (backward-compatible)
              const notesPreview: Array<[number, number, number, number]> = [];
              for (let i = 0; i < Math.min(notes.length, maxPreview); i++) {
                const n = notes[Math.floor(i * step)]!;
                notesPreview.push([
                  Number(n.startTime.toFixed(3)),
                  n.pitch,
                  Number(n.duration.toFixed(3)),
                  Math.max(1, Math.min(127, Math.round(Number.isFinite(n.velocity) ? Number(n.velocity) : 100))),
                ]);
              }
              return {
                handleId: c.handleId,
                name: c.name,
                kind: c.kind,
                startTime: c.startTime,
                duration: c.duration,
                color: c.color,
                muted: c.muted,
                noteCount: notes.length,
                notesPreview,
              };
            }
            return {
              handleId: c.handleId,
              name: c.name,
              kind: c.kind,
              startTime: c.startTime,
              duration: c.duration,
              color: c.color,
              muted: c.muted,
            };
          }),
          sessionClipCount: t.clipSlots.filter((s) => s.clip !== null).length,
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

  const stateMatch = pathname.match(/^\/api\/v1\/tracks\/([^/]+)\/state$/);
  if (method === "POST" && stateMatch) {
    const denied = requireAdmin();
    if (denied) return denied;
    const trackId = decodeURIComponent(stateMatch[1]!);
    const track = song.tracks.find((t) => t.handleId === trackId);
    if (!track) return { status: 404, body: { error: `Track "${trackId}" not found` } };
    for (const key of ["mute", "solo", "arm"] as const) {
      if (body[key] !== undefined && typeof body[key] !== "boolean") {
        return { status: 400, body: { error: `"${key}" must be a boolean` } };
      }
    }
    try {
      if (typeof body.mute === "boolean") track.mute = body.mute;
      if (typeof body.solo === "boolean") track.solo = body.solo;
      if (typeof body.arm === "boolean") track.arm = body.arm;
    } catch (err) {
      return { status: 400, body: { error: (err as Error).message } };
    }
    return {
      status: 200,
      body: { handleId: track.handleId, name: track.name, mute: track.mute, solo: track.solo, arm: track.arm },
    };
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
              slideMode: Boolean(body.slideMode),
              allowBorrowedChords: Boolean(body.allowBorrowedChords),
            }).notes;

      const clip = await track.createMidiClip(startTime, duration);
      if (typeof body.name === "string" && body.name.trim()) clip.name = body.name.trim();
      clip.notes = notes;
      clip.color = clipColorForTrack(track.name, drum);
      return { status: 201, body: { handleId: clip.handleId, name: clip.name, noteCount: clip.notes.length } };
    }
  }

  if (method === "GET" && pathname === "/api/v1/audio/batch") {
    const result = await executeMcpTool("batch_analyze_audio", {}, { host, snapshots, scope, storageDir, chains });
    return { status: 200, body: result };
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
        mute: t.mute,
        solo: t.solo,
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
    if (Array.isArray(body.sends)) {
      for (let i = 0; i < Math.min(track.mixer.sends.length, body.sends.length); i++) {
        const val = Number(body.sends[i]);
        if (!Number.isFinite(val)) return { status: 400, body: { error: "send level must be finite" } };
        await track.mixer.sends[i]!.setValue(val);
      }
    } else if (body.sendA !== undefined && track.mixer.sends[0]) {
      const s = Number(body.sendA);
      if (!Number.isFinite(s)) return { status: 400, body: { error: "sendA must be finite" } };
      await track.mixer.sends[0].setValue(s);
    }
    if (typeof body.mute === "boolean") track.mute = body.mute;
    if (typeof body.solo === "boolean") track.solo = body.solo;
    return {
      status: 200,
      body: {
        handleId: track.handleId,
        volume: await track.mixer.volume.getValue(),
        panning: await track.mixer.panning.getValue(),
        sends: await Promise.all(track.mixer.sends.map((s) => s.getValue())),
        mute: track.mute,
        solo: track.solo,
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

  if (method === "GET" && pathname === "/api/v1/diff") {
    const fromId = opts.searchParams?.get("from") || snapshots.list()[0]?.id;
    if (!fromId) {
      return { status: 200, body: { hasChanges: false, formatted: "No snapshots available to diff against." } };
    }
    const snap = snapshots.get(fromId);
    if (!snap) return { status: 404, body: { error: `Snapshot "${fromId}" not found` } };
    const before = snapshotToLightState(snap);
    const after = await captureLightState(host);
    const diff = diffSessionStates(before, after);
    return { status: 200, body: { snapshotId: snap.id, diff, formatted: formatSessionDiff(diff) } };
  }

  if (method === "GET" && pathname === "/api/v1/producer") {
    return { status: 200, body: loadProducerProfile(storageDir) };
  }

  if (method === "POST" && pathname === "/api/v1/producer") {
    const denied = requireAdmin();
    if (denied) return denied;
    if (typeof body.content !== "string") {
      return { status: 400, body: { error: "content must be a string" } };
    }
    const saved = saveProducerProfile(storageDir, body.content);
    return { status: 200, body: saved };
  }

  if (method === "GET" && pathname === "/api/v1/chains") {
    return { status: 200, body: { chains: chains.list() } };
  }

  if (method === "POST" && pathname === "/api/v1/chains") {
    const denied = requireAdmin();
    if (denied) return denied;
    const action = String(body.action ?? "apply");
    if (action === "save") {
      const res = await executeMcpTool(
        "save_fx_chain",
        { track_id: body.track_id, slug: body.slug, name: body.name, description: body.description },
        { host, snapshots, scope, chains, storageDir },
      );
      return { status: 201, body: res };
    }
    const res = await executeMcpTool(
      "apply_fx_chain",
      { track_id: body.track_id, slug: body.slug, clear_existing_effects: body.clear_existing_effects },
      { host, snapshots, scope, chains, storageDir },
    );
    return { status: 200, body: res };
  }

  if (method === "POST" && pathname === "/api/v1/ab") {
    const denied = requireAdmin();
    if (denied) return denied;
    const res = await executeMcpTool(
      "toggle_mix_ab",
      { action: body.action ?? "toggle" },
      { host, snapshots, scope, abState: opts.abState },
    );
    return { status: 200, body: res };
  }

  if (method === "GET" && pathname === "/api/v1/osc/status") {
    if (!opts.osc) {
      return { status: 200, body: { enabled: false, connected: false, error: "OSC sidecar not initialized" } };
    }
    return { status: 200, body: await opts.osc.ping(600) };
  }

  if (method === "POST" && pathname === "/api/v1/osc/action") {
    const denied = requireAdmin();
    if (denied) return denied;
    const action = String(body.action ?? "");
    try {
      const res = await executeMcpTool("osc_transport", { ...body, action }, { host, snapshots, scope, osc: opts.osc });
      return { status: 200, body: res };
    } catch (err) {
      return { status: 400, body: { error: (err as Error).message } };
    }
  }

  if (method === "GET" && pathname === "/api/v1/midi/export-session") {
    const exported = (await executeMcpTool(
      "export_session_midi_base64",
      {},
      { host, snapshots, scope },
    )) as { base64: string };
    return {
      status: 200,
      contentType: "audio/midi",
      body: Buffer.from(exported.base64, "base64"),
    };
  }

  if (method === "POST" && pathname === "/api/v1/midi/import") {
    const denied = requireAdmin();
    if (denied) return denied;
    if (typeof body.base64 !== "string" || !body.base64.trim()) {
      return { status: 400, body: { error: "base64 .mid payload is required" } };
    }
    const imported = await executeMcpTool(
      "import_midi_file_base64",
      {
        base64: body.base64,
        track_id: body.track_id,
        start_beat: body.start_beat,
        apply_tempo: body.apply_tempo,
      },
      { host, snapshots, scope },
    );
    return { status: 200, body: imported };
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

  if (method === "POST" && pathname === "/api/v1/chat") {
    const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
    if (!prompt) {
      return { status: 400, body: { error: "prompt is required" } };
    }
    const reqMode: AgentMode = body.mode === "plan" || scope === "readonly" ? "plan" : "execute";
    if (body.mode === "execute" && scope !== "admin") {
      return { status: 403, body: { error: "Read-only token may only run chat in mode='plan'" } };
    }

    const sessionId =
      typeof body.sessionId === "string" && body.sessionId.trim()
        ? body.sessionId.trim().slice(0, 64)
        : "default";

    const getConfig = opts.getConfig ?? (() => opts.config!);
    const agents = opts.agents ?? new Map<string, CadenceSessionAgent>();
    let agent = agents.get(sessionId);
    if (!agent) {
      if (agents.size >= 32) {
        const oldestKey = agents.keys().next().value;
        if (oldestKey) agents.delete(oldestKey);
      }
      agent = new CadenceSessionAgent({
        host,
        snapshots,
        skills,
        chains,
        osc: opts.osc,
        storageDir,
        getConfig,
        providerOverride: opts.providerOverride,
        abState: opts.abState,
      });
      agents.set(sessionId, agent);
    }

    const res = await agent.runTurn({ prompt, mode: reqMode, scope });
    return { status: 200, body: { sessionId, ...res } };
  }

  const chatSessionMatch = pathname.match(/^\/api\/v1\/chat\/([^/]+)$/);
  if (chatSessionMatch) {
    const sessionId = decodeURIComponent(chatSessionMatch[1]!);
    const agent = opts.agents?.get(sessionId);
    if (method === "GET") {
      const safeHistory = (agent ? agent.getHistory() : []).map((m) => {
        if (!m.audioAttachments) return m;
        return {
          ...m,
          audioAttachments: m.audioAttachments.map(({ format, label, durationSec }) => ({
            format,
            label,
            durationSec,
          })),
        };
      });
      return {
        status: 200,
        body: { sessionId, history: safeHistory },
      };
    }
    if (method === "DELETE") {
      if (agent) agent.resetHistory();
      opts.agents?.delete(sessionId);
      return { status: 200, body: { ok: true, sessionId } };
    }
  }

  if (method === "GET" && pathname === "/api/v1/library/summary") {
    const idx = loadLibraryIndex(storageDir, opts.config?.extraSampleDirs);
    const presets = idx.presets ?? [];
    const pluginRoles = { instrument: 0, audio_effect: 0, midi_effect: 0, unknown: 0 };
    for (const p of idx.plugins) {
      const r = p.role ?? inferPluginRole(p.name, p.vendor ?? p.path);
      pluginRoles[r] += 1;
    }
    const packs = [...new Set(presets.filter((p) => p.source === "factory_packs").map((p) => p.pack))].sort();
    return {
      status: 200,
      body: {
        scannedAt: idx.scannedAt,
        syncedFromLiveBrowser: Boolean(idx.syncedFromLiveBrowser),
        plugins: idx.plugins.length,
        pluginRoles,
        presets: presets.length,
        audioEffects: presets.filter((p) => p.kind === "audio_effect").length,
        midiEffects: presets.filter((p) => p.kind === "midi_effect").length,
        kits: idx.kits.length,
        samples: idx.samples.length,
        packs,
      },
    };
  }

  if (method === "POST" && pathname === "/api/v1/library/scan") {
    const denied = requireAdmin();
    if (denied) return denied;
    const activeCfg = opts.getConfig?.() ?? opts.config;
    const { index, usedLiveBrowser } = await rescanLibrary({
      storageDir,
      extraSampleDirs: activeCfg?.extraSampleDirs,
      osc: opts.osc,
    });
    const presets = index.presets ?? [];
    const pluginRoles = { instrument: 0, audio_effect: 0, midi_effect: 0, unknown: 0 };
    for (const p of index.plugins) {
      const r = p.role ?? inferPluginRole(p.name, p.vendor ?? p.path);
      pluginRoles[r] += 1;
    }
    const packs = [...new Set(presets.filter((p) => p.source === "factory_packs").map((p) => p.pack))].sort();
    return {
      status: 200,
      body: {
        ok: true,
        scannedAt: index.scannedAt,
        usedLiveBrowser,
        plugins: index.plugins.length,
        pluginRoles,
        presets: presets.length,
        audioEffects: presets.filter((p) => p.kind === "audio_effect").length,
        midiEffects: presets.filter((p) => p.kind === "midi_effect").length,
        kits: index.kits.length,
        samples: index.samples.length,
        packs,
      },
    };
  }

  return { status: 404, body: { error: `Unknown endpoint: ${method} ${pathname}` } };
}

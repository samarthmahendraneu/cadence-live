import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as zlib from "node:zlib";
import { executeMcpTool, listMcpTools } from "../../src/bridge/mcp-handler.js";
import { encodePcm16Wav } from "../../src/core/audio/audio-encoder.js";
import { parseWavHeader } from "../../src/core/audio/wav-analyzer.js";
import { createDefaultConfig } from "../../src/core/config.js";
import {
  inferPluginRole,
  inferSampleCategory,
  isLibraryIndexStale,
  loadLibraryIndex,
  mergeBrowserInventoryIntoIndex,
  rescanLibrary,
  saveLibraryIndex,
  scanLocalLibrary,
  searchDrumKits,
  searchPlugins,
  searchPresets,
  searchSamples,
  type LibraryIndex,
} from "../../src/core/library/indexer.js";
import { SnapshotStore } from "../../src/core/snapshots/store.js";
import { createDemoLiveHost } from "../../src/live/adapter.js";
import { buildPadsIntoRack } from "../../src/live/drum-kits.js";
import type { AbletonOscSidecar } from "../../src/sidecar/osc-client.js";

test("sample audition keeps A/B/C labels across unavailable entries and delivers a single WAV", async () => {
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), "cadence-sample-audition-"));
  try {
    const paths = ["A.wav", "B.flac", "C.aiff"].map((file) => path.join(storageDir, file));
    const sampleRate = 24000;
    const wave = Float32Array.from({ length: 4800 }, (_, i) => 0.5 * Math.sin(2 * Math.PI * 200 * i / sampleRate));
    fs.writeFileSync(paths[0], encodePcm16Wav(wave, sampleRate, 1));

    const aiff = Buffer.alloc(54 + wave.length * 4);
    aiff.write("FORM", 0);
    aiff.writeUInt32BE(aiff.length - 8, 4);
    aiff.write("AIFFCOMM", 8);
    aiff.writeUInt32BE(18, 16);
    aiff.writeUInt16BE(2, 20);
    aiff.writeUInt32BE(wave.length, 22);
    aiff.writeUInt16BE(16, 26);
    aiff.writeUInt16BE(0x400d, 28);
    aiff.writeBigUInt64BE(0xbb80000000000000n, 30); // 24000 Hz, extended precision
    aiff.write("SSND", 38);
    aiff.writeUInt32BE(aiff.length - 46, 42);
    for (let i = 0; i < wave.length; i++) {
      aiff.writeInt16BE(Math.round(wave[i] * 8192), 54 + i * 4);
      aiff.writeInt16BE(Math.round(wave[i] * 8192), 56 + i * 4);
    }
    fs.writeFileSync(paths[2], aiff);
    saveLibraryIndex(storageDir, {
      version: 1,
      scannedAt: new Date().toISOString(),
      coreLibraryDir: null,
      kits: [],
      plugins: [],
      samples: paths.map((file) => ({ name: path.basename(file), source: "custom", category: "kick", path: file })),
    });

    const ctx = { host: createDemoLiveHost(storageDir), snapshots: new SnapshotStore(storageDir), storageDir, scope: "readonly" as const };
    assert.ok(listMcpTools("readonly", true).some((tool) => tool.name === "audition_samples"));
    const search = await executeMcpTool("search_samples", { auditionable_only: true, limit: 2 }, ctx) as {
      matches: Array<{ path: string; previewFormat: string }>;
    };
    assert.deepEqual(search.matches.map((sample) => [sample.path, sample.previewFormat]), [[paths[0], "wav"], [paths[2], "aiff"]]);
    const result = await executeMcpTool("audition_samples", { sample_paths: paths }, { ...ctx, inlineAudioForAgent: true }) as {
      audioDelivered: boolean;
      comparisonBasis: string;
      candidates: Array<{ label: string; status: string; startSec?: number; endSec?: number; dsp?: { rmsDbfs: number } }>;
      __audioAttachment: { dataBase64: string; durationSec: number };
    };
    assert.equal(result.audioDelivered, true);
    assert.equal(result.comparisonBasis, "audio");
    assert.deepEqual(result.candidates.map(({ label, status, startSec, endSec }) => [label, status, startSec, endSec]), [
      ["A", "ready", 0, 0.2],
      ["B", "unavailable", undefined, undefined],
      ["C", "ready", 0.55, 0.75],
    ]);
    assert.ok(result.candidates[0].dsp!.rmsDbfs > result.candidates[2].dsp!.rmsDbfs);
    const wav = Buffer.from(result.__audioAttachment.dataBase64, "base64");
    const { channels, dataStart, sampleCount } = parseWavHeader(wav);
    assert.equal(channels, 2);
    assert.equal(sampleCount, 18000);
    assert.ok(wav.subarray(dataStart + 4800 * 4, dataStart + 13200 * 4).every((byte) => byte === 0));

    const dspResult = await executeMcpTool("audition_samples", { sample_paths: [paths[0], paths[2]] }, ctx) as typeof result;
    assert.equal(dspResult.audioDelivered, false);
    assert.equal(dspResult.comparisonBasis, "dsp");
    assert.equal(dspResult.__audioAttachment, undefined);
    await assert.rejects(executeMcpTool("audition_samples", { sample_paths: [paths[0], paths[0]] }, ctx), /distinct sample_paths/);
  } finally {
    fs.rmSync(storageDir, { recursive: true, force: true });
  }
});

test("sample audition keeps A/B/C labels across unavailable entries and delivers a single WAV", async () => {
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), "cadence-sample-audition-"));
  try {
    const paths = ["A.wav", "B.flac", "C.aiff"].map((file) => path.join(storageDir, file));
    const sampleRate = 24000;
    const wave = Float32Array.from({ length: 4800 }, (_, i) => 0.5 * Math.sin(2 * Math.PI * 200 * i / sampleRate));
    fs.writeFileSync(paths[0], encodePcm16Wav(wave, sampleRate, 1));

    const aiff = Buffer.alloc(54 + wave.length * 4);
    aiff.write("FORM", 0);
    aiff.writeUInt32BE(aiff.length - 8, 4);
    aiff.write("AIFFCOMM", 8);
    aiff.writeUInt32BE(18, 16);
    aiff.writeUInt16BE(2, 20);
    aiff.writeUInt32BE(wave.length, 22);
    aiff.writeUInt16BE(16, 26);
    aiff.writeUInt16BE(0x400d, 28);
    aiff.writeBigUInt64BE(0xbb80000000000000n, 30); // 24000 Hz, extended precision
    aiff.write("SSND", 38);
    aiff.writeUInt32BE(aiff.length - 46, 42);
    for (let i = 0; i < wave.length; i++) {
      aiff.writeInt16BE(Math.round(wave[i] * 8192), 54 + i * 4);
      aiff.writeInt16BE(Math.round(wave[i] * 8192), 56 + i * 4);
    }
    fs.writeFileSync(paths[2], aiff);
    saveLibraryIndex(storageDir, {
      version: 1,
      scannedAt: new Date().toISOString(),
      coreLibraryDir: null,
      kits: [],
      plugins: [],
      samples: paths.map((file) => ({ name: path.basename(file), source: "custom", category: "kick", path: file })),
    });

    const ctx = { host: createDemoLiveHost(storageDir), snapshots: new SnapshotStore(storageDir), storageDir, scope: "readonly" as const };
    assert.ok(listMcpTools("readonly", true).some((tool) => tool.name === "audition_samples"));
    const search = await executeMcpTool("search_samples", { auditionable_only: true, limit: 2 }, ctx) as {
      matches: Array<{ path: string; previewFormat: string }>;
    };
    assert.deepEqual(search.matches.map((sample) => [sample.path, sample.previewFormat]), [[paths[0], "wav"], [paths[2], "aiff"]]);
    const result = await executeMcpTool("audition_samples", { sample_paths: paths }, { ...ctx, inlineAudioForAgent: true }) as {
      audioDelivered: boolean;
      comparisonBasis: string;
      candidates: Array<{ label: string; status: string; startSec?: number; endSec?: number; dsp?: { rmsDbfs: number } }>;
      __audioAttachment: { dataBase64: string; durationSec: number };
    };
    assert.equal(result.audioDelivered, true);
    assert.equal(result.comparisonBasis, "audio");
    assert.deepEqual(result.candidates.map(({ label, status, startSec, endSec }) => [label, status, startSec, endSec]), [
      ["A", "ready", 0, 0.2],
      ["B", "unavailable", undefined, undefined],
      ["C", "ready", 0.55, 0.75],
    ]);
    assert.ok(result.candidates[0].dsp!.rmsDbfs > result.candidates[2].dsp!.rmsDbfs);
    const wav = Buffer.from(result.__audioAttachment.dataBase64, "base64");
    const { channels, dataStart, sampleCount } = parseWavHeader(wav);
    assert.equal(channels, 2);
    assert.equal(sampleCount, 18000);
    assert.ok(wav.subarray(dataStart + 4800 * 4, dataStart + 13200 * 4).every((byte) => byte === 0));

    const dspResult = await executeMcpTool("audition_samples", { sample_paths: [paths[0], paths[2]] }, ctx) as typeof result;
    assert.equal(dspResult.audioDelivered, false);
    assert.equal(dspResult.comparisonBasis, "dsp");
    assert.equal(dspResult.__audioAttachment, undefined);
    await assert.rejects(executeMcpTool("audition_samples", { sample_paths: [paths[0], paths[0]] }, ctx), /distinct sample_paths/);
  } finally {
    fs.rmSync(storageDir, { recursive: true, force: true });
  }
});

test("sample categories recognize drum abbreviations and separator variants", async (t) => {
  const examples = [
    ["Closed-Hat.wav", "hihat"],
    ["Open_Hat.wav", "hihat"],
    ["BD_01.wav", "kick"],
    ["SD_01.wav", "snare"],
    ["Pack_BD_02.wav", "kick"],
    ["C:\\Samples\\Pack_SD_02.wav", "snare"],
    ["ABCD_SDcard_01.wav", "other"],
    ["Closed-Hatch.wav", "other"],
    ["808_BD_01.wav", "808"],
    ["Open_Hat_Loop.wav", "loop"],
    ["/samples/Snare/Closed-Hat.wav", "snare"],
  ] as const;
  for (const [filename, category] of examples) {
    await t.test(filename, () => assert.equal(inferSampleCategory(filename), category));
  }
});

test("library indexer categorizes, scans user/splice/custom sample dirs, persists, and searches cleanly", () => {
  assert.equal(inferSampleCategory("/samples/Kicks/808_Kick.wav"), "808");
  assert.equal(inferSampleCategory("/samples/One Shots/Kick Punchy.wav"), "kick");
  assert.equal(inferSampleCategory("/samples/Snare Tight.aif"), "snare");
  assert.equal(inferSampleCategory("/samples/HiHat Closed.flac"), "hihat");

  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "cadence-lib-home-"));
  const tmpCustom = fs.mkdtempSync(path.join(os.tmpdir(), "cadence-lib-custom-"));
  const tmpStorage = fs.mkdtempSync(path.join(os.tmpdir(), "cadence-lib-store-"));

  try {
    const spliceDir = path.join(tmpHome, "Splice Sounds", "DECAP Drums");
    const userDir = path.join(tmpHome, "Music", "Ableton", "User Library", "Samples");
    fs.mkdirSync(spliceDir, { recursive: true });
    fs.mkdirSync(userDir, { recursive: true });

    const kickPath = path.join(spliceDir, "DECAP Kick 01.wav");
    const snarePath = path.join(userDir, "Crisp Snare.wav");
    const hatPath = path.join(tmpCustom, "Closed HiHat 09.wav");
    fs.writeFileSync(kickPath, Buffer.from("RIFFfake"));
    fs.writeFileSync(snarePath, Buffer.from("RIFFfake"));
    fs.writeFileSync(hatPath, Buffer.from("RIFFfake"));

    const scanned = scanLocalLibrary({
      homeDir: tmpHome,
      extraSampleDirs: [tmpCustom],
      maxSamples: 500,
    });

    const foundKick = scanned.samples.find((s) => s.path === kickPath);
    const foundSnare = scanned.samples.find((s) => s.path === snarePath);
    const foundHat = scanned.samples.find((s) => s.path === path.resolve(hatPath));
    assert.ok(foundKick && foundKick.source === "splice" && foundKick.category === "kick");
    assert.ok(foundSnare && foundSnare.source === "user_library" && foundSnare.category === "snare");
    assert.ok(foundHat && foundHat.source === "custom" && foundHat.category === "hihat");

    const syntheticIndex: LibraryIndex = {
      version: 1,
      scannedAt: "2026-01-01T00:00:00.000Z",
      coreLibraryDir: null,
      kits: [
        {
          name: "DECAP DTK 1 Kit",
          slug: "decap-dtk-1-kit",
          source: "core_library",
          category: "Hip Hop",
          path: "/core/DECAP DTK 1 Kit.adg",
          pads: [
            { note: 36, label: "Kick DTK 1", samplePath: kickPath },
            { note: 38, label: "Snare DTK 1", samplePath: snarePath },
            { note: 42, label: "Closed Hat DTK 1", samplePath: hatPath },
          ],
        },
      ],
      samples: scanned.samples,
      plugins: [
        { name: "Serum", format: "vst3", path: "/Library/Audio/Plug-Ins/VST3/Serum.vst3" },
        { name: "FabFilter Pro-Q 3", format: "au", path: "/Library/Audio/Plug-Ins/Components/FabFilter Pro-Q 3.component" },
      ],
    };

    saveLibraryIndex(tmpStorage, syntheticIndex);
    const loaded = loadLibraryIndex(tmpStorage);
    assert.equal(loaded.kits.length, 1);
    assert.equal(loaded.plugins.length, 2);

    assert.equal(searchDrumKits(loaded, "decap", 10)[0]?.name, "DECAP DTK 1 Kit");
    assert.equal(searchSamples(loaded, "decap", "kick", 10)[0]?.path, kickPath);
    assert.equal(searchPlugins(loaded, "fabfilter", "au", 10)[0]?.name, "FabFilter Pro-Q 3");
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpCustom, { recursive: true, force: true });
    fs.rmSync(tmpStorage, { recursive: true, force: true });
  }
});

test("DrumRack.insertChain sets receivingNote per pad and MCP sample/kit/plugin tools work end-to-end", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cadence-mcp-lib-"));
  try {
    const kickWav = path.join(tmp, "Punch_Kick.wav");
    const snareWav = path.join(tmp, "Crack_Snare.wav");
    const subWav = path.join(tmp, "808_Spin.wav");
    fs.writeFileSync(kickWav, Buffer.from("RIFFfake"));
    fs.writeFileSync(snareWav, Buffer.from("RIFFfake"));
    fs.writeFileSync(subWav, Buffer.from("RIFFfake"));

    const index: LibraryIndex = {
      version: 1,
      scannedAt: "2026-01-01T00:00:00.000Z",
      coreLibraryDir: null,
      kits: [
        {
          name: "Boom Bap Vinyl Kit",
          slug: "boom-bap-vinyl-kit",
          source: "core_library",
          category: "Hip Hop",
          path: "/core/Boom Bap Vinyl Kit.adg",
          pads: [
            { note: 36, label: "Kick Vinyl", samplePath: kickWav },
            { note: 38, label: "Snare Vinyl", samplePath: snareWav },
          ],
        },
      ],
      samples: [
        { name: "Punch_Kick", category: "kick", source: "custom", path: kickWav },
        { name: "Crack_Snare", category: "snare", source: "custom", path: snareWav },
        { name: "808_Spin", category: "808", source: "custom", path: subWav },
      ],
      plugins: [{ name: "Serum", format: "vst3", path: "/Library/Audio/Plug-Ins/VST3/Serum.vst3" }],
    };
    saveLibraryIndex(tmp, index);

    const host = createDemoLiveHost(tmp);
    const snapshots = new SnapshotStore(tmp);
    const cfg = createDefaultConfig();

    const drumTrack = await host.song.createMidiTrack();
    drumTrack.name = "Drums";
    const rackLog = await buildPadsIntoRack(drumTrack, index.kits[0]!.pads);
    assert.ok(rackLog.some((l) => l.includes("Kick Vinyl")));

    const rack = drumTrack.devices.find((d) => d.kind === "drum_rack");
    assert.ok(rack?.chains);
    assert.deepEqual(
      rack.chains.map((c) => c.receivingNote).sort((a, b) => Number(a) - Number(b)),
      [36, 38],
    );

    const ctx = {
      host,
      snapshots,
      config: cfg,
      scope: "admin" as const,
      storageDir: tmp,
    };

    const kitsRes = (await executeMcpTool("list_drum_kits", { query: "boom" }, ctx)) as {
      kits: Array<{ name: string; padCount: number }>;
    };
    assert.equal(kitsRes.kits[0]?.name, "Boom Bap Vinyl Kit");
    assert.equal(kitsRes.kits[0]?.padCount, 2);

    const bassTrack = await host.song.createMidiTrack();
    bassTrack.name = "808";
    const simplerRes = (await executeMcpTool(
      "load_sample_to_simpler",
      { track_id: bassTrack.handleId, sample_path: subWav },
      ctx,
    )) as { deviceName: string; sampleFilePath: string };
    assert.equal(simplerRes.deviceName, "Simpler");
    assert.equal(simplerRes.sampleFilePath, subWav);

    const customKitTrack = await host.song.createMidiTrack();
    customKitTrack.name = "Custom Drums";
    const customRes = (await executeMcpTool(
      "build_drum_kit_from_samples",
      {
        track_id: customKitTrack.handleId,
        pads: [
          { note: 36, sample_path: kickWav, label: "Kick" },
          { note: 38, sample_path: snareWav, label: "Snare" },
        ],
      },
      ctx,
    )) as { padCount: number; padMap: string };
    assert.equal(customRes.padCount, 2);
    assert.ok(typeof customRes.padMap === "string");
    assert.ok(customRes.padMap.includes("36") && customRes.padMap.includes("38"));

    const pluginsRes = (await executeMcpTool("list_installed_plugins", { query: "serum" }, ctx)) as {
      indexedPlugins: Array<{ name: string; format: string }>;
    };
    assert.equal(pluginsRes.indexedPlugins[0]?.name, "Serum");

    // Native fallback loads EQ Eight without OSC
    const nativeLoad = (await executeMcpTool(
      "load_plugin_or_preset",
      { track_id: bassTrack.handleId, query: "EQ Eight" },
      ctx,
    )) as { loadedVia: string; loadedName: string };
    assert.equal(nativeLoad.loadedVia, "NativeSDK");
    assert.equal(nativeLoad.loadedName, "EQ Eight");

    // Non-native 3rd-party VST3 fails clearly with actionable CadenceOSC setup hint when OSC is off
    await assert.rejects(
      executeMcpTool("load_plugin_or_preset", { track_id: bassTrack.handleId, query: "Serum" }, ctx),
      /CadenceOSC|osc-enabled/,
    );

    // set_tempo returns verified=true and exact BPM
    const tempoRes = (await executeMcpTool("set_tempo", { tempo: 96 }, ctx)) as {
      requestedTempo: number;
      tempo: number;
      verified: boolean;
    };
    assert.equal(tempoRes.requestedTempo, 96);
    assert.equal(tempoRes.tempo, 96);
    assert.equal(tempoRes.verified, true);

    // create_audio_clip places optional FX WAV cleanly on an Audio track & rejects MIDI tracks
    const fxTrack = await host.song.createAudioTrack();
    fxTrack.name = "FX Risers";
    const fxWav = path.join(tmp, "Sweep_Riser.wav");
    fs.writeFileSync(fxWav, Buffer.from("RIFFfake"));
    const acRes = (await executeMcpTool(
      "create_audio_clip",
      { track_id: fxTrack.handleId, file_path: fxWav, start_beat: 12, duration_beats: 4, name: "Intro Sweep" },
      ctx,
    )) as { name: string; trackName: string; startTime: number; duration: number };
    assert.equal(acRes.name, "Intro Sweep");
    assert.equal(acRes.trackName, "FX Risers");
    assert.equal(acRes.startTime, 12);
    assert.equal(acRes.duration, 4);
    await assert.rejects(
      executeMcpTool("create_audio_clip", { track_id: bassTrack.handleId, file_path: fxWav, start_beat: 0 }, ctx),
      /Audio track .* not found/,
    );

    // In-place edit & cleanup tools: edit_midi_clip, delete_clip, clear_track_clips, delete_cue_point, delete_track
    const createdClip = (await executeMcpTool(
      "create_midi_clip",
      {
        track_id: bassTrack.handleId,
        name: "Old Bass",
        start_beat: 0,
        duration_beats: 4,
        notes: [{ pitch: 36, startTime: 0, duration: 1, velocity: 90 }],
        validate_scale: false,
      },
      ctx,
    )) as { handleId: string };
    const editedClip = (await executeMcpTool(
      "edit_midi_clip",
      {
        track_id: bassTrack.handleId,
        clip_id: createdClip.handleId,
        name: "Updated Bass",
        notes: [
          { pitch: 36, startTime: 0, duration: 1, velocity: 100 },
          { pitch: 43, startTime: 2, duration: 1, velocity: 95 },
        ],
        validate_scale: false,
      },
      ctx,
    )) as { name: string; noteCount: number };
    assert.equal(editedClip.name, "Updated Bass");
    assert.equal(editedClip.noteCount, 2);

    const cueCreated = (await executeMcpTool("create_cue_point", { time_beats: 16, name: "Temp Cue" }, ctx)) as {
      handleId: string;
    };
    const cueDeleted = (await executeMcpTool("delete_cue_point", { cue_point_id: cueCreated.handleId }, ctx)) as {
      deleted: boolean;
      name: string;
    };
    assert.equal(cueDeleted.deleted, true);
    assert.equal(cueDeleted.name, "Temp Cue");

    const delClip = (await executeMcpTool(
      "delete_clip",
      { track_id: bassTrack.handleId, clip_id: createdClip.handleId },
      ctx,
    )) as { deleted: boolean };
    assert.equal(delClip.deleted, true);

    const cleared = (await executeMcpTool("clear_track_clips", { track_id: fxTrack.handleId }, ctx)) as {
      cleared: boolean;
      remainingClips: number;
    };
    assert.equal(cleared.cleared, true);
    assert.equal(cleared.remainingClips, 0);

    const delTrack = (await executeMcpTool("delete_track", { track_id: fxTrack.handleId }, ctx)) as {
      deleted: boolean;
      name: string;
    };
    assert.equal(delTrack.deleted, true);
    assert.equal(delTrack.name, "FX Risers");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Factory Packs indexer scans Pack instruments, FX, sampled/synth Drum Kits, and search_pack_presets / load_drum_kit work", async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "cadence-packs-home-"));
  const tmpStorage = fs.mkdtempSync(path.join(os.tmpdir(), "cadence-packs-store-"));
  try {
    const pianoDir = path.join(tmpHome, "Music", "Ableton", "Factory Packs", "Grand Piano", "Sounds", "Grand Piano Solo");
    const drumPackRoot = path.join(tmpHome, "Music", "Ableton", "Factory Packs", "Drum Essentials");
    const drumDir = path.join(drumPackRoot, "Drums", "Acoustic");
    const drumSamplesDir = path.join(drumPackRoot, "Samples", "Drums");
    const reverbDir = path.join(tmpHome, "Music", "Ableton", "Factory Packs", "Convolution Reverb", "Audio Effects");

    fs.mkdirSync(pianoDir, { recursive: true });
    fs.mkdirSync(drumDir, { recursive: true });
    fs.mkdirSync(drumSamplesDir, { recursive: true });
    fs.mkdirSync(reverbDir, { recursive: true });

    const kickFile = path.join(drumSamplesDir, "Kick_Acoustic.aif");
    fs.writeFileSync(kickFile, Buffer.from("FORMfake"));
    fs.writeFileSync(path.join(pianoDir, "Grand Piano Equal Mellow Solo.adg"), zlib.gzipSync("<Ableton/>"));
    fs.writeFileSync(path.join(reverbDir, "Hall Small Room.adv"), zlib.gzipSync("<Ableton/>"));

    // Pack Drum Kit with Pack-relative sample path AND a path-traversal entry that must be rejected
    const packKitXml = [
      "<Ableton>",
      '<DrumBranchPreset><ReceivingNote Value="92" /><RelativePath Value="Samples/Drums/Kick_Acoustic.aif" /></DrumBranchPreset>',
      '<DrumBranchPreset><ReceivingNote Value="90" /><RelativePath Value="../../etc/passwd.wav" /></DrumBranchPreset>',
      "</Ableton>",
    ].join("");
    fs.writeFileSync(path.join(drumDir, "Arizona Kit.adg"), zlib.gzipSync(packKitXml));
    // Synthesized Pack Drum Kit (no WAV samples)
    fs.writeFileSync(path.join(drumDir, "OP 808 Kit.adg"), zlib.gzipSync("<Ableton><DrumBranchPreset/></Ableton>"));

    const scanned = scanLocalLibrary({ homeDir: tmpHome });
    saveLibraryIndex(tmpStorage, scanned);
    const loaded = loadLibraryIndex(tmpStorage);

    // Presets indexed across all packs
    const pianoMatches = searchPresets(loaded, "mellow piano", { kind: "instrument" });
    assert.equal(pianoMatches[0]?.name, "Grand Piano Equal Mellow Solo");
    assert.equal(pianoMatches[0]?.pack, "Grand Piano");

    const fxMatches = searchPresets(loaded, "hall", { kind: "audio_effect", pack: "Convolution Reverb" });
    assert.equal(fxMatches[0]?.name, "Hall Small Room");
    assert.equal(fxMatches[0]?.pack, "Convolution Reverb");

    // Both sampled and synthesized Pack Drum Kits are indexed, with Pack-relative pad resolved and traversal blocked
    const arizona = loaded.kits.find((k) => k.name === "Arizona Kit" && k.source === "factory_packs");
    assert.ok(arizona);
    assert.equal(arizona.pack, "Drum Essentials");
    assert.equal(arizona.pads.length, 1);
    assert.equal(arizona.pads[0]?.note, 36);
    assert.equal(arizona.pads[0]?.samplePath, fs.realpathSync(kickFile));

    const synthKit = loaded.kits.find((k) => k.name === "OP 808 Kit" && k.source === "factory_packs");
    assert.ok(synthKit);
    assert.equal(synthKit.pads.length, 0);

    // MCP search_pack_presets & load_drum_kit (OSC load for Pack kit)
    const host = createDemoLiveHost(tmpStorage);
    const snapshots = new SnapshotStore(tmpStorage);
    const oscCalls: Array<{ trackIdx: number; query: string; category: string }> = [];
    const mockOsc = {
      isEnabled: () => true,
      loadBrowserItem: async (trackIdx: number, query: string, category: string) => {
        oscCalls.push({ trackIdx, query, category });
        return { ok: true, loadedName: `${query}.adg` };
      },
    } as unknown as AbletonOscSidecar;

    const ctx = { host, snapshots, osc: mockOsc, scope: "admin" as const, storageDir: tmpStorage };
    const packSearch = (await executeMcpTool("search_pack_presets", { query: "piano", pack: "Grand" }, ctx)) as {
      totalPresets: number;
      packs: string[];
      presets: Array<{ name: string; pack: string; kind: string }>;
    };
    assert.ok(packSearch.totalPresets >= 4);
    assert.ok(packSearch.packs.includes("Grand Piano"));
    assert.equal(packSearch.presets[0]?.name, "Grand Piano Equal Mellow Solo");

    const drumTrack = await host.song.createMidiTrack();
    drumTrack.name = "Pack Drums";
    const loadedKit = (await executeMcpTool("load_drum_kit", { track_id: "Pack Drums", kit_name: "OP 808 Kit" }, ctx)) as {
      kitName: string;
      pack: string;
      loadedVia: string;
    };
    assert.equal(loadedKit.kitName, "OP 808 Kit");
    assert.equal(loadedKit.pack, "Drum Essentials");
    assert.equal(loadedKit.loadedVia, "CadenceOSC");
    assert.equal(oscCalls[0]?.category, "packs");
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpStorage, { recursive: true, force: true });
  }
});

test("Recursive 3rd-party plugin scanning, role inference, live browser inventory merge, and rescan_library work for new users", async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "cadence-plugins-home-"));
  const tmpStorage = fs.mkdtempSync(path.join(os.tmpdir(), "cadence-plugins-store-"));
  try {
    // Nested vendor folder under user VST3 + User Library Audio Effect preset
    const fabDir = path.join(tmpHome, "Library", "Audio", "Plug-Ins", "VST3", "FabFilter", "Pro-Q 3.vst3", "Contents");
    const userFxDir = path.join(tmpHome, "Music", "Ableton", "User Library", "Presets", "Audio Effects", "Vocal");
    fs.mkdirSync(fabDir, { recursive: true });
    fs.mkdirSync(userFxDir, { recursive: true });
    fs.writeFileSync(path.join(userFxDir, "Warm Tape Bus.adg"), zlib.gzipSync("<Ableton/>"));

    assert.equal(inferPluginRole("Pro-Q 3", "FabFilter"), "audio_effect");
    assert.equal(inferPluginRole("Serum", "Xfer"), "instrument");
    assert.equal(inferPluginRole("Scaler 2", "Plugin Boutique"), "midi_effect");

    // Empty index is detected as stale for brand-new installs
    assert.equal(
      isLibraryIndexStale({ version: 1, scannedAt: "", coreLibraryDir: null, kits: [], presets: [], samples: [], plugins: [] }),
      true,
    );

    const diskScanned = scanLocalLibrary({ homeDir: tmpHome });
    if (process.platform === "darwin") {
      const proQ = diskScanned.plugins.find((p) => p.name === "Pro-Q 3");
      assert.ok(proQ, "Should find nested vendor VST3 plugin");
      assert.equal(proQ.vendor, "FabFilter");
      assert.equal(proQ.role, "audio_effect");
    }
    assert.ok(
      (diskScanned.presets ?? []).some((p) => p.name === "Warm Tape Bus" && p.kind === "audio_effect" && p.source === "user_library"),
    );

    // Live Browser inventory merge populates plugins, audio effects, instruments, and drum kits even with zero disk access
    const emptyBase: LibraryIndex = {
      version: 1,
      scannedAt: "",
      coreLibraryDir: null,
      kits: [],
      presets: [],
      samples: [],
      plugins: [],
    };
    const merged = mergeBrowserInventoryIntoIndex(emptyBase, {
      plugins: [
        { name: "ValhallaVintageVerb", folder: "VST3/Valhalla DSP" },
        { name: "Serum", folder: "AU/Xfer Records" },
      ],
      audio_effects: [{ name: "Hybrid Reverb", folder: "Reverb & Resonance" }],
      drums: [{ name: "909 Core Kit.adg", folder: "Drum Essentials" }],
    });
    assert.equal(merged.syncedFromLiveBrowser, true);
    assert.equal(merged.plugins.length, 2);
    assert.equal(searchPlugins(merged, "", undefined, 10, "audio_effect")[0]?.name, "ValhallaVintageVerb");
    assert.equal(searchPlugins(merged, "", undefined, 10, "instrument")[0]?.name, "Serum");
    assert.ok((merged.presets ?? []).some((p) => p.name === "Hybrid Reverb" && p.kind === "audio_effect"));
    assert.ok(merged.kits.some((k) => k.name === "909 Core Kit"));

    // rescanLibrary + rescan_library MCP tool + list_installed_plugins role filter
    const mockOsc = {
      isEnabled: () => true,
      getBrowserInventory: async (cat: string) => {
        if (cat === "plugins") return [{ name: "ValhallaVintageVerb", folder: "VST3/Valhalla DSP" }];
        if (cat === "audio_effects") return [{ name: "Echo", folder: "Delay & Loop" }];
        return [];
      },
      listBrowserItems: async () => ["ValhallaVintageVerb"],
    } as unknown as AbletonOscSidecar;

    const rescanned = await rescanLibrary({ storageDir: tmpStorage, homeDir: tmpHome, osc: mockOsc });
    assert.equal(rescanned.usedLiveBrowser, true);
    assert.ok(rescanned.index.plugins.some((p) => p.name === "ValhallaVintageVerb"));

    const host = createDemoLiveHost(tmpStorage);
    const snapshots = new SnapshotStore(tmpStorage);
    const ctx = { host, snapshots, osc: mockOsc, scope: "admin" as const, storageDir: tmpStorage };

    const rescanMcp = (await executeMcpTool("rescan_library", {}, ctx)) as {
      usedLiveBrowser: boolean;
      plugins: number;
      audioEffects: number;
    };
    assert.equal(rescanMcp.usedLiveBrowser, true);
    assert.ok(rescanMcp.plugins >= 1);
    assert.ok(rescanMcp.audioEffects >= 1);

    const fxPlugins = (await executeMcpTool("list_installed_plugins", { role: "audio_effect" }, ctx)) as {
      indexedPlugins: Array<{ name: string; role?: string }>;
    };
    assert.ok(fxPlugins.indexedPlugins.some((p) => p.name === "ValhallaVintageVerb"));
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpStorage, { recursive: true, force: true });
  }
});

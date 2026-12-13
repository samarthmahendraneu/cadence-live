import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { executeMcpTool, listMcpTools } from "../../src/bridge/mcp-handler.js";
import { encodePcm16Wav } from "../../src/core/audio/audio-encoder.js";
import { parseWavHeader } from "../../src/core/audio/wav-analyzer.js";
import { createDefaultConfig } from "../../src/core/config.js";
import {
  inferSampleCategory,
  loadLibraryIndex,
  saveLibraryIndex,
  scanLocalLibrary,
  searchDrumKits,
  searchPlugins,
  searchSamples,
  type LibraryIndex,
} from "../../src/core/library/indexer.js";
import { SnapshotStore } from "../../src/core/snapshots/store.js";
import { createDemoLiveHost } from "../../src/live/adapter.js";
import { buildPadsIntoRack } from "../../src/live/drum-kits.js";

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

import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { executeMcpTool } from "../../src/bridge/mcp-handler.js";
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

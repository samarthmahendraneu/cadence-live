import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as zlib from "node:zlib";
import { createDemoLiveHost, MemTrack } from "../../src/live/adapter.js";
import {
  buildSessionContext,
  buildSiblingContext,
  readDrumPadMap,
  readDrumPadRoles,
} from "../../src/live/context-builder.js";
import { parseDrumKitAdg } from "../../src/live/drum-kits.js";
import { captureSessionSnapshot, restoreSessionSnapshot } from "../../src/live/mutations.js";
import { SnapshotStore } from "../../src/core/snapshots/store.js";

test("InMemoryLiveHost supports context building by Handle ID (even with duplicate track names)", async () => {
  const host = createDemoLiveHost();
  const dup = new MemTrack("Drums", "midi");
  const clip = await dup.createMidiClip(0, 8);
  clip.name = "Second Drums";
  clip.notes = [{ pitch: 40, startTime: 0, duration: 0.125, velocity: 100 }];
  host.addSeedTrack(dup);

  const primaryDrums = host.song.tracks[0]!;
  const siblingCtx = buildSiblingContext(host.song, primaryDrums.handleId, 0, 16);
  // Second track named "Drums" has a DIFFERENT handleId so it IS visible in sibling context!
  assert.equal(siblingCtx.includes("Second Drums"), true);

  const sessionCtx = buildSessionContext(host.song);
  assert.match(sessionCtx, /Key \/ Scale:\s+C Minor/);
  assert.match(sessionCtx, /Time Signature:\s+4\/4/);

  const padMap = readDrumPadMap(primaryDrums);
  assert.match(padMap, /36 \(C1\s*\) \[kick\] = Kick-808/);
  assert.equal(readDrumPadRoles(primaryDrums).get(38), "snare");
});

test("Snapshot capture and restore recovers deleted clips and tempo", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cadence-live-snap-"));
  const host = createDemoLiveHost(tmp);
  const store = new SnapshotStore(tmp);

  const snap = await captureSessionSnapshot(host, store, "test", "Before edit");
  const drums = host.song.tracks[0]!;
  await drums.deleteClip(drums.arrangementClips[0]!);
  host.song.tempo = 155;
  assert.equal(drums.arrangementClips.length, 0);

  const res = await restoreSessionSnapshot(host, snap);
  assert.equal(res.restoredClips >= 2, true);
  assert.equal(host.song.tempo, 92);
  assert.equal(drums.arrangementClips.length, 1);

  fs.rmSync(tmp, { recursive: true, force: true });
});

test("parseDrumKitAdg rejects path traversal inside .adg XML", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cadence-adg-"));
  const coreLib = path.join(tmp, "Core Library");
  const samplesDir = path.join(coreLib, "Samples");
  fs.mkdirSync(samplesDir, { recursive: true });
  fs.writeFileSync(path.join(samplesDir, "Kick.wav"), "fakewav");
  fs.writeFileSync(path.join(tmp, "escape.wav"), "outside");

  const xml = `
    <Ableton>
      <DrumBranchPreset>
        <ReceivingNote Value="92" />
        <SampleRef><FileRef><Path Value="Core Library/Samples/Kick.wav" /></FileRef></SampleRef>
      </DrumBranchPreset>
      <DrumBranchPreset>
        <ReceivingNote Value="90" />
        <SampleRef><FileRef><Path Value="Core Library/Samples/../../escape.wav" /></FileRef></SampleRef>
      </DrumBranchPreset>
    </Ableton>
  `;
  const adgPath = path.join(tmp, "kit.adg");
  fs.writeFileSync(adgPath, zlib.gzipSync(xml));

  const pads = parseDrumKitAdg(adgPath, coreLib);
  assert.equal(pads.length, 1);
  assert.equal(pads[0]!.note, 36); // 128 - 92
  assert.equal(pads[0]!.label, "Kick");

  fs.rmSync(tmp, { recursive: true, force: true });
});

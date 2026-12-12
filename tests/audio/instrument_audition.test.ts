import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { executeMcpTool, listMcpTools, type McpContext } from "../../src/bridge/mcp-handler.js";
import { encodePcm16Wav } from "../../src/core/audio/audio-encoder.js";
import { SnapshotStore } from "../../src/core/snapshots/store.js";
import { InMemoryLiveHost, type LiveMidiClip } from "../../src/live/adapter.js";
import type { AudioAttachment } from "../../src/providers/types.js";
import type { AbletonOscSidecar } from "../../src/sidecar/osc-client.js";

test("instrument auditions A/B/C the same MIDI across octaves, keep successful previews, and restore Live state", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cadence-instruments-"));
  try {
    const host = new InMemoryLiveHost({ storageDir: tmp, tempDir: tmp });
    const track = await host.song.createMidiTrack();
    track.name = "Lead";
    track.solo = true;
    const clip = await track.createMidiClip!(16, 8);
    clip.notes = [{ pitch: 60, startTime: 0.5, duration: 1, velocity: 80, releaseVelocity: 43 }];

    const transport = { isPlaying: true, tempo: 120, currentBeat: 24, loopEnabled: true };
    const mockOsc = {
      isEnabled: () => true,
      ping: async () => ({ connected: true }),
      getTransportState: async () => ({ ...transport }),
      play: async () => { transport.isPlaying = true; },
      stop: async () => { transport.isPlaying = false; },
      setLoop: async (enabled: boolean) => { transport.loopEnabled = enabled; },
      setPlayhead: async (beat: number) => { transport.currentBeat = beat; },
    } as unknown as AbletonOscSidecar;

    const pitches: number[] = [];
    const ctx: McpContext = {
      host, osc: mockOsc, snapshots: new SnapshotStore(tmp), storageDir: tmp,
      scope: "admin", inlineAudioForAgent: true,
      _instrumentCaptureOverride: async ({ outPath }) => {
        const auditionTrack = host.song.tracks.find((item) => item.handleId !== track.handleId)!;
        const preview = auditionTrack.arrangementClips[0] as LiveMidiClip;
        const pitch = preview.notes[0].pitch;
        pitches.push(pitch);
        assert.deepEqual(preview.notes, [{ ...clip.notes[0], pitch }]);
        assert.equal(auditionTrack.solo, true);
        assert.equal(track.solo, false);
        assert.equal(transport.isPlaying, true);
        assert.equal(transport.loopEnabled, false);
        assert.equal(transport.currentBeat, 0);

        const tone = new Float32Array(8000);
        if (pitch !== 72) {
          for (let frame = 0; frame < tone.length; frame++) tone[frame] = Math.sin(frame * 0.345) * 0.2;
        }
        fs.writeFileSync(outPath, encodePcm16Wav(tone, 8000, 1));
      },
    };
    const args = {
      track_id: track.handleId, clip_id: clip.handleId,
      candidates: [
        { name: "Drift", category: "native" },
        { name: "Drift", category: "native", octave_shift: 1 },
        { name: "Electric", category: "native", octave_shift: -1 },
      ],
    };
    assert.ok(listMcpTools("admin", true).some((tool) => tool.name === "audition_instrument_candidates"));
    await assert.rejects(() => executeMcpTool("audition_instrument_candidates", args, { ...ctx, scope: "readonly" }), /Read-only/);
    await assert.rejects(() => executeMcpTool("audition_instrument_candidates", args, ctx), /Stop Ableton playback/);
    assert.equal(host.song.tracks.length, 1);
    assert.deepEqual(pitches, []);

    transport.isPlaying = false;
    const result = await executeMcpTool("audition_instrument_candidates", args, ctx) as {
      auditionedCount: number;
      candidates: Array<{ label: string; error?: string }>;
      comparisonRanges: Array<{ label: string; startSec: number; endSec: number }>;
      comparisonWavPath: string;
      __audioAttachment: AudioAttachment;
    };
    assert.deepEqual(pitches, [60, 72, 48]);
    assert.equal(result.auditionedCount, 2);
    assert.match(result.candidates[1].error ?? "", /near-silent audio/);
    assert.deepEqual(result.comparisonRanges.map((range) => range.label.charAt(0)), ["A", "C"]);
    assert.ok(result.comparisonRanges[0].endSec < result.comparisonRanges[1].startSec);
    assert.equal(result.__audioAttachment.format, "wav");
    assert.ok(fs.existsSync(result.comparisonWavPath));
    assert.equal(host.song.tracks.length, 1);
    assert.equal(track.solo, true);
    assert.equal(clip.notes[0].pitch, 60);
    assert.deepEqual(transport, { isPlaying: false, tempo: 120, currentBeat: 24, loopEnabled: true });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

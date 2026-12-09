import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { buildArrangementCommand, rearrangeArrangementCommand } from "../../src/commands/arrangement.js";
import { type CommandRuntime, withErrorUI } from "../../src/commands/context.js";
import {
  buildSongCommand,
  editClipCommand,
  generateTakesCommand,
} from "../../src/commands/midi-commands.js";
import { analyzeAudioTrackCommand, mixDoctorCommand } from "../../src/commands/mix-doctor.js";
import { exportClipMidiCommand, manageSnapshotsCommand } from "../../src/commands/session-tools.js";
import { soundDesignTrackCommand } from "../../src/commands/sound-design.js";
import { ConfigManager } from "../../src/core/config.js";
import { SkillRegistry } from "../../src/core/skills/registry.js";
import { SnapshotStore } from "../../src/core/snapshots/store.js";
import { createDemoLiveHost, type LiveMidiClip } from "../../src/live/adapter.js";

async function startMockLlmServer() {
  const srv = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
      tools?: Array<{ function: { name: string } }>;
    };

    const toolNames = (body.tools ?? []).map((t) => t.function.name);
    let call: { name: string; args: unknown } | null = null;

    if (toolNames.includes("set_notes")) {
      call = {
        name: "set_notes",
        args: {
          phrase_plan: "2-bar chord phrase",
          notes: [
            { pitch: 48, startTime: 0, duration: 2.0, velocity: 90, muted: false },
            { pitch: 55, startTime: 0, duration: 2.0, velocity: 85, muted: false },
            { pitch: 58, startTime: 0, duration: 2.0, velocity: 82, muted: false },
          ],
          reasoning: "Cm7 chord",
        },
      };
    } else if (toolNames.includes("create_takes")) {
      call = {
        name: "create_takes",
        args: {
          takes: [
            { take_name: "Take A", notes: [{ pitch: 60, startTime: 0, duration: 1, velocity: 90, muted: false }] },
            { take_name: "Take B", notes: [{ pitch: 63, startTime: 1, duration: 1, velocity: 85, muted: false }] },
            { take_name: "Take C", notes: [{ pitch: 67, startTime: 2, duration: 1, velocity: 95, muted: false }] },
          ],
          reasoning: "3 distinct takes",
        },
      };
    } else if (toolNames.includes("build_song_starter")) {
      call = {
        name: "build_song_starter",
        args: {
          tempo: 105,
          tracks: [
            {
              name: "Lead Synth",
              role: "melody",
              instrument: "Drift",
              clip_name: "Main Hook",
              duration_beats: 16,
              notes: [{ pitch: 60, startTime: 0, duration: 1, velocity: 92, muted: false }],
            },
          ],
          cue_points: [{ name: "Drop", time_beats: 0 }],
          reasoning: "Starter track",
        },
      };
    } else if (toolNames.includes("set_device_params")) {
      call = {
        name: "set_device_params",
        args: {
          changes: [{ device_name: "Electric", param_name: "Filter Freq", value: 1800 }],
          reasoning: "Warmer tone",
        },
      };
    } else if (toolNames.includes("apply_mix_plan")) {
      call = {
        name: "apply_mix_plan",
        args: {
          track_adjustments: [{ track_id: "invalid_or_first", volume: 0.72, panning: -0.2, send_a: 0.15 }],
          summary: "Balanced headroom",
        },
      };
    } else if (toolNames.includes("build_arrangement")) {
      call = {
        name: "build_arrangement",
        args: {
          sections: [{ name: "Verse 1", start_beat: 16, duration_beats: 16 }],
          clips: [],
          reasoning: "Added Verse 1 cue",
        },
      };
    } else if (toolNames.includes("rearrange_clips")) {
      call = {
        name: "rearrange_clips",
        args: {
          moves: [],
          reasoning: "No moves",
        },
      };
    }

    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        model: "mock-gpt",
        choices: [
          {
            message: call
              ? {
                  content: null,
                  tool_calls: [
                    {
                      id: "c1",
                      type: "function",
                      function: { name: call.name, arguments: JSON.stringify(call.args) },
                    },
                  ],
                }
              : { content: "Session looks solid." },
          },
        ],
      }),
    );
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  return srv;
}

test("Phase 2 DAW commands work end-to-end against InMemoryLiveHost", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cadence-cmd-"));
  const llmSrv = await startMockLlmServer();
  const { port } = llmSrv.address() as { port: number };

  try {
    const host = createDemoLiveHost(tmp);
    const configManager = new ConfigManager(tmp);
    configManager.update({
      provider: "openai",
      model: "gpt-4.1",
      apiKey: "sk-test-1234567890",
      baseUrl: `http://127.0.0.1:${port}`,
    });
    const runtime: CommandRuntime = {
      host,
      configManager,
      snapshots: new SnapshotStore(tmp),
      skills: new SkillRegistry(tmp),
    };

    // 1. Edit MIDI clip (polyphonic chords preserved!)
    const chordsTrack = host.song.tracks[1]!;
    const chordClip = chordsTrack.arrangementClips[0]! as LiveMidiClip;
    host.queueModalResponse({ prompt: "Make Cm7 chord" });
    await editClipCommand(runtime, chordClip);
    assert.equal(chordClip.notes.length, 3);
    assert.equal(chordClip.notes[0]!.duration, 2.0); // Not chopped!

    // 2. Generate 3 Take Lane variations natively
    host.queueModalResponse({ prompt: "3 melodic takes" });
    await generateTakesCommand(runtime, chordsTrack);
    assert.equal(chordsTrack.takeLanes.length, 3);
    assert.equal(chordsTrack.takeLanes[0]!.clips.length, 1);

    // 3. Build Multi-Track Song Starter (creates track + device + cue point + sets tempo)
    const beforeTracks = host.song.tracks.length;
    host.queueModalResponse({ prompt: "Build starter" });
    await buildSongCommand(runtime);
    assert.equal(host.song.tracks.length, beforeTracks + 1);
    assert.equal(host.song.tempo, 105);
    assert.ok(host.song.cuePoints.some((cp) => cp.name === "Drop"));

    // 4. Sound design full chain on MIDI track
    host.queueModalResponse({ prompt: "Make it warmer" });
    await soundDesignTrackCommand(runtime, chordsTrack);
    const freqVal = await chordsTrack.devices[0]!.parameters.find((p) => p.name === "Filter Freq")!.getValue();
    assert.equal(freqVal, 1800);

    // 5. Audio Track DSP Analysis (pure TS, no LLM needed)
    const audioTrack = host.song.tracks[3]!;
    host.queueModalResponse({ closed: true });
    await analyzeAudioTrackCommand(runtime, audioTrack);
    assert.match(host.shownModals.at(-1)!.url, /Audio%20DSP%20Analysis/);

    // 6. Export .mid SMF file
    host.queueModalResponse({ closed: true });
    await exportClipMidiCommand(runtime, chordClip);
    const exportFiles = fs.readdirSync(path.join(tmp, "exports"));
    assert.equal(exportFiles.length, 1);
    assert.equal(exportFiles[0]!.endsWith(".mid"), true);

    // 7. Build Arrangement places real Cue Points
    host.queueModalResponse({ prompt: "Add Verse 1" });
    host.queueModalResponse({ confirmed: true });
    await buildArrangementCommand(runtime);
    assert.ok(host.song.cuePoints.some((cp) => cp.name === "Verse 1"));

    // 8. Snapshot Time-Machine restore modal
    const snaps = runtime.snapshots.list();
    assert.ok(snaps.length >= 2);
    host.queueModalResponse({ action: "restore", id: snaps[snaps.length - 1]!.id });
    host.queueModalResponse({ confirmed: true });
    host.queueModalResponse({ closed: true });
    await manageSnapshotsCommand(runtime);

    // 9. Error wrapper surfaces actionable error dialog instead of silent failure
    host.queueModalResponse({ closed: true });
    const wrapped = withErrorUI(runtime, "TestCmd", async () => {
      throw new Error("Boom with sk-proj-secretkey123456");
    });
    wrapped();
    await new Promise((r) => setTimeout(r, 30));
    const lastModal = decodeURIComponent(host.shownModals.at(-1)!.url);
    assert.match(lastModal, /Cadence Error/);
    assert.equal(lastModal.includes("secretkey123456"), false);

    // Ensure unused imports aren't dropped
    assert.equal(typeof mixDoctorCommand, "function");
    assert.equal(typeof rearrangeArrangementCommand, "function");
  } finally {
    await new Promise<void>((r) => llmSrv.close(() => r()));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

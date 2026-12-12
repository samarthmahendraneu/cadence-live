import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { executeMcpTool } from "../../src/bridge/mcp-handler.js";
import { CadenceBridgeServer } from "../../src/bridge/server.js";
import { FxChainStore } from "../../src/core/chains/store.js";
import { createDefaultConfig } from "../../src/core/config.js";
import { decodeMidiFile } from "../../src/core/midi/smf.js";
import { SnapshotStore } from "../../src/core/snapshots/store.js";
import { createDemoLiveHost } from "../../src/live/adapter.js";
import { buildSessionContext } from "../../src/live/context-builder.js";
import type { AbletonOscSidecar } from "../../src/sidecar/osc-client.js";

function httpReq(opts: {
  port: number;
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ status: number; headers: http.IncomingHttpHeaders; raw: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port: opts.port,
        path: opts.path,
        method: opts.method,
        headers: opts.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            raw: Buffer.concat(chunks),
          });
        });
      },
    );
    req.on("error", reject);
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}

test("MCP compares and fits MIDI octaves in their section and preserves explicit octave edits", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cadence-midi-register-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const host = createDemoLiveHost(tmp);
  const snapshots = new SnapshotStore(tmp);
  const context = { host, snapshots, scope: "admin" as const, skipPerToolSnapshot: true };
  const track = await host.song.createMidiTrack();
  track.name = "Lead";
  const keys = await host.song.createMidiTrack();
  keys.name = "Keys";
  const notes = [{ pitch: 60, startTime: 0.5, duration: 0.5, probability: 0.6 }];
  const sibling = await keys.createMidiClip!(32, 4);
  sibling.notes = notes;
  const candidate = { track_id: track.handleId, start_beat: 32, duration_beats: 4, notes, validate_scale: false };
  const compare = async (start_beat: number) => await executeMcpTool(
    "critique_midi_clip", { ...candidate, start_beat }, { ...context, scope: "readonly" },
  ) as { registerComparison: { candidates: unknown[]; recommendedOctaveShift: number } };
  assert.equal((await compare(32)).registerComparison.recommendedOctaveShift, 1);
  assert.equal((await compare(32)).registerComparison.candidates.length, 3);
  assert.equal((await compare(40)).registerComparison.recommendedOctaveShift, 0);

  const created = await executeMcpTool("create_midi_clip", { ...candidate, fit_register: true }, context) as {
    handleId: string;
    register: { octaveShift: number };
  };
  assert.equal(created.register.octaveShift, 1);
  const clip = track.arrangementClips[0];
  assert.ok(clip?.kind === "midi" && "notes" in clip);
  assert.deepEqual(clip.notes, [{ ...notes[0], pitch: 72 }]);
  const edit = { track_id: track.handleId, clip_id: created.handleId };
  await assert.rejects(executeMcpTool("edit_midi_clip", { ...edit, name: "Invalid", octave_shift: 9 }, context), /outside MIDI/);
  assert.notEqual(clip.name, "Invalid");
  await executeMcpTool("edit_midi_clip", { ...edit, octave_shift: -1 }, context);
  assert.deepEqual(clip.notes, notes);

  // Direct writes without opt-in continue to preserve the submitted octave.
  await executeMcpTool("create_midi_clip", { ...candidate, start_beat: 40, notes: [{ ...notes[0], pitch: 24 }] }, context);
  const exact = track.arrangementClips[1];
  assert.ok(exact?.kind === "midi" && "notes" in exact);
  assert.deepEqual(exact.notes, [{ ...notes[0], pitch: 24 }]);

  const siblingSlot = await keys.clipSlots[0]!.createMidiClip(4);
  siblingSlot.notes = notes;
  const session = await executeMcpTool("create_session_midi_clip", { ...candidate, slot_index: 0, fit_register: true }, context) as {
    handleId: string;
    register: { octaveShift: number };
  };
  assert.equal(session.register.octaveShift, 1);
  await executeMcpTool("edit_midi_clip", { track_id: track.handleId, clip_id: session.handleId, octave_shift: -1 }, context);
  const sessionClip = track.clipSlots[0]!.clip;
  assert.ok(sessionClip?.kind === "midi" && "notes" in sessionClip);
  assert.deepEqual(sessionClip.notes, notes);

  await track.insertDevice("Drum Rack", 0);
  await assert.rejects(executeMcpTool("edit_midi_clip", { ...edit, octave_shift: 1 }, context), /specific pads/);
  assert.deepEqual(clip.notes, notes);
});

test("Loopback MCP (2025-03-26) + REST Bridge enforces auth, read-only scopes, CSRF, and executes DAW tools", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cadence-bridge-"));
  const host = createDemoLiveHost(tmp);
  const snapshots = new SnapshotStore(tmp);
  const cfg = {
    ...createDefaultConfig(),
    bridgeEnabled: true,
    bridgeHost: "127.0.0.1",
    bridgePort: 0,
  };
  const bridge = new CadenceBridgeServer(host, snapshots, cfg);
  const { port } = await bridge.start();

  try {
    // 1. Health reports honest simulated status
    const health = await httpReq({ port, method: "GET", path: "/api/v1/health" });
    assert.equal(health.status, 200);
    const healthJson = JSON.parse(health.raw.toString("utf8")) as {
      simulated: boolean;
      liveAttached: boolean;
      hostLabel: string;
      tempo: number;
    };
    assert.equal(healthJson.simulated, true);
    assert.equal(healthJson.liveAttached, false);
    assert.equal(healthJson.hostLabel, "Demo Sandbox");
    assert.equal(typeof healthJson.tempo, "number");

    // 2. Unauthenticated REST & MCP rejected with 401
    const unauth = await httpReq({ port, method: "GET", path: "/api/v1/tracks" });
    assert.equal(unauth.status, 401);

    // 3. Cross-origin browser request blocked (403)
    const csrf = await httpReq({
      port,
      method: "POST",
      path: "/mcp",
      headers: {
        Origin: "https://evil.example",
        Authorization: `Bearer ${cfg.bridgeAdminToken}`,
        "Content-Type": "application/json",
      },
      body: "{}",
    });
    assert.equal(csrf.status, 403);

    // 4. DNS rebinding Host header blocked (403)
    const rebind = await httpReq({
      port,
      method: "GET",
      path: "/api/v1/health",
      headers: { Host: "evil.example:38421" },
    });
    assert.equal(rebind.status, 403);

    // 5. Read-only token can inspect tracks/MCP read tools, but is blocked (403) on writes
    const roTracks = await httpReq({
      port,
      method: "GET",
      path: "/api/v1/tracks",
      headers: { Authorization: `Bearer ${cfg.bridgeReadOnlyToken}` },
    });
    assert.equal(roTracks.status, 200);

    const roWrite = await httpReq({
      port,
      method: "POST",
      path: "/api/v1/tracks",
      headers: {
        Authorization: `Bearer ${cfg.bridgeReadOnlyToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ name: "Hacker Track" }),
    });
    assert.equal(roWrite.status, 403);

    const roMcpWrite = await httpReq({
      port,
      method: "POST",
      path: "/mcp",
      headers: {
        Authorization: `Bearer ${cfg.bridgeReadOnlyToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "set_tempo", arguments: { tempo: 140 } },
      }),
    });
    assert.equal(roMcpWrite.status, 403);

    // 6. Admin MCP initialize -> tools/list -> tools/call (create track + audio analysis)
    const mcpInit = await httpReq({
      port,
      method: "POST",
      path: "/mcp",
      headers: {
        Authorization: `Bearer ${cfg.bridgeAdminToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    });
    assert.equal(mcpInit.status, 200);
    const initBody = JSON.parse(mcpInit.raw.toString("utf8")) as { result: { protocolVersion: string } };
    assert.equal(initBody.result.protocolVersion, "2025-03-26");

    const audioTrack = host.song.tracks[3]!;
    const mcpAudio = await httpReq({
      port,
      method: "POST",
      path: "/mcp",
      headers: {
        Authorization: `Bearer ${cfg.bridgeAdminToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "analyze_audio_track", arguments: { track_id: audioTrack.handleId } },
      }),
    });
    assert.equal(mcpAudio.status, 200);
    const audioRes = JSON.parse(mcpAudio.raw.toString("utf8")) as {
      result: { isError: boolean; content: Array<{ text: string }> };
    };
    assert.equal(audioRes.result.isError, false);
    assert.match(audioRes.result.content[0]!.text, /rmsDbfs/);

    // 7. Binary .mid download via REST API decodes cleanly
    const drumTrack = host.song.tracks[0]!;
    const drumClip = drumTrack.arrangementClips[0]!;
    const midiRes = await httpReq({
      port,
      method: "GET",
      path: `/api/v1/clips/${drumTrack.handleId}/${drumClip.handleId}/midi`,
      headers: { Authorization: `Bearer ${cfg.bridgeReadOnlyToken}` },
    });
    assert.equal(midiRes.status, 200);
    assert.equal(midiRes.headers["content-type"], "audio/midi");
    const decoded = decodeMidiFile(midiRes.raw);
    assert.equal(decoded.notes.length, 4);

    // 8. GET /api/v1/tracks notesPreview is a backward-compatible 4-tuple [start, pitch, duration, velocity]
    const tracksJson = JSON.parse(roTracks.raw.toString("utf8")) as {
      tracks: Array<{ clips: Array<{ kind: string; notesPreview?: number[][] }> }>;
    };
    const previews = tracksJson.tracks.flatMap((t) => t.clips).filter((c) => c.kind === "midi");
    assert.ok(previews.length > 0);
    for (const c of previews) {
      assert.ok(Array.isArray(c.notesPreview));
      assert.ok(c.notesPreview!.length <= 120);
      for (const tuple of c.notesPreview!) {
        assert.equal(tuple.length, 4);
        assert.ok(Number.isInteger(tuple[3]) && tuple[3]! >= 1 && tuple[3]! <= 127);
      }
    }

    // 9. POST /api/v1/tracks/:trackId/state toggles mute/solo/arm (admin only)
    const stateTrack = host.song.tracks[1]!;
    const statePath = `/api/v1/tracks/${encodeURIComponent(stateTrack.handleId)}/state`;
    const roState = await httpReq({
      port,
      method: "POST",
      path: statePath,
      headers: { Authorization: `Bearer ${cfg.bridgeReadOnlyToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ mute: true }),
    });
    assert.equal(roState.status, 403);
    assert.equal(stateTrack.mute, false);

    const adminState = await httpReq({
      port,
      method: "POST",
      path: statePath,
      headers: { Authorization: `Bearer ${cfg.bridgeAdminToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ mute: true, solo: true, arm: true }),
    });
    assert.equal(adminState.status, 200);
    const stateBody = JSON.parse(adminState.raw.toString("utf8")) as {
      handleId: string;
      name: string;
      mute: boolean;
      solo: boolean;
      arm: boolean;
    };
    assert.deepEqual(stateBody, { handleId: stateTrack.handleId, name: stateTrack.name, mute: true, solo: true, arm: true });
    assert.equal(stateTrack.mute, true);
    assert.equal(stateTrack.solo, true);
    assert.equal(stateTrack.arm, true);

    const partialState = await httpReq({
      port,
      method: "POST",
      path: statePath,
      headers: { Authorization: `Bearer ${cfg.bridgeAdminToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ solo: false }),
    });
    assert.equal(partialState.status, 200);
    assert.equal(stateTrack.solo, false);
    assert.equal(stateTrack.mute, true);

    const badState = await httpReq({
      port,
      method: "POST",
      path: statePath,
      headers: { Authorization: `Bearer ${cfg.bridgeAdminToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ mute: "yes" }),
    });
    assert.equal(badState.status, 400);

    const missingState = await httpReq({
      port,
      method: "POST",
      path: "/api/v1/tracks/does-not-exist/state",
      headers: { Authorization: `Bearer ${cfg.bridgeAdminToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ mute: true }),
    });
    assert.equal(missingState.status, 404);
  } finally {
    await bridge.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Master track alias, master-bus FX chain, delete_device substring match, and honest automation error reporting", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cadence-master-fx-"));
  try {
    const host = createDemoLiveHost(tmp);
    const snapshots = new SnapshotStore(tmp);

    // 1. Session overview exposes Main Track & Return Track handleIds
    const overview = buildSessionContext(host.song);
    assert.match(overview, /Main Track \(id=.+, alias="master"\)/);
    assert.match(overview, /Return Tracks:\n  • ".*" \(id=.+\)/);

    // 2. apply_fx_chain works directly on track_id="master" with built-in master-bus chain
    const chains = new FxChainStore(tmp);
    assert.ok(chains.list().length >= 11);
    assert.ok(chains.get("trap-808-knock"));
    assert.ok(chains.get("dark-trap-bell"));
    assert.ok(chains.get("edm-supersaw-pump"));
    assert.ok(chains.get("lofi-tape-warmth"));

    await executeMcpTool(
      "apply_fx_chain",
      { track_id: "master", slug: "master-bus" },
      { host, snapshots, scope: "admin", storageDir: tmp },
    );
    const masterDevices = host.song.mainTrack.devices.map((d) => d.name);
    assert.ok(masterDevices.includes("EQ Eight"));
    assert.ok(masterDevices.includes("Glue Compressor"));
    assert.ok(masterDevices.includes("Saturator"));
    assert.ok(masterDevices.includes("Limiter"));

    // insert_device returns live parameter snapshot immediately
    const insRes = (await executeMcpTool(
      "insert_device",
      { track_id: "Drums", device_name: "Auto Filter" },
      { host, snapshots, scope: "admin", storageDir: tmp },
    )) as { name: string; params: Array<{ name: string; min: number; max: number }> };
    assert.equal(insRes.name, "Auto Filter");
    assert.ok(Array.isArray(insRes.params));

    // 3. delete_device matches substring & returns helpful device list on miss
    const delRes = (await executeMcpTool(
      "delete_device",
      { track_id: "master", device_name: "glue" },
      { host, snapshots, scope: "admin", storageDir: tmp },
    )) as { deleted: string };
    assert.equal(delRes.deleted, "Glue Compressor");

    await assert.rejects(
      () =>
        executeMcpTool(
          "delete_device",
          { track_id: "master", device_name: "NonExistentFX" },
          { host, snapshots, scope: "admin", storageDir: tmp },
        ),
      /Current devices:.*"EQ Eight".*"Limiter"/,
    );

    // 4. osc_write_automation accepts track_id and throws honestly when OSC returns ok=false
    const mockFailOsc = {
      isEnabled: () => true,
      writeArrangementAutomation: async () => ({
        ok: false,
        writtenPoints: 0,
        error: "Device or parameter not found on track",
      }),
    } as unknown as AbletonOscSidecar;

    await assert.rejects(
      () =>
        executeMcpTool(
          "osc_write_automation",
          {
            track_id: "Drums",
            clip_index: 0,
            device_name: "MissingFX",
            param_name: "Frequency",
            points: [{ time: 0, value: 0.2 }, { time: 4, value: 0.9 }],
          },
          { host, snapshots, scope: "admin", storageDir: tmp, osc: mockFailOsc },
        ),
      /Device or parameter not found on track/,
    );
    // 5. skipPerToolSnapshot avoids redundant mid-turn snapshots while default captures cleanly
    const snapsBefore = snapshots.list().length;
    await executeMcpTool(
      "create_midi_track",
      { name: "NoSnap Track" },
      { host, snapshots, scope: "admin", storageDir: tmp, skipPerToolSnapshot: true },
    );
    assert.equal(snapshots.list().length, snapsBefore);
    await executeMcpTool(
      "create_midi_track",
      { name: "WithSnap Track" },
      { host, snapshots, scope: "admin", storageDir: tmp },
    );
    assert.equal(snapshots.list().length, snapsBefore + 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { CadenceSessionAgent } from "../../src/agent/session-agent.js";
import { CadenceBridgeServer } from "../../src/bridge/server.js";
import { FxChainStore } from "../../src/core/chains/store.js";
import { createDefaultConfig } from "../../src/core/config.js";
import { initProducerProfile, loadProducerProfile, saveProducerProfile } from "../../src/core/memory/producer-profile.js";
import { SkillRegistry } from "../../src/core/skills/registry.js";
import { SnapshotStore } from "../../src/core/snapshots/store.js";
import { createDemoLiveHost } from "../../src/live/adapter.js";
import { pruneAgentMessages } from "../../src/providers/agent.js";
import type { ChatCompletionRequest, ChatCompletionResponse, ChatMessage, LLMProvider } from "../../src/providers/types.js";

test("v2 Studio Agent detects manual Live edits, enforces Plan vs Execute, and diffs cleanly", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cadence-agent-"));
  const host = createDemoLiveHost(tmp);
  const snapshots = new SnapshotStore(tmp);
  const skills = new SkillRegistry(tmp);
  const chains = new FxChainStore(tmp);
  initProducerProfile(tmp);
  saveProducerProfile(tmp, "# PRODUCER.md\n- Favorite tempo: 124 BPM Deep House\n");

  const prof = loadProducerProfile(tmp);
  assert.equal(prof.hasProfile, true);
  assert.match(prof.content, /124 BPM Deep House/);

  let callCount = 0;
  let capturedUserPrompts: string[] = [];
  const mockProvider: LLMProvider = {
    id: "mock",
    model: "mock-studio",
    async complete(req: ChatCompletionRequest): Promise<ChatCompletionResponse> {
      callCount++;
      const lastUser = [...req.messages].reverse().find((m) => m.role === "user");
      if (lastUser?.content) capturedUserPrompts.push(lastUser.content);

      const hasCreateTrackTool = (req.tools ?? []).some((t) => t.function.name === "create_midi_track");
      // First call in plan mode: tools should NOT include create_midi_track
      if (!hasCreateTrackTool) {
        return {
          message: { content: "Plan: inspect tracks, then add an Acid Bass track." },
          usage: { inputTokens: 10, outputTokens: 12, totalTokens: 22 },
        };
      }

      // Execute mode step 1: create MIDI track
      if (req.messages.every((m) => m.role !== "tool")) {
        return {
          message: {
            content: null,
            tool_calls: [
              {
                id: `tc_${callCount}`,
                type: "function",
                function: {
                  name: "create_midi_track",
                  arguments: JSON.stringify({ name: "Acid Bass", instrument: "Drift" }),
                },
              },
            ],
          },
          usage: { inputTokens: 20, outputTokens: 15, totalTokens: 35 },
        };
      }

      return {
        message: { content: "Created Acid Bass track with Drift." },
        usage: { inputTokens: 15, outputTokens: 10, totalTokens: 25 },
      };
    },
  };

  const agent = new CadenceSessionAgent({
    host,
    snapshots,
    skills,
    chains,
    storageDir: tmp,
    getConfig: () => createDefaultConfig(),
    providerOverride: mockProvider,
  });

  // 1. Plan mode must NOT mutate Live
  const tracksBefore = host.song.tracks.length;
  const planRes = await agent.runTurn({ prompt: "Plan adding a bass track", mode: "plan" });
  assert.equal(planRes.mode, "plan");
  assert.equal(planRes.outcome, "plan_ready");
  assert.equal(planRes.hitIterationLimit, false);
  assert.equal(planRes.snapshotId, null);
  assert.equal(host.song.tracks.length, tracksBefore);

  // 2. Execute mode creates track + captures snapshot + emits diff
  const execRes = await agent.runTurn({ prompt: "Add an Acid Bass track with Drift", mode: "execute" });
  assert.equal(execRes.mode, "execute");
  assert.equal(execRes.outcome, "completed");
  assert.equal(execRes.hitIterationLimit, false);
  assert.ok(execRes.snapshotId);
  assert.equal(host.song.tracks.length, tracksBefore + 1);
  assert.equal(execRes.diff.hasChanges, true);
  assert.match(execRes.diffSummary, /Acid Bass/);

  // 3. Producer manually edits tempo inside Ableton Live between turns -> detected automatically!
  host.song.tempo = 131;
  const followUp = await agent.runTurn({ prompt: "What changed?", mode: "plan" });
  assert.ok(followUp.manualEditsDetected);
  assert.match(followUp.manualEditsDetected, /131/);
  assert.ok(capturedUserPrompts.some((p) => p.includes("PRODUCER MANUAL EDITS IN LIVE SINCE LAST TURN")));

  // 4. FX Chain apply & save round-trip
  const leadTrack = host.song.tracks[host.song.tracks.length - 1]!;
  const drumBus = chains.get("drum-bus-glue");
  assert.ok(drumBus);
  const applied = await chains.applyChainToTrack(leadTrack, drumBus);
  assert.ok(applied.insertedDevices.includes("Glue Compressor"));
  const savedCustom = await chains.captureTrackChain(leadTrack, "my-acid-chain", "Acid Chain");
  assert.equal(chains.list().some((c) => c.slug === savedCustom.slug), true);

  fs.rmSync(tmp, { recursive: true, force: true });
});

test("v2 Web Studio, REST chat/diff/AB/MIDI routes, and built cadence CLI v2 commands work end-to-end", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cadence-studio-"));
  const host = createDemoLiveHost(tmp);
  const snapshots = new SnapshotStore(tmp);
  const cfg = {
    ...createDefaultConfig(),
    bridgeEnabled: true,
    bridgeHost: "127.0.0.1",
    bridgePort: 0,
  };

  const mockProvider: LLMProvider = {
    id: "mock",
    model: "mock-web",
    async complete(): Promise<ChatCompletionResponse> {
      return {
        message: { content: "Mock Studio reply: session looks tight." },
        usage: { inputTokens: 8, outputTokens: 8, totalTokens: 16 },
      };
    },
  };

  const srv = new CadenceBridgeServer(host, snapshots, cfg, {
    storageDir: tmp,
    providerOverride: mockProvider,
  });

  try {
    const { url } = await srv.start();

    // 1. Web Studio HTML served cleanly WITHOUT leaking secrets/tokens
    const studioRes = await fetch(`${url}/studio`);
    assert.equal(studioRes.status, 200);
    const html = await studioRes.text();
    assert.match(html, /Cadence Web Studio/);
    assert.match(html, /Live HUD/);
    assert.match(html, /Arrangement/);
    assert.match(html, /connPopover/);
    assert.match(html, /Ableton Live 12/);
    assert.match(html, /checkConnectionHealth/);
    assert.match(html, /tokenMeterBtn/);
    assert.match(html, /tokenPopover/);
    assert.match(html, /renderTokenMeter/);
    assert.equal(html.includes(cfg.bridgeAdminToken), false);
    assert.equal(html.includes(cfg.bridgeReadOnlyToken), false);

    // 1a. Interactive Arrangement markup & controls
    assert.match(html, /id="arrZoomFit"/);
    assert.match(html, /id="arrZoomWide"/);
    assert.match(html, /arr-zoom-seg/);
    assert.match(html, /id="arrToggleBtn"/);
    for (const cls of [
      "arr-cue-flag",
      "arr-section-guide",
      "arr-range-veil",
      "arr-range-brace",
      "arr-bar-zone",
      "arr-lane-head",
      "arr-lane-device",
      "arr-ms-btn",
      "arr-focus-strip",
      "arr-playhead-cap",
    ]) {
      assert.ok(html.includes(cls), `studio is missing .${cls}`);
    }
    assert.match(html, /buildAudioWaveformSvg/);
    assert.match(html, /\/state"/);
    assert.match(html, /▶ Play/);
    assert.match(html, /🎧 Listen/);
    assert.match(html, /✦ Prompt range/);
    assert.match(html, /✦ Edit clip/);
    assert.match(html, /Export \.mid/);
    assert.match(html, /listen_to_audio/);
    assert.match(html, /--arr-cycle-dur/);
    assert.equal(/arrPlayhead 12s/.test(html), false);
    assert.equal(/TODO|FIXME|PLACEHOLDER/.test(html), false);
    const inlineScripts = [...html.matchAll(/<script(?![^>]*src)[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]!);
    assert.ok(inlineScripts.length > 0);
    for (const src of inlineScripts) assert.doesNotThrow(() => new Function(src));

    // 1b. Tracks endpoint returns lightweight real MIDI noteCount + notesPreview for Arrangement Preview
    const tracksRes = await fetch(`${url}/api/v1/tracks`, {
      headers: { Authorization: `Bearer ${cfg.bridgeReadOnlyToken}` },
    });
    assert.equal(tracksRes.status, 200);
    const tracksBody = (await tracksRes.json()) as {
      tracks: Array<{ kind: string; clips: Array<{ kind: string; noteCount?: number; notesPreview?: unknown[] }> }>;
    };
    const midiClip = tracksBody.tracks.flatMap((t) => t.clips).find((c) => c.kind === "midi");
    assert.ok(midiClip);
    assert.equal(typeof midiClip.noteCount, "number");
    assert.ok(Array.isArray(midiClip.notesPreview));
    assert.ok((midiClip.notesPreview?.length ?? 0) > 0);
    assert.ok((midiClip.notesPreview?.length ?? 0) <= 120);
    const firstTuple = midiClip.notesPreview![0] as number[];
    assert.equal(firstTuple.length, 4);
    assert.ok(firstTuple[3]! >= 1 && firstTuple[3]! <= 127);

    // 2. Read-only token can read Studio endpoints and run Plan chat, but is blocked from Execute & A/B
    const roChatDeny = await fetch(`${url}/api/v1/chat`, {
      method: "POST",
      headers: { Authorization: `Bearer ${cfg.bridgeReadOnlyToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "Delete stuff", mode: "execute" }),
    });
    assert.equal(roChatDeny.status, 403);

    const adminChat = await fetch(`${url}/api/v1/chat`, {
      method: "POST",
      headers: { Authorization: `Bearer ${cfg.bridgeAdminToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId: "web1", prompt: "Review session", mode: "plan" }),
    });
    assert.equal(adminChat.status, 200);
    const chatData = (await adminChat.json()) as { reply: string; mode: string };
    assert.match(chatData.reply, /Mock Studio reply/);

    // 3. Mix A/B capture & toggle + Format 1 session MIDI download
    const ab1 = await fetch(`${url}/api/v1/ab`, {
      method: "POST",
      headers: { Authorization: `Bearer ${cfg.bridgeAdminToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ action: "toggle" }),
    });
    assert.equal(ab1.status, 200);
    const abJson = (await ab1.json()) as { active: string };
    assert.equal(abJson.active, "A");

    const midRes = await fetch(`${url}/api/v1/midi/export-session`, {
      headers: { Authorization: `Bearer ${cfg.bridgeReadOnlyToken}` },
    });
    assert.equal(midRes.status, 200);
    const midBytes = Buffer.from(await midRes.arrayBuffer());
    assert.equal(midBytes.toString("ascii", 0, 4), "MThd");

    // 4. Built dist/cli.mjs v2 commands: producer init, chain list, audio analyze, chat --demo --once /inspect
    const cliPath = path.resolve("dist/cli.mjs");
    const prodOut = execFileSync(process.execPath, [cliPath, "--storage-dir", tmp, "producer", "init", "--json"], {
      encoding: "utf8",
    });
    assert.equal((JSON.parse(prodOut) as { created: boolean }).created, true);

    const chatOnce = execFileSync(
      process.execPath,
      [cliPath, "--storage-dir", tmp, "chat", "--demo", "--once", "/inspect", "--json"],
      { encoding: "utf8" },
    );
    const chatParsed = JSON.parse(chatOnce) as { simulated: boolean; overview: string };
    assert.equal(chatParsed.simulated, true);
    assert.match(chatParsed.overview, /Tempo:/);

    const chainOut = execFileSync(process.execPath, [cliPath, "--storage-dir", tmp, "chain", "list", "--json"], {
      encoding: "utf8",
    });
    assert.ok((JSON.parse(chainOut) as { chains: unknown[] }).chains.length >= 4);

    // Export MIDI pack offline via CLI --demo
    const packDir = path.join(tmp, "midipack");
    const packOut = execFileSync(
      process.execPath,
      [cliPath, "--storage-dir", tmp, "midi", "export-pack", packDir, "--demo", "--json"],
      { encoding: "utf8" },
    );
    assert.ok((JSON.parse(packOut) as { files: string[] }).files.some((f) => f.endsWith("session_full.mid")));
  } finally {
    await srv.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("v2 Studio Agent reports stopped_step_limit honestly when maxIterations is exhausted", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cadence-limit-"));
  const host = createDemoLiveHost(tmp);
  const snapshots = new SnapshotStore(tmp);
  const skills = new SkillRegistry(tmp);

  const alwaysToolProvider: LLMProvider = {
    id: "mock",
    model: "mock-loop",
    async complete(): Promise<ChatCompletionResponse> {
      return {
        message: {
          content: null,
          tool_calls: [
            {
              id: "tc_loop",
              type: "function",
              function: {
                name: "create_midi_track",
                arguments: JSON.stringify({ name: "Extra Track" }),
              },
            },
          ],
        },
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      };
    },
  };

  const agent = new CadenceSessionAgent({
    host,
    snapshots,
    skills,
    storageDir: tmp,
    getConfig: () => createDefaultConfig(),
    providerOverride: alwaysToolProvider,
  });

  const res = await agent.runTurn({ prompt: "Keep building", mode: "execute", maxIterations: 1 });
  assert.equal(res.outcome, "stopped_step_limit");
  assert.equal(res.hitIterationLimit, true);
  assert.equal(res.maxIterations, 1);
  assert.equal(res.steps, 1);
  assert.equal(res.diff.hasChanges, true);
  assert.ok(res.snapshotId);

  fs.rmSync(tmp, { recursive: true, force: true });
});

test("POST /api/v1/chat/stream emits live SSE steps, reasoning, session_update, and supports Ableton Live HUD", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cadence-sse-"));
  const host = createDemoLiveHost(tmp);
  const snapshots = new SnapshotStore(tmp);
  const cfg = {
    ...createDefaultConfig(),
    bridgeEnabled: true,
    bridgeHost: "127.0.0.1",
    bridgePort: 0,
  };

  let hudCalls = 0;
  const hudUpdates: string[] = [];
  const origHud = host.ui.withinProgressDialog.bind(host.ui);
  host.ui.withinProgressDialog = async (title, opts, cb) => {
    hudCalls++;
    return origHud(title, opts, async (update, sig) =>
      cb(async (txt, pct) => {
        hudUpdates.push(txt);
        await update(txt, pct);
      }, sig),
    );
  };

  let turn = 0;
  const streamProvider: LLMProvider = {
    id: "mock",
    model: "mock-reasoning",
    async complete(): Promise<ChatCompletionResponse> {
      turn++;
      if (turn === 1) {
        return {
          message: {
            content: null,
            reasoning: "Creating a dedicated Sub Bass track before writing notes.",
            tool_calls: [
              {
                id: "tc_sub",
                type: "function",
                function: {
                  name: "create_midi_track",
                  arguments: JSON.stringify({ name: "Sub Bass", instrument: "Drift" }),
                },
              },
            ],
          },
          usage: { inputTokens: 15, outputTokens: 10, totalTokens: 25 },
        };
      }
      return {
        message: { content: "Added Sub Bass with Drift." },
        usage: { inputTokens: 12, outputTokens: 8, totalTokens: 20 },
      };
    },
  };

  const srv = new CadenceBridgeServer(host, snapshots, cfg, {
    storageDir: tmp,
    providerOverride: streamProvider,
  });

  try {
    const { url } = await srv.start();

    // Read-only token must be denied execute mode on /api/v1/chat/stream
    const denied = await fetch(`${url}/api/v1/chat/stream`, {
      method: "POST",
      headers: { Authorization: `Bearer ${cfg.bridgeReadOnlyToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "Add track", mode: "execute" }),
    });
    assert.equal(denied.status, 403);

    const res = await fetch(`${url}/api/v1/chat/stream`, {
      method: "POST",
      headers: { Authorization: `Bearer ${cfg.bridgeAdminToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        sessionId: "sse-1",
        prompt: "Add a Sub Bass track",
        mode: "execute",
        showInLiveHud: true,
      }),
    });
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /text\/event-stream/);
    const raw = await res.text();
    assert.match(raw, /event: thinking/);
    assert.match(raw, /event: reasoning/);
    assert.match(raw, /event: usage/);
    assert.match(raw, /"totalTokens":45/);
    assert.match(raw, /Creating a dedicated Sub Bass track/);
    assert.match(raw, /event: tool_start/);
    assert.match(raw, /Creating MIDI track \\"Sub Bass\\"/);
    assert.match(raw, /event: tool_end/);
    assert.match(raw, /event: session_update/);
    assert.match(raw, /event: result/);
    assert.equal(hudCalls, 1);
    assert.ok(hudUpdates.some((u) => u.includes("Sub Bass")));
  } finally {
    await srv.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("POST /api/v1/chat/:sessionId/abort and client disconnect immediately abort server-side SSE agent turns", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cadence-abort-"));
  const host = createDemoLiveHost(tmp);
  const snapshots = new SnapshotStore(tmp);
  const cfg = { ...createDefaultConfig(), bridgeEnabled: true, bridgeHost: "127.0.0.1", bridgePort: 0 };

  let providerStartedResolve: (() => void) | null = null;
  let lastSignal: AbortSignal | undefined;

  const slowProvider: LLMProvider = {
    id: "mock",
    model: "mock-slow",
    async complete(req): Promise<ChatCompletionResponse> {
      lastSignal = req.signal;
      providerStartedResolve?.();
      return await new Promise<ChatCompletionResponse>((resolve, reject) => {
        if (req.signal?.aborted) {
          reject(new Error("Request aborted"));
          return;
        }
        const timer = setTimeout(() => {
          resolve({ message: { content: "Completed too late" } });
        }, 10_000);
        req.signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            reject(new Error("Request aborted"));
          },
          { once: true },
        );
      });
    },
  };

  const srv = new CadenceBridgeServer(host, snapshots, cfg, {
    storageDir: tmp,
    providerOverride: slowProvider,
  });

  try {
    const { url } = await srv.start();

    // 1. Explicit POST /api/v1/chat/:sessionId/abort immediately aborts in-flight LLM call
    const started1 = new Promise<void>((r) => {
      providerStartedResolve = r;
    });
    const stream1Promise = fetch(`${url}/api/v1/chat/stream`, {
      method: "POST",
      headers: { Authorization: `Bearer ${cfg.bridgeAdminToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId: "stop-test-1", prompt: "Do a long task", mode: "execute" }),
    });
    await started1;
    assert.equal(lastSignal?.aborted, false);

    const abortRes = await fetch(`${url}/api/v1/chat/stop-test-1/abort`, {
      method: "POST",
      headers: { Authorization: `Bearer ${cfg.bridgeAdminToken}`, "Content-Type": "application/json" },
      body: "{}",
    });
    assert.equal(abortRes.status, 200);
    const abortJson = (await abortRes.json()) as { ok: boolean; aborted: boolean; sessionId: string };
    assert.equal(abortJson.ok, true);
    assert.equal(abortJson.aborted, true);
    assert.equal(lastSignal?.aborted, true);

    const stream1 = await stream1Promise;
    const raw1 = await stream1.text();
    assert.match(raw1, /"aborted":true/);

    // 2. Client socket abort also triggers res.on("close") and aborts server-side signal
    const started2 = new Promise<void>((r) => {
      providerStartedResolve = r;
    });
    const clientCtrl = new AbortController();
    const stream2Promise = fetch(`${url}/api/v1/chat/stream`, {
      method: "POST",
      headers: { Authorization: `Bearer ${cfg.bridgeAdminToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId: "stop-test-2", prompt: "Do another long task", mode: "execute" }),
      signal: clientCtrl.signal,
    }).catch(() => null);
    await started2;
    assert.equal(lastSignal?.aborted, false);

    clientCtrl.abort();
    await stream2Promise;
    await new Promise<void>((r) => setTimeout(r, 80));
    assert.equal(lastSignal?.aborted, true);
  } finally {
    await srv.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("pruneAgentMessages compacts old tool outputs and caps live audio attachments while preserving tool_call_id pairing", () => {
  const bigJson = JSON.stringify({
    ok: true,
    handleId: "clip-1",
    trackName: "Felt Piano",
    notes: Array.from({ length: 80 }, (_, i) => ({ pitch: 60 + (i % 12), startTime: i * 0.5, duration: 0.5, velocity: 90 })),
  });
  const messages: ChatMessage[] = [
    { role: "system", content: "You are Cadence." },
    { role: "user", content: "Build a score." },
  ];
  // 6 tool steps + 3 audio attachment messages
  for (let i = 1; i <= 6; i++) {
    messages.push({
      role: "assistant",
      content: null,
      tool_calls: [{ id: `tc_${i}`, type: "function", function: { name: "create_midi_clip", arguments: "{}" } }],
    });
    messages.push({
      role: "tool",
      tool_call_id: `tc_${i}`,
      name: "create_midi_clip",
      content: bigJson,
    });
    if (i === 1 || i === 3 || i === 5) {
      messages.push({
        role: "user",
        content: `Listen clip ${i}`,
        audioAttachments: [{ format: "mp3", dataBase64: "AAAA", label: `Clip ${i}` }],
      });
    }
  }

  const pruned = pruneAgentMessages(messages, { keepRecentToolSteps: 4, maxLiveAudioClips: 2, maxOldToolChars: 200 });
  assert.equal(pruned.length, messages.length);

  // Tool steps 1 and 2 are strictly older than the last 4 steps -> compacted
  const tool1 = pruned.find((m) => m.role === "tool" && m.tool_call_id === "tc_1")!;
  const tool2 = pruned.find((m) => m.role === "tool" && m.tool_call_id === "tc_2")!;
  const tool3 = pruned.find((m) => m.role === "tool" && m.tool_call_id === "tc_3")!;
  const tool6 = pruned.find((m) => m.role === "tool" && m.tool_call_id === "tc_6")!;
  assert.ok(typeof tool1.content === "string" && tool1.content.length <= 200);
  assert.match(tool1.content, /"handleId":"clip-1"/);
  assert.ok(typeof tool2.content === "string" && tool2.content.length <= 200);
  // Tool steps 3..6 are kept verbatim
  assert.equal(tool3.content, bigJson);
  assert.equal(tool6.content, bigJson);

  // Audio clips: only the latest 2 (Clip 3 and Clip 5) keep audioAttachments; Clip 1 is stripped
  const audioMsgs = pruned.filter((m) => m.role === "user" && typeof m.content === "string" && m.content.startsWith("Listen clip"));
  assert.equal(audioMsgs.length, 3);
  assert.equal(audioMsgs[0]!.audioAttachments, undefined);
  assert.match(String(audioMsgs[0]!.content), /Earlier audio clip pruned/);
  assert.equal(audioMsgs[1]!.audioAttachments?.length, 1);
  assert.equal(audioMsgs[2]!.audioAttachments?.length, 1);
});

test("CadenceSessionAgent defaults Execute mode to 100 maxIterations", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cadence-maxiter-"));
  const host = createDemoLiveHost(tmp);
  const snapshots = new SnapshotStore(tmp);
  const skills = new SkillRegistry(tmp);
  const cfg = createDefaultConfig();

  const quickProvider: LLMProvider = {
    id: "mock",
    model: "mock-fast",
    async complete(): Promise<ChatCompletionResponse> {
      return { message: { content: "All set." } };
    },
  };

  try {
    const agent = new CadenceSessionAgent({
      host,
      snapshots,
      skills,
      storageDir: tmp,
      getConfig: () => cfg,
      providerOverride: quickProvider,
    });
    const res = await agent.runTurn({ prompt: "Check session", mode: "execute" });
    assert.equal(res.maxIterations, 100);
    assert.equal(res.outcome, "completed");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("CadenceSessionAgent expands batch_actions into individual tool_start/tool_end UI events and toolTrace entries", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cadence-batch-ui-"));
  const host = createDemoLiveHost(tmp);
  const snapshots = new SnapshotStore(tmp);
  const skills = new SkillRegistry(tmp);
  const cfg = createDefaultConfig();

  let turnCall = 0;
  const batchProvider: LLMProvider = {
    id: "mock",
    model: "mock-batch",
    async complete(): Promise<ChatCompletionResponse> {
      turnCall++;
      if (turnCall === 1) {
        return {
          message: {
            content: null,
            tool_calls: [
              {
                id: "call_batch_1",
                type: "function",
                function: {
                  name: "batch_actions",
                  arguments: JSON.stringify({
                    actions: [
                      { tool: "create_cue_point", args: { time_beats: 0, name: "Stillness" } },
                      { tool: "create_cue_point", args: { time_beats: 32, name: "Event Horizon" } },
                      { tool: "delete_device", args: { track_id: "NonExistentTrack", device_name: "Reverb" } },
                    ],
                  }),
                },
              },
            ],
          },
        };
      }
      return { message: { content: "Batched cues added." } };
    },
  };

  try {
    const agent = new CadenceSessionAgent({
      host,
      snapshots,
      skills,
      storageDir: tmp,
      getConfig: () => cfg,
      providerOverride: batchProvider,
    });
    const events: Array<{ type: string; label: string; toolName?: string; ok?: boolean; batchIndex?: number; batchTotal?: number }> = [];
    const res = await agent.runTurn({
      prompt: "Add cues",
      mode: "execute",
      onEvent: (ev) => events.push({ type: ev.type, label: ev.label, toolName: ev.toolName, ok: ev.ok, batchIndex: ev.batchIndex, batchTotal: ev.batchTotal }),
    });

    const starts = events.filter((e) => e.type === "tool_start");
    const ends = events.filter((e) => e.type === "tool_end");
    assert.equal(starts.length, 3);
    assert.equal(ends.length, 3);
    assert.ok(!starts.some((e) => e.toolName === "batch_actions"), "Should not emit collapsed batch_actions tool_start");
    assert.equal(starts[0]?.label, 'Adding cue "Stillness"');
    assert.equal(starts[0]?.batchIndex, 1);
    assert.equal(starts[0]?.batchTotal, 3);
    assert.equal(starts[1]?.label, 'Adding cue "Event Horizon"');
    assert.equal(starts[1]?.batchIndex, 2);
    assert.equal(ends[0]?.ok, true);
    assert.equal(ends[1]?.ok, true);
    assert.equal(ends[2]?.ok, false);
    assert.equal(res.toolTrace.length, 3);
    assert.equal(res.toolTrace[0]?.name, "create_cue_point");
    assert.equal(res.toolTrace[2]?.ok, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("POST /api/v1/chat/:sessionId/guide steers an active streaming run mid-steps and returns 409 when idle", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cadence-guide-"));
  const host = createDemoLiveHost(tmp);
  const snapshots = new SnapshotStore(tmp);
  const cfg = createDefaultConfig();
  cfg.bridgeEnabled = true;
  cfg.bridgePort = 0;

  let step1ReadyResolve: () => void = () => {};
  let resumeStep2Resolve: () => void = () => {};
  const step1Ready = new Promise<void>((r) => {
    step1ReadyResolve = r;
  });
  const resumeStep2 = new Promise<void>((r) => {
    resumeStep2Resolve = r;
  });

  let llmCall = 0;
  let step2Messages: ChatMessage[] = [];
  const steeringProvider: LLMProvider = {
    id: "mock",
    model: "mock-steer",
    async complete(req: ChatCompletionRequest): Promise<ChatCompletionResponse> {
      llmCall++;
      if (llmCall === 1) {
        return {
          message: {
            content: null,
            tool_calls: [{ id: "tc_1", type: "function", function: { name: "get_session_overview", arguments: "{}" } }],
          },
        };
      }
      if (llmCall === 2) {
        step1ReadyResolve();
        await resumeStep2;
        return {
          message: {
            content: null,
            tool_calls: [{ id: "tc_2", type: "function", function: { name: "get_session_overview", arguments: "{}" } }],
          },
        };
      }
      step2Messages = [...req.messages];
      return { message: { content: "Applied your steering guide." } };
    },
  };

  const srv = new CadenceBridgeServer(host, snapshots, cfg, {
    storageDir: tmp,
    providerOverride: steeringProvider,
  });

  try {
    const { url } = await srv.start();

    // Idle session -> 409
    const idleRes = await fetch(`${url}/api/v1/chat/guide-test/guide`, {
      method: "POST",
      headers: { Authorization: `Bearer ${cfg.bridgeAdminToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ message: "Too early" }),
    });
    assert.equal(idleRes.status, 409);

    // Start streaming run
    const streamPromise = fetch(`${url}/api/v1/chat/stream`, {
      method: "POST",
      headers: { Authorization: `Bearer ${cfg.bridgeAdminToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId: "guide-test", prompt: "Build score", mode: "execute" }),
    });

    await step1Ready;

    // Send mid-run steering guide while step 2 is in flight
    const guideRes = await fetch(`${url}/api/v1/chat/guide-test/guide`, {
      method: "POST",
      headers: { Authorization: `Bearer ${cfg.bridgeAdminToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ message: "Make the piano softer and skip brass" }),
    });
    assert.equal(guideRes.status, 200);
    const guideJson = (await guideRes.json()) as { ok: boolean; queued: boolean; pendingCount: number };
    assert.equal(guideJson.ok, true);
    assert.equal(guideJson.queued, true);
    assert.equal(guideJson.pendingCount, 1);

    resumeStep2Resolve();
    const streamRes = await streamPromise;
    const rawSse = await streamRes.text();

    assert.match(rawSse, /event: guidance/);
    assert.match(rawSse, /Make the piano softer and skip brass/);
    assert.ok(
      step2Messages.some(
        (m) =>
          m.role === "user" &&
          typeof m.content === "string" &&
          m.content.includes("LIVE PRODUCER STEERING GUIDE") &&
          m.content.includes("Make the piano softer and skip brass"),
      ),
      "Next LLM step must receive the queued steering guide",
    );
  } finally {
    await srv.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

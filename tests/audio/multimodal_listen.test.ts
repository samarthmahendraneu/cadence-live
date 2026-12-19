import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import type * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { CadenceSessionAgent } from "../../src/agent/session-agent.js";
import { executeMcpTool } from "../../src/bridge/mcp-handler.js";
import { SkillRegistry } from "../../src/core/skills/registry.js";
import { encodePcm16Wav, prepareAudioForModel } from "../../src/core/audio/audio-encoder.js";
import {
  audioTapBackendForPlatform,
  audioTapInstallHint,
  buildWindowsTapArgs,
  captureAbletonAudio,
  captureReferenceAudio,
  getAudioTapPaths,
  getNativeAudioTapPaths,
  getWindowsAudioTapPaths,
  installAudioTapHelper,
  isAudioTapInstalledForPlatform,
  resolveListenWindow,
  resolveWindowsLivePidFromTasklist,
  startAudioTapHttpServer,
} from "../../src/core/audio/live-capture.js";
import type { AbletonOscSidecar } from "../../src/sidecar/osc-client.js";
import { parseWavHeader } from "../../src/core/audio/wav-analyzer.js";
import { createDefaultConfig } from "../../src/core/config.js";
import { saveLibraryIndex } from "../../src/core/library/indexer.js";
import { SnapshotStore } from "../../src/core/snapshots/store.js";
import { createDemoLiveHost, InMemoryLiveHost } from "../../src/live/adapter.js";
import { runAgent } from "../../src/providers/agent.js";
import { GeminiProvider } from "../../src/providers/gemini.js";
import { OpenAICompatProvider, supportsNativeAudioModel } from "../../src/providers/openai-compat.js";
import type { ChatCompletionRequest, LLMProvider } from "../../src/providers/types.js";

function writeToneWav(filePath: string, sampleRate: number, channels: number, durationSec: number, amp = 0.4): void {
  const frames = Math.floor(sampleRate * durationSec);
  const samples = new Float32Array(frames * channels);
  for (let i = 0; i < frames; i++) {
    const v = amp === 0 ? 0 : Math.sin((2 * Math.PI * 440 * i) / sampleRate) * amp;
    for (let c = 0; c < channels; c++) {
      samples[i * channels + c] = v;
    }
  }
  fs.writeFileSync(filePath, encodePcm16Wav(samples, sampleRate, channels));
}

test("prepareAudioForModel downsamples stereo 48kHz WAV to 24kHz mono, trims duration, and detects silence", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cadence-aud-enc-"));
  try {
    const tonePath = path.join(tmp, "long_stereo.wav");
    writeToneWav(tonePath, 48000, 2, 3.0, 0.5);

    const prep = prepareAudioForModel(tonePath, { maxDurationSec: 1.5, targetSampleRate: 24000, mono: true });
    assert.equal(prep.sampleRate, 24000);
    assert.equal(prep.channels, 1);
    assert.ok(prep.durationSec <= 1.51 && prep.durationSec >= 1.45);
    assert.equal(prep.isSilent, false);
    assert.ok(prep.rmsDb > -20);

    const decoded = Buffer.from(prep.attachment.dataBase64, "base64");
    const hdr = parseWavHeader(decoded);
    assert.equal(hdr.sampleRate, 24000);
    assert.equal(hdr.channels, 1);
    assert.equal(hdr.bitsPerSample, 16);

    const silentPath = path.join(tmp, "silent.wav");
    writeToneWav(silentPath, 44100, 2, 1.0, 0);
    const silentPrep = prepareAudioForModel(silentPath);
    assert.equal(silentPrep.isSilent, true);
    assert.ok(silentPrep.rmsDb <= -72);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("OpenAICompatProvider & GeminiProvider serialize audioAttachments using exact verified wire schemas", async () => {
  assert.equal(supportsNativeAudioModel("openai", "gpt-6.3-astra"), true);
  assert.equal(supportsNativeAudioModel("openai", "gpt-6.2-sol"), false);
  assert.equal(supportsNativeAudioModel("gemini", "gemini-2.5-flash"), true);

  const seenBodies: Array<{ path: string; body: Record<string, unknown> }> = [];
  const srv = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      seenBodies.push({ path: req.url ?? "", body });

      if ((req.url ?? "").endsWith("/responses")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            model: "gpt-6.3-astra",
            output: [{ type: "message", content: [{ type: "output_text", text: "Tight punchy mix." }] }],
          }),
        );
        return;
      }
      if ((req.url ?? "").includes(":generateContent")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: "Gemini heard WAV." }] } }],
          }),
        );
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          model: "gpt-audio-1.5",
          choices: [{ message: { content: "Chat audio OK." } }],
        }),
      );
    });
  });

  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
  const port = (srv.address() as net.AddressInfo).port;
  const att = { dataBase64: "UklGRg==", format: "wav" as const };

  try {
    // 1. gpt-6.3-astra -> /responses with audio_url data URI
    const astra = new OpenAICompatProvider({
      ...createDefaultConfig(),
      provider: "openai",
      model: "gpt-6.3-astra",
      apiKey: "test-key",
      baseUrl: `http://127.0.0.1:${port}/v1`,
      maxRetries: 0,
    });
    const r1 = await astra.complete({
      messages: [{ role: "user", content: "Critique this", audioAttachments: [att] }],
    });
    assert.equal(r1.message.content, "Tight punchy mix.");
    assert.equal(seenBodies[0]!.path, "/v1/responses");
    const inputArr = seenBodies[0]!.body.input as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    assert.equal(inputArr[0]!.content[1]!.type, "input_audio");
    assert.equal(inputArr[0]!.content[1]!.audio_url, "data:audio/wav;base64,UklGRg==");

    // 2. gpt-audio-1.5 -> /chat/completions with input_audio object
    const chatAudio = new OpenAICompatProvider({
      ...createDefaultConfig(),
      provider: "openai",
      model: "gpt-audio-1.5",
      apiKey: "test-key",
      baseUrl: `http://127.0.0.1:${port}/v1`,
      maxRetries: 0,
    });
    const r2 = await chatAudio.complete({
      messages: [{ role: "user", content: "Hear this", audioAttachments: [att] }],
    });
    assert.equal(r2.message.content, "Chat audio OK.");
    assert.equal(seenBodies[1]!.path, "/v1/chat/completions");
    const msgArr = seenBodies[1]!.body.messages as Array<{ content: Array<Record<string, unknown>> }>;
    assert.deepEqual(msgArr[0]!.content[1], { type: "input_audio", input_audio: { data: "UklGRg==", format: "wav" } });

    // 3. Gemini -> inlineData part
    const gemini = new GeminiProvider({
      ...createDefaultConfig(),
      provider: "gemini",
      model: "gemini-2.5-flash",
      apiKey: "test-key",
      baseUrl: `http://127.0.0.1:${port}/v1beta`,
      maxRetries: 0,
    });
    const r3 = await gemini.complete({
      messages: [{ role: "user", content: "Hear wav", audioAttachments: [att] }],
    });
    assert.equal(r3.message.content, "Gemini heard WAV.");
    const gemContents = seenBodies[2]!.body.contents as Array<{ parts: Array<Record<string, unknown>> }>;
    assert.deepEqual(gemContents[0]!.parts[1], { inlineData: { mimeType: "audio/wav", data: "UklGRg==" } });
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});

test("runAgent injects multimodal audio attachments after tool execution so model hears and refines", async () => {
  const seenRequests: ChatCompletionRequest[] = [];
  let turn = 0;

  const mockProvider: LLMProvider = {
    id: "openai",
    model: "gpt-6.3-astra",
    async complete(req) {
      seenRequests.push(req);
      turn++;
      if (turn === 1) {
        return {
          message: {
            content: null,
            tool_calls: [{ id: "c1", type: "function", function: { name: "listen_to_audio", arguments: "{}" } }],
          },
        };
      }
      if (turn === 2) {
        return {
          message: {
            content: null,
            tool_calls: [{ id: "c2", type: "function", function: { name: "fix_mix", arguments: '{"gain":-2}' } }],
          },
        };
      }
      return { message: { content: "Heard the track and trimmed 2dB harshness." } };
    },
  };

  let fixApplied = false;
  const res = await runAgent({
    provider: mockProvider,
    messages: [{ role: "user", content: "Build and check the mix." }],
    tools: [
      {
        def: {
          type: "function",
          function: { name: "listen_to_audio", description: "Listen", parameters: { type: "object", properties: {} } },
        },
        handler: async () => ({
          text: JSON.stringify({ captureSource: "file", rmsDb: -14 }),
          audioAttachments: [{ dataBase64: "QUJD", format: "wav", label: "drop1", durationSec: 4 }],
        }),
      },
      {
        def: {
          type: "function",
          function: { name: "fix_mix", description: "Fix", parameters: { type: "object", properties: {} } },
        },
        handler: async () => {
          fixApplied = true;
          return JSON.stringify({ ok: true });
        },
      },
    ],
  });

  assert.equal(fixApplied, true);
  assert.match(res.summary ?? "", /trimmed 2dB/);
  const turn2Msgs = seenRequests[1]!.messages;
  const injectedAudioMsg = turn2Msgs.find((m) => m.role === "user" && m.audioAttachments?.length);
  assert.ok(injectedAudioMsg);
  assert.equal(injectedAudioMsg.audioAttachments![0]!.dataBase64, "QUJD");
});

test("Studio presents all three sample previews before placing the chosen sample", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cadence-sample-choice-"));
  try {
    const host = new InMemoryLiveHost({ storageDir: tmp, tempDir: tmp });
    const track = await host.song.createMidiTrack();
    const names = ["Soft Clap", "Tight Clap", "Room Clap"];
    const samplePaths = names.map((name) => path.join(tmp, `${name}.wav`));
    for (const [index, samplePath] of samplePaths.entries()) {
      writeToneWav(samplePath, 24000, 1, 0.5 + index * 0.25);
    }
    saveLibraryIndex(tmp, {
      version: 1,
      scannedAt: new Date().toISOString(),
      coreLibraryDir: null,
      kits: [],
      plugins: [],
      samples: names.map((name, index) => ({
        name,
        path: samplePaths[index]!,
        source: "custom",
        category: "clap",
      })),
    });

    const config = { ...createDefaultConfig(), provider: "openai" as const, model: "gpt-6.3-astra" };
    const toolCall = (name: string, args: Record<string, unknown>) => ({
      message: {
        content: null,
        tool_calls: [{ id: name, type: "function" as const, function: { name, arguments: JSON.stringify(args) } }],
      },
    });
    const provider: LLMProvider = {
      id: config.provider,
      model: config.model,
      async complete(req) {
        const results = req.messages.filter((message) => message.role === "tool");
        if (results.length === 0) {
          assert.match(req.messages[0]?.content ?? "", /audition_samples.*before using the chosen path/);
          return toolCall("search_samples", { query: "clap", category: "clap", auditionable_only: true, limit: 3 });
        }
        if (results.length === 1) {
          const { matches } = JSON.parse(results[0]?.content ?? "{}");
          const shortlist = matches.map((match: { path: string }) => match.path);
          assert.deepEqual(shortlist, samplePaths);
          return toolCall("audition_samples", { sample_paths: shortlist });
        }
        if (results.length === 2) {
          const { audioDelivered, candidates, __audioAttachment } = JSON.parse(results[1]?.content ?? "{}");
          assert.equal(audioDelivered, true);
          assert.deepEqual(candidates.map((candidate: { label: string }) => candidate.label), ["A", "B", "C"]);
          assert.ok(candidates[0].endSec <= candidates[1].startSec);
          assert.ok(candidates[1].endSec <= candidates[2].startSec);
          assert.equal(__audioAttachment, undefined);
          const preview = req.messages.at(-1);
          assert.equal(preview?.audioAttachments?.length, 1);
          assert.match(preview?.content ?? "", /compare the audible candidates/);
          assert.equal(track.devices.length, 0);
          return toolCall("load_sample_to_simpler", { track_id: track.handleId, sample_path: candidates[1].path });
        }
        return { message: { content: "Chose B, Tight Clap." } };
      },
    };
    const agent = new CadenceSessionAgent({
      host,
      snapshots: new SnapshotStore(tmp),
      skills: new SkillRegistry(tmp),
      storageDir: tmp,
      getConfig: () => config,
      providerOverride: provider,
    });
    const result = await agent.runTurn({ prompt: "Choose a clap for this track" });
    assert.deepEqual(result.toolTrace.map((tool) => [tool.name, tool.ok]), [
      ["search_samples", true],
      ["audition_samples", true],
      ["load_sample_to_simpler", true],
    ]);
    assert.deepEqual(track.devices.map((device) => device.sampleFilePath), [samplePaths[1]]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("listen_to_audio MCP tool works with WAV files & Audio tracks, surfaces silence, and calls listener when configured", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cadence-mcp-listen-"));
  try {
    const host = createDemoLiveHost(tmp);
    const snapshots = new SnapshotStore(tmp);
    const wavPath = path.join(tmp, "mix.wav");
    writeToneWav(wavPath, 44100, 2, 2.0, 0.35);

    const listenerMock: LLMProvider = {
      id: "openai",
      model: "gpt-6.3-astra",
      async complete(req) {
        assert.ok(req.messages[1]?.audioAttachments?.[0]?.dataBase64);
        return { message: { content: "Kick is clean, snare needs +2dB." } };
      },
    };

    const mcpRes = (await executeMcpTool(
      "listen_to_audio",
      { source: "file", file_path: wavPath, duration_sec: 2 },
      {
        host,
        snapshots,
        scope: "readonly",
        storageDir: tmp,
        config: { ...createDefaultConfig(), provider: "openai", model: "gpt-6.3-astra", apiKey: "k" },
        providerOverride: listenerMock,
      },
    )) as {
      captureSource: string;
      audioMeta: { isSilent: boolean; sampleRate: number };
      perceptualCritique?: string;
    };

    assert.equal(mcpRes.captureSource, "file");
    assert.equal(mcpRes.audioMeta.isSilent, false);
    assert.equal(mcpRes.audioMeta.sampleRate, 24000);
    assert.equal(mcpRes.perceptualCritique, "Kick is clean, snare needs +2dB.");

    // Agent inline mode strips duplicate call and returns __audioAttachment
    const agentRes = (await executeMcpTool(
      "listen_to_audio",
      { source: "file", file_path: wavPath, duration_sec: 2 },
      {
        host,
        snapshots,
        scope: "admin",
        storageDir: tmp,
        inlineAudioForAgent: true,
      },
    )) as { __audioAttachment?: { dataBase64: string; format: string }; perceptualCritique?: string };

    assert.equal(agentRes.perceptualCritique, undefined);
    assert.equal(agentRes.__audioAttachment?.format, "wav");

    // Silent WAV surfaces actionable warning
    const silentPath = path.join(tmp, "silent.wav");
    writeToneWav(silentPath, 44100, 2, 1.0, 0);
    const silentRes = (await executeMcpTool(
      "listen_to_audio",
      { source: "file", file_path: silentPath, duration_sec: 1 },
      { host, snapshots, scope: "readonly", storageDir: tmp, inlineAudioForAgent: true },
    )) as { audioMeta: { isSilent: boolean }; warning?: string; __audioAttachment?: unknown };

    assert.equal(silentRes.audioMeta.isSilent, true);
    assert.match(silentRes.warning ?? "", /near-silent/);
    assert.equal(silentRes.__audioAttachment, undefined);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("startAudioTapHttpServer enforces auth & path containment inside storageDir/captures", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cadence-tap-srv-"));
  const paths = getAudioTapPaths(tmp);
  assert.ok(paths.capturesDir.startsWith(tmp));

  const token = "cad_adm_test_tap_token_1234567890";
  const srv = await startAudioTapHttpServer({
    storageDir: tmp,
    token,
    port: 0,
    _platform: "darwin",
    _captureFn: async ({ outPath }) => {
      writeToneWav(outPath, 24000, 1, 0.5, 0.3);
      return { mode: "mock_tap" };
    },
  });

  try {
    // Health endpoint works without auth
    const h = await fetch(`${srv.url}/health`);
    assert.equal(h.status, 200);
    const hj = (await h.json()) as { ok: boolean };
    assert.equal(hj.ok, true);

    // Unauthenticated POST /capture -> 401
    const unauth = await fetch(`${srv.url}/capture`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ durationSec: 1 }),
    });
    assert.equal(unauth.status, 401);

    // Path traversal -> 400
    const trav = await fetch(`${srv.url}/capture`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ durationSec: 1, outPath: path.join(tmp, "..", "escape.wav") }),
    });
    assert.equal(trav.status, 400);

    // Valid authenticated capture writes inside storageDir/captures
    const okRes = await fetch(`${srv.url}/capture`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ durationSec: 1 }),
    });
    assert.equal(okRes.status, 200);
    const okJson = (await okRes.json()) as { ok: boolean; wavPath: string; mode: string };
    assert.equal(okJson.ok, true);
    assert.equal(okJson.mode, "mock_tap");
    assert.ok(fs.realpathSync(okJson.wavPath).startsWith(fs.realpathSync(paths.capturesDir)));
    assert.ok(fs.existsSync(okJson.wavPath));
  } finally {
    await srv.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("resolveListenWindow picks Drop cue, densest clips, soloed clips, and converts start_bar + bars", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cadence-listen-win-"));
  try {
    const host = createDemoLiveHost(tmp);
    host.song.tempo = 120; // 2 beats/sec -> 4 bars in 4/4 = 16 beats = 8.0s
    await host.song.createCuePoint(0);
    host.song.cuePoints[0]!.name = "Intro";
    await host.song.createCuePoint(32);
    host.song.cuePoints[1]!.name = "Drop 1";
    await host.song.createCuePoint(64);
    host.song.cuePoints[2]!.name = "Breakdown";

    // Auto-select prefers Drop cue point
    const autoDrop = resolveListenWindow(host, {});
    assert.equal(autoDrop.startBeat, 32);
    assert.equal(autoDrop.startBar, 9);
    assert.equal(autoDrop.sectionName, "Drop 1");
    assert.equal(autoDrop.selectionReason, "auto_cue_drop");

    // Explicit start_bar + bars in 4/4 (Bars 5..8 inclusive = 4 bars)
    const barWin = resolveListenWindow(host, { startBar: 5, bars: 4 });
    assert.equal(barWin.startBeat, 16);
    assert.equal(barWin.startBar, 5);
    assert.equal(barWin.durationSec, 8);
    assert.equal(barWin.endBar, 8);

    // Explicit section lookup by substring
    const secWin = resolveListenWindow(host, { section: "drop" });
    assert.equal(secWin.startBeat, 32);
    assert.equal(secWin.sectionName, "Drop 1");
    assert.equal(secWin.selectionReason, "cue_section");

    // Soloed track with clip starting at beat 48 auto-focuses beat 48
    const bass = host.song.tracks.find((t) => t.name === "Bass")!;
    await bass.createMidiClip!(48, 16);
    const soloWin = resolveListenWindow(host, { soloTracks: [bass] });
    assert.equal(soloWin.startBeat, 48);
    assert.equal(soloWin.startBar, 13);
    assert.equal(soloWin.selectionReason, "auto_solo_active_clips");

    // 3/4 time signature converts start_bar=3, bars=2 -> startBeat=6, 6 beats @ 120 BPM = 3s
    const waltzHost = new InMemoryLiveHost({ timeSignature: { numerator: 3, denominator: 4 } });
    waltzHost.song.tempo = 120;
    const waltz = resolveListenWindow(waltzHost, { startBar: 3, bars: 2 });
    assert.equal(waltz.startBeat, 6);
    assert.equal(waltz.durationSec, 3);
    assert.equal(waltz.startBar, 3);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("captureAbletonAudio solos tracks non-destructively, runs OSC autoplay/loop, and restores on success & error", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cadence-solo-osc-"));
  try {
    const host = createDemoLiveHost(tmp);
    host.song.tempo = 128;
    const drums = host.song.tracks.find((t) => t.name === "Drums")!;
    const chords = host.song.tracks.find((t) => t.name === "Chords")!;
    const bass = host.song.tracks.find((t) => t.name === "Bass")!;
    chords.solo = true; // pre-existing user solo state that MUST be restored

    const oscCalls: string[] = [];
    const mockOsc = {
      isEnabled: () => true,
      ping: async () => {
        oscCalls.push("ping");
        return { enabled: true, connected: true, host: "127.0.0.1", sendPort: 11000, receivePort: 11001 };
      },
      getTransportState: async () => {
        oscCalls.push("getTransportState");
        return { isPlaying: false, tempo: 128, currentBeat: 0, loopEnabled: false };
      },
      setLoop: async (enabled: boolean, startBeat?: number, lengthBeats?: number) => {
        oscCalls.push(`setLoop:${enabled}:${startBeat ?? ""}:${lengthBeats ?? ""}`);
      },
      setPlayhead: async (beat: number) => {
        oscCalls.push(`setPlayhead:${beat}`);
      },
      play: async () => {
        oscCalls.push("play");
      },
      stop: async () => {
        oscCalls.push("stop");
      },
    } as unknown as AbletonOscSidecar;

    let soloDuringCapture: Record<string, boolean> = {};
    const res = await captureAbletonAudio({
      host,
      osc: mockOsc,
      storageDir: tmp,
      source: "ableton_live",
      startBar: 9,
      bars: 2,
      soloTracks: ["Drums", "Bass"],
      _platform: "darwin",
      _captureOverride: async ({ outPath }) => {
        soloDuringCapture = {
          Drums: drums.solo,
          Chords: chords.solo,
          Bass: bass.solo,
        };
        writeToneWav(outPath, 44100, 2, 1.5, 0.35);
      },
    });

    // Verified solo state DURING capture
    assert.deepEqual(soloDuringCapture, { Drums: true, Chords: false, Bass: true });
    // Verified original solo state RESTORED after capture
    assert.equal(drums.solo, false);
    assert.equal(chords.solo, true);
    assert.equal(bass.solo, false);

    // Verified OSC autoplay sequence
    assert.equal(oscCalls[0], "ping");
    assert.equal(oscCalls[1], "getTransportState");
    assert.ok(oscCalls[2]!.startsWith("setLoop:true:32:"));
    assert.equal(oscCalls[3], "setPlayhead:32");
    assert.equal(oscCalls[4], "play");
    assert.equal(oscCalls[5], "stop");
    assert.equal(oscCalls[6], "setLoop:false::");

    assert.equal(res.listenedRange?.startBar, 9);
    assert.equal(res.listenedRange?.autoTransport, "osc_autoplay");
    assert.equal(res.listenedRange?.oscConnected, true);
    assert.deepEqual(res.listenedRange?.soloedTracks, ["Drums", "Bass"]);

    // Even when capture throws, solo states MUST still be restored!
    await assert.rejects(
      () =>
        captureAbletonAudio({
          host,
          osc: mockOsc,
          storageDir: tmp,
          source: "ableton_live",
          soloTracks: ["Drums"],
          _platform: "darwin",
          _captureOverride: async () => {
            assert.equal(drums.solo, true);
            assert.equal(chords.solo, false);
            throw new Error("Simulated tap failure");
          },
        }),
      /Simulated tap failure/,
    );
    assert.equal(drums.solo, false);
    assert.equal(chords.solo, true);
    assert.equal(bass.solo, false);

    // Read-only MCP scope blocks solo_tracks cleanly
    const snapshots = new SnapshotStore(tmp);
    await assert.rejects(
      () =>
        executeMcpTool(
          "listen_to_audio",
          { source: "ableton_live", solo_tracks: ["Drums"] },
          { host, snapshots, scope: "readonly", storageDir: tmp },
        ),
      /requires execute\/admin scope/,
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("CadenceSessionAgent carries captured audio across turns (bounded to 2 clips) and strips for text-only models", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cadence-cross-turn-audio-"));
  try {
    const host = createDemoLiveHost(tmp);
    const snapshots = new SnapshotStore(tmp);
    const skills = new SkillRegistry(tmp);

    const wavA = path.join(tmp, "clipA.wav");
    const wavB = path.join(tmp, "clipB.wav");
    const wavC = path.join(tmp, "clipC.wav");
    writeToneWav(wavA, 44100, 1, 1.0, 0.25);
    writeToneWav(wavB, 44100, 1, 1.0, 0.35);
    writeToneWav(wavC, 44100, 1, 1.0, 0.45);

    const activeConfig = {
      ...createDefaultConfig(),
      provider: "openai" as const,
      model: "gpt-6.3-astra",
      apiKey: "test-key",
    };

    const filesByTurn = [wavA, wavB, wavC];
    const observedHistoryAudioPerTurn: Array<string[]> = [];
    let currentTurn = 0;

    const mockProvider: LLMProvider = {
      id: "openai",
      model: "gpt-6.3-astra",
      async complete(req: ChatCompletionRequest) {
        const hasToolMsg = req.messages.some((m) => m.role === "tool");
        if (!hasToolMsg) {
          // Record all carried-over audio attachments visible at the start of this turn
          const carried = req.messages
            .filter((m) => m.role === "user" && m.audioAttachments && m.audioAttachments.length > 0)
            .flatMap((m) => m.audioAttachments!.map((a) => a.dataBase64));
          observedHistoryAudioPerTurn.push(carried);

          const fileToListen = filesByTurn[currentTurn];
          if (fileToListen) {
            return {
              message: {
                content: null,
                tool_calls: [
                  {
                    id: `tc_${currentTurn}`,
                    type: "function",
                    function: {
                      name: "listen_to_audio",
                      arguments: JSON.stringify({ source: "file", file_path: fileToListen, duration_sec: 1 }),
                    },
                  },
                ],
              },
            };
          }
        }
        return { message: { content: `Turn ${currentTurn + 1} critique complete.` } };
      },
    };

    const agent = new CadenceSessionAgent({
      host,
      snapshots,
      skills,
      storageDir: tmp,
      getConfig: () => activeConfig,
      providerOverride: mockProvider,
    });

    // Turn 1: listens to wavA (no prior audio yet)
    currentTurn = 0;
    await agent.runTurn({ prompt: "Listen to take 1", mode: "execute" });
    assert.equal(observedHistoryAudioPerTurn[0]!.length, 0);

    // Turn 2: sees wavA carried over, then listens to wavB
    currentTurn = 1;
    await agent.runTurn({ prompt: "Now listen to take 2", mode: "execute" });
    assert.equal(observedHistoryAudioPerTurn[1]!.length, 1);
    const b64A = observedHistoryAudioPerTurn[1]![0]!;

    // Turn 3: sees BOTH wavA and wavB (before & after), then listens to wavC
    currentTurn = 2;
    await agent.runTurn({ prompt: "Now listen to take 3", mode: "execute" });
    assert.equal(observedHistoryAudioPerTurn[2]!.length, 2);
    assert.equal(observedHistoryAudioPerTurn[2]![0], b64A);
    const b64B = observedHistoryAudioPerTurn[2]![1]!;

    // Turn 4: rolling window capped at 2 clips -> keeps wavB and wavC, pruned wavA!
    currentTurn = 3;
    await agent.runTurn({ prompt: "Compare what you heard", mode: "execute" });
    assert.equal(observedHistoryAudioPerTurn[3]!.length, 2);
    assert.equal(observedHistoryAudioPerTurn[3]![0], b64B);
    assert.notEqual(observedHistoryAudioPerTurn[3]![1], b64A);

    // Turn 5: switch to text-only model -> all audioAttachments stripped cleanly!
    activeConfig.model = "gpt-6.2-sol";
    currentTurn = 4;
    await agent.runTurn({ prompt: "Summarize in text only", mode: "plan" });
    assert.equal(observedHistoryAudioPerTurn[4]!.length, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Windows WASAPI tap paths, backend selection, and install detection mirror the macOS layout", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cadence-win-tap-"));
  try {
    assert.equal(audioTapBackendForPlatform("darwin"), "coreaudio_process_tap");
    assert.equal(audioTapBackendForPlatform("win32"), "wasapi_loopback");
    assert.equal(audioTapBackendForPlatform("linux"), null);

    const win = getWindowsAudioTapPaths(tmp);
    assert.equal(path.basename(win.binaryPath), "cadence-audio-tap.exe");
    assert.equal(win.dir, path.join(tmp, "bin"));
    assert.equal(win.capturesDir, path.join(tmp, "captures"));

    const nativeWin = getNativeAudioTapPaths(tmp, "win32");
    assert.equal(nativeWin.backend, "wasapi_loopback");
    assert.equal(nativeWin.binaryPath, win.binaryPath);
    assert.equal(nativeWin.appDir, win.dir);

    const nativeMac = getNativeAudioTapPaths(tmp, "darwin");
    assert.equal(nativeMac.backend, "coreaudio_process_tap");
    assert.equal(path.basename(nativeMac.binaryPath), "cadence-audio-tap");
    assert.ok(nativeMac.plistPath?.endsWith("Info.plist"));

    assert.equal(getNativeAudioTapPaths(tmp, "linux").backend, null);
    assert.match(audioTapInstallHint("win32"), /Visual Studio Build Tools/);
    assert.match(audioTapInstallHint("win32"), /20348/);
    assert.equal(audioTapInstallHint("darwin"), "on macOS 14.2+");

    // Install detection is platform-gated: an .exe on disk never counts on Linux.
    assert.equal(isAudioTapInstalledForPlatform(tmp, "win32"), false);
    fs.mkdirSync(win.dir, { recursive: true });
    fs.writeFileSync(win.binaryPath, "fake-exe");
    assert.equal(isAudioTapInstalledForPlatform(tmp, "win32"), true);
    assert.equal(isAudioTapInstalledForPlatform(tmp, "linux"), false);
    assert.equal(isAudioTapInstalledForPlatform(tmp, "darwin"), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("buildWindowsTapArgs emits the shared --pid/--duration/--out/--meta CLI contract", () => {
  assert.deepEqual(
    buildWindowsTapArgs({ outPath: "cap.wav", durationSec: 8, processHint: "Live", pid: 4242, metaPath: "cap.wav.meta.json" }),
    ["--out", "cap.wav", "--duration", "8", "--meta", "cap.wav.meta.json", "--pid", "4242", "--process", "Live", "--no-global"],
  );
  // pid 0 / absent and blank hints are omitted so the helper resolves the PID itself.
  assert.deepEqual(buildWindowsTapArgs({ outPath: "cap.wav", durationSec: 4, processHint: "  ", pid: 0 }), [
    "--out",
    "cap.wav",
    "--duration",
    "4",
    "--no-global",
  ]);
  assert.deepEqual(buildWindowsTapArgs({ outPath: "cap.wav", durationSec: 2, pid: 7.9 }), [
    "--out",
    "cap.wav",
    "--duration",
    "2",
    "--pid",
    "7",
    "--no-global",
  ]);
  assert.deepEqual(buildWindowsTapArgs({ outPath: "cap.wav", durationSec: 2, globalOnly: true }), [
    "--out", "cap.wav", "--duration", "2", "--global-only",
  ]);
});

test("resolveWindowsLivePidFromTasklist recognizes Live editions and skips Ableton helper processes", () => {
  const listing = [
    '"Ableton Index.exe","999","Console","1","12,000 K"',
    '"Ableton Plugin Scanner.exe","1111","Console","1","40,000 K"',
    '"Ableton Live 12 Suite.exe","4242","Console","1","500,000 K"',
    '"chrome.exe","77","Console","1","1,000 K"',
  ].join("\r\n");
  assert.equal(resolveWindowsLivePidFromTasklist(listing), 4242);
  assert.equal(resolveWindowsLivePidFromTasklist(`${listing}\r\n"Ableton Live.exe","3333"`), 3333);
  assert.equal(resolveWindowsLivePidFromTasklist('"Ableton Live 12 Beta.exe","1234"'), 1234);
  assert.equal(resolveWindowsLivePidFromTasklist('"Ableton Live 12.1 Standard.exe","1234"'), 1234);
  assert.equal(resolveWindowsLivePidFromTasklist('"Ableton Live Helper.exe","31337"\r\n"Ableton Index.exe","1111"'), null);
  assert.equal(resolveWindowsLivePidFromTasklist("INFO: No tasks are running which match the specified criteria."), null);
  assert.equal(resolveWindowsLivePidFromTasklist(""), null);
  assert.equal(resolveWindowsLivePidFromTasklist('"Ableton Live.exe","0"'), null);
});

test("installAudioTapHelper rejects unsupported platforms with macOS/Windows guidance", async () => {
  if (process.platform !== "darwin" && process.platform !== "win32") {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cadence-win-install-"));
    try {
      await assert.rejects(() => installAudioTapHelper(tmp), /Windows 10 build 20348/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
});

test("Windows tap server emits a verified process capture and discards unconfirmed output", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cadence-win-tap-srv-"));
  const token = "cad_adm_test_tap_token_1234567890";
  const seen: Array<{ pid: number; processHint: string }> = [];
  const captures: string[] = [];
  const srv = await startAudioTapHttpServer({
    storageDir: tmp,
    token,
    port: 0,
    _platform: "win32",
    _captureFn: async ({ outPath, pid, processHint }) => {
      seen.push({ pid, processHint });
      captures.push(outPath);
      writeToneWav(outPath, 24000, 1, 0.5, 0.3);
      if (pid === 4242) return { mode: "wasapi_process_loopback(pid=4242)" };
      if (pid === 1234) return { mode: "wasapi_process_loopback(pid=1235)" };
      return { mode: "wasapi_loopback(global_only)" };
    },
  });
  try {
    const referenceRequest = {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ durationSec: 1, processHint: "Google Chrome", excludeProcess: "Live" }),
    };
    const legacyReference = await fetch(`${srv.url}/capture`, referenceRequest);
    assert.equal(legacyReference.status, 400);
    assert.match(((await legacyReference.json()) as { error: string }).error, /macOS 14\.2\+/);
    const dedicatedReference = await fetch(`${srv.url}/capture/reference`, referenceRequest);
    assert.equal(dedicatedReference.status, 404);
    assert.deepEqual(seen, []);
    assert.deepEqual(captures, []);

    const withPid = await fetch(`${srv.url}/capture/ableton-live`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ durationSec: 1, pid: 4242, processHint: "Live" }),
    });
    assert.equal(withPid.status, 200);
    const withPidJson = (await withPid.json()) as { mode: string };
    assert.equal(withPidJson.mode, "wasapi_process_loopback(pid=4242)");

    const badPid = await fetch(`${srv.url}/capture`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ durationSec: 1, pid: -5 }),
    });
    assert.equal(badPid.status, 400);
    assert.match(((await badPid.json()) as { error: string }).error, /Could not verify Ableton-only/);

    const wrongPid = await fetch(`${srv.url}/capture/ableton-live`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ durationSec: 1, pid: 1234 }),
    });
    assert.equal(wrongPid.status, 400);
    assert.match(((await wrongPid.json()) as { error: string }).error, /Could not verify Ableton-only/);
    assert.deepEqual(captures.map((outPath) => fs.existsSync(outPath)), [true, false, false]);

    assert.deepEqual(seen, [
      { pid: 4242, processHint: "Live" },
      { pid: 0, processHint: "Live" },
      { pid: 1234, processHint: "Live" },
    ]);
  } finally {
    await srv.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Windows Live listening rejects missing or global capture mode before audio analysis", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cadence-win-listen-"));
  try {
    const host = createDemoLiveHost(tmp);
    const capture = (mode?: string) => captureAbletonAudio({
      host,
      storageDir: tmp,
      source: "ableton_live",
      durationSec: 1,
      _platform: "win32",
      _captureOverride: async ({ outPath }) => {
        writeToneWav(outPath, 24000, 1, 0.5);
        return { mode };
      },
    });
    await assert.rejects(capture(), /Could not verify Ableton-only/);
    await assert.rejects(capture("wasapi_loopback(global_only)"), /Could not verify Ableton-only/);
    assert.deepEqual(fs.readdirSync(getWindowsAudioTapPaths(tmp).capturesDir), []);
    const isolated = await capture("wasapi_process_loopback(pid=4242)");
    assert.equal(isolated.captureMode, "wasapi_process_loopback(pid=4242)");
    assert.equal(isolated.prepared.isSilent, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("captureReferenceAudio and listen_to_reference capture browser/app reference audio with DSP, silence guard, and readonly access", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cadence-ref-listen-"));
  const host = createDemoLiveHost(tmp);
  const snapshots = new SnapshotStore(tmp);
  const capturedReqs: Array<{ processHint: string; excludeProcess?: string; durationSec: number }> = [];

  try {
    // 1. captureReferenceAudio forwards app + excludeProcess="Live" and runs broadcast DSP
    const refRes = await captureReferenceAudio({
      storageDir: tmp,
      app: "Google Chrome",
      durationSec: 12,
      fallbackBpm: 124,
      _captureFn: async (req) => {
        capturedReqs.push({
          processHint: req.processHint,
          excludeProcess: req.excludeProcess,
          durationSec: req.durationSec,
        });
        writeToneWav(req.outPath, 44100, 2, 1.0, 0.35);
        return { mode: "reference_single_app_tap(procs=2)" };
      },
    });
    assert.equal(refRes.captureSource, "reference_audio");
    assert.equal(refRes.app, "Google Chrome");
    assert.equal(refRes.tapMode, "reference_single_app_tap(procs=2)");
    assert.equal(refRes.prepared.isSilent, false);
    assert.equal(refRes.warning, undefined);
    assert.ok(refRes.dsp && Number.isFinite(refRes.dsp.lufsIntegrated));
    assert.match(refRes.prepared.attachment.label ?? "", /Reference \(Google Chrome, 12s\)/);
    assert.deepEqual(capturedReqs[0], {
      processHint: "Google Chrome",
      excludeProcess: "Live",
      durationSec: 12,
    });

    // 2. Silent reference capture produces an honest actionable warning
    const silentRes = await captureReferenceAudio({
      storageDir: tmp,
      app: "Spotify",
      durationSec: 6,
      _captureFn: async (req) => {
        writeToneWav(req.outPath, 44100, 2, 1.0, 0);
        return { mode: "reference_single_app_tap(procs=1)" };
      },
    });
    assert.equal(silentRes.prepared.isSilent, true);
    assert.match(silentRes.warning ?? "", /near-silent/i);
    assert.match(silentRes.warning ?? "", /Spotify/);

    // 3. listen_to_reference MCP tool works in readonly scope and attaches __audioAttachment for multimodal agents
    const mcpOut = (await executeMcpTool(
      "listen_to_reference",
      { app: "auto", duration_sec: 10 },
      {
        host,
        snapshots,
        scope: "readonly",
        storageDir: tmp,
        inlineAudioForAgent: true,
        _referenceCaptureFn: async (req) => {
          writeToneWav(req.outPath, 44100, 2, 1.0, 0.4);
          return { mode: "reference_single_app_tap(procs=1)" };
        },
      },
    )) as {
      captureSource: string;
      app: string;
      tapMode: string;
      audioMeta: { isSilent: boolean };
      dsp: { lufsIntegrated: number };
      __audioAttachment?: { dataBase64: string; label?: string };
    };
    assert.equal(mcpOut.captureSource, "reference_audio");
    assert.equal(mcpOut.app, "auto");
    assert.equal(mcpOut.tapMode, "reference_single_app_tap(procs=1)");
    assert.equal(mcpOut.audioMeta.isSilent, false);
    assert.ok(Number.isFinite(mcpOut.dsp.lufsIntegrated));
    assert.ok(mcpOut.__audioAttachment && mcpOut.__audioAttachment.dataBase64.length > 50);

    // 4. The dedicated reference endpoint forwards the Live exclusion.
    const tapToken = "cad_adm_ref_test_token_123456";
    let serverSeen: { processHint: string; excludeProcess?: string } | null = null;
    const srv = await startAudioTapHttpServer({
      storageDir: tmp,
      token: tapToken,
      port: 0,
      _platform: "darwin",
      _captureFn: async (req) => {
        serverSeen = { processHint: req.processHint, excludeProcess: req.excludeProcess };
        writeToneWav(req.outPath, 44100, 2, 0.5, 0.3);
        return { mode: req.processHint === "Safari" ? "global_tap" : "reference_single_app_tap(procs=1)" };
      },
    });
    try {
      const capRes = await fetch(`${srv.url}/capture/reference`, {
        method: "POST",
        headers: { Authorization: `Bearer ${tapToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ durationSec: 8, processHint: "Google Chrome", excludeProcess: "Live" }),
      });
      assert.equal(capRes.status, 200);
      assert.deepEqual(serverSeen, { processHint: "Google Chrome", excludeProcess: "Live" });

      const wrongScope = await fetch(`${srv.url}/capture/reference`, {
        method: "POST",
        headers: { Authorization: `Bearer ${tapToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ durationSec: 8, processHint: "Safari", excludeProcess: "Live" }),
      });
      assert.equal(wrongScope.status, 400);
      assert.match(((await wrongScope.json()) as { error: string }).error, /Could not verify reference audio capture/);
    } finally {
      await srv.close();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("reference audio verifies capture scope before returning an attachment", async () => {
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), "cadence-ref-scope-"));
  try {
    for (const app of ["Google Chrome", "auto"]) {
      for (const mode of [
        undefined,
        "global_tap",
        "reference_system_tap(excluding=1)",
        "reference_process_tap(chrome,music)",
        "process_tap(pid=1234)",
      ]) {
        await assert.rejects(() => captureReferenceAudio({
          storageDir,
          app,
          durationSec: 3,
          _captureFn: async ({ outPath }) => {
            writeToneWav(outPath, 24000, 1, 0.5);
            return { mode };
          },
        }), /Could not verify reference audio capture/);
      }
    }

    const system = await captureReferenceAudio({
      storageDir,
      app: "system",
      durationSec: 3,
      _captureFn: async ({ outPath, processHint, excludeProcess }) => {
        assert.equal(processHint, "system");
        assert.equal(excludeProcess, "Live");
        writeToneWav(outPath, 24000, 1, 0.5);
        return { mode: "reference_system_tap(excluding=1)" };
      },
    });
    assert.equal(system.tapMode, "reference_system_tap(excluding=1)");
    assert.equal(system.prepared.isSilent, false);
  } finally {
    fs.rmSync(storageDir, { recursive: true, force: true });
  }
});

test("Windows WASAPI sidecar source implements the shared tap CLI contract", () => {
  const cppPath = path.resolve(process.cwd(), "sidecar", "cadence-audio-tap-windows", "main.cpp");
  assert.ok(fs.existsSync(cppPath), "sidecar/cadence-audio-tap-windows/main.cpp must exist");
  const src = fs.readFileSync(cppPath, "utf8");
  for (const needle of [
    '"--pid"',
    '"--duration"',
    '"--out"',
    '"--meta"',
    '"--process"',
    '"--no-global"',
    '"--global-only"',
    "ActivateAudioInterfaceAsync",
    "AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK",
    "PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE",
    "AUDCLNT_STREAMFLAGS_LOOPBACK",
    "AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM",
    "wasapi_process_loopback(pid=",
    "wasapi_loopback(global_only)",
  ]) {
    assert.ok(src.includes(needle), `main.cpp must contain ${needle}`);
  }
  assert.match(src, /mmdevapi\.lib/i);

  const readmePath = path.resolve(process.cwd(), "sidecar", "cadence-audio-tap-windows", "README.md");
  assert.ok(fs.existsSync(readmePath), "sidecar/cadence-audio-tap-windows/README.md must exist");
  assert.match(fs.readFileSync(readmePath, "utf8"), /wasapi_process_loopback/);
});

test("captureAbletonAudio uses backToArranger + continuePlaying (and atomic playRange when available)", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cadence-continue-play-"));
  const host = createDemoLiveHost(tmp);

  try {
    const oscCalls: string[] = [];
    const mockOsc = {
      isEnabled: () => true,
      ping: async () => {
        oscCalls.push("ping");
        return { enabled: true, connected: true, host: "127.0.0.1", sendPort: 11000, receivePort: 11001 };
      },
      getTransportState: async () => {
        oscCalls.push("getTransportState");
        return { isPlaying: false, tempo: 60, currentBeat: 0, loopEnabled: false };
      },
      backToArranger: async () => {
        oscCalls.push("backToArranger");
      },
      setLoop: async (enabled: boolean, startBeat?: number, lengthBeats?: number) => {
        oscCalls.push(`setLoop:${enabled}:${startBeat ?? ""}:${lengthBeats ?? ""}`);
      },
      setPlayhead: async (beat: number) => {
        oscCalls.push(`setPlayhead:${beat}`);
      },
      play: async () => {
        oscCalls.push("play");
      },
      continuePlaying: async () => {
        oscCalls.push("continuePlaying");
      },
      stop: async () => {
        oscCalls.push("stop");
      },
    } as unknown as AbletonOscSidecar;

    await captureAbletonAudio({
      host,
      osc: mockOsc,
      storageDir: tmp,
      source: "ableton_live",
      startBar: 118,
      bars: 2,
      _captureOverride: async ({ outPath }) => {
        writeToneWav(outPath, 44100, 2, 1.0, 0.25);
      },
    });

    assert.equal(oscCalls[0], "ping");
    assert.equal(oscCalls[1], "getTransportState");
    assert.equal(oscCalls[2], "backToArranger");
    assert.ok(oscCalls[3]!.startsWith("setLoop:true:468:"));
    assert.equal(oscCalls[4], "setPlayhead:468");
    assert.equal(oscCalls[5], "continuePlaying");
    assert.ok(!oscCalls.includes("play"), "Should use continuePlaying instead of play so Live starts at Bar 118");
    assert.equal(oscCalls[6], "stop");

    const atomicCalls: string[] = [];
    const atomicOsc = {
      isEnabled: () => true,
      ping: async () => ({ enabled: true, connected: true, host: "127.0.0.1", sendPort: 11000, receivePort: 11001 }),
      getTransportState: async () => ({ isPlaying: false, tempo: 72, currentBeat: 0, loopEnabled: false }),
      playRange: async (startBeat: number, lengthBeats: number, loopEnabled: boolean) => {
        atomicCalls.push(`playRange:${startBeat}:${lengthBeats}:${loopEnabled}`);
      },
      setLoop: async (enabled: boolean) => {
        atomicCalls.push(`setLoop:${enabled}`);
      },
      stop: async () => {
        atomicCalls.push("stop");
      },
    } as unknown as AbletonOscSidecar;

    await captureAbletonAudio({
      host,
      osc: atomicOsc,
      storageDir: tmp,
      source: "ableton_live",
      startBar: 33,
      bars: 2,
      _captureOverride: async ({ outPath }) => {
        writeToneWav(outPath, 44100, 2, 0.5, 0.25);
      },
    });
    assert.ok(atomicCalls[0]!.startsWith("playRange:128:"));
    assert.ok(atomicCalls.includes("stop"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

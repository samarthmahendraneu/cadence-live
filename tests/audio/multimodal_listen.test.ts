import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import type * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { executeMcpTool } from "../../src/bridge/mcp-handler.js";
import { encodePcm16Wav, prepareAudioForModel } from "../../src/core/audio/audio-encoder.js";
import { getAudioTapPaths, startAudioTapHttpServer } from "../../src/core/audio/live-capture.js";
import { parseWavHeader } from "../../src/core/audio/wav-analyzer.js";
import { createDefaultConfig } from "../../src/core/config.js";
import { SnapshotStore } from "../../src/core/snapshots/store.js";
import { createDemoLiveHost } from "../../src/live/adapter.js";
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

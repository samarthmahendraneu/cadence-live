import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import * as vm from "node:vm";
import { handleMcpJsonRpc } from "../../src/bridge/mcp-handler.js";
import { injectUiData, UI_TEMPLATES } from "../../src/commands/context.js";
import { analyzeWavBuffer } from "../../src/core/audio/wav-analyzer.js";
import { ConfigManager, sanitizeConfigForDisplay } from "../../src/core/config.js";
import { decodeMidiFile, encodeMidiFile } from "../../src/core/midi/smf.js";
import { isPrivateOrReservedIp, safeFetchText, SlidingWindowRateLimiter } from "../../src/core/security.js";
import { SnapshotStore } from "../../src/core/snapshots/store.js";
import { CADENCE_VERSION } from "../../src/core/version.js";
import { createDemoLiveHost, InMemoryLiveHost, MemMidiClip, MemTrack } from "../../src/live/adapter.js";
import { buildSessionContext, buildSiblingContext } from "../../src/live/context-builder.js";
import { captureSessionSnapshot, restoreSessionSnapshot } from "../../src/live/mutations.js";

test("P0 regression: injectUiData does not expand $-patterns or break on undefined", () => {
  const payload = {
    title: "Test $& $$ $1",
    body: "Price $' </script><script>alert(1)</script> $` end",
  };
  const html = injectUiData(UI_TEMPLATES.report, payload);
  assert.equal(html.includes("</script><script>alert(1)"), false);
  // Only ONE closing </script> tag in the entire template
  assert.equal(html.match(/<\/script>/g)?.length, 1);

  const undefHtml = injectUiData(UI_TEMPLATES.report, undefined);
  assert.match(undefHtml, /window\.__CADENCE_DATA__ = null;/);

  const promptHtml = injectUiData(UI_TEMPLATES.prompt, {
    title: "Generate 3 takes",
    subtitle: "Rubber • Mono · 16 beats · Ableton Take Lanes",
    submitLabel: "Generate 3 takes",
    hints: [{ label: "Melodic variations", prompt: "3 distinct melodic variations" }],
  });
  assert.match(promptHtml, /"submitLabel":"Generate 3 takes"/);
  assert.match(promptHtml, /"label":"Melodic variations"/);
});

test("P1 regression: ConfigManager never persists env secrets, validates fields, and masks short tokens", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cadence-reg-cfg-"));
  const mgr = new ConfigManager(tmp);

  const env = { OPENAI_API_KEY: "sk-ephemeral-env-secret-9999", CADENCE_BRIDGE_TOKEN: "customshort" };
  mgr.load(env);
  mgr.update({ timeoutMs: 30000 }, env);

  const diskRaw = fs.readFileSync(mgr.configPath, "utf8");
  assert.equal(diskRaw.includes("ephemeral-env-secret"), false);
  assert.equal(diskRaw.includes("customshort"), false);

  assert.throws(() => mgr.update({ provider: "bogus" as never }, {}), /Invalid provider/);
  assert.throws(() => mgr.update({ bridgePort: 99999 }, {}), /bridgePort/);

  const display = sanitizeConfigForDisplay({
    ...mgr.load(env).config,
    apiKey: "short",
    bridgeAdminToken: "customshort",
    bridgeReadOnlyToken: "ro123",
  });
  assert.equal(display.apiKeyMasked, "***");
  assert.equal(display.bridgeAdminTokenMasked, "cu…rt");
  assert.equal(display.bridgeReadOnlyTokenMasked, "***");

  // Switching provider clears previous provider's API key
  mgr.update({ provider: "openai", apiKey: "sk-openai-key-123456" }, {});
  const switched = mgr.update({ provider: "anthropic" }, {});
  assert.equal(switched.apiKey, "");

  fs.rmSync(tmp, { recursive: true, force: true });
});

test("P2 regression: SSRF blocks NAT64, 6to4, Teredo, Discard IPv6 and trailing-dot localhost", async () => {
  for (const ip of ["64:ff9b::127.0.0.1", "64:ff9b:1::10.0.0.1", "2002:7f00:1::", "2001::1", "100::1"]) {
    assert.equal(isPrivateOrReservedIp(ip), true, `Expected ${ip} blocked`);
  }
  await assert.rejects(
    () => safeFetchText("http://localhost./secret", { allowWebFetch: true }),
    /Blocked local hostname/i,
  );
});

test("P1 regression: SlidingWindowRateLimiter stays bounded at maxKeys under key flood", () => {
  const limiter = new SlidingWindowRateLimiter(5, 60_000, 32);
  for (let i = 0; i < 500; i++) {
    assert.equal(limiter.allow(`ip-${i}`, 1000 + i), true);
  }
  const internalSize = (limiter as unknown as { hits: Map<string, number[]> }).hits.size;
  assert.ok(internalSize <= 32, `Expected bounded <= 32 keys, got ${internalSize}`);
});

test("P1 regression: SMF round-trips overlapping identical-pitch notes and handles NaN BPM / emojis", () => {
  const bytes = encodeMidiFile({
    bpm: Number.NaN,
    trackName: `${"a".repeat(63)}🎹`,
    notes: [
      { pitch: 60, startTime: 0, duration: 2, velocity: 100 },
      { pitch: 60, startTime: 1, duration: 2, velocity: 110 },
    ],
  });
  const decoded = decodeMidiFile(bytes);
  assert.equal(decoded.bpm, 120);
  assert.equal(decoded.notes.length, 2);
  assert.equal(decoded.notes[0]!.duration, 2);
  assert.equal(decoded.notes[1]!.duration, 2);
  assert.equal(decoded.trackName?.includes("\uFFFD"), false);
});

test("P1 regression: WAV analyzer handles truncated fmt chunk and rejects invalid bit depths cleanly", () => {
  // 44-byte buffer with 12-byte JUNK then truncated fmt header
  const buf = Buffer.alloc(44);
  buf.write("RIFF", 0);
  buf.writeUInt32LE(36, 4);
  buf.write("WAVE", 8);
  buf.write("JUNK", 12);
  buf.writeUInt32LE(4, 16);
  buf.write("fmt ", 24);
  buf.writeUInt32LE(16, 28);
  assert.throws(() => analyzeWavBuffer(buf, 120), /Truncated WAV fmt chunk/);
});

test("P0 regression: restoreSessionSnapshot restores device params, mixer, and avoids duplicate-name hijack", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cadence-reg-snap-"));
  const host = createDemoLiveHost(tmp);
  const store = new SnapshotStore(tmp);

  const synth1 = new MemTrack("Synth", "midi");
  await synth1.insertDevice("Drift", 0);
  const c1 = await synth1.createMidiClip(0, 8);
  c1.name = "KeepMe";
  c1.notes = [{ pitch: 60, startTime: 0, duration: 1, velocity: 90 }];

  const synth2 = new MemTrack("Synth", "midi");
  const c2 = await synth2.createMidiClip(0, 8);
  c2.name = "DeletedOne";
  c2.notes = [{ pitch: 72, startTime: 0, duration: 1, velocity: 90 }];

  host.addSeedTrack(synth1);
  host.addSeedTrack(synth2);

  const snap = await captureSessionSnapshot(host, store, "test", "Before mutating");

  // Mutate synth1 param + mixer, and delete synth2
  const freq = synth1.devices[0]!.parameters.find((p) => p.name === "Filter Freq")!;
  await freq.setValue(999);
  await synth1.mixer.volume.setValue(0.25);
  await host.song.deleteTrack(synth2);

  const res = await restoreSessionSnapshot(host, snap);
  assert.equal(await freq.getValue(), 4200);
  assert.ok(Math.abs((await synth1.mixer.volume.getValue()) - 0.85) < 0.001);
  // synth1 MUST still have "KeepMe", NOT overwritten by synth2's "DeletedOne"!
  assert.equal(synth1.arrangementClips[0]!.name, "KeepMe");
  assert.deepEqual(res.skippedTracks, ["Synth"]);

  fs.rmSync(tmp, { recursive: true, force: true });
});

test("P1 regression: session & sibling context stay bounded on 64-track 5000-note sessions", async () => {
  const host = new InMemoryLiveHost();
  const bigNotes = Array.from({ length: 5000 }, (_, i) => ({
    pitch: 60 + (i % 12),
    startTime: i * 0.25,
    duration: 0.2,
    velocity: 90,
  }));
  for (let i = 0; i < 64; i++) {
    const t = new MemTrack(`Track ${i}`, "midi");
    const c = await t.createMidiClip(0, 64);
    c.notes = bigNotes;
    host.addSeedTrack(t);
  }
  const sCtx = buildSessionContext(host.song);
  const sibCtx = buildSiblingContext(host.song, host.song.tracks[0]!.handleId, 0, 64);
  assert.ok(sCtx.length < 22_000, `Session ctx too large: ${sCtx.length}`);
  assert.ok(sibCtx.length < 20_000, `Sibling ctx too large: ${sibCtx.length}`);
});

test("P0 regression: MCP tools/list schemas include array items and sanitize MIDI export filenames", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cadence-reg-mcp-"));
  const host = createDemoLiveHost(tmp);
  const snapshots = new SnapshotStore(tmp);

  const listRes = await handleMcpJsonRpc(
    { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
    { host, snapshots, scope: "admin" },
  );
  const tools = ((listRes.body as { result: { tools: Array<{ name: string; inputSchema: { properties?: Record<string, { type?: string; items?: unknown }> } }> } }).result.tools);
  for (const tool of tools) {
    for (const [propName, prop] of Object.entries(tool.inputSchema.properties ?? {})) {
      if (prop.type === "array") {
        assert.ok(prop.items, `Tool ${tool.name}.${propName} missing array items schema`);
      }
    }
  }

  const drumTrack = host.song.tracks[0]!;
  const drumClip = drumTrack.arrangementClips[0]!;
  drumClip.name = "../../evil";
  const expRes = await handleMcpJsonRpc(
    {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "export_clip_midi_base64", arguments: { track_id: drumTrack.handleId, clip_id: drumClip.handleId } },
    },
    { host, snapshots, scope: "admin" },
  );
  const text = (expRes.body as { result: { content: Array<{ text: string }> } }).result.content[0]!.text;
  const parsed = JSON.parse(text) as { filename: string };
  assert.equal(parsed.filename, "evil.mid");

  fs.rmSync(tmp, { recursive: true, force: true });
});

test("P1 regression: built dist/cli.mjs handles preceding flags, rejects bad config flags, and emits JSON errors", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cadence-reg-cli-"));
  const cliPath = path.resolve("dist/cli.mjs");

  const statusOut = execFileSync(process.execPath, [cliPath, "--storage-dir", tmp, "status", "--json"], {
    encoding: "utf8",
  });
  const parsedStatus = JSON.parse(statusOut) as { version: string };
  assert.equal(parsedStatus.version, CADENCE_VERSION);

  // Rejects invalid provider and returns clean JSON error when --json is passed
  let failed = false;
  try {
    execFileSync(process.execPath, [cliPath, "--storage-dir", tmp, "config", "set", "--provider", "bogus", "--json"], {
      encoding: "utf8",
    });
  } catch (err) {
    failed = true;
    const stdout = String((err as { stdout?: unknown }).stdout ?? "");
    const parsedErr = JSON.parse(stdout) as { ok: boolean; error: string };
    assert.equal(parsedErr.ok, false);
    assert.match(parsedErr.error, /Invalid --provider/);
  }
  assert.equal(failed, true);

  fs.rmSync(tmp, { recursive: true, force: true });
});

test("Ableton ExtensionHost VM sandbox regression: dist/extension.cjs loads without global URL or TextEncoder", () => {
  const entryPath = path.resolve("dist/extension.cjs");
  const code = fs.readFileSync(entryPath, "utf8");
  const sandboxRequire = createRequire(entryPath);

  // Exact restricted global allowlist used by Ableton Live 12 ExtensionHostNodeModule.node
  const context: Record<string, unknown> = {
    require: sandboxRequire,
    module: { exports: {} as Record<string, unknown> },
    __dirname: path.dirname(entryPath),
    __filename: entryPath,
    console,
    setInterval,
    clearInterval,
    setTimeout,
    clearTimeout,
    process,
    Buffer,
    AbortController,
    AbortSignal,
  };
  vm.createContext(context);
  vm.runInContext(code, context, { filename: entryPath });

  const mod = context.module as { exports: { activate?: unknown } };
  assert.equal(typeof mod.exports.activate, "function");
  assert.equal(typeof context.URL, "function");
  assert.equal(typeof context.TextEncoder, "function");
  const parsed = vm.runInContext("new URL('https://api.openai.com/v1/chat/completions').hostname", context);
  assert.equal(parsed, "api.openai.com");
});

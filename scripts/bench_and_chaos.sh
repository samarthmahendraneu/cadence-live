#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

echo "=== Cadence Benchmark & Chaos Suite ==="
echo "Building production artifacts..."
npm run build >/dev/null

TMP_DIR="$(mktemp -d)"
cleanup() {
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT

export CADENCE_TMP_DIR="$TMP_DIR"

npx tsx --import ./tests/register-text-loader.mjs - <<'EOF'
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import * as path from "node:path";
import * as readline from "node:readline";
import { analyzeWavBuffer } from "./src/core/audio/wav-analyzer.js";
import { ConfigManager } from "./src/core/config.js";
import { critiqueMidiClip } from "./src/core/music/critic.js";
import { runMelodyValidators } from "./src/core/music/validators.js";
import { SnapshotStore } from "./src/core/snapshots/store.js";
import { createTestWavBuffer } from "./src/live/adapter.js";
import { runAgent } from "./src/providers/agent.js";
import { decodeOscMessage, encodeOscMessage } from "./src/sidecar/osc-codec.js";

const tmpDir = process.env.CADENCE_TMP_DIR!;

// ── Benchmark 1: Polyphonic MIDI Validator (10,000 notes) ────────────────────
const tenKNotes = Array.from({ length: 10_000 }, (_, i) => ({
  pitch: 48 + (i % 24),
  startTime: Math.floor(i / 4) * 0.5,
  duration: 0.45,
  velocity: 70 + (i % 40),
}));
const midiStart = performance.now();
const midiRes = runMelodyValidators(tenKNotes, {
  scaleMode: true,
  scaleName: "Minor",
  rootNote: 0,
  scaleIntervals: [0, 2, 3, 5, 7, 8, 10],
  maxOnsetsPerBar: 16,
});
const midiMs = performance.now() - midiStart;
const midiRate = Math.round((tenKNotes.length / midiMs) * 1000);
assert.ok(midiRes.notes.length > 0);
console.log(`[BENCH] Polyphonic MIDI Validator (10k notes): ${midiMs.toFixed(2)} ms (${midiRate} notes/sec)`);

// ── Benchmark 2: Pure-TS Broadcast Stereo DSP (LUFS/TruePeak/Harmony, 5s 48kHz) ─
const wavBuf = createTestWavBuffer({ sampleRate: 48_000, durationSec: 5.0, amplitude: 0.75, freqHz: 220 });
const wavStart = performance.now();
const wavRes = analyzeWavBuffer(wavBuf, 120);
const wavMs = performance.now() - wavStart;
const wavMbPerSec = (wavBuf.length / (1024 * 1024)) / (wavMs / 1000);
assert.equal(wavRes.sampleRate, 48_000);
assert.ok(Number.isFinite(wavRes.lufsIntegrated) && Number.isFinite(wavRes.truePeakDbtp));
console.log(`[BENCH] Broadcast Stereo DSP + Key/Chords (5s 48kHz, ${(wavBuf.length / 1024).toFixed(0)} KB): ${wavMs.toFixed(2)} ms (${wavMbPerSec.toFixed(1)} MB/sec)`);

// ── Benchmark 2B: Symbolic Music Critic (1,000 clip evaluations) ──────────────
const criticNotes = tenKNotes.slice(0, 64);
const criticStart = performance.now();
for (let i = 0; i < 1000; i++) {
  const rep = critiqueMidiClip({ notes: criticNotes, role: "melody", totalBeats: 16 });
  assert.ok(rep.score >= 0);
}
const criticMs = performance.now() - criticStart;
console.log(`[BENCH] Symbolic Music Critic (1,000 clips): ${criticMs.toFixed(2)} ms (${Math.round((1000 / criticMs) * 1000)} clips/sec)`);

// ── Benchmark 2C: Binary OSC 1.0 Codec (10,000 round-trips) ───────────────────
const oscStart = performance.now();
for (let i = 0; i < 10_000; i++) {
  const pkt = encodeOscMessage("/cadence/clip/set_automation", [0, i % 8, 1, 2, { type: "f", value: 0.75 }]);
  const dec = decodeOscMessage(pkt);
  assert.equal(dec.args[0], 0);
}
const oscMs = performance.now() - oscStart;
console.log(`[BENCH] Binary OSC 1.0 Codec (10k round-trips): ${oscMs.toFixed(2)} ms (${Math.round((10_000 / oscMs) * 1000)} msgs/sec)`);

// ── Helper: Spawn Bridge ─────────────────────────────────────────────────────
async function startBridge(storageDir: string) {
  const mgr = new ConfigManager(storageDir);
  const { config } = mgr.load({});
  const proc = spawn(
    process.execPath,
    [path.resolve("dist/cli.mjs"), "--storage-dir", storageDir, "bridge", "start", "--port", "0", "--json"],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  const info = await new Promise<{ url: string; port: number }>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("Bridge start timeout")), 10_000);
    const rl = readline.createInterface({ input: proc.stdout! });
    rl.once("line", (line) => {
      clearTimeout(t);
      rl.close();
      resolve(JSON.parse(line) as { url: string; port: number });
    });
  });
  return { proc, ...info, adminToken: config.bridgeAdminToken };
}

function httpPost(port: number, reqPath: string, token: string, payload: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: reqPath,
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(payload),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
      },
    );
    req.on("error", reject);
    req.write(payload);
    req.end();
  });
}

// ── Benchmark 3: Live Loopback MCP Latency (100 sequential calls) ────────────
const storageDir = path.join(tmpDir, "bridge");
let b = await startBridge(storageDir);
const mcpPayload = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "tools/call",
  params: { name: "get_session_overview", arguments: {} },
});

const latencies: number[] = [];
const benchStart = performance.now();
for (let i = 0; i < 100; i++) {
  const t0 = performance.now();
  const res = await httpPost(b.port, "/mcp", b.adminToken, mcpPayload);
  assert.equal(res.status, 200);
  latencies.push(performance.now() - t0);
}
const totalBenchMs = performance.now() - benchStart;
latencies.sort((a, z) => a - z);
const p50 = latencies[Math.floor(latencies.length * 0.5)]!;
const p95 = latencies[Math.floor(latencies.length * 0.95)]!;
const p99 = latencies[Math.floor(latencies.length * 0.99)]!;
const rps = Math.round((100 / totalBenchMs) * 1000);
console.log(`[BENCH] Loopback MCP tools/call (100 reqs): p50=${p50.toFixed(2)}ms p95=${p95.toFixed(2)}ms p99=${p99.toFixed(2)}ms (${rps} req/sec)`);

// ── Chaos 1: Abrupt dropped socket + Rate-limit burst (429) ──────────────────
await new Promise<void>((resolve) => {
  const sock = net.connect(b.port, "127.0.0.1", () => {
    sock.write("POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: 500\r\n\r\n{\"partial");
    sock.destroy();
    resolve();
  });
});

let got429 = false;
for (let i = 0; i < 40; i++) {
  const res = await httpPost(b.port, "/mcp", b.adminToken, mcpPayload);
  if (res.status === 429) {
    got429 = true;
    break;
  }
}
assert.equal(got429, true, "Expected rate limiter to trigger 429 on burst > 120 req/min");
console.log("[CHAOS] Abrupt client socket drop + 429 burst protection: PASS");

// ── Chaos 2: SIGKILL recovery & persistent snapshot/config survival ──────────
const snapStore = new SnapshotStore(storageDir);
const savedSnap = snapStore.save({
  command: "chaos",
  summary: "Pre-SIGKILL",
  tempo: 118,
  timeSignature: { numerator: 4, denominator: 4 },
  tracks: [],
  cuePoints: [],
});
b.proc.kill("SIGKILL");
await new Promise<void>((r) => b.proc.once("exit", () => r()));

b = await startBridge(storageDir);
assert.equal(snapStore.get(savedSnap.id)?.tempo, 118);
const afterKill = await httpPost(b.port, "/mcp", b.adminToken, mcpPayload);
assert.equal(afterKill.status, 200);
b.proc.kill("SIGTERM");
await new Promise<void>((r) => b.proc.once("exit", () => r()));
console.log("[CHAOS] SIGKILL restart & atomic snapshot integrity: PASS");

// ── Chaos 3: Corrupt config + corrupt snapshot quarantine recovery ───────────
const chaosCfgDir = path.join(tmpDir, "corrupt");
const cfgMgr = new ConfigManager(chaosCfgDir);
cfgMgr.load({});
fs.writeFileSync(cfgMgr.configPath, "{broken_json");
const recoveredCfg = cfgMgr.load({});
assert.ok(recoveredCfg.quarantinedFile && fs.existsSync(recoveredCfg.quarantinedFile));

const chaosSnapStore = new SnapshotStore(chaosCfgDir);
const goodSnap = chaosSnapStore.save({
  command: "ok",
  summary: "Good",
  tempo: 120,
  timeSignature: { numerator: 4, denominator: 4 },
  tracks: [],
  cuePoints: [],
});
const tamperedPath = path.join(chaosSnapStore.snapshotsDir, `${goodSnap.id}.json`);
const tampered = JSON.parse(fs.readFileSync(tamperedPath, "utf8")) as Record<string, unknown>;
tampered.tempo = 999;
fs.writeFileSync(tamperedPath, JSON.stringify(tampered));
assert.equal(chaosSnapStore.get(goodSnap.id), null);
console.log("[CHAOS] Corrupt config & tampered snapshot quarantine: PASS");

// ── Chaos 4: Malformed LLM JSON tool-call self-healing ───────────────────────
let llmTurn = 0;
const agentOut = await runAgent({
  provider: {
    id: "chaos-mock",
    model: "chaos-1",
    async complete() {
      llmTurn++;
      if (llmTurn === 1) {
        return {
          message: {
            content: null,
            tool_calls: [{ id: "bad", type: "function" as const, function: { name: "ok_tool", arguments: "{not json" } }],
          },
        };
      }
      if (llmTurn === 2) {
        return {
          message: {
            content: null,
            tool_calls: [{ id: "good", type: "function" as const, function: { name: "ok_tool", arguments: '{"ok":true}' } }],
          },
        };
      }
      return { message: { content: "Recovered cleanly" } };
    },
  },
  messages: [{ role: "user", content: "run" }],
  tools: [
    {
      def: { type: "function", function: { name: "ok_tool", description: "ok", parameters: { type: "object" } } },
      handler: async () => "done",
    },
  ],
});
assert.equal(agentOut.summary, "Recovered cleanly");
console.log("[CHAOS] Malformed LLM tool-call self-healing: PASS");

console.log("=== All benchmarks and chaos tests passed ===");
EOF

import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as readline from "node:readline";
import { ConfigManager } from "../../src/core/config.js";
import { decodeMidiFile } from "../../src/core/midi/smf.js";

function spawnBridgeProcess(storageDir: string): Promise<{
  proc: ReturnType<typeof spawn>;
  url: string;
  port: number;
  adminToken: string;
  readOnlyToken: string;
}> {
  return new Promise((resolve, reject) => {
    const mgr = new ConfigManager(storageDir);
    const { config } = mgr.load({});
    const cliPath = path.resolve("dist/cli.mjs");

    const proc = spawn(
      process.execPath,
      [cliPath, "--storage-dir", storageDir, "bridge", "start", "--port", "0", "--json"],
      { stdio: ["ignore", "pipe", "pipe"] },
    );

    const timer = setTimeout(() => {
      proc.kill("SIGKILL");
      reject(new Error("Timed out waiting for bridge start JSON output"));
    }, 10_000);

    let stderr = "";
    proc.stderr?.on("data", (d: Buffer) => {
      stderr += d.toString("utf8");
    });

    const rl = readline.createInterface({ input: proc.stdout! });
    rl.once("line", (line) => {
      clearTimeout(timer);
      rl.close();
      try {
        const info = JSON.parse(line) as { url: string; port: number };
        resolve({
          proc,
          url: info.url,
          port: info.port,
          adminToken: config.bridgeAdminToken,
          readOnlyToken: config.bridgeReadOnlyToken,
        });
      } catch (err) {
        proc.kill("SIGKILL");
        reject(new Error(`Invalid bridge startup line "${line}": ${(err as Error).message}; stderr=${stderr}`));
      }
    });

    proc.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Bridge exited prematurely with code ${code}: ${stderr}`));
    });
  });
}

function curlRaw(args: string[]): { status: number; body: Buffer } {
  const out = execFileSync("curl", ["-sS", "-w", "\n%{http_code}", ...args], {
    encoding: "buffer",
  });
  const lastNewline = out.lastIndexOf(0x0a);
  assert.ok(lastNewline >= 0, "Expected curl status code line");
  const body = out.subarray(0, lastNewline);
  const status = Number(out.subarray(lastNewline + 1).toString("utf8").trim());
  return { status, body };
}

test("Real external clients: curl, mcp-stdio subprocess, and .ablx package verification", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cadence-ext-"));
  const { proc, url, adminToken, readOnlyToken } = await spawnBridgeProcess(tmp);

  try {
    // 1. Real curl health + auth + CSRF + read-only checks
    const health = curlRaw([`${url}/api/v1/health`]);
    assert.equal(health.status, 200);
    assert.equal(JSON.parse(health.body.toString("utf8")).simulated, true);

    const unauth = curlRaw([`${url}/api/v1/tracks`]);
    assert.equal(unauth.status, 401);

    const csrf = curlRaw([
      "-X", "POST",
      "-H", "Origin: https://evil.example",
      "-H", `Authorization: Bearer ${adminToken}`,
      "-H", "Content-Type: application/json",
      "-d", "{}",
      `${url}/mcp`,
    ]);
    assert.equal(csrf.status, 403);

    const roWrite = curlRaw([
      "-X", "POST",
      "-H", `Authorization: Bearer ${readOnlyToken}`,
      "-H", "Content-Type: application/json",
      "-d", '{"name":"Denied"}',
      `${url}/api/v1/tracks`,
    ]);
    assert.equal(roWrite.status, 403);

    // 2. Real curl MCP 2025-03-26 JSON-RPC workflow
    const mcpInit = curlRaw([
      "-X", "POST",
      "-H", `Authorization: Bearer ${adminToken}`,
      "-H", "Content-Type: application/json",
      "-d", '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}',
      `${url}/mcp`,
    ]);
    assert.equal(mcpInit.status, 200);
    assert.equal(JSON.parse(mcpInit.body.toString("utf8")).result.protocolVersion, "2025-03-26");

    const mcpNotif = curlRaw([
      "-X", "POST",
      "-H", `Authorization: Bearer ${adminToken}`,
      "-H", "Content-Type: application/json",
      "-d", '{"jsonrpc":"2.0","method":"notifications/initialized"}',
      `${url}/mcp`,
    ]);
    assert.equal(mcpNotif.status, 202);

    const tracksRes = curlRaw([
      "-H", `Authorization: Bearer ${readOnlyToken}`,
      `${url}/api/v1/tracks`,
    ]);
    assert.equal(tracksRes.status, 200);
    const tracks = (JSON.parse(tracksRes.body.toString("utf8")) as {
      tracks: Array<{ handleId: string; clips: Array<{ handleId: string }> }>;
    }).tracks;
    const drumTrack = tracks[0]!;
    const drumClip = drumTrack.clips[0]!;

    // 3. Real curl binary .mid export verified by SMF parser
    const midiDl = curlRaw([
      "-H", `Authorization: Bearer ${readOnlyToken}`,
      `${url}/api/v1/clips/${drumTrack.handleId}/${drumClip.handleId}/midi`,
    ]);
    assert.equal(midiDl.status, 200);
    const decoded = decodeMidiFile(midiDl.body);
    assert.equal(decoded.notes.length, 4);

    // 4. Real spawned mcp-stdio subprocess over stdin/stdout pipes
    const stdioResponses = await new Promise<Array<Record<string, unknown>>>((resolve, reject) => {
      const cliPath = path.resolve("dist/cli.mjs");
      const stdioProc = spawn(
        process.execPath,
        [cliPath, "mcp-stdio", "--url", `${url}/mcp`, "--token", adminToken],
        { stdio: ["pipe", "pipe", "pipe"] },
      );

      const responses: Array<Record<string, unknown>> = [];
      const outRl = readline.createInterface({ input: stdioProc.stdout! });
      outRl.on("line", (line) => {
        if (line.trim()) responses.push(JSON.parse(line) as Record<string, unknown>);
        if (responses.length >= 3) {
          stdioProc.stdin?.end();
        }
      });
      stdioProc.once("exit", (code) => {
        outRl.close();
        if (code !== 0) reject(new Error(`mcp-stdio exited with ${code}`));
        else resolve(responses);
      });

      stdioProc.stdin?.write('{"jsonrpc":"2.0","id":10,"method":"initialize","params":{}}\n');
      stdioProc.stdin?.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
      stdioProc.stdin?.write('{"jsonrpc":"2.0","id":11,"method":"tools/list","params":{}}\n');
      stdioProc.stdin?.write('{"jsonrpc":"2.0","id":12,"method":"tools/call","params":{"name":"create_midi_track","arguments":{"name":"External Track","instrument":"Drift"}}}\n');
    });

    assert.equal(stdioResponses.length, 3);
    assert.equal((stdioResponses[0]!.result as { protocolVersion: string }).protocolVersion, "2025-03-26");
    assert.ok((stdioResponses[1]!.result as { tools: unknown[] }).tools.length >= 15);
    assert.equal((stdioResponses[2]!.result as { isError: boolean }).isError, false);

    // 5. Real .ablx archive package check
    const ablxOut = path.join(tmp, "Cadence-verify.ablx");
    execFileSync(path.resolve("node_modules/.bin/extensions-cli"), ["package", "-o", ablxOut], {
      encoding: "utf8",
    });
    assert.equal(fs.existsSync(ablxOut), true);
    const zipListing = execFileSync("unzip", ["-l", ablxOut], { encoding: "utf8" });
    assert.match(zipListing, /manifest\.json/);
    assert.match(zipListing, /dist\/extension\.cjs/);
  } finally {
    proc.kill("SIGTERM");
    await new Promise<void>((r) => proc.once("exit", () => r()));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

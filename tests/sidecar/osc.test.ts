import assert from "node:assert/strict";
import * as dgram from "node:dgram";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { installCadenceOscSidecar } from "../../src/sidecar/installer.js";
import { AbletonOscSidecar } from "../../src/sidecar/osc-client.js";
import { decodeOscMessage, encodeOscMessage } from "../../src/sidecar/osc-codec.js";

test("v2 OSC 1.0 codec round-trips ints, floats, strings, booleans, and 4-byte alignment", () => {
  const pkt = encodeOscMessage("/cadence/clip/set_automation", [
    1,
    0,
    2,
    4,
    { type: "f", value: 0.25 },
    { type: "f", value: 0.875 },
    "Cutoff",
    true,
    false,
  ]);
  assert.equal(pkt.length % 4, 0);
  const decoded = decodeOscMessage(pkt);
  assert.equal(decoded.address, "/cadence/clip/set_automation");
  assert.equal(decoded.args[0], 1);
  assert.ok(Math.abs((decoded.args[4] as number) - 0.25) < 1e-5);
  assert.ok(Math.abs((decoded.args[5] as number) - 0.875) < 1e-5);
  assert.equal(decoded.args[6], "Cutoff");
  assert.equal(decoded.args[7], true);
  assert.equal(decoded.args[8], false);
});

test("v2 AbletonOscSidecar fails closed when disabled and talks UDP to mock Live server when enabled", async () => {
  const disabled = new AbletonOscSidecar({
    oscEnabled: false,
    oscHost: "127.0.0.1",
    oscSendPort: 11000,
    oscReceivePort: 11001,
    bridgeAllowRemote: false,
  });
  const offPing = await disabled.ping();
  assert.equal(offPing.enabled, false);
  assert.equal(offPing.connected, false);
  await assert.rejects(() => disabled.play(), /OSC sidecar is disabled/);
  disabled.close();

  // Spin up mock UDP OSC server on ephemeral loopback port
  const received: Array<{ address: string; args: unknown[] }> = [];
  const server = dgram.createSocket("udp4");
  await new Promise<void>((resolve) => {
    server.bind(0, "127.0.0.1", () => resolve());
  });
  const serverPort = (server.address() as { port: number }).port;

  server.on("message", (buf, rinfo) => {
    const msg = decodeOscMessage(buf);
    received.push(msg);
    if (msg.address === "/live/test") {
      server.send(encodeOscMessage("/live/test", ["ok"]), rinfo.port, rinfo.address);
    } else if (msg.address === "/cadence/clip/set_automation") {
      server.send(encodeOscMessage("/cadence/clip/set_automation", [1, 2]), rinfo.port, rinfo.address);
    } else if (msg.address === "/cadence/arrangement/set_automation") {
      server.send(encodeOscMessage("/cadence/arrangement/set_automation", [1, 16]), rinfo.port, rinfo.address);
    } else if (msg.address === "/cadence/browser/load" || msg.address === "/cadence/browser/load_exact") {
      server.send(encodeOscMessage(msg.address, [1, String(msg.args[1] ?? "Serum")]), rinfo.port, rinfo.address);
    }
  });

  const sidecar = new AbletonOscSidecar({
    oscEnabled: true,
    oscHost: "127.0.0.1",
    oscSendPort: serverPort,
    oscReceivePort: 0, // ephemeral port avoids collisions and replies back via rinfo.port
    bridgeAllowRemote: false,
  });

  try {
    const p = await sidecar.ping(1000);
    assert.equal(p.enabled, true);
    assert.equal(p.connected, true);

    await sidecar.play();
    await sidecar.setTempo(126);
    await sidecar.fireClip(0, 2);

    const autoRes = await sidecar.writeClipAutomation(0, 0, 1, 3, [
      { time: 0, value: 0.2 },
      { time: 4, value: 0.9 },
    ]);
    assert.equal(autoRes.ok, true);
    assert.equal(autoRes.writtenPoints, 2);

    const mixerClipAutoRes = await sidecar.writeClipAutomation(0, 0, "mixer", "send a", [
      { time: 0, value: 0.1 },
      { time: 4, value: 0.8 },
    ]);
    assert.equal(mixerClipAutoRes.ok, true);
    assert.ok(
      received.some(
        (m) => m.address === "/cadence/clip/set_automation" && m.args[2] === "mixer" && m.args[3] === "send a",
      ),
    );

    const arrAutoRes = await sidecar.writeArrangementAutomation(1, 0, "Auto Filter", "Frequency", [
      { time: 0, value: 0.2 },
      { time: 4, value: 0.9 },
    ]);
    assert.equal(arrAutoRes.ok, true);
    assert.equal(arrAutoRes.writtenPoints, 16);
    assert.ok(
      received.some(
        (m) => m.address === "/cadence/arrangement/set_automation" && m.args[2] === "Auto Filter" && m.args[3] === "Frequency",
      ),
    );

    const browserRes = await sidecar.loadBrowserItem(0, "Drift Pad");
    assert.equal(browserRes.ok, true);
    assert.equal(browserRes.loadedName, "Drift Pad");
    const exactPreset = await sidecar.loadBrowserItem(1, "Drift Pad", "instruments", 1000, { trackName: "Audition track" });
    assert.equal(exactPreset.loadedName, "Drift Pad");
    assert.deepEqual(received.find((msg) => msg.address === "/cadence/browser/load_exact")?.args, [1, "Drift Pad", "instruments", "Audition track"]);

    sidecar.showStatusMessage("Cadence: Writing drums");
    await sidecar.backToArranger();
    await sidecar.setLoop(true, 32, 8);
    await sidecar.playRange(128, 16, true);
    await new Promise((r) => setTimeout(r, 40));

    assert.ok(received.some((m) => m.address === "/live/song/start_playing"));
    assert.ok(received.some((m) => m.address === "/live/clip_slot/fire" && m.args[1] === 2));
    assert.ok(received.some((m) => m.address === "/cadence/show_message" && m.args[0] === "Cadence: Writing drums"));
    assert.ok(received.some((m) => m.address === "/live/song/set/back_to_arranger"));
    assert.ok(
      received.some(
        (m) => m.address === "/cadence/transport/play_range" && m.args[0] === 128 && m.args[1] === 16 && m.args[2] === 1,
      ),
    );
    const loopStartIdx = received.findIndex((m) => m.address === "/live/song/set/loop_start");
    const loopLenIdx = received.findIndex((m) => m.address === "/live/song/set/loop_length");
    const loopEnableIdx = received.findIndex((m) => m.address === "/live/song/set/loop");
    assert.ok(loopStartIdx >= 0 && loopLenIdx >= 0 && loopEnableIdx >= 0);
    assert.ok(loopStartIdx < loopEnableIdx && loopLenIdx < loopEnableIdx, "loop_start/loop_length must precede set/loop");
  } finally {
    sidecar.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  // Test CadenceOSC Python Remote Script installer
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cadence-osc-install-"));
  const installed = installCadenceOscSidecar(tmp);
  assert.equal(installed.files.length, 2);
  assert.ok(fs.existsSync(path.join(tmp, "CadenceOSC", "__init__.py")));
  assert.ok(fs.existsSync(path.join(tmp, "CadenceOSC", "cadence_osc.py")));
  fs.rmSync(tmp, { recursive: true, force: true });
});

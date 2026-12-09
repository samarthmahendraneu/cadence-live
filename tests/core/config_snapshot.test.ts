import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ConfigManager, sanitizeConfigForDisplay } from "../../src/core/config.js";
import { SnapshotStore } from "../../src/core/snapshots/store.js";

test("ConfigManager persists safely, honors env precedence, and quarantines corrupt JSON", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cadence-cfg-"));
  const mgr = new ConfigManager(tmp);

  const first = mgr.load({});
  assert.equal(first.config.provider, "openai");
  assert.equal(first.config.model, "gpt-4.1");
  assert.equal(first.config.allowWebFetch, false);
  assert.equal(first.config.bridgeEnabled, false);
  assert.equal(first.config.bridgeHost, "127.0.0.1");

  mgr.update({ provider: "anthropic", apiKey: "sk-ant-secret1234567890", timeoutMs: 25000 }, {});
  const loaded = mgr.load({ CADENCE_TIMEOUT_MS: "60000" });
  assert.equal(loaded.config.provider, "anthropic");
  assert.equal(loaded.config.timeoutMs, 60000);
  assert.equal(loaded.config.apiKey, "sk-ant-secret1234567890");

  const sanitized = sanitizeConfigForDisplay(loaded.config);
  assert.equal(String(sanitized.apiKeyMasked).includes("secret123456"), false);

  // Refuses non-loopback host without bridgeAllowRemote
  assert.throws(
    () => mgr.update({ bridgeHost: "0.0.0.0" }, {}),
    /Refusing to bind bridge to non-loopback host/i,
  );

  // Corrupt config file is quarantined without crashing
  fs.writeFileSync(mgr.configPath, "{not-valid-json");
  const recovered = mgr.load({});
  assert.ok(recovered.quarantinedFile);
  assert.equal(fs.existsSync(recovered.quarantinedFile!), true);
  assert.equal(recovered.config.provider, "openai");

  fs.rmSync(tmp, { recursive: true, force: true });
});

test("SnapshotStore saves atomically, verifies checksums, prunes, and quarantines corrupt snapshots", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cadence-snap-"));
  const store = new SnapshotStore(tmp, 3);

  const s1 = store.save({
    command: "editClip",
    summary: "Edited Bass",
    tempo: 120,
    timeSignature: { numerator: 4, denominator: 4 },
    tracks: [],
    cuePoints: [{ name: "Intro", time: 0 }],
  });
  const s2 = store.save({
    command: "editClip",
    summary: "Second",
    tempo: 122,
    timeSignature: { numerator: 4, denominator: 4 },
    tracks: [],
    cuePoints: [],
  });
  store.save({
    command: "editClip",
    summary: "Third",
    tempo: 124,
    timeSignature: { numerator: 4, denominator: 4 },
    tracks: [],
    cuePoints: [],
  });
  store.save({
    command: "editClip",
    summary: "Fourth",
    tempo: 126,
    timeSignature: { numerator: 4, denominator: 4 },
    tracks: [],
    cuePoints: [],
  });

  const list = store.list();
  assert.equal(list.length, 3);
  assert.equal(store.get(s1.id), null); // pruned oldest
  assert.equal(store.get(s2.id)?.tempo, 122);

  // Tamper checksum -> quarantined
  const s2Path = path.join(store.snapshotsDir, `${s2.id}.json`);
  const raw = JSON.parse(fs.readFileSync(s2Path, "utf8")) as Record<string, unknown>;
  raw.tempo = 999;
  fs.writeFileSync(s2Path, JSON.stringify(raw));
  assert.equal(store.get(s2.id), null);
  assert.equal(fs.existsSync(s2Path), false);

  fs.rmSync(tmp, { recursive: true, force: true });
});

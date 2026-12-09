import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import type * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { executeMcpTool } from "../../src/bridge/mcp-handler.js";
import { createDefaultConfig } from "../../src/core/config.js";
import {
  extractProductionInsights,
  parseDuckDuckGoHtml,
  researchMusicStyleOnline,
} from "../../src/core/research/style-researcher.js";
import { SkillRegistry } from "../../src/core/skills/registry.js";
import { SnapshotStore } from "../../src/core/snapshots/store.js";
import { createDemoLiveHost } from "../../src/live/adapter.js";

test("parseDuckDuckGoHtml unwraps uddg redirects, skips ads, decodes entities, and deduplicates", () => {
  const sampleHtml = `
    <div class="result">
      <a class="result__a" href="//duckduckgo.com/y.js?ad_domain=spam.com">Sponsored Result</a>
      <a class="result__snippet">Buy synth presets now</a>
    </div>
    <div class="result">
      <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Ffred-again-breakdown">
        Fred Again.. &amp; UKG Production Breakdown
      </a>
      <a class="result__snippet">Use 134 bpm, felt piano with Vinyl Distortion &amp; Auto Pan sidechain.</a>
    </div>
    <div class="result">
      <a class="result__a" href="https://example.com/fred-again-breakdown">Duplicate Link</a>
      <a class="result__snippet">Should be deduplicated</a>
    </div>
    <div class="result">
      <a class="result__a" href="https://synthhub.org/stutter-house">Stutter House Chops &#39;Delilah&#39;</a>
      <a class="result__snippet">1/16 and 1/32 vocal chop stutter swells with Drum Rack breakbeat layer.</a>
    </div>
  `;

  const hits = parseDuckDuckGoHtml(sampleHtml);
  assert.equal(hits.length, 2);
  assert.equal(hits[0]!.url, "https://example.com/fred-again-breakdown");
  assert.equal(hits[0]!.title, "Fred Again.. & UKG Production Breakdown");
  assert.match(hits[0]!.snippet, /Auto Pan sidechain/);
  assert.equal(hits[1]!.url, "https://synthhub.org/stutter-house");
  assert.equal(hits[1]!.title, "Stutter House Chops 'Delilah'");
});

test("extractProductionInsights detects BPMs, keys/modes, Ableton devices, and techniques", () => {
  const signals = extractProductionInsights([
    "Track sits at 134 BPM in F# minor with a heavy UK garage swing and ghost notes.",
    "Layer Electric felt piano through Pedal, Vinyl Distortion, EQ Eight, Auto Pan sidechain, and Reverb.",
    "Vocal chops use 1/32 stutter swells, Drum Rack breakbeat percussion, and gritty acid Drift bass.",
  ]);

  assert.deepEqual(signals.bpmMentions, [134]);
  assert.ok(signals.modesAndKeys.includes("F# minor"));
  for (const dev of ["Electric", "Pedal", "Vinyl Distortion", "EQ Eight", "Auto Pan", "Reverb", "Drum Rack", "Drift"]) {
    assert.ok(signals.abletonDevices.includes(dev), `Expected device ${dev}`);
  }
  for (const tech of ["swing", "ghost notes", "sidechain", "stutter", "ukg", "breakbeat", "vocal chop", "acid", "felt piano"]) {
    assert.ok(signals.techniques.includes(tech), `Expected technique ${tech}`);
  }
});

test("researchMusicStyleOnline fails closed when allowWebFetch is false", async () => {
  await assert.rejects(
    () =>
      researchMusicStyleOnline(
        { style: "Fred Again.." },
        { allowWebFetch: false },
      ),
    /Online style research is disabled/i,
  );
});

test("researchMusicStyleOnline searches mock DuckDuckGo HTML, fetches allowed articles, and ignores 403 sites", async () => {
  const srv = http.createServer((req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    if (reqUrl.pathname === "/search") {
      const port = (srv.address() as net.AddressInfo).port;
      const article1 = encodeURIComponent(`http://127.0.0.1:${port}/article-ok`);
      const article403 = encodeURIComponent(`http://127.0.0.1:${port}/article-forbidden`);
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`
        <html><body>
          <div class="result">
            <a class="result__a" href="//duckduckgo.com/l/?uddg=${article403}">Blocked Guide</a>
            <a class="result__snippet">Returns HTTP 403 but should not fail overall research.</a>
          </div>
          <div class="result">
            <a class="result__a" href="//duckduckgo.com/l/?uddg=${article1}">Actual Life Stutter House Guide</a>
            <a class="result__snippet">132 bpm UKG swing chords with Auto Pan sidechain.</a>
          </div>
        </body></html>
      `);
      return;
    }
    if (reqUrl.pathname === "/article-forbidden") {
      res.writeHead(403, { "Content-Type": "text/plain" });
      res.end("Forbidden");
      return;
    }
    if (reqUrl.pathname === "/article-ok") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`
        <html><body>
          <article>
            <h1>Fred Again.. Stutter &amp; UKG Guide</h1>
            <p>Set tempo around 134 BPM in F# minor. Run Electric through Pedal and EQ Eight with Auto Pan sidechain pumping.</p>
          </article>
        </body></html>
      `);
      return;
    }
    res.writeHead(404);
    res.end("Not found");
  });

  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
  const port = (srv.address() as net.AddressInfo).port;

  try {
    const brief = await researchMusicStyleOnline(
      { style: "Fred Again..", focus: "UKG stutter house", maxSources: 4 },
      {
        allowWebFetch: true,
        searchBaseUrl: `http://127.0.0.1:${port}/search`,
        _allowLoopbackForTest: true,
      },
    );

    assert.equal(brief.style, "Fred Again..");
    assert.equal(brief.sources.length, 2);
    const okSource = brief.sources.find((s) => s.url.endsWith("/article-ok"));
    assert.ok(okSource && okSource.excerpt && okSource.excerpt.includes("Auto Pan sidechain pumping"));
    const blockedSource = brief.sources.find((s) => s.url.endsWith("/article-forbidden"));
    assert.ok(blockedSource && blockedSource.excerpt === undefined);
    assert.ok(brief.signals.bpmMentions.includes(132));
    assert.ok(brief.signals.bpmMentions.includes(134));
    assert.ok(brief.signals.abletonDevices.includes("Pedal"));
    assert.match(brief.summaryMarkdown, /# Online Style Research: Fred Again\.\./);
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});

test("research_music_style & save_style_skill MCP tools enforce scope, handle disabled web fetch, and feed SkillRegistry", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cadence-style-mcp-"));
  const host = createDemoLiveHost(tmp);
  const snapshots = new SnapshotStore(tmp);
  const skills = new SkillRegistry(tmp);
  const config = createDefaultConfig(); // allowWebFetch=false

  try {
    // readonly can call research_music_style even when web fetch is disabled (returns non-fatal hint)
    const disabledRes = (await executeMcpTool(
      "research_music_style",
      { style: "Fred Again.." },
      { host, snapshots, scope: "readonly", config, skills, storageDir: tmp },
    )) as { onlineResearchAvailable: boolean; cachedSkill: unknown; hint: string };

    assert.equal(disabledRes.onlineResearchAvailable, false);
    assert.equal(disabledRes.cachedSkill, null);
    assert.match(disabledRes.hint, /allowWebFetch=false/);

    // readonly cannot call save_style_skill
    await assert.rejects(
      () =>
        executeMcpTool(
          "save_style_skill",
          {
            slug: "fred-again",
            style: "Fred Again..",
            keywords: ["fred again", "stutter house"],
            content: "Use synced 1/16 Auto Pan stutter + UKG swing.",
          },
          { host, snapshots, scope: "readonly", config, skills, storageDir: tmp },
        ),
      /Read-only scope/,
    );

    // admin saves skill -> research_music_style finds cachedSkill -> SkillRegistry.select includes it
    const saved = (await executeMcpTool(
      "save_style_skill",
      {
        slug: "fred-again",
        style: "Fred Again..",
        keywords: ["fred again", "stutter house", "actual life"],
        content: "## Fred Again.. DNA\n- 130-135 BPM UKG + House swing\n- Auto Pan phase=0 pumping + 1/32 vocal stutters",
        sources: ["https://example.com/fred-again"],
      },
      { host, snapshots, scope: "admin", config, skills, storageDir: tmp },
    )) as { saved: boolean; slug: string; path: string };

    assert.equal(saved.saved, true);
    assert.ok(fs.existsSync(saved.path));

    const cachedRes = (await executeMcpTool(
      "research_music_style",
      { style: "Fred Again.." },
      { host, snapshots, scope: "readonly", config, skills, storageDir: tmp },
    )) as { onlineResearchAvailable: boolean; cachedSkill: { id: string; content: string } | null };

    assert.ok(cachedRes.cachedSkill);
    assert.equal(cachedRes.cachedSkill.id, "custom:fred-again");
    assert.match(cachedRes.cachedSkill.content, /Auto Pan phase=0/);

    const promptContext = skills.select({ role: "chords", prompt: "Make an emotional Fred Again track" });
    assert.match(promptContext, /Fred Again\.\. DNA/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

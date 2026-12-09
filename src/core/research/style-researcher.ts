import { URL } from "node:url";
import { safeFetchText, type SafeFetchOptions } from "../security.js";

export interface SearchHit {
  title: string;
  url: string;
  snippet: string;
}

export interface ProductionSignals {
  bpmMentions: number[];
  modesAndKeys: string[];
  abletonDevices: string[];
  techniques: string[];
}

export interface StyleResearchSource extends SearchHit {
  excerpt?: string;
}

export interface StyleResearchBrief {
  style: string;
  queries: string[];
  sources: StyleResearchSource[];
  signals: ProductionSignals;
  summaryMarkdown: string;
}

const KNOWN_ABLETON_DEVICES = [
  "Auto Pan",
  "Auto Filter",
  "Drum Rack",
  "Simpler",
  "Sampler",
  "Drift",
  "Wavetable",
  "Operator",
  "Analog",
  "Electric",
  "Collision",
  "Tension",
  "Meld",
  "Saturator",
  "Pedal",
  "Vinyl Distortion",
  "Erosion",
  "Redux",
  "Drum Buss",
  "Glue Compressor",
  "Chorus-Ensemble",
  "Reverb",
  "Delay",
  "EQ Eight",
  "Multiband Dynamics",
  "OTT",
  "Vocoder",
  "Limiter",
];

const KNOWN_TECHNIQUES: Array<{ label: string; pattern: RegExp }> = [
  { label: "sidechain", pattern: /\bside[-\s]?chain\b/i },
  { label: "stutter", pattern: /\bstutter(?:ing|ed|s)?\b/i },
  { label: "swing", pattern: /\bswing|swung\b/i },
  { label: "ghost notes", pattern: /\bghost\s+notes?\b/i },
  { label: "reese", pattern: /\breese\b/i },
  { label: "ukg", pattern: /\bukg|uk\s+garage\b/i },
  { label: "2-step", pattern: /\b2[-\s]?step\b/i },
  { label: "breakbeat", pattern: /\bbreakbeats?|amen\b/i },
  { label: "foley", pattern: /\bfoley\b/i },
  { label: "field recording", pattern: /\bfield\s+recordings?|voice\s+memos?|found\s+sound\b/i },
  { label: "vocal chop", pattern: /\bvocal\s+chops?\b/i },
  { label: "acid", pattern: /\bacid\b/i },
  { label: "909", pattern: /\b(?:tr-?)?909\b/i },
  { label: "808", pattern: /\b(?:tr-?)?808\b/i },
  { label: "dembow", pattern: /\bdembow\b/i },
  { label: "glide", pattern: /\bglides?|portamento\b/i },
  { label: "slide", pattern: /\bslides?\b/i },
  { label: "resampling", pattern: /\bresampl(?:e|ing|ed)\b/i },
  { label: "tape", pattern: /\btape\b/i },
  { label: "lo-fi", pattern: /\blo-?fi|lofi\b/i },
  { label: "felt piano", pattern: /\bfelt\s+piano\b/i },
  { label: "counter-melody", pattern: /\bcounter[-\s]?melod(?:y|ies)\b/i },
  { label: "automation", pattern: /\bautomation|automated\b/i },
  { label: "call and response", pattern: /\bcall\s+(?:and|&)\s+response\b/i },
];

const SKIP_ARTICLE_HOSTS = new Set([
  "youtube.com",
  "www.youtube.com",
  "m.youtube.com",
  "youtu.be",
  "tiktok.com",
  "www.tiktok.com",
  "instagram.com",
  "www.instagram.com",
  "spotify.com",
  "open.spotify.com",
]);

function decodeEntities(raw: string): string {
  return raw
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/gi, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&#(\d+);/g, (_m, n) => {
      const code = Number(n);
      return Number.isInteger(code) && code > 0 && code < 0x10ffff ? String.fromCharCode(code) : "";
    })
    .replace(/\s+/g, " ")
    .trim();
}

function stripInlineTags(raw: string): string {
  return decodeEntities(raw.replace(/<[^>]+>/g, " "));
}

function unwrapSearchUrl(rawHref: string): string | null {
  const decodedHref = decodeEntities(rawHref);
  if (!decodedHref) return null;

  let normalized = decodedHref;
  if (normalized.startsWith("//")) {
    normalized = `https:${normalized}`;
  } else if (normalized.startsWith("/")) {
    normalized = `https://duckduckgo.com${normalized}`;
  }

  try {
    const u = new URL(normalized);
    if (u.hostname.endsWith("duckduckgo.com") && u.pathname.startsWith("/y.js")) {
      return null; // Ad redirect
    }
    const uddg = u.searchParams.get("uddg");
    const target = uddg ? decodeURIComponent(uddg) : normalized;
    const parsedTarget = new URL(target);
    if (parsedTarget.protocol !== "http:" && parsedTarget.protocol !== "https:") {
      return null;
    }
    if (parsedTarget.hostname.endsWith("duckduckgo.com") && parsedTarget.pathname.startsWith("/y.js")) {
      return null;
    }
    return parsedTarget.toString();
  } catch {
    return null;
  }
}

export function parseDuckDuckGoHtml(html: string): SearchHit[] {
  const results: SearchHit[] = [];
  const seenUrls = new Set<string>();

  const titleLinkRe = /<a\b[^>]*class=["'][^"']*result__a[^"']*["'][^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  const matches: Array<{ index: number; endIndex: number; href: string; title: string }> = [];

  let m: RegExpExecArray | null;
  while ((m = titleLinkRe.exec(html)) !== null) {
    matches.push({
      index: m.index,
      endIndex: m.index + m[0].length,
      href: m[1] ?? "",
      title: stripInlineTags(m[2] ?? ""),
    });
  }

  const snippetRe = /<(?:a|div|span)\b[^>]*class=["'][^"']*result__snippet[^"']*["'][^>]*>([\s\S]*?)<\/(?:a|div|span)>/i;

  for (let i = 0; i < matches.length; i++) {
    const cur = matches[i]!;
    const resolvedUrl = unwrapSearchUrl(cur.href);
    if (!resolvedUrl || seenUrls.has(resolvedUrl) || !cur.title) continue;

    const nextIndex = matches[i + 1]?.index ?? html.length;
    const blockSlice = html.slice(cur.endIndex, Math.min(nextIndex, cur.endIndex + 4_000));
    const snipMatch = blockSlice.match(snippetRe);
    const snippet = snipMatch ? stripInlineTags(snipMatch[1] ?? "") : "";

    seenUrls.add(resolvedUrl);
    results.push({
      title: cur.title,
      url: resolvedUrl,
      snippet,
    });
  }

  return results;
}

export function extractProductionInsights(texts: string[]): ProductionSignals {
  const combined = texts.join("\n");

  const bpmSet = new Set<number>();
  const bpmPatterns = [/\b(\d{2,3})\s*bpm\b/gi, /\bbpm\s*(?:of|:)?\s*(\d{2,3})\b/gi];
  for (const re of bpmPatterns) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(combined)) !== null) {
      const val = Number(m[1]);
      if (Number.isInteger(val) && val >= 60 && val <= 200) {
        bpmSet.add(val);
      }
    }
  }

  const modeSet = new Set<string>();
  const keyModeRe = /\b([A-G](?:#|b)?)\s+(major|minor|dorian|phrygian|lydian|mixolydian|aeolian|locrian)\b/gi;
  let km: RegExpExecArray | null;
  while ((km = keyModeRe.exec(combined)) !== null) {
    const root = km[1]!.charAt(0).toUpperCase() + km[1]!.slice(1);
    const mode = km[2]!.toLowerCase();
    modeSet.add(`${root} ${mode}`);
  }
  if (modeSet.size === 0) {
    const bareModeRe = /\b(dorian|phrygian|mixolydian|major|minor)\b/gi;
    let bm: RegExpExecArray | null;
    while ((bm = bareModeRe.exec(combined)) !== null) {
      modeSet.add(bm[1]!.toLowerCase());
    }
  }

  const deviceSet = new Set<string>();
  for (const dev of KNOWN_ABLETON_DEVICES) {
    const escaped = dev.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp(`\\b${escaped}\\b`, "i").test(combined)) {
      deviceSet.add(dev);
    }
  }

  const techniqueSet = new Set<string>();
  for (const tech of KNOWN_TECHNIQUES) {
    if (tech.pattern.test(combined)) {
      techniqueSet.add(tech.label);
    }
  }

  return {
    bpmMentions: [...bpmSet].sort((a, b) => a - b),
    modesAndKeys: [...modeSet],
    abletonDevices: [...deviceSet],
    techniques: [...techniqueSet],
  };
}

function shouldFetchArticleUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.toLowerCase();
    if (SKIP_ARTICLE_HOSTS.has(host)) return false;
    if (host.includes("reddit.com") && /\/gallery\/|\/s\//i.test(u.pathname)) return false;
    return true;
  } catch {
    return false;
  }
}

export interface ResearchOnlineOptions extends SafeFetchOptions {
  searchBaseUrl?: string;
  dnsLookup?: SafeFetchOptions["dnsLookup"];
}

export async function researchMusicStyleOnline(
  input: {
    style: string;
    focus?: string;
    maxSources?: number;
    fetchArticles?: boolean;
  },
  opts: ResearchOnlineOptions,
): Promise<StyleResearchBrief> {
  if (!opts.allowWebFetch) {
    throw new Error(
      "Online style research is disabled (allowWebFetch=false). Enable 'Allow web fetch' in Cadence Settings or run `cadence config set --allow-web true`.",
    );
  }

  const style = input.style.trim();
  if (!style) {
    throw new Error("style query cannot be empty");
  }

  const focus = input.focus?.trim();
  const maxSources = Math.max(1, Math.min(6, Math.round(input.maxSources ?? 4)));
  const searchBaseUrl = opts.searchBaseUrl ?? "https://html.duckduckgo.com/html/";

  const queries = [`${style} Ableton production breakdown drums bass chords sound design`];
  if (focus) {
    queries.push(`${style} ${focus} Ableton tutorial technique`);
  }

  const collected: SearchHit[] = [];
  const seenUrls = new Set<string>();

  for (const q of queries) {
    const sep = searchBaseUrl.includes("?") ? "&" : "?";
    const searchUrl = `${searchBaseUrl}${sep}q=${encodeURIComponent(q)}`;
    const page = await safeFetchText(searchUrl, {
      ...opts,
      rawHtml: true,
      maxBytes: opts.maxBytes ?? 250_000,
      timeoutMs: Math.min(opts.timeoutMs ?? 15_000, 12_000),
    });
    const hits = parseDuckDuckGoHtml(page.text);
    for (const h of hits) {
      if (seenUrls.has(h.url)) continue;
      seenUrls.add(h.url);
      collected.push(h);
      if (collected.length >= maxSources) break;
    }
    if (collected.length >= maxSources) break;
  }

  const sources: StyleResearchSource[] = collected.map((h) => ({ ...h }));

  if (input.fetchArticles !== false) {
    let fetchedCount = 0;
    for (const src of sources) {
      if (fetchedCount >= 2) break;
      if (!shouldFetchArticleUrl(src.url)) continue;
      try {
        const doc = await safeFetchText(src.url, {
          ...opts,
          rawHtml: false,
          maxBytes: 60_000,
          timeoutMs: Math.min(opts.timeoutMs ?? 12_000, 8_000),
        });
        const cleanExcerpt = doc.text.replace(/\s+/g, " ").trim().slice(0, 1600);
        if (cleanExcerpt && cleanExcerpt !== "(empty response)") {
          src.excerpt = cleanExcerpt;
          fetchedCount++;
        }
      } catch {
        // Ignore individual site blocks/timeouts so remaining search hits still return cleanly
      }
    }
  }

  const signalTexts = sources.flatMap((s) => [s.title, s.snippet, s.excerpt ?? ""]);
  const signals = extractProductionInsights(signalTexts);

  const mdLines: string[] = [
    `# Online Style Research: ${style}`,
    focus ? `Focus: ${focus}` : "",
    "",
    "## Extracted Production Signals",
    `- BPM mentions: ${signals.bpmMentions.length ? signals.bpmMentions.join(", ") : "(none detected)"}`,
    `- Keys / Modes: ${signals.modesAndKeys.length ? signals.modesAndKeys.join(", ") : "(none detected)"}`,
    `- Ableton Devices: ${signals.abletonDevices.length ? signals.abletonDevices.join(", ") : "(none detected)"}`,
    `- Techniques: ${signals.techniques.length ? signals.techniques.join(", ") : "(none detected)"}`,
    "",
    "## Top Production References",
  ].filter((line) => line !== "");

  for (const s of sources) {
    mdLines.push(`- **${s.title}** (${s.url})`);
    if (s.snippet) mdLines.push(`  - Snippet: ${s.snippet}`);
    if (s.excerpt) mdLines.push(`  - Excerpt: ${s.excerpt.slice(0, 500)}${s.excerpt.length > 500 ? "…" : ""}`);
  }

  return {
    style,
    queries,
    sources,
    signals,
    summaryMarkdown: mdLines.join("\n"),
  };
}

export function formatStyleSkillMarkdown(input: {
  style: string;
  keywords: string[];
  content: string;
  sources?: string[];
}): string {
  const kwList = input.keywords
    .map((k) => k.trim())
    .filter(Boolean);
  const kwLine = kwList.length > 0 ? kwList.join(", ") : input.style.trim().toLowerCase();

  const sections = [
    `# ${input.style.trim()} Production Skill`,
    `keywords: ${kwLine}`,
    "",
    input.content.trim(),
  ];

  const validSources = (input.sources ?? []).map((s) => s.trim()).filter(Boolean);
  if (validSources.length > 0) {
    sections.push("", "## Sources", ...validSources.map((s) => `- ${s}`));
  }

  return sections.join("\n") + "\n";
}

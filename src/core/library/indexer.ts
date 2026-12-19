import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  getCoreLibraryDir,
  getDrumKitsDir,
  parseDrumKitAdg,
  type KitPad,
} from "../../live/drum-kits.js";
import { assertPathInside, writeFileAtomic } from "../security.js";

const AUDIO_EXT_RE = /\.(wav|aif|aiff|flac)$/i;

export type SampleCategory =
  | "kick"
  | "snare"
  | "hihat"
  | "clap"
  | "rim"
  | "tom"
  | "cymbal"
  | "808"
  | "bass"
  | "vocal"
  | "perc"
  | "synth"
  | "fx"
  | "loop"
  | "other";

export interface IndexedDrumKit {
  name: string;
  slug: string;
  source: "core_library" | "user_library" | "factory_packs";
  pack?: string;
  category: string;
  path: string;
  pads: KitPad[];
}

export type PackPresetKind = "instrument" | "drum_kit" | "audio_effect" | "midi_effect" | "other";

export interface IndexedPreset {
  name: string;
  pack: string;
  kind: PackPresetKind;
  category: string;
  source: "factory_packs" | "user_library" | "core_library";
  path: string;
  ext: ".adg" | ".adv";
}

export interface IndexedSample {
  name: string;
  category: SampleCategory;
  source: "core_library" | "user_library" | "factory_packs" | "splice" | "custom";
  path: string;
}

export type PluginRole = "instrument" | "audio_effect" | "midi_effect" | "unknown";

export interface IndexedPlugin {
  name: string;
  format: "vst3" | "au" | "vst2" | "browser";
  role?: PluginRole;
  vendor?: string;
  path: string;
}

export interface BrowserInventoryItem {
  name: string;
  folder: string;
}

export interface BrowserInventorySnapshot {
  plugins?: BrowserInventoryItem[];
  audio_effects?: BrowserInventoryItem[];
  midi_effects?: BrowserInventoryItem[];
  instruments?: BrowserInventoryItem[];
  drums?: BrowserInventoryItem[];
  packs?: BrowserInventoryItem[];
}

export interface LibraryIndex {
  version: 1;
  scannedAt: string;
  syncedFromLiveBrowser?: boolean;
  coreLibraryDir: string | null;
  kits: IndexedDrumKit[];
  presets?: IndexedPreset[];
  samples: IndexedSample[];
  plugins: IndexedPlugin[];
}

function safeReaddir(dir: string): fs.Dirent[] {
  try {
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

export function inferSampleCategory(filePath: string): SampleCategory {
  const lower = filePath.toLowerCase();
  if (/(808|sub\s*bass|subbass)/.test(lower)) return "808";
  if (/(kick|bd\b|bass\s*drum)/.test(lower)) return "kick";
  if (/(snare|snr|\bsd\b)/.test(lower)) return "snare";
  if (/(hihat|hi-hat|hi_hat|hh\b|closed\s*hat|open\s*hat)/.test(lower)) return "hihat";
  if (/(clap|clp)/.test(lower)) return "clap";
  if (/(rim|cross\s*stick|sidestick)/.test(lower)) return "rim";
  if (/(\btom\b|toms)/.test(lower)) return "tom";
  if (/(cymbal|crash|ride|splash|china)/.test(lower)) return "cymbal";
  if (/(vocal|vox|choir|chant|shout|acapella)/.test(lower)) return "vocal";
  if (/(perc|shaker|tamb|conga|bongo|wood|clave|cowbell|bell)/.test(lower)) return "perc";
  if (/(bass|reese)/.test(lower)) return "bass";
  if (/(synth|pad|lead|keys|piano|rhodes|brass|string|pluck|organ)/.test(lower)) return "synth";
  if (/(fx|riser|sweep|downlifter|impact|noise)/.test(lower)) return "fx";
  if (/(loop|break|top)/.test(lower)) return "loop";

  // Match additional one-shot names only after existing rules, including loops.
  const filename = lower.split(/[\\/]/).pop()!;
  if (/(?:^|[^a-z0-9])bd(?:[^a-z0-9]|$)/.test(filename)) return "kick";
  if (/(?:^|[^a-z0-9])sd(?:[^a-z0-9]|$)/.test(filename)) return "snare";
  if (/(?:^|[^a-z0-9])(?:closed|open)[\s_-]+hat(?:[^a-z0-9]|$)/.test(filename)) return "hihat";
  return "other";
}

function walkAudioFiles(
  rootDir: string,
  source: IndexedSample["source"],
  out: IndexedSample[],
  maxCount: number,
  maxDepth = 5,
): void {
  const stack: Array<{ dir: string; depth: number }> = [{ dir: rootDir, depth: 0 }];
  while (stack.length > 0 && out.length < maxCount) {
    const curr = stack.pop()!;
    const entries = safeReaddir(curr.dir);
    for (const entry of entries) {
      if (out.length >= maxCount) break;
      const full = path.join(curr.dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name.startsWith(".")) continue;
        if (curr.depth < maxDepth) {
          stack.push({ dir: full, depth: curr.depth + 1 });
        }
      } else if (entry.isFile() && AUDIO_EXT_RE.test(entry.name)) {
        const cleanName = entry.name.replace(/\.[^.]+$/, "");
        out.push({
          name: cleanName,
          category: inferSampleCategory(full),
          source,
          path: full,
        });
      }
    }
  }
}

function scanAdgKitsInDir(
  rootDir: string,
  coreLibDir: string,
  source: IndexedDrumKit["source"],
  out: IndexedDrumKit[],
): void {
  const stack: Array<{ dir: string; category: string; depth: number }> = [
    { dir: rootDir, category: "General", depth: 0 },
  ];
  while (stack.length > 0) {
    const curr = stack.pop()!;
    for (const entry of safeReaddir(curr.dir)) {
      const full = path.join(curr.dir, entry.name);
      if (entry.isDirectory() && curr.depth < 3) {
        stack.push({ dir: full, category: entry.name, depth: curr.depth + 1 });
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".adg")) {
        try {
          const pads = parseDrumKitAdg(full, coreLibDir);
          if (pads.length === 0) continue;
          const name = entry.name.replace(/\.adg$/i, "");
          const slug = name
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, "-")
            .replace(/^-+|-+$/g, "");
          out.push({
            name,
            slug,
            source,
            category: curr.category,
            path: full,
            pads,
          });
        } catch {
          // Skip unparseable/non-sampled .adg racks
        }
      }
    }
  }
}

function inferPresetKind(relPath: string, fileName: string): PackPresetKind {
  const combined = `${relPath}/${fileName}`.toLowerCase();
  if (/(drum\s*rack|drums[\\/]|[\\/]kits[\\/]|\bkit\.adg$|\bkit\b)/i.test(combined) && !/audio\s*effect/i.test(combined)) {
    return "drum_kit";
  }
  if (/(audio\s*effect|reverb|delay|filter|\beq\b|compressor|saturator|master|effect\s*rack|fx\s*rack|convolution)/i.test(combined)) {
    return "audio_effect";
  }
  if (/(midi\s*effect|sequencer|arpeggiator|chord|scale)/i.test(combined)) {
    return "midi_effect";
  }
  if (/(sounds[\\/]|instruments[\\/]|piano|string|cello|violin|viola|flute|woodwind|brass|guitar|bass|synth|pad|lead|keys|drone|reel|granular|sampler|simpler|orchestral)/i.test(combined)) {
    return "instrument";
  }
  return "other";
}

function scanFactoryPacks(
  packsRootDir: string,
  kitsOut: IndexedDrumKit[],
  presetsOut: IndexedPreset[],
  maxPresets = 8000,
): void {
  const seenKitPaths = new Set(kitsOut.map((k) => k.path));
  const skipDirs = new Set(["lessons", "ableton project info", "samples"]);

  for (const packEntry of safeReaddir(packsRootDir)) {
    if (presetsOut.length >= maxPresets) break;
    if (!packEntry.isDirectory() || packEntry.name.startsWith(".")) continue;
    const packName = packEntry.name;
    const packDir = path.join(packsRootDir, packName);
    const stack: Array<{ dir: string; depth: number }> = [{ dir: packDir, depth: 0 }];

    while (stack.length > 0 && presetsOut.length < maxPresets) {
      const curr = stack.pop()!;
      for (const entry of safeReaddir(curr.dir)) {
        if (presetsOut.length >= maxPresets) break;
        const full = path.join(curr.dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name.startsWith(".") || skipDirs.has(entry.name.toLowerCase())) continue;
          if (curr.depth < 6) {
            stack.push({ dir: full, depth: curr.depth + 1 });
          }
          continue;
        }
        if (!entry.isFile()) continue;
        const lower = entry.name.toLowerCase();
        if (!lower.endsWith(".adg") && !lower.endsWith(".adv")) continue;

        const ext: ".adg" | ".adv" = lower.endsWith(".adg") ? ".adg" : ".adv";
        const name = entry.name.slice(0, -4);
        const relPath = path.relative(packDir, full);
        const rawDir = path.dirname(relPath);
        const category = rawDir && rawDir !== "." ? rawDir : "General";
        const kind = inferPresetKind(relPath, entry.name);

        presetsOut.push({
          name,
          pack: packName,
          kind,
          category,
          source: "factory_packs",
          path: full,
          ext,
        });

        if (kind === "drum_kit" && ext === ".adg" && !seenKitPaths.has(full)) {
          let pads: KitPad[] = [];
          try {
            pads = parseDrumKitAdg(full, packDir);
          } catch {
            pads = [];
          }
          const slug = `${packName}-${name}`
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, "-")
            .replace(/^-+|-+$/g, "");
          seenKitPaths.add(full);
          kitsOut.push({
            name,
            slug,
            source: "factory_packs",
            pack: packName,
            category: `${packName}/${category}`,
            path: full,
            pads,
          });
        }
      }
    }
  }
}

export function inferPluginRole(name: string, vendorOrPath = ""): PluginRole {
  const hay = `${name} ${vendorOrPath}`.toLowerCase();
  if (/(scaler|cthulhu|captain\s*chords|\barp\b|sequencer|midi\s*fx|chord\s*gen)/i.test(hay)) {
    return "midi_effect";
  }
  if (
    /(pro-?q|pro-?l|pro-?c|pro-?r|pro-?mb|valhalla|fabfilter|soundtoys|decapitator|echoboy|rc-?20|shaperbox|ozone|neutron|gullfoss|soothe|\bott\b|thermal|portal|compressor|reverb|delay|echo|\beq\b|equalizer|limiter|clipper|saturat|distort|chorus|phaser|flanger|panner|\bpan\b|renderer|spatial|binaural|filter|transient|de-?esser|maximizer|channel\s*strip|tape|console|preamp|amp|cab|\bir\b|convol|widener|imager|utility|meter|\basaf\b)/i.test(
      hay,
    )
  ) {
    return "audio_effect";
  }
  if (
    /(serum|vital|diva|omnisphere|kontakt|pigments|massive|keyscape|spitfire|pianoteq|analog\s*lab|sylenth|spire|nexus|phase\s*plant|zebra|trilian|monark|fm8|absynth|reaktor|synth|piano|organ|strings|brass|cello|guitar|bass|drum\s*machine|sampler|\bxo\b|atlas|addictive\s*drums|superior\s*drummer|battery|arcade|arturia|korg|roland)/i.test(
      hay,
    )
  ) {
    return "instrument";
  }
  return "unknown";
}

function scanPresetDir(
  rootDir: string,
  source: IndexedPreset["source"],
  packLabel: string,
  forcedKind: PackPresetKind | null,
  presetsOut: IndexedPreset[],
  maxPresets = 8000,
  maxDepth = 4,
): void {
  const stack: Array<{ dir: string; depth: number }> = [{ dir: rootDir, depth: 0 }];
  while (stack.length > 0 && presetsOut.length < maxPresets) {
    const curr = stack.pop()!;
    for (const entry of safeReaddir(curr.dir)) {
      if (presetsOut.length >= maxPresets) break;
      const full = path.join(curr.dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name.startsWith(".")) continue;
        if (curr.depth < maxDepth) {
          stack.push({ dir: full, depth: curr.depth + 1 });
        }
        continue;
      }
      if (!entry.isFile()) continue;
      const lower = entry.name.toLowerCase();
      if (!lower.endsWith(".adg") && !lower.endsWith(".adv")) continue;
      const ext: ".adg" | ".adv" = lower.endsWith(".adg") ? ".adg" : ".adv";
      const name = entry.name.slice(0, -4);
      const relPath = path.relative(rootDir, full);
      const rawDir = path.dirname(relPath);
      const category = rawDir && rawDir !== "." ? rawDir : "General";
      const kind = forcedKind ?? inferPresetKind(relPath, entry.name);
      presetsOut.push({
        name,
        pack: packLabel,
        kind,
        category,
        source,
        path: full,
        ext,
      });
    }
  }
}

function scanPluginsDir(
  rootDir: string,
  ext: ".vst3" | ".component" | ".vst",
  format: "vst3" | "au" | "vst2",
  out: IndexedPlugin[],
  seen: Set<string>,
  maxDepth = 3,
): void {
  const stack: Array<{ dir: string; depth: number; vendor: string }> = [{ dir: rootDir, depth: 0, vendor: "" }];
  while (stack.length > 0) {
    const curr = stack.pop()!;
    for (const entry of safeReaddir(curr.dir)) {
      if (entry.name.startsWith(".")) continue;
      const full = path.join(curr.dir, entry.name);
      if (entry.name.toLowerCase().endsWith(ext)) {
        const name = entry.name.slice(0, -ext.length);
        const key = `${format}:${name.toLowerCase()}`;
        if (!seen.has(key)) {
          seen.add(key);
          out.push({
            name,
            format,
            role: inferPluginRole(name, curr.vendor || full),
            ...(curr.vendor ? { vendor: curr.vendor } : {}),
            path: full,
          });
        }
        // Never descend inside .vst3/.component/.vst bundle directories
        continue;
      }
      if (entry.isDirectory() && curr.depth < maxDepth) {
        const nextVendor = curr.vendor ? `${curr.vendor}/${entry.name}` : entry.name;
        stack.push({ dir: full, depth: curr.depth + 1, vendor: nextVendor });
      }
    }
  }
}

export function scanLocalLibrary(opts?: {
  extraSampleDirs?: string[];
  maxSamples?: number;
  homeDir?: string;
}): LibraryIndex {
  const home = opts?.homeDir ?? os.homedir();
  const maxSamples = Math.max(100, opts?.maxSamples ?? 15_000);
  const coreLibraryDir = getCoreLibraryDir();
  const coreKitsDir = getDrumKitsDir();

  const kits: IndexedDrumKit[] = [];
  if (coreLibraryDir && coreKitsDir) {
    scanAdgKitsInDir(coreKitsDir, coreLibraryDir, "core_library", kits);
  }
  const userKitsDir = path.join(home, "Music", "Ableton", "User Library", "Presets", "Instruments", "Drum Rack");
  if (coreLibraryDir) {
    scanAdgKitsInDir(userKitsDir, coreLibraryDir, "user_library", kits);
  }
  const presets: IndexedPreset[] = [];
  scanFactoryPacks(path.join(home, "Music", "Ableton", "Factory Packs"), kits, presets);
  if (coreLibraryDir) {
    scanPresetDir(path.join(coreLibraryDir, "Racks", "Audio Effect Racks"), "core_library", "Core Library", "audio_effect", presets);
    scanPresetDir(path.join(coreLibraryDir, "Racks", "MIDI Effect Racks"), "core_library", "Core Library", "midi_effect", presets);
  }
  const userPresetsBase = path.join(home, "Music", "Ableton", "User Library", "Presets");
  scanPresetDir(path.join(userPresetsBase, "Audio Effects"), "user_library", "User Library", "audio_effect", presets);
  scanPresetDir(path.join(userPresetsBase, "MIDI Effects"), "user_library", "User Library", "midi_effect", presets);
  scanPresetDir(path.join(userPresetsBase, "Instruments"), "user_library", "User Library", "instrument", presets);
  kits.sort((a, b) => a.name.localeCompare(b.name));
  presets.sort((a, b) => a.pack.localeCompare(b.pack) || a.name.localeCompare(b.name));

  const samples: IndexedSample[] = [];
  const userSampleDirs: Array<{ dir: string; source: IndexedSample["source"] }> = [
    { dir: path.join(home, "Music", "Ableton", "User Library", "Samples"), source: "user_library" },
    { dir: path.join(home, "Music", "Ableton", "Factory Packs"), source: "factory_packs" },
    { dir: path.join(home, "Splice"), source: "splice" },
    { dir: path.join(home, "Splice Sounds"), source: "splice" },
  ];
  for (const extra of opts?.extraSampleDirs ?? []) {
    if (extra.trim()) {
      userSampleDirs.push({ dir: path.resolve(extra.trim()), source: "custom" });
    }
  }
  for (const sDir of userSampleDirs) {
    if (samples.length >= maxSamples) break;
    walkAudioFiles(sDir.dir, sDir.source, samples, maxSamples, 6);
  }
  if (coreLibraryDir && samples.length < maxSamples) {
    const oneShots = path.join(coreLibraryDir, "Samples", "One Shots");
    walkAudioFiles(oneShots, "core_library", samples, maxSamples, 5);
    if (samples.length < maxSamples) {
      walkAudioFiles(path.join(coreLibraryDir, "Samples", "Loops"), "core_library", samples, maxSamples, 4);
    }
  }

  const plugins: IndexedPlugin[] = [];
  const seenPlugins = new Set<string>();
  if (process.platform === "darwin") {
    scanPluginsDir("/Library/Audio/Plug-Ins/VST3", ".vst3", "vst3", plugins, seenPlugins);
    scanPluginsDir(path.join(home, "Library", "Audio", "Plug-Ins", "VST3"), ".vst3", "vst3", plugins, seenPlugins);
    scanPluginsDir("/Library/Audio/Plug-Ins/Components", ".component", "au", plugins, seenPlugins);
    scanPluginsDir(path.join(home, "Library", "Audio", "Plug-Ins", "Components"), ".component", "au", plugins, seenPlugins);
    scanPluginsDir("/Library/Audio/Plug-Ins/VST", ".vst", "vst2", plugins, seenPlugins);
    scanPluginsDir(path.join(home, "Library", "Audio", "Plug-Ins", "VST"), ".vst", "vst2", plugins, seenPlugins);
  } else if (process.platform === "win32") {
    scanPluginsDir("C:\\Program Files\\Common Files\\VST3", ".vst3", "vst3", plugins, seenPlugins);
    scanPluginsDir("C:\\Program Files\\VSTPlugins", ".dll" as ".vst", "vst2", plugins, seenPlugins);
    scanPluginsDir("C:\\Program Files\\Steinberg\\VSTPlugins", ".dll" as ".vst", "vst2", plugins, seenPlugins);
  }
  plugins.sort((a, b) => a.name.localeCompare(b.name) || a.format.localeCompare(b.format));

  return {
    version: 1,
    scannedAt: new Date().toISOString(),
    coreLibraryDir,
    kits,
    presets,
    samples,
    plugins,
  };
}

export function getLibraryIndexPath(storageDir: string): string {
  return assertPathInside(storageDir, "library-index.json");
}

export function saveLibraryIndex(storageDir: string, index: LibraryIndex): string {
  fs.mkdirSync(storageDir, { recursive: true, mode: 0o700 });
  const filePath = getLibraryIndexPath(storageDir);
  writeFileAtomic(filePath, JSON.stringify(index), 0o600);
  return filePath;
}

export function syncLibraryIndexToAbletonData(index: LibraryIndex, homeDir = os.homedir()): string[] {
  const candidates =
    process.platform === "darwin"
      ? [path.join(homeDir, "Library", "Application Support", "Ableton", "Extensions Data", "samarth-mahendra.cadence")]
      : process.platform === "win32"
        ? [path.join(homeDir, "AppData", "Roaming", "Ableton", "Extensions Data", "samarth-mahendra.cadence")]
        : [];
  const written: string[] = [];
  for (const dir of candidates) {
    try {
      if (fs.existsSync(dir)) {
        written.push(saveLibraryIndex(dir, index));
      }
    } catch {
      // Ignore if unable to write Ableton Extensions Data folder
    }
  }
  return written;
}

export function loadLibraryIndex(storageDir: string, extraSampleDirs?: string[]): LibraryIndex {
  const indexPath = getLibraryIndexPath(storageDir);
  try {
    if (fs.existsSync(indexPath)) {
      const parsed = JSON.parse(fs.readFileSync(indexPath, "utf8")) as Partial<LibraryIndex>;
      if (parsed && Array.isArray(parsed.kits) && Array.isArray(parsed.samples)) {
        return {
          version: 1,
          scannedAt: parsed.scannedAt ?? "",
          coreLibraryDir: parsed.coreLibraryDir ?? null,
          kits: parsed.kits,
          presets: Array.isArray(parsed.presets) ? parsed.presets : [],
          samples: parsed.samples,
          plugins: Array.isArray(parsed.plugins) ? parsed.plugins : [],
        };
      }
    }
  } catch {
    // Fall through to direct scan attempt if not in sandbox
  }

  // Fallback direct scan (works outside Ableton's node --permission sandbox)
  const scanned = scanLocalLibrary({ extraSampleDirs });
  if (scanned.kits.length > 0 || scanned.samples.length > 0 || scanned.plugins.length > 0) {
    try {
      saveLibraryIndex(storageDir, scanned);
    } catch {
      // Non-fatal inside read-only storage
    }
  }
  return scanned;
}

function tokenizeQuery(q?: string): string[] {
  return (q ?? "")
    .toLowerCase()
    .split(/[\s,_-]+/)
    .map((t) => t.trim())
    .filter(Boolean);
}

export function searchDrumKits(index: LibraryIndex, query = "", limit = 30): IndexedDrumKit[] {
  const tokens = tokenizeQuery(query);
  const filtered =
    tokens.length === 0
      ? index.kits
      : index.kits.filter((k) => {
          const hay = `${k.name} ${k.pack ?? ""} ${k.category} ${k.pads.map((p) => p.label).join(" ")}`.toLowerCase();
          return tokens.every((t) => hay.includes(t));
        });
  return filtered.slice(0, Math.max(1, limit));
}

export function searchPresets(
  index: LibraryIndex,
  query = "",
  opts?: { kind?: string; pack?: string; limit?: number },
): IndexedPreset[] {
  const all = Array.isArray(index.presets) ? index.presets : [];
  const tokens = tokenizeQuery(query);
  const kind = opts?.kind?.trim().toLowerCase();
  const packNeedle = opts?.pack?.trim().toLowerCase();
  const limit = Math.max(1, opts?.limit ?? 25);

  const scored: Array<{ preset: IndexedPreset; score: number }> = [];
  for (const p of all) {
    if (kind && kind !== "all" && p.kind !== kind) continue;
    if (packNeedle && !p.pack.toLowerCase().includes(packNeedle)) continue;
    if (tokens.length === 0) {
      scored.push({ preset: p, score: 1 });
      continue;
    }
    const nameLower = p.name.toLowerCase();
    const hay = `${nameLower} ${p.pack.toLowerCase()} ${p.category.toLowerCase()} ${p.kind}`;
    if (!tokens.every((t) => hay.includes(t))) continue;
    const allInName = tokens.every((t) => nameLower.includes(t));
    const anyInName = tokens.some((t) => nameLower.includes(t));
    scored.push({ preset: p, score: allInName ? 3 : anyInName ? 2 : 1 });
  }

  scored.sort((a, b) => b.score - a.score || a.preset.name.localeCompare(b.preset.name));
  return scored.slice(0, limit).map((s) => s.preset);
}

export function searchSamples(
  index: LibraryIndex,
  query = "",
  category?: string,
  limit = 40,
): IndexedSample[] {
  const tokens = tokenizeQuery(query);
  const cat = category?.trim().toLowerCase();
  const filtered = index.samples.filter((s) => {
    if (cat && cat !== "all" && s.category !== cat) return false;
    if (tokens.length === 0) return true;
    const hay = `${s.name} ${s.category} ${s.source} ${s.path}`.toLowerCase();
    return tokens.every((t) => hay.includes(t));
  });
  return filtered.slice(0, Math.max(1, limit));
}

export function searchPlugins(
  index: LibraryIndex,
  query = "",
  format?: "vst3" | "au" | "vst2" | "browser",
  limit = 40,
  role?: PluginRole | "all",
): IndexedPlugin[] {
  const tokens = tokenizeQuery(query);
  const filtered = index.plugins.filter((p) => {
    if (format && p.format !== format) return false;
    const effRole = p.role ?? inferPluginRole(p.name, p.vendor ?? p.path);
    if (role && role !== "all" && effRole !== role) return false;
    if (tokens.length === 0) return true;
    const hay = `${p.name} ${p.vendor ?? ""} ${p.format} ${effRole}`.toLowerCase();
    return tokens.every((t) => hay.includes(t));
  });
  return filtered.slice(0, Math.max(1, limit));
}

export function isLibraryIndexStale(index: LibraryIndex, maxAgeMs = 7 * 24 * 60 * 60 * 1000): boolean {
  if (!index.scannedAt) return true;
  if (index.plugins.length === 0 && (index.presets?.length ?? 0) === 0 && index.kits.length === 0) {
    return true;
  }
  const ts = Date.parse(index.scannedAt);
  if (!Number.isFinite(ts)) return true;
  return Date.now() - ts > maxAgeMs;
}

export function mergeBrowserInventoryIntoIndex(base: LibraryIndex, inv: BrowserInventorySnapshot): LibraryIndex {
  const plugins = [...base.plugins];
  const seenPluginNames = new Set(plugins.map((p) => p.name.toLowerCase()));
  for (const item of inv.plugins ?? []) {
    const cleanName = item.name.trim();
    if (!cleanName || seenPluginNames.has(cleanName.toLowerCase())) continue;
    const folderLower = item.folder.toLowerCase();
    const format: IndexedPlugin["format"] = folderLower.includes("vst3")
      ? "vst3"
      : folderLower.includes("audio units") || folderLower.includes("au")
        ? "au"
        : folderLower.includes("vst")
          ? "vst2"
          : "browser";
    seenPluginNames.add(cleanName.toLowerCase());
    plugins.push({
      name: cleanName,
      format,
      role: inferPluginRole(cleanName, item.folder),
      ...(item.folder ? { vendor: item.folder } : {}),
      path: `browser://plugins/${item.folder ? `${item.folder}/` : ""}${cleanName}`,
    });
  }
  plugins.sort((a, b) => a.name.localeCompare(b.name) || a.format.localeCompare(b.format));

  const presets = [...(base.presets ?? [])];
  const seenPresetKeys = new Set(presets.map((p) => `${p.kind}:${p.name.toLowerCase()}`));
  const addPresets = (items: BrowserInventoryItem[] | undefined, kind: PackPresetKind, defaultPack: string) => {
    for (const item of items ?? []) {
      const cleanName = item.name.replace(/\.(adg|adv)$/i, "").trim();
      if (!cleanName) continue;
      const effKind = kind === "other" ? inferPresetKind(item.folder, item.name) : kind;
      const key = `${effKind}:${cleanName.toLowerCase()}`;
      if (seenPresetKeys.has(key)) continue;
      seenPresetKeys.add(key);
      const packName = item.folder.split("/").filter(Boolean)[0] || defaultPack;
      presets.push({
        name: cleanName,
        pack: packName,
        kind: effKind,
        category: item.folder || "Live Browser",
        source: defaultPack === "Factory Packs" ? "factory_packs" : "core_library",
        path: `browser://${defaultPack.toLowerCase().replace(/\s+/g, "_")}/${cleanName}`,
        ext: item.name.toLowerCase().endsWith(".adv") ? ".adv" : ".adg",
      });
    }
  };
  addPresets(inv.audio_effects, "audio_effect", "Audio Effects");
  addPresets(inv.midi_effects, "midi_effect", "MIDI Effects");
  addPresets(inv.instruments, "instrument", "Instruments");
  addPresets(inv.packs, "other", "Factory Packs");
  presets.sort((a, b) => a.pack.localeCompare(b.pack) || a.name.localeCompare(b.name));

  const kits = [...base.kits];
  const seenKitNames = new Set(kits.map((k) => k.name.toLowerCase()));
  for (const item of inv.drums ?? []) {
    const cleanName = item.name.replace(/\.adg$/i, "").trim();
    if (!cleanName || seenKitNames.has(cleanName.toLowerCase())) continue;
    seenKitNames.add(cleanName.toLowerCase());
    kits.push({
      name: cleanName,
      slug: cleanName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, ""),
      source: "factory_packs",
      pack: item.folder.split("/").filter(Boolean)[0] || "Live Browser",
      category: item.folder || "Drums",
      path: `browser://drums/${cleanName}`,
      pads: [],
    });
  }
  kits.sort((a, b) => a.name.localeCompare(b.name));

  return {
    ...base,
    scannedAt: new Date().toISOString(),
    syncedFromLiveBrowser: true,
    kits,
    presets,
    plugins,
  };
}

export async function rescanLibrary(opts: {
  storageDir: string;
  extraSampleDirs?: string[];
  homeDir?: string;
  osc?: {
    isEnabled(): boolean;
    getBrowserInventory?: (category: string, limit?: number) => Promise<BrowserInventoryItem[]>;
  };
  syncAbletonData?: boolean;
}): Promise<{
  index: LibraryIndex;
  savedPath: string;
  syncedPaths: string[];
  usedLiveBrowser: boolean;
}> {
  let existing: LibraryIndex | null = null;
  try {
    const p = getLibraryIndexPath(opts.storageDir);
    if (fs.existsSync(p)) {
      const parsed = JSON.parse(fs.readFileSync(p, "utf8")) as Partial<LibraryIndex>;
      if (parsed && Array.isArray(parsed.kits) && Array.isArray(parsed.samples)) {
        existing = {
          version: 1,
          scannedAt: parsed.scannedAt ?? "",
          syncedFromLiveBrowser: Boolean(parsed.syncedFromLiveBrowser),
          coreLibraryDir: parsed.coreLibraryDir ?? null,
          kits: parsed.kits,
          presets: Array.isArray(parsed.presets) ? parsed.presets : [],
          samples: parsed.samples,
          plugins: Array.isArray(parsed.plugins) ? parsed.plugins : [],
        };
      }
    }
  } catch {
    existing = null;
  }

  let base: LibraryIndex;
  try {
    const disk = scanLocalLibrary({ extraSampleDirs: opts.extraSampleDirs, homeDir: opts.homeDir });
    const diskEmpty =
      disk.kits.length === 0 && (disk.presets?.length ?? 0) === 0 && disk.samples.length === 0 && disk.plugins.length === 0;
    base = diskEmpty && existing ? { ...existing, scannedAt: new Date().toISOString() } : disk;
  } catch {
    base = existing ?? {
      version: 1,
      scannedAt: new Date().toISOString(),
      coreLibraryDir: null,
      kits: [],
      presets: [],
      samples: [],
      plugins: [],
    };
  }

  let usedLiveBrowser = false;
  if (opts.osc?.isEnabled() && typeof opts.osc.getBrowserInventory === "function") {
    const cats = ["plugins", "audio_effects", "midi_effects", "instruments", "drums", "packs"] as const;
    const settled = await Promise.allSettled(cats.map((c) => opts.osc!.getBrowserInventory!(c, 150)));
    const inv: BrowserInventorySnapshot = {};
    let totalFound = 0;
    cats.forEach((cat, idx) => {
      const r = settled[idx];
      if (r && r.status === "fulfilled" && r.value.length > 0) {
        inv[cat] = r.value;
        totalFound += r.value.length;
      }
    });
    if (totalFound > 0) {
      base = mergeBrowserInventoryIntoIndex(base, inv);
      usedLiveBrowser = true;
    }
  }

  const savedPath = saveLibraryIndex(opts.storageDir, base);
  const syncedPaths = opts.syncAbletonData ? syncLibraryIndexToAbletonData(base, opts.homeDir) : [];
  return { index: base, savedPath, syncedPaths, usedLiveBrowser };
}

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
  source: "core_library" | "user_library";
  category: string;
  path: string;
  pads: KitPad[];
}

export interface IndexedSample {
  name: string;
  category: SampleCategory;
  source: "core_library" | "user_library" | "factory_packs" | "splice" | "custom";
  path: string;
}

export interface IndexedPlugin {
  name: string;
  format: "vst3" | "au";
  path: string;
}

export interface LibraryIndex {
  version: 1;
  scannedAt: string;
  coreLibraryDir: string | null;
  kits: IndexedDrumKit[];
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

function scanPluginsDir(dir: string, ext: ".vst3" | ".component", format: "vst3" | "au", out: IndexedPlugin[]): void {
  for (const entry of safeReaddir(dir)) {
    if (entry.name.toLowerCase().endsWith(ext)) {
      out.push({
        name: entry.name.slice(0, -ext.length),
        format,
        path: path.join(dir, entry.name),
      });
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
  kits.sort((a, b) => a.name.localeCompare(b.name));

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
  if (process.platform === "darwin") {
    scanPluginsDir("/Library/Audio/Plug-Ins/VST3", ".vst3", "vst3", plugins);
    scanPluginsDir(path.join(home, "Library", "Audio", "Plug-Ins", "VST3"), ".vst3", "vst3", plugins);
    scanPluginsDir("/Library/Audio/Plug-Ins/Components", ".component", "au", plugins);
    scanPluginsDir(path.join(home, "Library", "Audio", "Plug-Ins", "Components"), ".component", "au", plugins);
  } else if (process.platform === "win32") {
    scanPluginsDir("C:\\Program Files\\Common Files\\VST3", ".vst3", "vst3", plugins);
  }
  plugins.sort((a, b) => a.name.localeCompare(b.name) || a.format.localeCompare(b.format));

  return {
    version: 1,
    scannedAt: new Date().toISOString(),
    coreLibraryDir,
    kits,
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
          const hay = `${k.name} ${k.category} ${k.pads.map((p) => p.label).join(" ")}`.toLowerCase();
          return tokens.every((t) => hay.includes(t));
        });
  return filtered.slice(0, Math.max(1, limit));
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
  format?: "vst3" | "au",
  limit = 40,
): IndexedPlugin[] {
  const tokens = tokenizeQuery(query);
  const filtered = index.plugins.filter((p) => {
    if (format && p.format !== format) return false;
    if (tokens.length === 0) return true;
    const hay = `${p.name} ${p.format}`.toLowerCase();
    return tokens.every((t) => hay.includes(t));
  });
  return filtered.slice(0, Math.max(1, limit));
}

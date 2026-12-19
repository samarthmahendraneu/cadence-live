import * as fs from "node:fs";
import * as path from "node:path";
import * as zlib from "node:zlib";
import { assertPathInside } from "../core/security.js";
import type { LiveDevice, LiveTrack } from "./adapter.js";
import { findDrumRack } from "./context-builder.js";

export interface KitPad {
  note: number;
  samplePath: string;
  label: string;
}

export function getCoreLibraryDir(env: NodeJS.ProcessEnv = process.env): string | null {
  const candidates: string[] = [];
  const hostPath = env.EXTENSION_HOST_PATH ?? "";
  const macMatch = hostPath.match(/^(.*\.app)(?:\/|$)/);
  if (macMatch) {
    candidates.push(path.join(macMatch[1]!, "Contents", "App-Resources", "Core Library"));
  }
  const winMatch = hostPath.match(/^([A-Za-z]:[\\/].*?[\\/]Live[^\\/]*)(?:[\\/]|$)/i);
  if (winMatch) {
    candidates.push(path.join(winMatch[1]!, "Resources", "Core Library"));
  }

  for (const app of ["Ableton Live 12 Suite", "Ableton Live 12 Beta", "Ableton Live 12 Standard", "Ableton Live 12 Intro"]) {
    candidates.push(`/Applications/${app}.app/Contents/App-Resources/Core Library`);
  }
  for (const winEdition of ["Live 12 Suite", "Live 12 Beta", "Live 12 Standard", "Live 12 Intro"]) {
    candidates.push(`C:\\ProgramData\\Ableton\\${winEdition}\\Resources\\Core Library`);
  }

  for (const dir of candidates) {
    try {
      if (fs.existsSync(dir)) return dir;
    } catch {
      // ignore restricted filesystem locations
    }
  }
  return null;
}

export function getCoreDrumSamplesDir(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.DRUM_SAMPLES_DIR) {
    try {
      if (fs.existsSync(env.DRUM_SAMPLES_DIR)) return env.DRUM_SAMPLES_DIR;
    } catch {
      // ignore
    }
  }
  const core = getCoreLibraryDir(env);
  if (!core) return null;
  const dir = path.join(core, "Samples", "One Shots", "Drums");
  try {
    return fs.existsSync(dir) ? dir : null;
  } catch {
    return null;
  }
}

export function getDrumKitsDir(env: NodeJS.ProcessEnv = process.env): string | null {
  const core = getCoreLibraryDir(env);
  if (!core) return null;
  const dir = path.join(core, "Racks", "Drum Racks");
  try {
    return fs.existsSync(dir) ? dir : null;
  } catch {
    return null;
  }
}

function decodeXmlEntities(s: string): string {
  return s
    .replace(/&amp;/g, "&")
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");
}

/**
 * Parse a gzipped Ableton Drum Rack preset (.adg) safely, enforcing strict path
 * containment inside `coreLibDir` so crafted XML paths cannot escape Core Library.
 */
export function parseDrumKitAdg(kitPath: string, coreLibDir: string): KitPad[] {
  const xml = zlib.gunzipSync(fs.readFileSync(kitPath)).toString("utf8");
  const pads: KitPad[] = [];
  const seen = new Set<number>();

  for (const block of xml.split("<DrumBranchPreset").slice(1)) {
    const noteMatch = block.match(/<ReceivingNote Value="(\d+)"/);
    const pathMatch =
      block.match(/Core Library\/(Samples\/[^"]*\.(?:wav|aif|aiff|flac))"/i) ??
      block.match(/<RelativePath\s+Value="([^"]+\.(?:wav|aif|aiff|flac))"/i);
    if (!noteMatch || !pathMatch) continue;

    const note = 128 - parseInt(noteMatch[1]!, 10);
    if (note < 0 || note > 127 || seen.has(note)) continue;

    const rel = decodeXmlEntities(pathMatch[1]!);
    let safeLocal: string;
    try {
      safeLocal = assertPathInside(coreLibDir, rel);
      if (!fs.existsSync(safeLocal)) continue;
    } catch {
      continue; // reject traversal or missing file
    }

    seen.add(note);
    pads.push({
      note,
      samplePath: safeLocal,
      label: path.basename(safeLocal).replace(/\.[^.]+$/, ""),
    });
  }

  return pads.sort((a, b) => a.note - b.note);
}

export async function buildPadsIntoRack(
  track: LiveTrack,
  pads: KitPad[],
  onProgress?: (label: string) => void,
): Promise<string[]> {
  let drumRack: LiveDevice | null = findDrumRack(track.devices);
  if (!drumRack) {
    onProgress?.("Inserting Drum Rack…");
    await track.insertDevice("Drum Rack", 0);
    drumRack = findDrumRack(track.devices);
    if (!drumRack) return ["FAILED: could not insert a Drum Rack on this track."];
  }

  const lines: string[] = [];
  for (const pad of pads) {
    try {
      onProgress?.(`Loading "${pad.label}" onto pad ${pad.note}…`);
      if (!drumRack.insertChain || !drumRack.chains) {
        lines.push(`FAILED pad ${pad.note}: DrumRack does not support chains`);
        continue;
      }
      const chain = await drumRack.insertChain(drumRack.chains.length);
      chain.receivingNote = Math.max(0, Math.min(127, Math.round(pad.note)));
      const simpler = await chain.insertDevice("Simpler", 0);
      if (simpler.kind === "simpler" && simpler.replaceSample) {
        await simpler.replaceSample(pad.samplePath);
        lines.push(`Pad ${pad.note}: "${pad.label}"`);
      } else {
        lines.push(`FAILED pad ${pad.note}: inserted device is not a Simpler`);
      }
    } catch (err) {
      lines.push(`FAILED pad ${pad.note}: ${(err as Error).message}`);
    }
  }
  return lines;
}

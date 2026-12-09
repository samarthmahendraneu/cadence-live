import * as fs from "node:fs";
import * as path from "node:path";
import { writeFileAtomic } from "../security.js";

const MAX_PROFILE_BYTES = 8 * 1024;

export const DEFAULT_PRODUCER_TEMPLATE = `# PRODUCER.md — Studio Taste & Project Memory

Cadence automatically injects this file into every agent session and generation turn.
Edit it to match your sound, mix targets, and studio conventions.

## Sonic Identity
- Primary genres: Electronic, Indie-Electronic, Deep House, Hip-Hop
- Tempo range: 90–132 BPM
- Preferred scales: Minor, Dorian, Harmonic Minor

## Arrangement & MIDI Rules
- Leave intentional phrase breathing room (rests on bar boundaries or vocal phrases).
- Keep bass locked tightly to kick transients; reserve sub (< 80 Hz) for mono bass + kick.
- Use subtle micro-timing and velocity dynamics rather than quantized machine-gun hits.

## Instrument & FX Preferences
- Synths: Drift (warm analog leads/basses), Wavetable (evolving pads/reese)
- Drums: 909/808 Drum Rack kits with ghost snares and swung closed hats
- Mix headroom target: -6 dBFS peak before master limiter, -14 LUFS reference preview
`;

export interface ProducerProfile {
  globalPath: string;
  projectPath: string | null;
  content: string;
  hasProfile: boolean;
}

function readBoundedMarkdown(filePath: string): string | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, "utf8").trim();
    if (!raw) return null;
    const buf = Buffer.from(raw, "utf8");
    if (buf.length <= MAX_PROFILE_BYTES) return raw;
    return buf.subarray(0, MAX_PROFILE_BYTES).toString("utf8") + "\n\n[Truncated at 8 KB limit]";
  } catch {
    return null;
  }
}

export function loadProducerProfile(storageDir: string, projectDir?: string): ProducerProfile {
  const globalPath = path.join(storageDir, "PRODUCER.md");
  const candidateProjectPath = projectDir ? path.join(projectDir, "PRODUCER.md") : null;
  const projectPath =
    candidateProjectPath && path.resolve(candidateProjectPath) !== path.resolve(globalPath)
      ? candidateProjectPath
      : null;

  const globalContent = readBoundedMarkdown(globalPath);
  const projectContent = projectPath ? readBoundedMarkdown(projectPath) : null;

  const sections: string[] = [];
  if (globalContent) sections.push(globalContent);
  if (projectContent) sections.push(`## Project Override (${projectPath})\n\n${projectContent}`);

  let combined = sections.join("\n\n---\n\n");
  const combinedBuf = Buffer.from(combined, "utf8");
  if (combinedBuf.length > MAX_PROFILE_BYTES) {
    combined = combinedBuf.subarray(0, MAX_PROFILE_BYTES).toString("utf8") + "\n\n[Truncated at 8 KB limit]";
  }

  return {
    globalPath,
    projectPath: projectContent ? projectPath : null,
    content: combined,
    hasProfile: Boolean(globalContent || projectContent),
  };
}

export function initProducerProfile(
  storageDir: string,
  template: string = DEFAULT_PRODUCER_TEMPLATE,
  overwrite = false,
): { path: string; created: boolean; content: string } {
  fs.mkdirSync(storageDir, { recursive: true, mode: 0o700 });
  const targetPath = path.join(storageDir, "PRODUCER.md");
  if (fs.existsSync(targetPath) && !overwrite) {
    const existing = fs.readFileSync(targetPath, "utf8");
    return { path: targetPath, created: false, content: existing };
  }
  const normalized = template.endsWith("\n") ? template : `${template}\n`;
  writeFileAtomic(targetPath, normalized, 0o600);
  return { path: targetPath, created: true, content: normalized };
}

export function saveProducerProfile(storageDir: string, content: string): { path: string; bytes: number } {
  const trimmed = content.trim();
  const buf = Buffer.from(trimmed, "utf8");
  if (buf.length > MAX_PROFILE_BYTES) {
    throw new Error(`PRODUCER.md exceeds maximum size of ${MAX_PROFILE_BYTES} bytes`);
  }
  fs.mkdirSync(storageDir, { recursive: true, mode: 0o700 });
  const targetPath = path.join(storageDir, "PRODUCER.md");
  const out = trimmed ? `${trimmed}\n` : "";
  writeFileAtomic(targetPath, out, 0o600);
  return { path: targetPath, bytes: Buffer.byteLength(out, "utf8") };
}

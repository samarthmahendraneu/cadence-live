import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { assertPathInside, writeFileAtomic } from "../security.js";
import type { MidiNote, TimeSignature } from "../music/theory.js";

export interface ClipStateSnapshot {
  handleId?: string;
  name: string;
  startTime: number;
  duration: number;
  color: number;
  looping: boolean;
  muted: boolean;
  notes: MidiNote[];
}

export interface DeviceParamSnapshot {
  name: string;
  value: number;
}

export interface DeviceSnapshot {
  handleId?: string;
  name: string;
  params: DeviceParamSnapshot[];
}

export interface MixerSnapshot {
  volume: number;
  panning: number;
  sends: number[];
}

export interface SessionSlotSnapshot {
  slotIndex: number;
  clip: ClipStateSnapshot | null;
}

export interface TrackStateSnapshot {
  handleId: string;
  group?: "regular" | "return" | "main";
  name: string;
  kind: "midi" | "audio" | "other";
  mute: boolean;
  solo: boolean;
  arm: boolean;
  mixer?: MixerSnapshot;
  arrangementClips: ClipStateSnapshot[];
  clipSlots?: SessionSlotSnapshot[];
  devices: DeviceSnapshot[];
}

export interface CuePointSnapshot {
  name: string;
  time: number;
}

export interface SessionSnapshot {
  id: string;
  createdAt: string;
  command: string;
  summary: string;
  tempo: number;
  timeSignature: TimeSignature;
  tracks: TrackStateSnapshot[];
  cuePoints: CuePointSnapshot[];
  sha256: string;
}

export interface SnapshotSummary {
  id: string;
  createdAt: string;
  command: string;
  summary: string;
  trackCount: number;
  clipCount: number;
}

function jsonSafeReplacer(_key: string, value: unknown): unknown {
  return typeof value === "bigint" ? Number(value) : value;
}

function computeSnapshotDigest(payload: Omit<SessionSnapshot, "sha256">): string {
  return crypto.createHash("sha256").update(JSON.stringify(payload, jsonSafeReplacer)).digest("hex");
}

export class SnapshotStore {
  readonly snapshotsDir: string;
  private readonly maxSnapshots: number;
  private lastSaveMs = 0;

  constructor(storageDir: string, maxSnapshots = 50) {
    this.snapshotsDir = path.join(storageDir, "snapshots");
    this.maxSnapshots = Math.max(1, maxSnapshots);
  }

  save(input: Omit<SessionSnapshot, "id" | "createdAt" | "sha256">): SessionSnapshot {
    fs.mkdirSync(this.snapshotsDir, { recursive: true, mode: 0o700 });
    const nowMs = Math.max(Date.now(), this.lastSaveMs + 1);
    this.lastSaveMs = nowMs;
    const createdAt = new Date(nowMs).toISOString();
    const ts = createdAt.replace(/[:.]/g, "-");
    const rand = crypto.randomBytes(3).toString("hex");
    const id = `snap_${ts}_${rand}`;

    const base: Omit<SessionSnapshot, "sha256"> = {
      id,
      createdAt,
      ...input,
    };
    const full: SessionSnapshot = {
      ...base,
      sha256: computeSnapshotDigest(base),
    };

    const filePath = assertPathInside(this.snapshotsDir, `${id}.json`);
    writeFileAtomic(filePath, JSON.stringify(full, jsonSafeReplacer, 2) + "\n", 0o600);
    this.pruneOld();
    return full;
  }

  list(): SnapshotSummary[] {
    if (!fs.existsSync(this.snapshotsDir)) return [];
    const entries = fs
      .readdirSync(this.snapshotsDir)
      .filter((f) => f.startsWith("snap_") && f.endsWith(".json"));

    const summaries: SnapshotSummary[] = [];
    for (const file of entries) {
      const id = file.replace(/\.json$/, "");
      const snap = this.get(id);
      if (!snap) continue;
      summaries.push({
        id: snap.id,
        createdAt: snap.createdAt,
        command: snap.command,
        summary: snap.summary,
        trackCount: snap.tracks.length,
        clipCount: snap.tracks.reduce((acc, t) => acc + t.arrangementClips.length, 0),
      });
    }
    return summaries.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  get(id: string): SessionSnapshot | null {
    if (!/^[A-Za-z0-9_.-]+$/.test(id)) {
      throw new Error(`Invalid snapshot id: ${id}`);
    }
    const filePath = assertPathInside(this.snapshotsDir, `${id}.json`);
    if (!fs.existsSync(filePath)) return null;

    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as SessionSnapshot;
      if (!parsed || typeof parsed !== "object" || typeof parsed.sha256 !== "string") {
        throw new Error("Malformed snapshot");
      }
      const { sha256, ...rest } = parsed;
      const expected = computeSnapshotDigest(rest);
      if (sha256 !== expected) {
        throw new Error("Checksum mismatch");
      }
      return parsed;
    } catch {
      // Quarantine corrupt snapshot so it never blocks listing or crashes restore
      const quarantine = `${filePath}.corrupt.${Date.now()}`;
      try {
        fs.renameSync(filePath, quarantine);
      } catch {
        // ignore
      }
      return null;
    }
  }

  delete(id: string): boolean {
    if (!/^[A-Za-z0-9_.-]+$/.test(id)) return false;
    const filePath = assertPathInside(this.snapshotsDir, `${id}.json`);
    if (!fs.existsSync(filePath)) return false;
    fs.unlinkSync(filePath);
    return true;
  }

  private pruneOld(): void {
    if (!fs.existsSync(this.snapshotsDir)) return;
    const entries = fs
      .readdirSync(this.snapshotsDir)
      .filter((f) => f.startsWith("snap_") && f.endsWith(".json"))
      .map((f) => {
        const full = assertPathInside(this.snapshotsDir, f);
        let createdAt = "";
        try {
          const parsed = JSON.parse(fs.readFileSync(full, "utf8")) as { createdAt?: string };
          createdAt = typeof parsed.createdAt === "string" ? parsed.createdAt : "";
        } catch {
          // treat unreadable/corrupt as oldest
        }
        return { file: f, full, createdAt };
      })
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.file.localeCompare(a.file));

    for (const stale of entries.slice(this.maxSnapshots)) {
      try {
        fs.unlinkSync(stale.full);
      } catch {
        // ignore
      }
    }
  }
}

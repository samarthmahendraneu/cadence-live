import * as fs from "node:fs";
import * as path from "node:path";
import type { LiveTrack } from "../../live/adapter.js";
import { applyDeviceParamChanges, readDeviceParamsSnapshot, type ParamChange } from "../../live/mutations.js";
import { assertPathInside, writeFileAtomic } from "../security.js";

const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export interface FxChainDeviceSpec {
  name: string;
  params: Array<{ name: string; value: number }>;
}

export interface FxChainPreset {
  slug: string;
  name: string;
  description: string;
  trackKind: "midi" | "audio" | "any";
  builtIn?: boolean;
  devices: FxChainDeviceSpec[];
  createdAt: string;
}

const BUILTIN_CHAINS: FxChainPreset[] = [
  {
    slug: "vocal-clarity",
    name: "Vocal Clarity Chain",
    description: "Clean high-pass + gentle presence air EQ Eight followed by controlled vocal Compressor.",
    trackKind: "audio",
    builtIn: true,
    createdAt: "2026-01-01T00:00:00.000Z",
    devices: [
      {
        name: "EQ Eight",
        params: [
          { name: "1 Filter On A", value: 1 },
          { name: "1 Frequency A", value: 95 },
          { name: "3 Gain A", value: 2.0 },
        ],
      },
      {
        name: "Compressor",
        params: [
          { name: "Threshold", value: -18 },
          { name: "Ratio", value: 3.2 },
          { name: "Attack", value: 10 },
          { name: "Release", value: 80 },
        ],
      },
    ],
  },
  {
    slug: "drum-bus-glue",
    name: "Drum Bus Glue",
    description: "Glue Compressor punch + subtle Saturator harmonic warmth for drums.",
    trackKind: "any",
    builtIn: true,
    createdAt: "2026-01-01T00:00:00.000Z",
    devices: [
      {
        name: "Glue Compressor",
        params: [
          { name: "Threshold", value: -12 },
          { name: "Ratio", value: 4 },
          { name: "Attack", value: 10 },
          { name: "Dry/Wet", value: 0.7 },
        ],
      },
      {
        name: "Saturator",
        params: [
          { name: "Drive", value: 3.5 },
          { name: "Dry/Wet", value: 0.35 },
        ],
      },
    ],
  },
  {
    slug: "sub-bass-carve",
    name: "Sub Bass Carve",
    description: "EQ Eight low-mid cleanup + Utility mono bass focus for 808/Sub tracks.",
    trackKind: "any",
    builtIn: true,
    createdAt: "2026-01-01T00:00:00.000Z",
    devices: [
      {
        name: "EQ Eight",
        params: [
          { name: "2 Gain A", value: -2.5 },
          { name: "4 Filter On A", value: 1 },
        ],
      },
      {
        name: "Utility",
        params: [
          { name: "Bass Mono", value: 1 },
          { name: "Bass Mono Frequency", value: 120 },
        ],
      },
    ],
  },
  {
    slug: "melodic-space",
    name: "Melodic Space",
    description: "EQ Eight low-cut + stereo Delay + clean Reverb tail for synths and plucks.",
    trackKind: "any",
    builtIn: true,
    createdAt: "2026-01-01T00:00:00.000Z",
    devices: [
      {
        name: "EQ Eight",
        params: [
          { name: "1 Filter On A", value: 1 },
          { name: "1 Frequency A", value: 160 },
        ],
      },
      {
        name: "Delay",
        params: [{ name: "Dry/Wet", value: 0.22 }],
      },
      {
        name: "Reverb",
        params: [
          { name: "Decay Time", value: 1800 },
          { name: "Dry/Wet", value: 0.2 },
        ],
      },
    ],
  },
];

export function validateChainSlug(slug: string): string {
  const clean = slug.trim().toLowerCase();
  if (!SLUG_RE.test(clean)) {
    throw new Error(`Invalid FX chain slug "${slug}". Use 1-64 lowercase alphanumeric, '-' or '_' characters.`);
  }
  return clean;
}

export class FxChainStore {
  readonly chainsDir: string;

  constructor(storageDir: string) {
    this.chainsDir = path.join(storageDir, "chains");
  }

  list(): FxChainPreset[] {
    const map = new Map<string, FxChainPreset>();
    for (const builtin of BUILTIN_CHAINS) {
      map.set(builtin.slug, builtin);
    }

    if (fs.existsSync(this.chainsDir)) {
      for (const entry of fs.readdirSync(this.chainsDir)) {
        if (!entry.endsWith(".json")) continue;
        const slug = entry.replace(/\.json$/, "");
        if (!SLUG_RE.test(slug)) continue;
        const loaded = this.get(slug);
        if (loaded) map.set(loaded.slug, loaded);
      }
    }

    return [...map.values()].sort((a, b) => a.slug.localeCompare(b.slug));
  }

  get(slug: string): FxChainPreset | null {
    const clean = slug.trim().toLowerCase();
    if (!SLUG_RE.test(clean)) return null;

    if (fs.existsSync(this.chainsDir)) {
      const filePath = assertPathInside(this.chainsDir, `${clean}.json`);
      if (fs.existsSync(filePath)) {
        try {
          const raw = fs.readFileSync(filePath, "utf8");
          const parsed = JSON.parse(raw) as FxChainPreset;
          if (parsed && typeof parsed.name === "string" && Array.isArray(parsed.devices)) {
            return { ...parsed, slug: clean, builtIn: false };
          }
        } catch {
          return null;
        }
      }
    }

    return BUILTIN_CHAINS.find((c) => c.slug === clean) ?? null;
  }

  save(input: Omit<FxChainPreset, "createdAt" | "builtIn">): FxChainPreset {
    const cleanSlug = validateChainSlug(input.slug);
    fs.mkdirSync(this.chainsDir, { recursive: true, mode: 0o700 });
    const preset: FxChainPreset = {
      slug: cleanSlug,
      name: input.name.trim() || cleanSlug,
      description: input.description.trim(),
      trackKind: input.trackKind ?? "any",
      builtIn: false,
      devices: input.devices.map((d) => ({
        name: d.name.trim(),
        params: (d.params ?? []).filter(
          (p) => typeof p.name === "string" && typeof p.value === "number" && Number.isFinite(p.value),
        ),
      })),
      createdAt: new Date().toISOString(),
    };
    const filePath = assertPathInside(this.chainsDir, `${cleanSlug}.json`);
    writeFileAtomic(filePath, JSON.stringify(preset, null, 2) + "\n", 0o600);
    return preset;
  }

  delete(slug: string): boolean {
    const clean = validateChainSlug(slug);
    if (!fs.existsSync(this.chainsDir)) return false;
    const filePath = assertPathInside(this.chainsDir, `${clean}.json`);
    if (!fs.existsSync(filePath)) return false;
    fs.unlinkSync(filePath);
    return true;
  }

  async captureTrackChain(
    track: LiveTrack,
    slug: string,
    name?: string,
    description?: string,
  ): Promise<FxChainPreset> {
    const devices: FxChainDeviceSpec[] = [];
    for (const dev of track.devices) {
      const params = await readDeviceParamsSnapshot(dev);
      devices.push({
        name: dev.name,
        params: params.map((p) => ({ name: p.name, value: p.currentValue })),
      });
    }
    return this.save({
      slug,
      name: name?.trim() || `${track.name} Chain`,
      description: description?.trim() || `Captured from track "${track.name}" (${devices.length} devices).`,
      trackKind: track.kind === "audio" ? "audio" : track.kind === "midi" ? "midi" : "any",
      devices,
    });
  }

  async applyChainToTrack(
    track: LiveTrack,
    preset: FxChainPreset,
    opts?: { clearExistingEffects?: boolean },
  ): Promise<{ insertedDevices: string[]; appliedParams: number; warnings: string[] }> {
    const warnings: string[] = [];
    const insertedDevices: string[] = [];

    if (opts?.clearExistingEffects) {
      // Remove non-instrument/non-drum-rack devices when explicitly requested
      const existing = [...track.devices];
      for (const dev of existing) {
        if (dev.kind === "drum_rack" || dev.kind === "simpler") continue;
        try {
          await track.deleteDevice(dev);
        } catch (err) {
          warnings.push(`Could not remove "${dev.name}": ${(err as Error).message}`);
        }
      }
    }

    let appliedParams = 0;
    for (const spec of preset.devices) {
      let dev = track.devices.find((d) => d.name.toLowerCase() === spec.name.toLowerCase());
      if (!dev) {
        try {
          dev = await track.insertDevice(spec.name, track.devices.length);
          insertedDevices.push(dev.name);
        } catch (err) {
          warnings.push(`Failed inserting "${spec.name}": ${(err as Error).message}`);
          continue;
        }
      }

      if (spec.params.length > 0) {
        const changes: ParamChange[] = spec.params.map((p) => ({
          device_name: dev.name,
          param_name: p.name,
          value: p.value,
        }));
        const res = await applyDeviceParamChanges(changes, [dev]);
        appliedParams += res.applied;
        warnings.push(...res.warnings);
      }
    }

    return { insertedDevices, appliedParams, warnings };
  }
}

import * as fs from "node:fs";
import * as path from "node:path";
import type { LiveTrack } from "../../live/adapter.js";
import { applyDeviceParamChanges, readDeviceParamsSnapshot, type ParamChange } from "../../live/mutations.js";
import { assertPathInside, writeFileAtomic } from "../security.js";

const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export interface FxChainParamSpec {
  name: string;
  /** Raw parameter value (within [param.min, param.max]) */
  value?: number;
  /** Range-safe normalized fraction 0.0..1.0 mapped onto [param.min, param.max] */
  ratio?: number;
}

export interface FxChainDeviceSpec {
  name: string;
  /** Fallback Live device if primary device is unavailable on the user's Live edition */
  fallbackDevice?: string;
  params: FxChainParamSpec[];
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
    description: "Clean high-pass EQ Eight, controlled vocal Compressor, subtle Saturator sheen, and spacious Delay.",
    trackKind: "audio",
    builtIn: true,
    createdAt: "2026-01-01T00:00:00.000Z",
    devices: [
      {
        name: "EQ Eight",
        params: [
          { name: "1 Filter On A", value: 1 },
          { name: "1 Frequency A", ratio: 0.27 },
          { name: "3 Gain A", ratio: 0.56 },
        ],
      },
      {
        name: "Compressor",
        params: [
          { name: "Threshold", ratio: 0.68 },
          { name: "Ratio", ratio: 0.28 },
          { name: "Attack", ratio: 0.25 },
          { name: "Release", ratio: 0.3 },
        ],
      },
      {
        name: "Saturator",
        params: [
          { name: "Drive", ratio: 0.14 },
          { name: "Dry/Wet", ratio: 0.2 },
        ],
      },
      {
        name: "Delay",
        params: [
          { name: "Feedback", ratio: 0.28 },
          { name: "Dry/Wet", ratio: 0.16 },
        ],
      },
    ],
  },
  {
    slug: "drum-bus-glue",
    name: "Drum Bus Punch & Glue",
    description: "Drum Buss transient punch & crunch, Glue Compressor cohesion, and sub-30 Hz EQ Eight cleanup.",
    trackKind: "any",
    builtIn: true,
    createdAt: "2026-01-01T00:00:00.000Z",
    devices: [
      {
        name: "Drum Buss",
        fallbackDevice: "Saturator",
        params: [
          { name: "Drive", ratio: 0.22 },
          { name: "Crunch", ratio: 0.18 },
          { name: "Transients", ratio: 0.62 },
          { name: "Dry/Wet", ratio: 0.45 },
        ],
      },
      {
        name: "Glue Compressor",
        params: [
          { name: "Threshold", ratio: 0.7 },
          { name: "Ratio", ratio: 0.5 },
          { name: "Attack", ratio: 0.65 },
          { name: "Dry/Wet", ratio: 0.65 },
        ],
      },
      {
        name: "EQ Eight",
        params: [
          { name: "1 Filter On A", value: 1 },
          { name: "1 Frequency A", ratio: 0.14 },
        ],
      },
    ],
  },
  {
    slug: "trap-808-knock",
    name: "Trap / Drill 808 Knock",
    description: "Harmonic Saturator overdrive so 808s cut through small speakers, EQ Eight mud carve, and Utility Bass Mono.",
    trackKind: "any",
    builtIn: true,
    createdAt: "2026-01-01T00:00:00.000Z",
    devices: [
      {
        name: "Saturator",
        params: [
          { name: "Drive", ratio: 0.28 },
          { name: "Dry/Wet", ratio: 0.48 },
        ],
      },
      {
        name: "EQ Eight",
        params: [
          { name: "2 Gain A", ratio: 0.42 },
          { name: "4 Filter On A", value: 1 },
          { name: "4 Frequency A", ratio: 0.72 },
        ],
      },
      {
        name: "Utility",
        params: [
          { name: "Bass Mono", value: 1 },
          { name: "Bass Mono Frequency", ratio: 0.35 },
        ],
      },
    ],
  },
  {
    slug: "sub-bass-carve",
    name: "Sub Bass Carve",
    description: "EQ Eight low-mid cleanup, Utility mono bass focus, and gentle Saturator body for clean sub/bass.",
    trackKind: "any",
    builtIn: true,
    createdAt: "2026-01-01T00:00:00.000Z",
    devices: [
      {
        name: "EQ Eight",
        params: [
          { name: "2 Gain A", ratio: 0.43 },
          { name: "4 Filter On A", value: 1 },
        ],
      },
      {
        name: "Utility",
        params: [
          { name: "Bass Mono", value: 1 },
          { name: "Bass Mono Frequency", ratio: 0.35 },
        ],
      },
      {
        name: "Saturator",
        params: [
          { name: "Drive", ratio: 0.16 },
          { name: "Dry/Wet", ratio: 0.3 },
        ],
      },
    ],
  },
  {
    slug: "melodic-space",
    name: "Melodic Space & Width",
    description: "EQ Eight high-pass, lush Chorus-Ensemble width, analog Echo/Delay, and Hybrid Reverb tail for synths & plucks.",
    trackKind: "any",
    builtIn: true,
    createdAt: "2026-01-01T00:00:00.000Z",
    devices: [
      {
        name: "EQ Eight",
        params: [
          { name: "1 Filter On A", value: 1 },
          { name: "1 Frequency A", ratio: 0.34 },
        ],
      },
      {
        name: "Chorus-Ensemble",
        params: [
          { name: "Amount", ratio: 0.32 },
          { name: "Dry/Wet", ratio: 0.26 },
        ],
      },
      {
        name: "Echo",
        fallbackDevice: "Delay",
        params: [
          { name: "Feedback", ratio: 0.32 },
          { name: "Dry/Wet", ratio: 0.22 },
        ],
      },
      {
        name: "Hybrid Reverb",
        fallbackDevice: "Reverb",
        params: [
          { name: "Decay", ratio: 0.38 },
          { name: "Dry/Wet", ratio: 0.24 },
        ],
      },
    ],
  },
  {
    slug: "dark-trap-bell",
    name: "Dark Trap Bell / Pluck",
    description: "Moody EQ Eight carve, haunted Chorus-Ensemble detune, filtered Echo wash, and cavernous Reverb.",
    trackKind: "any",
    builtIn: true,
    createdAt: "2026-01-01T00:00:00.000Z",
    devices: [
      {
        name: "EQ Eight",
        params: [
          { name: "1 Filter On A", value: 1 },
          { name: "1 Frequency A", ratio: 0.38 },
        ],
      },
      {
        name: "Chorus-Ensemble",
        params: [
          { name: "Amount", ratio: 0.42 },
          { name: "Dry/Wet", ratio: 0.35 },
        ],
      },
      {
        name: "Echo",
        fallbackDevice: "Delay",
        params: [
          { name: "Feedback", ratio: 0.44 },
          { name: "Dry/Wet", ratio: 0.28 },
        ],
      },
      {
        name: "Reverb",
        params: [
          { name: "Decay Time", ratio: 0.45 },
          { name: "Dry/Wet", ratio: 0.32 },
        ],
      },
    ],
  },
  {
    slug: "lofi-tape-warmth",
    name: "Lo-Fi Tape Warmth",
    description: "Warm Auto Filter roll-off, subtle Redux grit, Vinyl Distortion/Saturator color, and Chorus-Ensemble tape wobble.",
    trackKind: "any",
    builtIn: true,
    createdAt: "2026-01-01T00:00:00.000Z",
    devices: [
      {
        name: "Auto Filter",
        params: [
          { name: "Frequency", ratio: 0.62 },
          { name: "Resonance", ratio: 0.18 },
        ],
      },
      {
        name: "Redux",
        params: [{ name: "Dry/Wet", ratio: 0.22 }],
      },
      {
        name: "Vinyl Distortion",
        fallbackDevice: "Saturator",
        params: [{ name: "Dry/Wet", ratio: 0.28 }],
      },
      {
        name: "Chorus-Ensemble",
        params: [
          { name: "Amount", ratio: 0.35 },
          { name: "Dry/Wet", ratio: 0.28 },
        ],
      },
    ],
  },
  {
    slug: "edm-supersaw-pump",
    name: "EDM Supersaw Pump & Shine",
    description: "Clean EQ Eight low-cut, Multiband Dynamics presence lift, quarter-note Auto Pan pumping, and wide Reverb.",
    trackKind: "any",
    builtIn: true,
    createdAt: "2026-01-01T00:00:00.000Z",
    devices: [
      {
        name: "EQ Eight",
        params: [
          { name: "1 Filter On A", value: 1 },
          { name: "1 Frequency A", ratio: 0.35 },
        ],
      },
      {
        name: "Multiband Dynamics",
        params: [{ name: "Amount", ratio: 0.32 }],
      },
      {
        name: "Auto Pan",
        params: [
          { name: "Amount", ratio: 0.55 },
          { name: "Phase", ratio: 0.0 },
        ],
      },
      {
        name: "Reverb",
        params: [
          { name: "Decay Time", ratio: 0.42 },
          { name: "Dry/Wet", ratio: 0.26 },
        ],
      },
    ],
  },
  {
    slug: "rhodes-neo-soul",
    name: "Neo-Soul Rhodes & Keys",
    description: "Warm EQ Eight clean-up, lush Chorus-Ensemble spread, gentle Saturator drive, and subtle Auto Pan stereo shimmer.",
    trackKind: "any",
    builtIn: true,
    createdAt: "2026-01-01T00:00:00.000Z",
    devices: [
      {
        name: "EQ Eight",
        params: [
          { name: "1 Filter On A", value: 1 },
          { name: "1 Frequency A", ratio: 0.3 },
        ],
      },
      {
        name: "Chorus-Ensemble",
        params: [
          { name: "Amount", ratio: 0.36 },
          { name: "Dry/Wet", ratio: 0.32 },
        ],
      },
      {
        name: "Saturator",
        params: [
          { name: "Drive", ratio: 0.16 },
          { name: "Dry/Wet", ratio: 0.3 },
        ],
      },
      {
        name: "Auto Pan",
        params: [{ name: "Amount", ratio: 0.28 }],
      },
    ],
  },
  {
    slug: "cinematic-pad-wash",
    name: "Cinematic Pad Wash",
    description: "Warm Auto Filter, wide Chorus-Ensemble, deep Hybrid Reverb/Reverb wash, and Utility stereo width.",
    trackKind: "any",
    builtIn: true,
    createdAt: "2026-01-01T00:00:00.000Z",
    devices: [
      {
        name: "Auto Filter",
        params: [
          { name: "Frequency", ratio: 0.56 },
          { name: "Resonance", ratio: 0.15 },
        ],
      },
      {
        name: "Chorus-Ensemble",
        params: [
          { name: "Amount", ratio: 0.45 },
          { name: "Dry/Wet", ratio: 0.4 },
        ],
      },
      {
        name: "Hybrid Reverb",
        fallbackDevice: "Reverb",
        params: [
          { name: "Decay", ratio: 0.55 },
          { name: "Dry/Wet", ratio: 0.38 },
        ],
      },
      {
        name: "Utility",
        params: [{ name: "Stereo Width", ratio: 0.62 }],
      },
    ],
  },
  {
    slug: "master-bus",
    name: "Master Bus Polish",
    description: "Sub-30 Hz high-pass EQ Eight, subtle Glue Compressor bus cohesion, gentle Saturator sheen, and protective Limiter ceiling.",
    trackKind: "any",
    builtIn: true,
    createdAt: "2026-01-01T00:00:00.000Z",
    devices: [
      {
        name: "EQ Eight",
        params: [
          { name: "1 Filter On A", value: 1 },
          { name: "1 Frequency A", ratio: 0.14 },
        ],
      },
      {
        name: "Glue Compressor",
        params: [
          { name: "Threshold", ratio: 0.78 },
          { name: "Ratio", ratio: 0.25 },
          { name: "Attack", ratio: 0.65 },
          { name: "Dry/Wet", ratio: 0.55 },
        ],
      },
      {
        name: "Saturator",
        params: [
          { name: "Drive", ratio: 0.1 },
          { name: "Dry/Wet", ratio: 0.18 },
        ],
      },
      {
        name: "Limiter",
        params: [
          { name: "Ceiling", ratio: 0.9 },
          { name: "Gain", ratio: 0.15 },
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
        ...(d.fallbackDevice ? { fallbackDevice: d.fallbackDevice.trim() } : {}),
        params: (d.params ?? []).filter(
          (p) =>
            typeof p.name === "string" &&
            ((typeof p.value === "number" && Number.isFinite(p.value)) ||
              (typeof p.ratio === "number" && Number.isFinite(p.ratio))),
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
      let newlyInserted = false;
      if (!dev) {
        try {
          dev = await track.insertDevice(spec.name, track.devices.length);
          insertedDevices.push(dev.name);
          newlyInserted = true;
        } catch (err) {
          if (spec.fallbackDevice) {
            try {
              dev = await track.insertDevice(spec.fallbackDevice, track.devices.length);
              insertedDevices.push(dev.name);
              newlyInserted = true;
              warnings.push(`"${spec.name}" unavailable; used fallback "${dev.name}".`);
            } catch (fbErr) {
              warnings.push(
                `Failed inserting "${spec.name}" and fallback "${spec.fallbackDevice}": ${(fbErr as Error).message}`,
              );
              continue;
            }
          } else {
            warnings.push(`Failed inserting "${spec.name}": ${(err as Error).message}`);
            continue;
          }
        }
      }

      if (newlyInserted) {
        await new Promise((r) => setTimeout(r, 35));
      }

      if (spec.params.length > 0) {
        const snapshot = await readDeviceParamsSnapshot(dev);
        const changes: ParamChange[] = [];
        for (const p of spec.params) {
          const liveParam = snapshot.find((lp) => lp.name.toLowerCase() === p.name.toLowerCase());
          let targetVal: number | undefined;
          if (typeof p.ratio === "number" && Number.isFinite(p.ratio) && liveParam) {
            const clampedRatio = Math.max(0, Math.min(1, p.ratio));
            targetVal = liveParam.min + clampedRatio * (liveParam.max - liveParam.min);
          } else if (typeof p.value === "number" && Number.isFinite(p.value)) {
            targetVal = p.value;
          }
          if (targetVal !== undefined) {
            changes.push({
              device_name: dev.name,
              param_name: p.name,
              value: targetVal,
            });
          }
        }
        if (changes.length > 0) {
          const res = await applyDeviceParamChanges(changes, [dev]);
          appliedParams += res.applied;
          warnings.push(...res.warnings);
        }
      }
    }

    return { insertedDevices, appliedParams, warnings };
  }
}

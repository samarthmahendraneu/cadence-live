import * as path from "node:path";
import type { LiveDevice, LiveTrack } from "../live/adapter.js";
import { buildSessionContext } from "../live/context-builder.js";
import {
  applyDeviceParamChanges,
  captureSessionSnapshot,
  readDeviceParamsSnapshot,
  type ParamChange,
} from "../live/mutations.js";
import { runAgent, runTerminalGeneration } from "../providers/index.js";
import {
  askPromptDialog,
  getActiveConfigAndProvider,
  makeDeviceAgentTools,
  makeFetchUrlAgentTool,
  readChainText,
  SET_DEVICE_PARAMS_TOOL,
  type CommandRuntime,
} from "./context.js";
import { settingsCommand } from "./settings.js";

export async function soundDesignDeviceCommand(
  runtime: CommandRuntime,
  arg: unknown,
): Promise<void> {
  const target = runtime.host.resolveTarget(arg);
  if (target.kind !== "simpler" && target.kind !== "drum_rack") {
    throw new Error("Right-click a Simpler or Drum Rack device to design its sound.");
  }
  const device: LiveDevice = target.device;
  const song = runtime.host.song;
  const parentTrack = song.tracks.find((t) =>
    t.devices.some((d) => d.handleId === device.handleId),
  );
  const sampleInfo = device.sampleFilePath
    ? `Loaded sample: "${path.basename(device.sampleFilePath)}"`
    : "";

  const prompt = await askPromptDialog(runtime, {
    title: `Sound design · ${device.name}`,
    subtitle: `${parentTrack?.name ?? "Track"}${sampleInfo ? ` · ${sampleInfo}` : ""}`,
    submitLabel: "Apply sound",
    placeholder: "Describe the tone, envelope, filter, or texture…",
    hints: [
      { label: "Warm & dusty", prompt: "Make it warmer, dustier, and slightly filtered" },
      { label: "Punchier attack", prompt: "Punchier transient attack with tighter release" },
      { label: "Lush ambient pad", prompt: "Lush ambient pad with slow fade-in" },
    ],
    openSettingsHandler: () => settingsCommand(runtime),
  });
  if (!prompt) return;

  const { config, provider } = getActiveConfigAndProvider(runtime);

  await runtime.host.ui.withinProgressDialog(
    `Cadence — Sound Design: ${device.name}…`,
    { progress: 15 },
    async (update, signal) => {
      await captureSessionSnapshot(runtime.host, runtime.snapshots, "soundDesignDevice", `Before shaping ${device.name}`);
      const params = await readDeviceParamsSnapshot(device);
      const paramLines = params.map((p) => {
        const opts = p.isQuantized && p.valueItems.length ? ` options=[${p.valueItems.join("|")}]` : "";
        return `  "${p.name}" = ${p.currentValue.toFixed(3)} range=[${p.min}..${p.max}]${opts}`;
      });
      const fetchTool = makeFetchUrlAgentTool(config, (l) => update(l, 45), signal);

      await update("Sculpting parameters…", 40);
      const res = await runTerminalGeneration({
        provider,
        signal,
        helperTools: fetchTool ? [fetchTool] : [],
        terminalTools: [SET_DEVICE_PARAMS_TOOL],
        messages: [
          {
            role: "system",
            content: [
              "You are an expert sound designer inside Ableton Live.",
              "Only change relevant parameters within [min, max].",
              runtime.skills.select({ role: "unknown", prompt: `${prompt} sound design` }),
            ].join("\n\n"),
          },
          {
            role: "user",
            content: [
              buildSessionContext(song),
              `Target device: "${device.name}" (${sampleInfo || "no sample"})`,
              paramLines.join("\n"),
              `USER REQUEST: "${prompt}"`,
            ].join("\n\n"),
          },
        ],
      });
      if (res.aborted) return;

      const call = res.calls.find((c) => c.name === "set_device_params");
      if (call) {
        await update("Applying parameters…", 85);
        await applyDeviceParamChanges((call.args.changes ?? []) as ParamChange[], [device]);
      }
      await update("Done!", 100);
    },
  );
}

export async function soundDesignTrackCommand(
  runtime: CommandRuntime,
  arg: unknown,
): Promise<void> {
  const target = runtime.host.resolveTarget(arg);
  if (target.kind !== "midi_track" && target.kind !== "audio_track") {
    throw new Error("Right-click a MIDI or Audio track to sculpt its full device chain.");
  }
  const track: LiveTrack = target.track;
  const song = runtime.host.song;

  const devCount = track.devices.length;
  const prompt = await askPromptDialog(runtime, {
    title: "Design sound chain",
    subtitle: `${track.name} · ${track.kind.toUpperCase()} · ${devCount} ${devCount === 1 ? "device" : "devices"}`,
    submitLabel: "Apply chain",
    placeholder: "Describe the EQ, dynamics, saturation, or space…",
    hints: [
      { label: "Low-cut + glue", prompt: "Add a clean low-cut EQ and subtle glue compression" },
      { label: "Warm saturator + reverb", prompt: "Make it warmer with Saturator + lush Reverb" },
      { label: "Carve 300 Hz + air", prompt: "Carve out 300 Hz mud and brighten air above 8 kHz" },
    ],
    openSettingsHandler: () => settingsCommand(runtime),
  });
  if (!prompt) return;

  const { config, provider } = getActiveConfigAndProvider(runtime);

  await runtime.host.ui.withinProgressDialog(
    `Cadence — Sculpting "${track.name}"…`,
    { progress: 15 },
    async (update, signal) => {
      await captureSessionSnapshot(runtime.host, runtime.snapshots, "soundDesignTrack", `Before sculpting "${track.name}"`);
      const chainText = await readChainText(track.devices);
      const fetchTool = makeFetchUrlAgentTool(config, (l) => update(l, 50), signal);

      await runAgent({
        provider,
        signal,
        onProgress: (l) => void update(l, 55),
        tools: [
          ...makeDeviceAgentTools(track, (l) => update(l, 60)),
          ...(fetchTool ? [fetchTool] : []),
        ],
        messages: [
          {
            role: "system",
            content: [
              "You are an expert sound designer and mix engineer inside Ableton Live.",
              "You can read, insert, duplicate, delete, and configure Live devices on MIDI or Audio tracks.",
              "Insert missing devices FIRST, read the returned parameters, then configure them with set_device_params.",
              runtime.skills.select({ role: "unknown", prompt: `${prompt} sound design` }),
            ].join("\n\n"),
          },
          {
            role: "user",
            content: [
              buildSessionContext(song),
              `Target ${track.kind} track: "${track.name}"`,
              chainText,
              `USER REQUEST: "${prompt}"`,
            ].join("\n\n"),
          },
        ],
      });
      await update("Done!", 100);
    },
  );
}

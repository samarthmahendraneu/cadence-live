import {
  analyzeWavFile,
  detectTrackMasking,
  type WavAnalysis,
} from "../core/audio/wav-analyzer.js";
import type { LiveAudioClip, LiveTrack } from "../live/adapter.js";
import { buildSessionContext } from "../live/context-builder.js";
import { captureSessionSnapshot } from "../live/mutations.js";
import { runTerminalGeneration, type ToolDef } from "../providers/index.js";
import {
  askPromptDialog,
  confirmPreviewDialog,
  getActiveConfigAndProvider,
  showReportDialog,
  type CommandRuntime,
} from "./context.js";
import { settingsCommand } from "./settings.js";

export async function collectAudioTrackReport(
  runtime: CommandRuntime,
  track: LiveTrack,
): Promise<{ trackName: string; analysis: WavAnalysis; source: string } | null> {
  if (track.kind !== "audio") return null;
  const song = runtime.host.song;
  const firstClip = track.arrangementClips[0];
  if (firstClip) {
    const start = firstClip.startTime;
    const end = firstClip.endTime;
    try {
      const wavPath = await runtime.host.resources.renderPreFxAudio(track, start, end);
      return {
        trackName: track.name,
        analysis: analyzeWavFile(wavPath, song.tempo),
        source: `rendered ${start}–${end} beats (pre-FX)`,
      };
    } catch {
      const ac = firstClip as LiveAudioClip;
      if (ac.filePath) {
        return {
          trackName: track.name,
          analysis: analyzeWavFile(ac.filePath, song.tempo),
          source: ac.filePath,
        };
      }
    }
  }
  return null;
}

export async function analyzeAudioTrackCommand(
  runtime: CommandRuntime,
  arg: unknown,
): Promise<void> {
  const target = runtime.host.resolveTarget(arg);
  let track: LiveTrack | undefined;
  let explicitClip: LiveAudioClip | undefined;

  if (target.kind === "audio_track") {
    track = target.track;
  } else if (target.kind === "audio_clip") {
    explicitClip = target.clip;
    track = runtime.host.song.tracks.find((t) =>
      t.arrangementClips.some((c) => c.handleId === target.clip.handleId),
    );
  }

  if (!track && !explicitClip) {
    throw new Error("Right-click an Audio Track or Audio Clip to run DSP Audio Analysis.");
  }

  const song = runtime.host.song;
  const result = await runtime.host.ui.withinProgressDialog(
    "Cadence — Analyzing Broadcast Stereo DSP, Key & Transients…",
    { progress: 20 },
    async (update) => {
      await update("Rendering / reading WAV audio…", 45);
      if (explicitClip && explicitClip.filePath) {
        try {
          return {
            label: explicitClip.name,
            analysis: analyzeWavFile(explicitClip.filePath, song.tempo),
            source: explicitClip.filePath,
          };
        } catch {
          // Fall back to pre-FX render on parent track
        }
      }
      if (!track) throw new Error("Parent audio track not found.");
      const rep = await collectAudioTrackReport(runtime, track);
      if (!rep) throw new Error(`Track "${track.name}" has no arrangement audio clips to analyze.`);
      return { label: rep.trackName, analysis: rep.analysis, source: rep.source };
    },
  );

  const a = result.analysis;
  const chordLine =
    a.harmony.barChords.length > 0
      ? a.harmony.barChords
          .slice(0, 8)
          .map((c) => `Bar ${c.bar + 1}: ${c.chord}`)
          .join(" | ")
      : "n/a";

  const body = [
    `Source: ${result.source}`,
    `Format: ${a.sampleRate} Hz · ${a.bitsPerSample}-bit · ${a.channels} ch · ${a.durationSec}s`,
    "",
    "Broadcast Loudness & Headroom:",
    `  Integrated LUFS:   ${a.lufsIntegrated} LUFS (Short-Term Max: ${a.lufsShortTermMax} LUFS)`,
    `  True Peak:         ${a.truePeakDbtp} dBTP (Sample Peak: ${a.peakDbfs} dBFS)`,
    `  RMS / Crest:       ${a.rmsDbfs} dBFS / ${a.crestFactorDb} dB`,
    `  Clipped Samples:   ${a.clippedSamples}${a.clippedSamples > 0 ? "  ⚠ CLIPPING DETECTED" : "  (clean)"}`,
    "",
    "Stereo Image & Phase:",
    `  L/R Balance:       ${a.stereo.lrBalanceDb} dB`,
    `  Mid/Side Ratio:    ${a.stereo.midSideRatioDb} dB`,
    `  Phase Correlation: ${a.stereo.phaseCorrelation} (Sub <120Hz: ${a.stereo.subBassCorrelation})`,
    `  Mono Safe:         ${a.stereo.monoCompatible ? "YES" : "⚠ PHASE / SUB-MONO WARNING"}`,
    "",
    "6-Band Spectral Energy:",
    `  Sub (<60Hz)=${a.sixBandEnergy.subPct}% · Kick (60-120)=${a.sixBandEnergy.kickPct}% · LowMid (120-300)=${a.sixBandEnergy.lowMidPct}%`,
    `  Mid (300-2k)=${a.sixBandEnergy.midPct}% · Presence (2-6k)=${a.sixBandEnergy.presencePct}% · Air (>6k)=${a.sixBandEnergy.airPct}%`,
    "",
    "Estimated Harmony:",
    `  Key: ${a.harmony.estimatedKey} ${a.harmony.estimatedScale} (conf=${a.harmony.confidence})`,
    `  Bar Chords: ${chordLine}`,
    "",
    `Detected Transient Onsets (${a.onsetBeats.length} @ ${song.tempo.toFixed(1)} BPM):`,
    a.onsetBeats.length > 0
      ? `  Beats: ${a.onsetBeats.slice(0, 32).join(", ")}${a.onsetBeats.length > 32 ? " …" : ""}`
      : "  (steady / pad-like envelope — no sharp transients detected)",
  ].join("\n");

  await showReportDialog(runtime, {
    title: `Audio DSP Analysis — ${result.label}`,
    subtitle: "Pure-TS Broadcast Stereo LUFS, True Peak, Phase, Harmony & Transients",
    body,
  });
}

export async function mixDoctorCommand(runtime: CommandRuntime): Promise<void> {
  const song = runtime.host.song;
  if (song.tracks.length === 0) {
    throw new Error("Add at least one track before running Mix & Gain-Stage Doctor.");
  }

  const prompt = await askPromptDialog(runtime, {
    title: "Mix & gain-stage doctor",
    subtitle: "Mixer levels · sends · LUFS/True Peak · stereo phase & masking",
    submitLabel: "Analyze & mix",
    placeholder: "Describe headroom targets, panning, or balance goals…",
    hints: [
      { label: "-6 dBTP headroom", prompt: "Balance headroom (-6 dBTP target), pan percussion wide, dial Return A/B sends" },
      { label: "Carve low-mid masking", prompt: "Resolve sub/kick/low-mid frequency masking and carve vocal space" },
      { label: "Glue main bus", prompt: "Glue the Main bus gently while keeping stereo phase mono-safe" },
    ],
    openSettingsHandler: () => settingsCommand(runtime),
  });
  if (!prompt) return;

  const { provider } = getActiveConfigAndProvider(runtime);

  const MIX_PLAN_TOOL: ToolDef = {
    type: "function",
    function: {
      name: "apply_mix_plan",
      description: "Adjust track mixer volume, panning, sends (all Return buses A/B/C...), mute, and solo.",
      strict: false,
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["track_adjustments", "summary"],
        properties: {
          track_adjustments: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              required: ["track_id", "volume", "panning"],
              properties: {
                track_id: { type: "string" },
                volume: { type: "number", description: "0.0 to 1.0 (0.85 ≈ 0 dB)" },
                panning: { type: "number", description: "-1.0 left to +1.0 right" },
                send_a: { type: "number", description: "0.0 to 1.0 send A level" },
                sends: { type: "array", items: { type: "number" }, description: "Levels [0..1] for Return buses A, B, C..." },
                mute: { type: "boolean" },
                solo: { type: "boolean" },
              },
            },
          },
          summary: { type: "string" },
        },
      },
    },
  };

  const plan = await runtime.host.ui.withinProgressDialog(
    "Cadence — Analyzing Mix, Stereo Phase & Masking…",
    { progress: 15 },
    async (update, signal) => {
      const mixerLines: string[] = [];
      for (const t of [...song.tracks, ...song.returnTracks, song.mainTrack]) {
        const vol = await t.mixer.volume.getValue();
        const pan = await t.mixer.panning.getValue();
        const sends = await Promise.all(t.mixer.sends.map((s) => s.getValue()));
        mixerLines.push(
          `id=${t.handleId} "${t.name}" (${t.kind}): vol=${vol.toFixed(3)} pan=${pan.toFixed(2)} sends=[${sends.map((v) => v.toFixed(2)).join(",")}]`,
        );
      }

      await update("Analyzing audio tracks (LUFS, True Peak, 6-band masking)…", 35);
      const dspReports: string[] = [];
      const analyzedTracks: Array<{ name: string; analysis: WavAnalysis }> = [];
      for (const t of song.tracks) {
        if (signal.aborted) return null;
        if (t.kind !== "audio") continue;
        try {
          const rep = await collectAudioTrackReport(runtime, t);
          if (rep) {
            dspReports.push(`Track "${rep.trackName}": ${rep.analysis.summary}`);
            analyzedTracks.push({ name: rep.trackName, analysis: rep.analysis });
          }
        } catch {
          // Skip unrenderable empty audio track
        }
      }
      if (signal.aborted) return null;

      const masking = detectTrackMasking(analyzedTracks);
      const maskingLines = masking.map((m) => `- ${m.suggestion}`);

      await update("Computing mix adjustments…", 65);
      const res = await runTerminalGeneration({
        provider,
        signal,
        terminalTools: [MIX_PLAN_TOOL],
        messages: [
          {
            role: "system",
            content:
              "You are a mastering and mix engineer inside Ableton Live. Propose conservative, musical mixer adjustments (volume, pan, all sends[]) based on exact track IDs, LUFS/True Peak, stereo correlation, and cross-track masking telemetry.",
          },
          {
            role: "user",
            content: [
              buildSessionContext(song),
              "",
              "Current Mixer State:",
              ...mixerLines,
              "",
              "Pre-FX Audio DSP Metrics (Note: MIDI tracks are unrendered pre-FX):",
              dspReports.length > 0 ? dspReports.join("\n") : "(no audio clips rendered)",
              "",
              "Cross-Track Spectral Masking Warnings:",
              maskingLines.length > 0 ? maskingLines.join("\n") : "(no major spectral masking detected)",
              "",
              `USER GOAL: "${prompt}"`,
            ].join("\n"),
          },
        ],
      });
      if (res.aborted) return null;
      return res.calls[0]?.args as {
        track_adjustments: Array<{
          track_id: string;
          volume: number;
          panning: number;
          send_a?: number;
          sends?: number[];
          mute?: boolean;
          solo?: boolean;
        }>;
        summary: string;
      } | undefined;
    },
  );

  if (!plan || !plan.track_adjustments || plan.track_adjustments.length === 0) return;

  const allTracks = [...song.tracks, ...song.returnTracks, hostMainTrackFallback(song)];
  const previewLines = [plan.summary, "", "Planned Mixer Changes:"];
  for (const adj of plan.track_adjustments) {
    const trk = allTracks.find((t) => t.handleId === adj.track_id);
    if (!trk) continue;
    const sendLabel = Array.isArray(adj.sends)
      ? `sends=[${adj.sends.map((v) => Number(v).toFixed(2)).join(",")}]`
      : `sendA=${Number(adj.send_a ?? 0).toFixed(2)}`;
    previewLines.push(
      `• "${trk.name}": vol=${adj.volume.toFixed(2)}, pan=${adj.panning.toFixed(2)}, ${sendLabel}`,
    );
  }

  const confirmed = await confirmPreviewDialog(runtime, {
    title: "Mix Doctor v2 — Preview Adjustments",
    subtitle: `${plan.track_adjustments.length} track(s) will be updated`,
    body: previewLines.join("\n"),
    confirmLabel: "Apply Mix",
  });
  if (!confirmed) return;

  await captureSessionSnapshot(runtime.host, runtime.snapshots, "mixDoctor", "Before Mix Doctor");
  for (const adj of plan.track_adjustments) {
    const trk = allTracks.find((t) => t.handleId === adj.track_id);
    if (!trk) continue;
    await trk.mixer.volume.setValue(Math.max(trk.mixer.volume.min, Math.min(trk.mixer.volume.max, adj.volume)));
    await trk.mixer.panning.setValue(Math.max(trk.mixer.panning.min, Math.min(trk.mixer.panning.max, adj.panning)));
    if (Array.isArray(adj.sends)) {
      for (let i = 0; i < Math.min(trk.mixer.sends.length, adj.sends.length); i++) {
        const s = trk.mixer.sends[i]!;
        await s.setValue(Math.max(s.min, Math.min(s.max, adj.sends[i]!)));
      }
    } else if (adj.send_a !== undefined && trk.mixer.sends[0]) {
      await trk.mixer.sends[0].setValue(
        Math.max(trk.mixer.sends[0].min, Math.min(trk.mixer.sends[0].max, adj.send_a)),
      );
    }
    if (typeof adj.mute === "boolean") trk.mute = adj.mute;
    if (typeof adj.solo === "boolean") trk.solo = adj.solo;
  }
}

function hostMainTrackFallback(song: CommandRuntime["host"]["song"]): LiveTrack {
  return song.mainTrack;
}

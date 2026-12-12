import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { encodeMidiFile } from "../core/midi/smf.js";
import { writeFileAtomic } from "../core/security.js";
import {
  beatsPerBar,
  clipColorForTrack,
  inferTrackRole,
  type MidiNote,
} from "../core/music/theory.js";
import { enforceGaps, runMelodyValidators } from "../core/music/validators.js";
import type { LiveTrack } from "../live/adapter.js";
import {
  buildScaleConstraint,
  buildSessionContext,
  getSongTimeSignature,
  isDrumTrack,
  readDrumPadMap,
} from "../live/context-builder.js";
import { captureSessionSnapshot, restoreSessionSnapshot } from "../live/mutations.js";
import { runTerminalGeneration, type ToolDef } from "../providers/index.js";
import {
  askPromptDialog,
  confirmPreviewDialog,
  DRUM_PITCH_RULE,
  getActiveConfigAndProvider,
  injectUiData,
  MELODY_RULES,
  safeDataHtmlUrl,
  safeParseModalJson,
  SET_DRUM_PATTERN_TOOL,
  SET_NOTES_TOOL,
  showReportDialog,
  UI_TEMPLATES,
  type CommandRuntime,
} from "./context.js";
import { collectAudioTrackReport } from "./mix-doctor.js";
import { settingsCommand } from "./settings.js";
import { expandDrumPattern, type DrumPatternResult } from "../core/music/drums.js";

export async function analyzeSessionCommand(runtime: CommandRuntime): Promise<void> {
  const song = runtime.host.song;
  const { provider } = getActiveConfigAndProvider(runtime);

  const analysis = await runtime.host.ui.withinProgressDialog(
    "Cadence — Analyzing Full Session…",
    { progress: 15 },
    async (update, signal) => {
      const sessionCtx = buildSessionContext(song);
      await update("Inspecting audio tracks (DSP)…", 35);
      const audioMetrics: string[] = [];
      for (const t of song.tracks) {
        if (t.kind !== "audio") continue;
        try {
          const rep = await collectAudioTrackReport(runtime, t);
          if (rep) audioMetrics.push(`Audio "${rep.trackName}": ${rep.analysis.summary}`);
        } catch {
          // skip
        }
      }

      await update("Generating production critique…", 60);
      const res = await provider.complete({
        signal,
        messages: [
          {
            role: "user",
            content: [
              sessionCtx,
              audioMetrics.length ? `\nAudio DSP Metrics:\n${audioMetrics.join("\n")}` : "",
              "",
              "Analyze this Ableton Live session concisely in 3 sections:",
              "1. What's working well (reference exact track & clip names)",
              "2. Gaps, frequency clashes, or headroom issues",
              "3. Top 3 concrete next actions inside Live",
            ].join("\n"),
          },
        ],
      });
      await update("Done!", 100);
      return res.message.content ?? "No analysis returned.";
    },
  );

  await showReportDialog(runtime, {
    title: "Session Production Analysis",
    subtitle: `${song.tracks.length} tracks · ${song.tempo.toFixed(1)} BPM`,
    body: analysis,
  });
}

export async function fillArrangementSelectionCommand(
  runtime: CommandRuntime,
  arg: unknown,
): Promise<void> {
  const sel = runtime.host.resolveArrangementSelection(arg);
  const duration = sel.timeEnd - sel.timeStart;
  if (duration <= 0 || sel.lanes.length === 0) {
    throw new Error("Select a non-empty time range on one or more tracks in Arrangement View first.");
  }

  const song = runtime.host.song;
  const sig = getSongTimeSignature(song);
  const midiTracks = sel.lanes.filter((t) => t.kind === "midi");
  const audioTracks = sel.lanes.filter((t) => t.kind === "audio");

  // Audio-only selection: analyze DSP + transients directly (works even without an LLM call)
  if (midiTracks.length === 0 && audioTracks.length > 0) {
    const reports = await runtime.host.ui.withinProgressDialog(
      `Cadence — Analyzing ${audioTracks.length} audio selection(s)…`,
      { progress: 20 },
      async (update, signal) => {
        const lines: string[] = [];
        const { analyzeWavFile } = await import("../core/audio/wav-analyzer.js");
        for (let i = 0; i < audioTracks.length; i++) {
          if (signal.aborted) break;
          const at = audioTracks[i]!;
          await update(`Rendering & analyzing "${at.name}"…`, 30 + (i / audioTracks.length) * 60);
          try {
            const wav = await runtime.host.resources.renderPreFxAudio(at, sel.timeStart, sel.timeEnd);
            const rep = analyzeWavFile(wav, song.tempo);
            lines.push(
              `Track "${at.name}" (${sel.timeStart}–${sel.timeEnd} beats):`,
              `  ${rep.summary}`,
              `  Onset beats: ${rep.onsetBeats.slice(0, 24).join(", ") || "(none)"}`,
              "",
            );
          } catch (err) {
            lines.push(`Track "${at.name}": ${(err as Error).message}`, "");
          }
        }
        await update("Done!", 100);
        return lines.join("\n");
      },
    );
    await showReportDialog(runtime, {
      title: "Audio Selection DSP Analysis",
      subtitle: `Beats ${sel.timeStart}–${sel.timeEnd} (${duration} beats)`,
      body: reports || "No audio data analyzed.",
    });
    return;
  }

  const prompt = await askPromptDialog(runtime, {
    title: "Fill selection",
    subtitle: `${sel.lanes.length} ${sel.lanes.length === 1 ? "track" : "tracks"} · Beats ${sel.timeStart}–${sel.timeEnd} (${duration} beats)`,
    submitLabel: "Fill selection",
    placeholder: "Describe how the selected tracks should play together…",
    hints: [
      { label: "Lock to transients", prompt: "Write complementary parts locked to any audio transients" },
      { label: "Dense drop section", prompt: "Build a dense drop section across selected tracks" },
      { label: "Call-and-response", prompt: "Create sparse call-and-response phrases" },
    ],
    openSettingsHandler: () => settingsCommand(runtime),
  });
  if (!prompt) return;

  const { provider } = getActiveConfigAndProvider(runtime);
  const scaleConstraint = buildScaleConstraint(song);

  await runtime.host.ui.withinProgressDialog(
    `Cadence — Filling ${midiTracks.length} track(s)…`,
    { progress: 15 },
    async (update, signal) => {
      await captureSessionSnapshot(runtime.host, runtime.snapshots, "fillSelection", "Before filling arrangement selection");

      const audioTransientInfo: string[] = [];
      for (const at of audioTracks) {
        try {
          const wav = await runtime.host.resources.renderPreFxAudio(at, sel.timeStart, sel.timeEnd);
          const rep = await import("../core/audio/wav-analyzer.js").then((m) =>
            m.analyzeWavFile(wav, song.tempo),
          );
          audioTransientInfo.push(
            `Audio "${at.name}" onsets (beats relative to selection start): [${rep.onsetBeats.slice(0, 24).join(", ")}] (${rep.summary})`,
          );
        } catch {
          // ignore
        }
      }

      if (midiTracks.length === 0) {
        await update("Analyzed audio selection.", 100);
        return;
      }

      const FILL_TOOL: ToolDef = {
        type: "function",
        function: {
          name: "fill_tracks",
          description: "Fill selected MIDI tracks in the arrangement region by track_id.",
          strict: true,
          parameters: {
            type: "object",
            additionalProperties: false,
            required: ["tracks", "reasoning"],
            properties: {
              tracks: {
                type: "array",
                items: {
                  type: "object",
                  additionalProperties: false,
                  required: ["track_id", "clip_name", "notes"],
                  properties: {
                    track_id: { type: "string" },
                    clip_name: { type: "string" },
                    notes: (SET_NOTES_TOOL.function.parameters.properties as Record<string, unknown>).notes,
                  },
                },
              },
              reasoning: { type: "string" },
            },
          },
        },
      };

      await update("Composing parts…", 45);
      const res = await runTerminalGeneration({
        provider,
        signal,
        terminalTools: [FILL_TOOL],
        messages: [
          {
            role: "system",
            content: ["Write cohesive, complementary MIDI clips.", DRUM_PITCH_RULE, MELODY_RULES, scaleConstraint].join("\n\n"),
          },
          {
            role: "user",
            content: [
              buildSessionContext(song),
              scaleConstraint,
              audioTransientInfo.join("\n"),
              `Region: start=${sel.timeStart}, duration=${duration} beats`,
              "Target MIDI tracks:",
              ...midiTracks.map((t) => `track_id="${t.handleId}" name="${t.name}" (${isDrumTrack(t) ? "drums" : "MIDI"})`),
              ...midiTracks.filter(isDrumTrack).map((t) => `${t.name} pad map:\n${readDrumPadMap(t)}`),
              `USER REQUEST: "${prompt}"`,
            ].join("\n\n"),
          },
        ],
      });
      if (res.aborted) return;

      const entries = (res.calls[0]?.args.tracks as Array<{ track_id: string; clip_name: string; notes: MidiNote[] }>) ?? [];
      for (const entry of entries) {
        const track = midiTracks.find((t) => t.handleId === entry.track_id);
        if (!track || !track.createMidiClip) continue;
        const drum = isDrumTrack(track);
        const role = inferTrackRole(track.name, drum);
        const notes = drum
          ? enforceGaps(entry.notes, 0.0625)
          : runMelodyValidators(entry.notes, {
              scaleMode: song.scaleMode,
              scaleName: song.scaleName,
              rootNote: song.rootNote,
              scaleIntervals: song.scaleIntervals,
              timeSignature: sig,
              clipDuration: duration,
              maxOnsetsPerBar: role === "chords" ? 16 : role === "bass" ? 10 : 8,
            }).notes;
        const clip = await track.createMidiClip(sel.timeStart, duration);
        clip.name = entry.clip_name;
        clip.notes = notes;
        clip.color = clipColorForTrack(track.name, drum);
      }
      await update("Done!", 100);
    },
  );
}

export async function fillClipSlotSelectionCommand(
  runtime: CommandRuntime,
  arg: unknown,
): Promise<void> {
  const slots = runtime.host.resolveClipSlotSelection(arg);
  if (slots.length === 0) throw new Error("Select one or more Session View clip slots first.");

  const prompt = await askPromptDialog(runtime, {
    title: `Fill ${slots.length} session ${slots.length === 1 ? "slot" : "slots"}`,
    subtitle: "Role-aware Session View loops",
    submitLabel: "Fill slots",
    placeholder: "Describe the loop groove, harmony, or energy…",
    hints: [
      { label: "4-bar groove", prompt: "4-bar groove idea" },
      { label: "Moody chords", prompt: "Sparse moody chord progression" },
      { label: "Driving bassline", prompt: "Driving bassline loop" },
    ],
    openSettingsHandler: () => settingsCommand(runtime),
  });
  if (!prompt) return;

  const song = runtime.host.song;
  const sig = getSongTimeSignature(song);
  const clipLen = beatsPerBar(sig) * 4;
  const { provider } = getActiveConfigAndProvider(runtime);

  await runtime.host.ui.withinProgressDialog(
    `Cadence — Filling ${slots.length} slot(s)…`,
    { progress: 10 },
    async (update, signal) => {
      for (let i = 0; i < slots.length; i++) {
        if (signal.aborted) break;
        const slot = slots[i]!;
        const parentTrack: LiveTrack | undefined = song.tracks.find((t) =>
          t.clipSlots.some((cs) => cs.handleId === slot.handleId),
        );
        if (!parentTrack || parentTrack.kind !== "midi") continue;

        const drum = isDrumTrack(parentTrack);
        const role = inferTrackRole(parentTrack.name, drum);
        await update(`Filling "${parentTrack.name}" (${i + 1}/${slots.length})…`, 20 + (i / slots.length) * 70);

        if (drum) {
          const res = await runTerminalGeneration({
            provider,
            signal,
            terminalTools: [SET_DRUM_PATTERN_TOOL],
            messages: [
              { role: "system", content: [DRUM_PITCH_RULE, readDrumPadMap(parentTrack)].join("\n\n") },
              { role: "user", content: [buildSessionContext(song), `Track: "${parentTrack.name}", len=${clipLen}`, `USER REQUEST: "${prompt}"`].join("\n\n") },
            ],
          });
          if (res.aborted) break;
          const pat = res.calls[0]?.args as unknown as DrumPatternResult | undefined;
          if (pat) {
            const clip = await slot.createMidiClip(clipLen);
            clip.notes = expandDrumPattern(pat, clipLen, sig);
            clip.color = clipColorForTrack(parentTrack.name, true);
          }
        } else {
          const scaleConstraint = buildScaleConstraint(song);
          const res = await runTerminalGeneration({
            provider,
            signal,
            terminalTools: [SET_NOTES_TOOL],
            messages: [
              { role: "system", content: [MELODY_RULES, scaleConstraint].join("\n\n") },
              { role: "user", content: [buildSessionContext(song), scaleConstraint, `Track: "${parentTrack.name}", len=${clipLen}`, `USER REQUEST: "${prompt}"`].join("\n\n") },
            ],
          });
          if (res.aborted) break;
          const rawNotes = (res.calls[0]?.args.notes ?? []) as MidiNote[];
          const clip = await slot.createMidiClip(clipLen);
          clip.notes = runMelodyValidators(rawNotes, {
            scaleMode: song.scaleMode,
            scaleName: song.scaleName,
            rootNote: song.rootNote,
            scaleIntervals: song.scaleIntervals,
            timeSignature: sig,
            clipDuration: clipLen,
            maxOnsetsPerBar: role === "chords" ? 16 : role === "bass" ? 10 : 8,
          }).notes;
          clip.color = clipColorForTrack(parentTrack.name, false);
        }
      }
      await update("Done!", 100);
    },
  );
}

export async function exportClipMidiCommand(
  runtime: CommandRuntime,
  arg: unknown,
): Promise<void> {
  const target = runtime.host.resolveTarget(arg);
  if (target.kind !== "midi_clip") {
    throw new Error("Right-click a MIDI clip to export it as a Standard MIDI File (.mid).");
  }
  const clip = target.clip;
  const song = runtime.host.song;
  const sig = getSongTimeSignature(song);

  const exportDir = path.join(runtime.configManager.storageDir, "exports");
  const slug =
    (clip.name || "clip")
      .replace(/[^a-zA-Z0-9_-]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 48) || "clip";
  const suffix = `${Date.now()}_${crypto.randomBytes(2).toString("hex")}`;
  const outPath = path.join(exportDir, `${slug}_${suffix}.mid`);
  const bytes = encodeMidiFile({
    notes: clip.notes,
    bpm: song.tempo,
    timeSignature: sig,
    trackName: clip.name,
  });
  writeFileAtomic(outPath, bytes, 0o600);

  await showReportDialog(runtime, {
    title: "Exported Standard MIDI File (.mid)",
    subtitle: `${clip.notes.length} notes · ${song.tempo.toFixed(1)} BPM · ${sig.numerator}/${sig.denominator}`,
    body: `Saved .mid file (${bytes.length} bytes) to:\n${outPath}`,
  });
}

export async function manageSnapshotsCommand(runtime: CommandRuntime): Promise<void> {
  const list = runtime.snapshots.list();
  const html = injectUiData(UI_TEMPLATES.snapshots, { snapshots: list });
  const raw = await runtime.host.ui.showModalDialog(safeDataHtmlUrl(html), 520, 420);
  const parsed = safeParseModalJson<{ action?: string; id?: string }>(raw);
  if (!parsed || parsed.action !== "restore" || !parsed.id) return;

  const snap = runtime.snapshots.get(parsed.id);
  if (!snap) throw new Error(`Snapshot "${parsed.id}" could not be loaded or failed integrity verification.`);

  const confirmed = await confirmPreviewDialog(runtime, {
    title: "Restore Snapshot",
    subtitle: snap.createdAt,
    body: `Restore "${snap.summary}" (${snap.tracks.length} tracks, ${snap.tempo} BPM)?\nCurrent arrangement MIDI clips & cue points will be replaced with the snapshot state.`,
    confirmLabel: "Restore Snapshot",
  });
  if (!confirmed) return;

  const result = await restoreSessionSnapshot(runtime.host, snap);
  await showReportDialog(runtime, {
    title: "Snapshot Restored",
    subtitle: snap.id,
    body: `Restored ${result.restoredTracks} track(s) and ${result.restoredClips} MIDI clip(s).`,
  });
}

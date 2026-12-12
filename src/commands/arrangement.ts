import { expandDrumPattern, type DrumPatternResult } from "../core/music/drums.js";
import {
  beatsPerBar,
  CLIP_COLORS,
  clipColorForTrack,
  formatBarBeat,
  type MidiNote,
} from "../core/music/theory.js";
import { runMelodyValidators } from "../core/music/validators.js";
import type { LiveMidiClip, LiveTrack } from "../live/adapter.js";
import {
  buildScaleConstraint,
  buildSessionContext,
  getSongTimeSignature,
  isDrumTrack,
  readDrumPadRoles,
} from "../live/context-builder.js";
import { captureSessionSnapshot, restoreSessionSnapshot } from "../live/mutations.js";
import { runTerminalGeneration, type ToolDef } from "../providers/index.js";
import {
  askPromptDialog,
  confirmPreviewDialog,
  DRUM_PITCH_RULE,
  getActiveConfigAndProvider,
  MELODY_RULES,
  type CommandRuntime,
} from "./context.js";
import { settingsCommand } from "./settings.js";

export async function rearrangeArrangementCommand(runtime: CommandRuntime): Promise<void> {
  const song = runtime.host.song;
  const sig = getSongTimeSignature(song);
  const midiTracks = song.tracks.filter(
    (t) => t.kind === "midi" && t.arrangementClips.length > 0,
  );
  if (midiTracks.length === 0) {
    throw new Error("No MIDI tracks with arrangement clips found to rearrange.");
  }

  const prompt = await askPromptDialog(runtime, {
    title: "Rearrange clips",
    subtitle: "Previews clip moves and saves a snapshot before applying",
    submitLabel: "Plan moves",
    placeholder: "Describe the section order or clip spacing…",
    hints: [
      { label: "Intro → Verse → Drop", prompt: "Structure as Intro (4 bars) -> Verse (8 bars) -> Drop/Chorus (8 bars)" },
      { label: "4-bar intro", prompt: "Move the main loop to start at bar 9 after a 4-bar intro" },
      { label: "Compact gaps", prompt: "Compact gaps between clips cleanly" },
    ],
    openSettingsHandler: () => settingsCommand(runtime),
  });
  if (!prompt) return;

  const { provider } = getActiveConfigAndProvider(runtime);

  const clipEntries: Array<{ track: LiveTrack; clip: LiveMidiClip }> = [];
  for (const t of midiTracks) {
    for (const c of t.arrangementClips) {
      if (c.kind === "midi") clipEntries.push({ track: t, clip: c as LiveMidiClip });
    }
  }

  const layoutLines = clipEntries
    .sort((a, b) => a.clip.startTime - b.clip.startTime)
    .map(
      (e) =>
        `  clip_id="${e.clip.handleId}" track="${e.track.name}" clip="${e.clip.name}" ` +
        `start=${e.clip.startTime} (${formatBarBeat(e.clip.startTime, sig)}) dur=${e.clip.duration}`,
    )
    .join("\n");

  const REARRANGE_TOOL: ToolDef = {
    type: "function",
    function: {
      name: "rearrange_clips",
      description: "Move arrangement clips by exact clip_id.",
      strict: true,
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["moves", "reasoning"],
        properties: {
          moves: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              required: ["clip_id", "new_start_beat", "new_name"],
              properties: {
                clip_id: { type: "string" },
                new_start_beat: { type: "number" },
                new_name: { type: "string" },
              },
            },
          },
          reasoning: { type: "string" },
        },
      },
    },
  };

  const plan = await runtime.host.ui.withinProgressDialog(
    "Cadence — Planning arrangement moves…",
    { progress: 20 },
    async (update, signal) => {
      await update("Analyzing arrangement…", 45);
      const res = await runTerminalGeneration({
        provider,
        signal,
        terminalTools: [REARRANGE_TOOL],
        messages: [
          {
            role: "system",
            content:
              "You are an expert arranger in Ableton Live. Reference clips strictly by clip_id. Only output clips that move.",
          },
          {
            role: "user",
            content: [buildSessionContext(song), "", "Current Clips:", layoutLines, "", `USER REQUEST: "${prompt}"`].join("\n"),
          },
        ],
      });
      if (res.aborted) return null;
      return res.calls[0]?.args as {
        moves: Array<{ clip_id: string; new_start_beat: number; new_name: string }>;
        reasoning: string;
      } | undefined;
    },
  );

  if (!plan || !plan.moves || plan.moves.length === 0) return;

  const seenClipIds = new Set<string>();
  const resolvedMoves: Array<{
    track: LiveTrack;
    clip: LiveMidiClip;
    newStart: number;
    newName: string;
    snapshot: {
      name: string;
      duration: number;
      color: number;
      looping: boolean;
      muted: boolean;
      notes: MidiNote[];
    };
  }> = [];

  for (const m of plan.moves) {
    if (seenClipIds.has(m.clip_id)) continue;
    const found = clipEntries.find((e) => e.clip.handleId === m.clip_id);
    if (!found) continue;
    seenClipIds.add(m.clip_id);
    // Re-read fresh clip state from live track before staging move
    const freshClip = found.track.arrangementClips.find(
      (c) => c.handleId === found.clip.handleId && c.kind === "midi",
    ) as LiveMidiClip | undefined;
    if (!freshClip) continue;

    resolvedMoves.push({
      track: found.track,
      clip: freshClip,
      newStart: Math.max(0, Number.isFinite(m.new_start_beat) ? m.new_start_beat : freshClip.startTime),
      newName: m.new_name?.trim() || freshClip.name,
      snapshot: {
        name: freshClip.name,
        duration: freshClip.duration,
        color: freshClip.color,
        looping: freshClip.looping,
        muted: freshClip.muted,
        notes: freshClip.notes.map((n) => ({ ...n })),
      },
    });
  }

  if (resolvedMoves.length === 0) return;

  const previewBody = [
    plan.reasoning,
    "",
    "Planned Clip Moves:",
    ...resolvedMoves.map(
      (rm) =>
        `• "${rm.clip.name}" on "${rm.track.name}": beat ${rm.clip.startTime} -> beat ${rm.newStart} (${formatBarBeat(rm.newStart, sig)})`,
    ),
  ].join("\n");

  const ok = await confirmPreviewDialog(runtime, {
    title: "Rearrange Arrangement — Preview Moves",
    subtitle: `${resolvedMoves.length} clip(s) will be repositioned`,
    body: previewBody,
    confirmLabel: "Move Clips",
  });
  if (!ok) return;

  const backup = await captureSessionSnapshot(
    runtime.host,
    runtime.snapshots,
    "rearrange",
    `Before rearranging ${resolvedMoves.length} clip(s)`,
  );

  try {
    for (const rm of resolvedMoves) {
      await rm.track.deleteClip(rm.clip);
    }
    for (const rm of resolvedMoves) {
      const recreated = await rm.track.createMidiClip!(rm.newStart, rm.snapshot.duration);
      recreated.name = rm.newName;
      recreated.color = rm.snapshot.color;
      recreated.looping = rm.snapshot.looping;
      recreated.muted = rm.snapshot.muted;
      recreated.notes = rm.snapshot.notes;
    }
  } catch (err) {
    // Automatic rollback on mid-flight error so no clips are ever lost!
    await restoreSessionSnapshot(runtime.host, backup);
    throw new Error(`Rearrange failed and was rolled back cleanly: ${(err as Error).message}`);
  }
}

export async function buildArrangementCommand(runtime: CommandRuntime): Promise<void> {
  const song = runtime.host.song;
  const sig = getSongTimeSignature(song);
  const bpb = beatsPerBar(sig);
  const midiTracks = song.tracks.filter((t) => t.kind === "midi");
  if (midiTracks.length === 0) {
    throw new Error("Add at least one MIDI track before building an arrangement.");
  }

  const prompt = await askPromptDialog(runtime, {
    title: "Build arrangement",
    subtitle: "Multi-section clips & Ableton Cue Points",
    submitLabel: "Build arrangement",
    placeholder: "Describe the sections, energy arc, and transitions…",
    hints: [
      { label: "Full song arc", prompt: "Intro (4 bars) -> Verse (8 bars) -> Chorus (8 bars) -> Outro (4 bars)" },
      { label: "Slow tension build", prompt: "Build tension slowly: drums enter on Verse, full energy on Drop" },
      { label: "24-bar groove", prompt: "Minimal 24-bar groove with dynamic breakdown" },
    ],
    openSettingsHandler: () => settingsCommand(runtime),
  });
  if (!prompt) return;

  const { provider } = getActiveConfigAndProvider(runtime);
  const scaleConstraint = buildScaleConstraint(song);

  const BUILD_ARRANGEMENT_TOOL: ToolDef = {
    type: "function",
    function: {
      name: "build_arrangement",
      description: "Design song sections (placed as real Cue Points) and arrangement clips per track.",
      strict: false,
      parameters: {
        type: "object",
        required: ["sections", "clips", "reasoning"],
        properties: {
          sections: {
            type: "array",
            items: {
              type: "object",
              required: ["name", "start_beat", "duration_beats"],
              properties: {
                name: { type: "string" },
                start_beat: { type: "number" },
                duration_beats: { type: "number" },
              },
            },
          },
          clips: {
            type: "array",
            items: {
              type: "object",
              required: ["track_id", "clip_name", "start_beat", "duration_beats"],
              properties: {
                track_id: { type: "string" },
                clip_name: { type: "string" },
                start_beat: { type: "number" },
                duration_beats: { type: "number" },
                drum_pattern: { type: "object" },
                notes: { type: "array" },
              },
            },
          },
          reasoning: { type: "string" },
        },
      },
    },
  };

  const plan = await runtime.host.ui.withinProgressDialog(
    "Cadence — Designing full arrangement…",
    { progress: 15 },
    async (update, signal) => {
      const trackSummary = midiTracks
        .map((t) => `  track_id="${t.handleId}" name="${t.name}" (${isDrumTrack(t) ? "drums" : "MIDI"})`)
        .join("\n");

      await update("Composing sections & clips…", 40);
      const res = await runTerminalGeneration({
        provider,
        signal,
        terminalTools: [BUILD_ARRANGEMENT_TOOL],
        messages: [
          {
            role: "system",
            content: [
              "You are an expert music producer building a complete song arrangement in Ableton Live.",
              "Reference tracks strictly by track_id.",
              DRUM_PITCH_RULE,
              MELODY_RULES,
              scaleConstraint,
            ].join("\n\n"),
          },
          {
            role: "user",
            content: [
              buildSessionContext(song),
              scaleConstraint,
              "Available MIDI tracks:",
              trackSummary,
              `USER REQUEST: "${prompt}"`,
            ].join("\n\n"),
          },
        ],
      });
      if (res.aborted) return null;
      return res.calls[0]?.args as {
        sections: Array<{ name: string; start_beat: number; duration_beats: number }>;
        clips: Array<{
          track_id: string;
          clip_name: string;
          start_beat: number;
          duration_beats: number;
          drum_pattern?: DrumPatternResult;
          notes?: MidiNote[];
        }>;
        reasoning: string;
      } | undefined;
    },
  );

  if (!plan || !plan.clips) return;

  const previewBody = [
    plan.reasoning,
    "",
    `Cue Points (${plan.sections?.length ?? 0}):`,
    ...(plan.sections ?? []).map((s) => `• ${s.name} @ ${formatBarBeat(s.start_beat, sig)} (${s.duration_beats}b)`),
    "",
    `Clips to write (${plan.clips.length}):`,
    ...plan.clips.slice(0, 20).map((c) => `• "${c.clip_name}" @ beat ${c.start_beat} (${c.duration_beats}b)`),
  ].join("\n");

  const ok = await confirmPreviewDialog(runtime, {
    title: "Build Arrangement — Preview",
    subtitle: `${plan.sections?.length ?? 0} cue points · ${plan.clips.length} clips`,
    body: previewBody,
    confirmLabel: "Build Arrangement",
  });
  if (!ok) return;

  await captureSessionSnapshot(runtime.host, runtime.snapshots, "buildArrangement", "Before building arrangement");

  for (const sec of plan.sections ?? []) {
    const cp = await song.createCuePoint(Math.max(0, sec.start_beat));
    cp.name = sec.name;
  }

  for (const entry of plan.clips) {
    const track = midiTracks.find((t) => t.handleId === entry.track_id);
    if (!track || !track.createMidiClip) continue;
    const dur = Math.max(bpb, entry.duration_beats || bpb * 4);
    const clip = await track.createMidiClip(Math.max(0, entry.start_beat), dur);
    clip.name = entry.clip_name;

    if (entry.drum_pattern && isDrumTrack(track)) {
      clip.notes = expandDrumPattern(entry.drum_pattern, dur, sig, readDrumPadRoles(track));
      clip.color = CLIP_COLORS.drums;
    } else if (entry.notes && entry.notes.length > 0) {
      clip.notes = runMelodyValidators(entry.notes, {
        scaleMode: song.scaleMode,
        scaleName: song.scaleName,
        rootNote: song.rootNote,
        scaleIntervals: song.scaleIntervals,
        timeSignature: sig,
        clipDuration: dur,
      }).notes;
      clip.color = clipColorForTrack(track.name, false);
    }
  }
}

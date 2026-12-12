import { expandDrumPattern, type DrumPatternResult } from "../core/music/drums.js";
import { compareMidiRegisters, transposeMidiOctaves } from "../core/music/register.js";
import {
  beatsPerBar,
  CLIP_COLORS,
  clipColorForTrack,
  formatBarBeat,
  inferTrackRole,
  type MidiNote,
} from "../core/music/theory.js";
import { runMelodyValidators } from "../core/music/validators.js";
import type { LiveMidiClip, LiveTrack } from "../live/adapter.js";
import {
  buildScaleConstraint,
  buildSessionContext,
  buildSiblingContext,
  getSongTimeSignature,
  isDrumTrack,
  notesToSummary,
  readDrumPadMap,
  readDrumPadRoles,
  readSiblingMidi,
} from "../live/context-builder.js";
import { captureSessionSnapshot } from "../live/mutations.js";
import { runAgent, runTerminalGeneration, type AgentTool, type ToolDef } from "../providers/index.js";
import {
  askPromptDialog,
  DRUM_PITCH_RULE,
  getActiveConfigAndProvider,
  makeDeviceAgentTools,
  makeDrumKitAgentTools,
  makeFetchUrlAgentTool,
  MELODY_RULES,
  RENAME_CLIP_TOOL,
  SET_DRUM_PATTERN_TOOL,
  SET_NOTES_TOOL,
  type CommandRuntime,
} from "./context.js";
import { settingsCommand } from "./settings.js";

function findParentTrack(runtime: CommandRuntime, clip: LiveMidiClip): LiveTrack | undefined {
  return runtime.host.song.tracks.find(
    (t) =>
      t.kind === "midi" &&
      (t.arrangementClips.some((c) => c.handleId === clip.handleId) ||
        t.clipSlots.some((cs) => cs.clip?.handleId === clip.handleId)),
  );
}

// ─── 1. Edit existing MIDI clip ──────────────────────────────────────────────

export async function editClipCommand(runtime: CommandRuntime, arg: unknown): Promise<void> {
  const target = runtime.host.resolveTarget(arg);
  if (target.kind !== "midi_clip") {
    throw new Error("Right-click a MIDI clip to use Edit Clip.");
  }
  const clip = target.clip;
  const song = runtime.host.song;
  const parentTrack = findParentTrack(runtime, clip);
  const drumMode = parentTrack ? isDrumTrack(parentTrack) : false;

  const prompt = await askPromptDialog(runtime, {
    title: `Edit "${clip.name}"`,
    subtitle: `${drumMode ? "Drum" : "Melodic"} clip · ${clip.duration.toFixed(1)} beats`,
    submitLabel: "Apply edits",
    placeholder: drumMode
      ? "Describe groove tweaks, ghost notes, fills, or feel changes…"
      : "Describe harmony, phrasing, velocity, or rhythm edits…",
    hints: drumMode
      ? [
          { label: "Ghost snares & rolls", prompt: "Add ghost snares & hi-hat rolls" },
          { label: "Half-time feel", prompt: "Switch to half-time feel" },
          { label: "Bar 4 fill", prompt: "Add bar 4 fill" },
        ]
      : [
          { label: "7th/9th extensions", prompt: "Add 7th/9th extensions" },
          { label: "Sparser melody", prompt: "Make melody sparser with rests" },
          { label: "Humanize velocities", prompt: "Humanize velocities" },
        ],
    openSettingsHandler: () => settingsCommand(runtime),
  });
  if (!prompt) return;

  const { config, provider } = getActiveConfigAndProvider(runtime);
  const sig = getSongTimeSignature(song);

  await runtime.host.ui.withinProgressDialog(
    `Cadence — Editing "${clip.name}"…`,
    { progress: 10 },
    async (update, signal) => {
      await update("Reading session & saving snapshot…", 15);
      await captureSessionSnapshot(runtime.host, runtime.snapshots, "editClip", `Before editing "${clip.name}"`);

      const sessionCtx = buildSessionContext(song);
      const siblingCtx = buildSiblingContext(
        song,
        parentTrack?.handleId ?? "",
        clip.startTime,
        clip.endTime,
      );
      const role = inferTrackRole(parentTrack?.name ?? "", drumMode);
      const skills = runtime.skills.select({ role, prompt });
      const fetchTool = makeFetchUrlAgentTool(config, (l) => update(l, 45), signal);
      const helperTools = fetchTool ? [fetchTool] : [];

      await update("Composing edits…", 35);

      if (drumMode) {
        const res = await runTerminalGeneration({
          provider,
          signal,
          helperTools,
          onProgress: (l) => void update(l, 50),
          terminalTools: [SET_DRUM_PATTERN_TOOL, RENAME_CLIP_TOOL],
          messages: [
            {
              role: "system",
              content: [
                "You are an expert drum programmer in Ableton Live.",
                DRUM_PITCH_RULE,
                skills,
                parentTrack ? readDrumPadMap(parentTrack) : "",
              ].join("\n\n"),
            },
            {
              role: "user",
              content: [
                sessionCtx,
                siblingCtx,
                `Target drum clip: "${clip.name}" @ ${formatBarBeat(clip.startTime, sig)}, duration=${clip.duration} beats.`,
                clip.notes.length > 0 ? notesToSummary(clip.notes, 64) : "(empty clip)",
                parentTrack ? readDrumPadMap(parentTrack) : "",
                `USER REQUEST: "${prompt}"`,
              ].join("\n\n"),
            },
          ],
        });
        if (res.aborted) return;
        await update("Applying drum pattern…", 85);
        if (signal.aborted) return;
        const padRoles = parentTrack ? readDrumPadRoles(parentTrack) : undefined;
        runtime.host.withinTransaction(() => {
          for (const call of res.calls) {
            if (call.name === "set_drum_pattern") {
              const pat = call.args as unknown as DrumPatternResult;
              clip.notes = expandDrumPattern(pat, clip.duration, sig, padRoles, song.tempo);
              clip.color = CLIP_COLORS.drums;
            } else if (call.name === "rename_clip" && typeof call.args.name === "string") {
              clip.name = call.args.name;
            }
          }
        });
      } else {
        const scaleConstraint = buildScaleConstraint(song);
        const res = await runTerminalGeneration({
          provider,
          signal,
          helperTools,
          onProgress: (l) => void update(l, 50),
          terminalTools: [SET_NOTES_TOOL, RENAME_CLIP_TOOL],
          messages: [
            {
              role: "system",
              content: [
                "You are an expert music producer inside Ableton Live.",
                MELODY_RULES,
                scaleConstraint,
                skills,
              ].join("\n\n"),
            },
            {
              role: "user",
              content: [
                sessionCtx,
                siblingCtx,
                scaleConstraint,
                `Target MIDI clip: "${clip.name}" (${clip.duration} beats @ ${sig.numerator}/${sig.denominator}).`,
                clip.notes.length > 0 ? notesToSummary(clip.notes, 96) : "(empty clip)",
                `USER REQUEST: "${prompt}"`,
              ].join("\n\n"),
            },
          ],
        });
        if (res.aborted) return;
        await update("Applying MIDI edits…", 85);
        if (signal.aborted) return;
        runtime.host.withinTransaction(() => {
          for (const call of res.calls) {
            if (call.name === "set_notes") {
              const rawNotes = (call.args.notes ?? []) as MidiNote[];
              const { notes } = runMelodyValidators(rawNotes, {
                scaleMode: song.scaleMode,
                scaleName: song.scaleName,
                rootNote: song.rootNote,
                scaleIntervals: song.scaleIntervals,
                timeSignature: sig,
                clipDuration: clip.duration,
                role,
                slideMode: Boolean(call.args.slide_mode),
                allowBorrowedChords: Boolean(call.args.allow_borrowed_chords),
                maxOnsetsPerBar: role === "chords" ? 16 : role === "bass" ? 16 : 8,
              });
              clip.notes = notes;
              clip.color = clipColorForTrack(parentTrack?.name ?? "", false);
            } else if (call.name === "rename_clip" && typeof call.args.name === "string") {
              clip.name = call.args.name;
            }
          }
        });
      }

      await update("Done!", 100);
    },
  );
}

// ─── 2. Generate new MIDI clip on track ───────────────────────────────────────

export async function generateClipCommand(runtime: CommandRuntime, arg: unknown): Promise<void> {
  const target = runtime.host.resolveTarget(arg);
  if (target.kind !== "midi_track") {
    throw new Error("Right-click a MIDI track to generate a clip.");
  }
  const track = target.track;
  const song = runtime.host.song;
  const sig = getSongTimeSignature(song);
  const bpb = beatsPerBar(sig);

  const prompt = await askPromptDialog(runtime, {
    title: "Generate",
    subtitle: `${track.name} · ${song.tempo.toFixed(0)} BPM · ${sig.numerator}/${sig.denominator}`,
    submitLabel: "Generate",
    placeholder: "Describe the sound you're imagining…",
    hints: isDrumTrack(track)
      ? [
          { label: "Boom-bap groove", prompt: "Boom bap groove, heavy kick" },
          { label: "Trap hats + 808", prompt: "Modern trap hats + 808 bounce" },
          { label: "Dembow 4-bar", prompt: "Classic dembow 4-bar beat" },
        ]
      : [
          { label: "Melodic hook", prompt: "4-bar melodic hook with space" },
          { label: "Neo-soul 9ths", prompt: "Warm neo-soul 7th/9th chords" },
          { label: "Locked sub bass", prompt: "Sub bass locked to the kick" },
        ],
    openSettingsHandler: () => settingsCommand(runtime),
  });
  if (!prompt) return;

  const { config, provider } = getActiveConfigAndProvider(runtime);
  const drumIntent = /\bdrum|beat\b|kick|snare|hi.?hat|\bhat\b|percussion|groove|\b808\b|kit/i.test(prompt);
  const drumMode = isDrumTrack(track) || (track.devices.length === 0 && drumIntent);

  await runtime.host.ui.withinProgressDialog(
    `Cadence — Generating on "${track.name}"…`,
    { progress: 10 },
    async (update, signal) => {
      await update("Reading session & saving snapshot…", 15);
      await captureSessionSnapshot(runtime.host, runtime.snapshots, "generateClip", `Before generating on "${track.name}"`);

      const sessionCtx = buildSessionContext(song);
      const maxEnd = track.arrangementClips.reduce((m, c) => Math.max(m, c.endTime), bpb * 4);
      const siblingCtx = buildSiblingContext(song, track.handleId, 0, maxEnd);
      const fetchTool = makeFetchUrlAgentTool(config, (l) => update(l, 50), signal);

      if (drumMode) {
        const createDrumTool: ToolDef = {
          type: "function",
          function: {
            name: "create_drum_clip",
            description: "Create a new drum clip with a bar-repeating pattern.",
            strict: true,
            parameters: {
              type: "object",
              additionalProperties: false,
              required: ["startTime", "duration", "clipName", "base_pattern", "variation_bars", "reasoning"],
              properties: {
                startTime: { type: "number" },
                duration: { type: "number" },
                clipName: { type: "string" },
                base_pattern: SET_DRUM_PATTERN_TOOL.function.parameters.properties &&
                  (SET_DRUM_PATTERN_TOOL.function.parameters.properties as Record<string, unknown>).base_pattern,
                variation_bars: SET_DRUM_PATTERN_TOOL.function.parameters.properties &&
                  (SET_DRUM_PATTERN_TOOL.function.parameters.properties as Record<string, unknown>).variation_bars,
                reasoning: { type: "string" },
              },
            },
          },
        };

        const tools: AgentTool[] = [
          {
            def: createDrumTool,
            handler: async (args) => {
              const startTime = Number(args.startTime ?? 0);
              const duration = Math.max(bpb, Number(args.duration ?? bpb * 4));
              const clipName = String(args.clipName ?? "AI Drums");
              const pat = args as unknown as DrumPatternResult;
              const padRoles = readDrumPadRoles(track);
              const clip = await track.createMidiClip!(startTime, duration);
              clip.name = clipName;
              clip.notes = expandDrumPattern(pat, duration, sig, padRoles, song.tempo);
              clip.color = CLIP_COLORS.drums;
              return `Created "${clipName}" (${clip.notes.length} hits, ${duration} beats).`;
            },
          },
          ...makeDrumKitAgentTools(track, (l) => update(l, 55), runtime.configManager.storageDir),
          ...makeDeviceAgentTools(track, (l) => update(l, 65)),
          ...(fetchTool ? [fetchTool] : []),
        ];

        await runAgent({
          provider,
          signal,
          tools,
          onProgress: (l) => void update(l, 55),
          messages: [
            {
              role: "system",
              content: [
                "You are a drum programmer & kit builder inside Ableton Live.",
                "If the track has no DrumRack, load or build a kit first, then add 1-2 fitting Audio FX (e.g. Drum Buss, Glue Compressor, Saturator, EQ Eight) and dial key parameters before calling create_drum_clip.",
                DRUM_PITCH_RULE,
                runtime.skills.select({ role: "drums", prompt }),
                readDrumPadMap(track),
              ].join("\n\n"),
            },
            {
              role: "user",
              content: [sessionCtx, siblingCtx, readDrumPadMap(track), `Track: "${track.name}"`, `USER REQUEST: "${prompt}"`].join("\n\n"),
            },
          ],
        });
      } else {
        const role = inferTrackRole(track.name, false);
        const scaleConstraint = buildScaleConstraint(song);
        const createClipTool: ToolDef = {
          type: "function",
          function: {
            name: "create_clip",
            description: "Create a new MIDI clip on the track.",
            strict: false,
            parameters: {
              type: "object",
              additionalProperties: false,
              required: ["startTime", "duration", "clipName", "phrase_plan", "notes", "reasoning"],
              properties: {
                startTime: { type: "number" },
                duration: { type: "number" },
                clipName: { type: "string" },
                phrase_plan: { type: "string" },
                slide_mode: { type: "boolean" },
                allow_borrowed_chords: { type: "boolean" },
                fit_register: { type: "boolean", description: "Enable whole-octave register fitting when the user leaves the register open and pitches play a tonal instrument." },
                notes: (SET_NOTES_TOOL.function.parameters.properties as Record<string, unknown>).notes,
                reasoning: { type: "string" },
              },
            },
          },
        };

        const tools: AgentTool[] = [
          {
            def: createClipTool,
            handler: async (args) => {
              const startTime = Number(args.startTime ?? 0);
              const duration = Math.max(bpb, Number(args.duration ?? bpb * 4));
              const clipName = String(args.clipName ?? "AI Clip");
              const rawNotes = (args.notes ?? []) as MidiNote[];
              let { notes, report } = runMelodyValidators(rawNotes, {
                scaleMode: song.scaleMode,
                scaleName: song.scaleName,
                rootNote: song.rootNote,
                scaleIntervals: song.scaleIntervals,
                timeSignature: sig,
                clipDuration: duration,
                role,
                slideMode: Boolean(args.slide_mode),
                allowBorrowedChords: Boolean(args.allow_borrowed_chords),
                maxOnsetsPerBar: role === "chords" ? 16 : role === "bass" ? 16 : 8,
              });
              let octaveShift = 0;
              if (args.fit_register === true && role !== "unknown" && !isDrumTrack(track)) {
                const { siblingNotes } = readSiblingMidi(song, track.handleId, startTime, duration);
                octaveShift = compareMidiRegisters(notes, role, siblingNotes)?.recommendedOctaveShift ?? 0;
                if (octaveShift) notes = transposeMidiOctaves(notes, octaveShift) ?? notes;
              }
              const clip = await track.createMidiClip!(startTime, duration);
              clip.name = clipName;
              clip.notes = notes;
              clip.color = clipColorForTrack(track.name, false);
              const registerReport = octaveShift ? `, shifted ${octaveShift > 0 ? "+" : ""}${octaveShift} octave(s)` : "";
              return `Created "${clipName}" (${notes.length} notes, ${report}${registerReport}).`;
            },
          },
          ...makeDeviceAgentTools(track, (l) => update(l, 60)),
          ...(fetchTool ? [fetchTool] : []),
        ];

        await runAgent({
          provider,
          signal,
          tools,
          onProgress: (l) => void update(l, 55),
          messages: [
            {
              role: "system",
              content: [
                "You are a composer & sound designer agent inside Ableton Live.",
                "If the track has 0 devices, insert an appropriate Live instrument first (Drift, Wavetable, Electric, or Operator), then add 1-3 genre-fitting Audio FX (e.g. EQ Eight, Auto Filter, Saturator, Chorus-Ensemble, Echo, Hybrid Reverb, Auto Pan, Utility) and dial key parameters so the track sounds mixed and alive rather than raw/dry.",
                "Set fit_register on create_clip for a new bass, chord, or melody part when the register is open.",
                MELODY_RULES,
                scaleConstraint,
                runtime.skills.select({ role, prompt }),
              ].join("\n\n"),
            },
            {
              role: "user",
              content: [sessionCtx, siblingCtx, scaleConstraint, `Target track: "${track.name}"`, `USER REQUEST: "${prompt}"`].join("\n\n"),
            },
          ],
        });
      }

      await update("Done!", 100);
    },
  );
}

// ─── 3. Generate Multi-Take Variations onto Native Ableton Take Lanes ─────────

export async function generateTakesCommand(runtime: CommandRuntime, arg: unknown): Promise<void> {
  const target = runtime.host.resolveTarget(arg);
  let track: LiveTrack | undefined;
  let startBeat = 0;
  let durationBeats: number | undefined;

  if (target.kind === "midi_track") {
    track = target.track;
  } else if (target.kind === "midi_clip") {
    track = findParentTrack(runtime, target.clip);
    startBeat = target.clip.startTime;
    durationBeats = target.clip.duration;
  }
  if (!track || track.kind !== "midi") {
    throw new Error("Right-click a MIDI track or MIDI clip to generate Take Lane variations.");
  }

  const song = runtime.host.song;
  const sig = getSongTimeSignature(song);
  const duration = durationBeats ?? beatsPerBar(sig) * 4;
  const drumMode = isDrumTrack(track);

  const prompt = await askPromptDialog(runtime, {
    title: "Generate 3 takes",
    subtitle: `${track.name} · ${duration} beats · ${song.tempo.toFixed(0)} BPM`,
    submitLabel: "Generate 3 takes",
    placeholder: "Describe the sound you're imagining…",
    hints: [
      { label: "Melodic variations", prompt: "3 distinct melodic variations (simple, syncopated, soaring)" },
      { label: "Groove", prompt: "3 groove variations (laid-back, busy, minimal)" },
      { label: "Chord inversions", prompt: "3 chord voicing inversions" },
    ],
    openSettingsHandler: () => settingsCommand(runtime),
  });
  if (!prompt) return;

  const { provider } = getActiveConfigAndProvider(runtime);
  const role = inferTrackRole(track.name, drumMode);

  const TAKES_TOOL: ToolDef = {
    type: "function",
    function: {
      name: "create_takes",
      description: "Create 3 distinct musical variations for comping across Ableton Take Lanes.",
      strict: true,
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["takes", "reasoning"],
        properties: {
          takes: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              required: ["take_name", "notes"],
              properties: {
                take_name: { type: "string" },
                notes: (SET_NOTES_TOOL.function.parameters.properties as Record<string, unknown>).notes,
              },
            },
          },
          reasoning: { type: "string" },
        },
      },
    },
  };

  await runtime.host.ui.withinProgressDialog(
    `Cadence — Creating Take Lane variations on "${track.name}"…`,
    { progress: 15 },
    async (update, signal) => {
      await captureSessionSnapshot(runtime.host, runtime.snapshots, "generateTakes", `Before takes on "${track.name}"`);
      const scaleConstraint = buildScaleConstraint(song);
      await update("Composing 3 takes…", 40);

      const res = await runTerminalGeneration({
        provider,
        signal,
        terminalTools: [TAKES_TOOL],
        messages: [
          {
            role: "system",
            content: [
              "Generate 3 genuinely distinct musical takes for Ableton comping.",
              drumMode ? DRUM_PITCH_RULE : MELODY_RULES,
              drumMode ? readDrumPadMap(track!) : scaleConstraint,
              runtime.skills.select({ role, prompt }),
            ].join("\n\n"),
          },
          {
            role: "user",
            content: [
              buildSessionContext(song),
              buildSiblingContext(song, track!.handleId, startBeat, startBeat + duration),
              `Generate 3 takes for track "${track!.name}", startBeat=${startBeat}, duration=${duration} beats.`,
              `USER REQUEST: "${prompt}"`,
            ].join("\n\n"),
          },
        ],
      });
      if (res.aborted) return;

      await update("Writing Take Lanes to Live…", 80);
      if (signal.aborted) return;
      const call = res.calls.find((c) => c.name === "create_takes");
      const takes = ((call?.args.takes as Array<{ take_name: string; notes: MidiNote[] }>) ?? []).slice(0, 5);
      const padRoles = drumMode ? readDrumPadRoles(track!) : undefined;

      for (const t of takes) {
        if (signal.aborted) return;
        const lane = await track!.createTakeLane();
        lane.name = t.take_name;
        const clip = await lane.createMidiClip(startBeat, duration);
        clip.name = t.take_name;
        clip.color = clipColorForTrack(track!.name, drumMode);
        if (drumMode) {
          clip.notes = expandDrumPattern(
            { base_pattern: { hits: t.notes.map((n) => ({ pitch: n.pitch, beat: n.startTime % beatsPerBar(sig), velocity: n.velocity ?? 95 })) }, variation_bars: [] },
            duration,
            sig,
            padRoles,
            song.tempo,
          );
        } else {
          clip.notes = runMelodyValidators(t.notes, {
            scaleMode: song.scaleMode,
            scaleName: song.scaleName,
            rootNote: song.rootNote,
            scaleIntervals: song.scaleIntervals,
            timeSignature: sig,
            clipDuration: duration,
            role,
            maxOnsetsPerBar: role === "chords" ? 16 : role === "bass" ? 16 : 8,
          }).notes;
        }
      }

      await update("Done!", 100);
    },
  );
}

// ─── 4. Multi-Track Song / Beat Builder ───────────────────────────────────────

export async function buildSongCommand(runtime: CommandRuntime): Promise<void> {
  const song = runtime.host.song;
  const sig = getSongTimeSignature(song);

  const prompt = await askPromptDialog(runtime, {
    title: "Build song starter",
    subtitle: "MIDI tracks · Live instruments · coordinated clips & cue points",
    submitLabel: "Build song",
    placeholder: "Describe the genre, tempo, key, and instruments…",
    hints: [
      { label: "92 BPM boom-bap", prompt: "92 BPM soulful boom bap starter: drums, Rhodes chords, sub bass, sparse lead" },
      { label: "126 BPM deep house", prompt: "126 BPM deep house groove: 4x4 drums, off-beat bass, lush synth stabs" },
      { label: "140 BPM dark trap", prompt: "140 BPM dark trap beat: 808, crisp hats, eerie bell melody" },
    ],
    openSettingsHandler: () => settingsCommand(runtime),
  });
  if (!prompt) return;

  const { provider } = getActiveConfigAndProvider(runtime);

  const BUILD_SONG_TOOL: ToolDef = {
    type: "function",
    function: {
      name: "build_song_starter",
      description: "Create new MIDI tracks, set tempo, insert built-in Live instruments + per-track Audio FX + Master bus FX, write clips, and add cue markers.",
      strict: false,
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["tempo", "tracks", "cue_points", "reasoning"],
        properties: {
          tempo: { type: "number" },
          master_fx: {
            type: "array",
            items: { type: "string" },
            description: "Optional Master bus Audio FX chain (e.g. ['EQ Eight', 'Glue Compressor', 'Limiter']).",
          },
          tracks: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              required: ["name", "role", "instrument", "clip_name", "duration_beats", "notes"],
              properties: {
                name: { type: "string" },
                role: { type: "string", enum: ["drums", "bass", "chords", "melody"] },
                instrument: { type: "string", description: "Built-in Live device: Drift, Wavetable, Electric, Operator, or Drum Rack" },
                audio_fx: {
                  type: "array",
                  items: { type: "string" },
                  description: "1-3 genre-fitting Live Audio FX to insert after the instrument (e.g. Drum Buss, Glue Compressor, Saturator, EQ Eight, Auto Filter, Chorus-Ensemble, Echo, Hybrid Reverb, Auto Pan, Utility).",
                },
                clip_name: { type: "string" },
                duration_beats: { type: "number" },
                notes: (SET_NOTES_TOOL.function.parameters.properties as Record<string, unknown>).notes,
              },
            },
          },
          cue_points: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              required: ["name", "time_beats"],
              properties: {
                name: { type: "string" },
                time_beats: { type: "number" },
              },
            },
          },
          reasoning: { type: "string" },
        },
      },
    },
  };

  await runtime.host.ui.withinProgressDialog(
    "Cadence — Building multi-track song starter…",
    { progress: 15 },
    async (update, signal) => {
      await captureSessionSnapshot(runtime.host, runtime.snapshots, "buildSong", "Before song starter");
      const scaleConstraint = buildScaleConstraint(song);
      await update("Designing tracks & parts…", 35);

      const res = await runTerminalGeneration({
        provider,
        signal,
        terminalTools: [BUILD_SONG_TOOL],
        messages: [
          {
            role: "system",
            content: [
              "You are a music producer scaffolding a cohesive multi-track starter in Ableton Live.",
              MELODY_RULES,
              DRUM_PITCH_RULE,
              scaleConstraint,
              runtime.skills.select({ role: "melody", prompt }),
            ].join("\n\n"),
          },
          {
            role: "user",
            content: [buildSessionContext(song), scaleConstraint, `USER REQUEST: "${prompt}"`].join("\n\n"),
          },
        ],
      });
      if (res.aborted) return;

      const call = res.calls.find((c) => c.name === "build_song_starter");
      if (!call) return;

      const plan = call.args as {
        tempo: number;
        master_fx?: string[];
        tracks: Array<{
          name: string;
          role: "drums" | "bass" | "chords" | "melody";
          instrument: string;
          audio_fx?: string[];
          clip_name: string;
          duration_beats: number;
          notes: MidiNote[];
        }>;
        cue_points: Array<{ name: string; time_beats: number }>;
      };

      await update("Creating tracks, instruments, FX & clips…", 70);
      if (signal.aborted) return;
      if (Number.isFinite(plan.tempo) && plan.tempo >= 40 && plan.tempo <= 240) {
        song.tempo = plan.tempo;
      }

      for (const spec of plan.tracks) {
        if (signal.aborted) return;
        const track = await song.createMidiTrack();
        track.name = spec.name;
        if (spec.instrument) {
          try {
            await track.insertDevice(spec.instrument, 0);
          } catch {
            // Skip if instrument name unavailable
          }
        }
        const fxList = Array.isArray(spec.audio_fx) ? spec.audio_fx.slice(0, 4) : [];
        for (const fxName of fxList) {
          if (typeof fxName !== "string" || !fxName.trim()) continue;
          try {
            await track.insertDevice(fxName.trim(), track.devices.length);
          } catch {
            // Skip unavailable edition-specific FX
          }
        }
        const dur = Math.max(beatsPerBar(sig), spec.duration_beats || beatsPerBar(sig) * 4);
        const clip = await track.createMidiClip!(0, dur);
        clip.name = spec.clip_name;
        clip.color = clipColorForTrack(spec.name, spec.role === "drums");
        if (spec.role === "drums") {
          clip.notes = spec.notes.map((n) => ({
            pitch: Math.max(0, Math.min(127, Math.round(n.pitch))),
            startTime: Math.max(0, n.startTime),
            duration: 0.125,
            velocity: Math.max(1, Math.min(127, Math.round(n.velocity ?? 100))),
            muted: false,
            ...(n.probability !== undefined ? { probability: Math.max(0, Math.min(1, n.probability)) } : {}),
            ...(n.velocityDeviation !== undefined ? { velocityDeviation: n.velocityDeviation } : {}),
            ...(n.releaseVelocity !== undefined ? { releaseVelocity: n.releaseVelocity } : {}),
          }));
        } else {
          clip.notes = runMelodyValidators(spec.notes, {
            scaleMode: song.scaleMode,
            scaleName: song.scaleName,
            rootNote: song.rootNote,
            scaleIntervals: song.scaleIntervals,
            timeSignature: sig,
            clipDuration: dur,
            role: spec.role,
            maxOnsetsPerBar: spec.role === "chords" ? 16 : spec.role === "bass" ? 16 : 8,
          }).notes;
        }
      }

      if (Array.isArray(plan.master_fx) && song.mainTrack.devices.length === 0) {
        for (const fxName of plan.master_fx.slice(0, 4)) {
          if (typeof fxName !== "string" || !fxName.trim()) continue;
          try {
            await song.mainTrack.insertDevice(fxName.trim(), song.mainTrack.devices.length);
          } catch {
            // Skip unavailable edition-specific FX
          }
        }
      }

      for (const cpSpec of plan.cue_points ?? []) {
        const cp = await song.createCuePoint(Math.max(0, cpSpec.time_beats));
        cp.name = cpSpec.name;
      }

      await update("Done!", 100);
    },
  );
}

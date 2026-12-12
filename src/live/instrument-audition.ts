import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { combineAuditionAudio } from "../core/audio/audition.js";
import {
  audioTapNotInstalledMessage,
  captureAbletonAudio,
  getNativeAudioTapPaths,
  isAudioTapInstalled,
} from "../core/audio/live-capture.js";
import { loadLibraryIndex, type IndexedDrumKit } from "../core/library/indexer.js";
import { transposeMidiOctaves } from "../core/music/register.js";
import { beatsPerBar, type MidiNote } from "../core/music/theory.js";
import type { AudioAttachment } from "../providers/types.js";
import type { AbletonOscSidecar } from "../sidecar/osc-client.js";
import type { LiveHost, LiveMidiClip, LiveTrack } from "./adapter.js";
import { getSongTimeSignature, isDrumTrack } from "./context-builder.js";
import { buildPadsIntoRack } from "./drum-kits.js";

export const BROWSER_PRESET_CATEGORIES = ["instruments", "plugins", "drums", "user_library", "packs"] as const;
export const INSTRUMENT_CATEGORIES = ["native", ...BROWSER_PRESET_CATEGORIES, "drum_kit"] as const;
type InstrumentCategory = (typeof INSTRUMENT_CATEGORIES)[number];

interface Candidate {
  name: string;
  category?: InstrumentCategory;
  octaveShift: number;
}

interface LoadedSound {
  loadedName: string;
  loadedVia: "NativeSDK" | "CadenceOSC" | "DrumRack";
}

interface AuditionOptions {
  host: LiveHost;
  osc?: AbletonOscSidecar;
  storageDir: string;
  track: LiveTrack;
  clipId?: string;
  bars?: number;
  candidates: unknown;
  bridgeAdminToken?: string;
  signal?: AbortSignal;
  _captureOverride?: Parameters<typeof captureAbletonAudio>[0]["_captureOverride"];
}

const activeAuditions = new WeakSet<LiveHost>();
const MAX_PHRASE_SECONDS = 4.6;
const PREROLL_SECONDS = 0.75;
const TAIL_SECONDS = 0.45;

function parseCandidates(raw: unknown, drums: boolean): Candidate[] {
  if (!Array.isArray(raw) || raw.length < 2 || raw.length > 3) {
    throw new Error("Provide 2 or 3 different sounds or octave options to audition.");
  }

  const seen = new Set<string>();
  return raw.map((value) => {
    const input = value as { name?: unknown; category?: unknown; octave_shift?: unknown } | null;
    const name = typeof input?.name === "string" ? input.name.trim() : "";
    const category = input?.category as InstrumentCategory | undefined;
    const octaveShift = input?.octave_shift ?? 0;
    if (!name || (category !== undefined && !INSTRUMENT_CATEGORIES.includes(category))) {
      throw new Error("Each candidate needs a name and a supported category if supplied.");
    }
    if (typeof octaveShift !== "number" || !Number.isInteger(octaveShift) || Math.abs(octaveShift) > 2) {
      throw new Error("octave_shift must be a whole number from -2 through 2.");
    }
    if (octaveShift && (drums || category === "drum_kit" || category === "drums")) {
      throw new Error("Drum Rack auditions use the existing MIDI pad pitches. Set octave_shift to 0 for drums.");
    }
    const key = `${name.toLowerCase()}\n${category ?? ""}\n${octaveShift}`;
    if (seen.has(key)) throw new Error(`Duplicate audition candidate "${name}".`);
    seen.add(key);
    return { name, category, octaveShift };
  });
}

function resolveSourceClip(track: LiveTrack, clipId?: string): LiveMidiClip {
  const clips = [...track.arrangementClips, ...track.clipSlots.map((slot) => slot.clip)]
    .filter((clip): clip is LiveMidiClip => clip?.kind === "midi");
  const selected = clipId
    ? clips.find((clip) => clip.handleId === clipId)
    : clips.find((clip) => !clip.muted && clip.notes.some((note) => !note.muted && note.probability !== 0));
  if (!selected) throw new Error(`No ${clipId ? `MIDI clip "${clipId}"` : "playable MIDI clip"} found on "${track.name}".`);
  return selected;
}

function copyPhrase(clip: LiveMidiClip, maxBeats: number): { notes: MidiNote[]; duration: number } {
  const duration = Math.min(clip.duration, maxBeats);
  const notes: MidiNote[] = [];
  const source = clip.notes;
  const start = clip.startMarker ?? 0;
  const canRepeat = clip.looping && clip.loopStart !== undefined && clip.loopEnd !== undefined
    && clip.loopEnd - clip.loopStart >= 0.25;
  let sourceStart = start;
  let destinationStart = 0;
  const sourceEnd = canRepeat ? clip.loopEnd! : (clip.endMarker ?? start + clip.duration);

  while (destinationStart < duration) {
    const length = Math.min(duration - destinationStart, sourceEnd - sourceStart);
    if (length <= 0) break;
    const end = sourceStart + length;
    for (const note of source) {
      if (note.startTime < sourceStart || note.startTime >= end) continue;
      notes.push({
        ...note,
        startTime: destinationStart + note.startTime - sourceStart,
        duration: Math.min(note.duration, end - note.startTime),
      });
    }
    if (!canRepeat) break;
    destinationStart += length;
    sourceStart = clip.loopStart!;
  }

  if (!notes.some((note) => !note.muted && note.probability !== 0)) {
    throw new Error(`The start of "${clip.name}" contains no audible MIDI notes. Choose a different clip or audition more bars.`);
  }
  return { notes, duration };
}

function browserName(name: string): string {
  return name.trim().toLowerCase().replace(/\.(adg|adv|aupreset|vstpreset)$/, "");
}

async function loadSound(
  host: LiveHost,
  osc: AbletonOscSidecar,
  scratch: LiveTrack,
  candidate: Candidate,
  notes: MidiNote[],
  kits: IndexedDrumKit[],
): Promise<LoadedSound> {
  if (candidate.category === "drum_kit") {
    const key = browserName(candidate.name);
    const kit = kits.find((entry) => browserName(entry.name) === key || entry.slug === key);
    if (!kit) throw new Error(`Kit "${candidate.name}" is missing from the local Drum Rack index.`);
    const playedPitches = new Set(notes.filter((n) => !n.muted && n.probability !== 0).map((n) => n.pitch));
    const pads = kit.pads.filter((pad) => playedPitches.has(pad.note));
    if (pads.length !== playedPitches.size) {
      const missing = [...playedPitches].filter((note) => !pads.some((pad) => pad.note === note));
      throw new Error(`Kit "${kit.name}" has no samples for MIDI drum pads ${missing.join(", ")}.`);
    }
    const log = await buildPadsIntoRack(scratch, pads);
    const failures = log.filter((line) => line.startsWith("FAILED"));
    if (failures.length) throw new Error(failures.join(" "));
    return { loadedName: kit.name, loadedVia: "DrumRack" };
  }

  if (candidate.category === "native" || candidate.category === undefined) {
    try {
      const device = await scratch.insertDevice(candidate.name, 0);
      return { loadedName: device.name, loadedVia: "NativeSDK" };
    } catch (err) {
      if (candidate.category === "native") throw err;
    }
  }

  const index = host.song.tracks.findIndex((track) => track.handleId === scratch.handleId);
  if (index < 0) throw new Error("The temporary audition track is unavailable.");
  const loaded = await osc.loadBrowserItem(index, candidate.name, candidate.category ?? "instruments", 2500, { trackName: scratch.name })
    .catch((err) => { throw new Error(`Exact Browser loading failed. Update CadenceOSC and check its connection. ${(err as Error).message}`); });
  if (!loaded.ok || browserName(loaded.loadedName) !== browserName(candidate.name)) {
    throw new Error(`Browser sound "${candidate.name}" was not found. Use an exact name from list_browser_presets.`);
  }
  return { loadedName: loaded.loadedName, loadedVia: "CadenceOSC" };
}

export async function auditionInstrumentCandidates(opts: AuditionOptions) {
  const { host, osc, storageDir, track, signal } = opts;
  if (track.kind !== "midi") throw new Error("Instrument auditions require a MIDI track.");
  const candidates = parseCandidates(opts.candidates, isDrumTrack(track));
  const clip = resolveSourceClip(track, opts.clipId);
  const bars = opts.bars ?? 2;
  if (!Number.isFinite(bars) || bars <= 0 || bars > 4) throw new Error("bars must be greater than 0 and at most 4.");
  const beatsPerSecond = Math.max(20, host.song.tempo || 120) / 60;
  const phrase = copyPhrase(clip, Math.min(bars * beatsPerBar(getSongTimeSignature(host.song)), MAX_PHRASE_SECONDS * beatsPerSecond));
  const durationSec = PREROLL_SECONDS + phrase.duration / beatsPerSecond + TAIL_SECONDS;

  if (!isAudioTapInstalled(storageDir) && !opts._captureOverride) {
    throw new Error(`Instrument auditions require native Live audio capture. ${audioTapNotInstalledMessage()}`);
  }
  if (!osc?.isEnabled()) throw new Error("Instrument auditions require CadenceOSC connected to Ableton Live.");
  if (activeAuditions.has(host)) throw new Error("An instrument audition is already running in this Live Set.");

  activeAuditions.add(host);
  try {
    signal?.throwIfAborted();
    const transport = await osc.getTransportState().catch(() => null);
    if (!transport) throw new Error("Instrument auditions require CadenceOSC connected to Ableton Live.");
    if (transport.isPlaying) throw new Error("Stop Ableton playback before running an instrument audition.");

    const kits = candidates.some((candidate) => candidate.category === "drum_kit") ? loadLibraryIndex(storageDir).kits : [];
    const heard = new Set<string>();
    const previews: Array<{ label: string; attachment: AudioAttachment }> = [];
    const results: Array<{
      label: string;
      name: string;
      category?: InstrumentCategory;
      octaveShift: number;
      loadedName?: string;
      loadedVia?: LoadedSound["loadedVia"];
      rmsDb?: number;
      summary?: string;
      error?: string;
    }> = [];

    for (const [index, candidate] of candidates.entries()) {
      signal?.throwIfAborted();
      const label = String.fromCharCode(65 + index);
      const result: (typeof results)[number] = { label, ...candidate };
      results.push(result);
      let scratch: LiveTrack | undefined;
      try {
        const notes = transposeMidiOctaves(phrase.notes, candidate.octaveShift);
        if (!notes) {
          throw new Error("This octave would take notes outside the MIDI pitch range 0–127.");
        }
        scratch = await host.song.createMidiTrack();
        scratch.name = `Cadence Audition ${label} ${randomUUID().slice(0, 8)}`;
        scratch.mute = true;
        if (scratch.arm) scratch.arm = false;
        const sound = await loadSound(host, osc, scratch, candidate, notes, kits);
        Object.assign(result, sound);
        const soundKey = `${browserName(sound.loadedName)}\n${candidate.octaveShift}`;
        if (heard.has(soundKey)) throw new Error(`The same sound and octave already loaded for an earlier candidate.`);
        if (!scratch.createMidiClip) throw new Error("The temporary audition track does not support Arrangement MIDI clips.");
        const previewClip = await scratch.createMidiClip(PREROLL_SECONDS * beatsPerSecond, Math.max(0.25, phrase.duration));
        previewClip.name = clip.name;
        previewClip.looping = false;
        previewClip.notes = notes;

        signal?.throwIfAborted();
        scratch.mute = false;
        const offset = candidate.octaveShift ? ` (${candidate.octaveShift > 0 ? "+" : ""}${candidate.octaveShift} octave${Math.abs(candidate.octaveShift) > 1 ? "s" : ""})` : "";
        const previewLabel = `${label} — ${sound.loadedName}${offset}`;
        const capture = await captureAbletonAudio({
          host, osc, storageDir, durationSec, label: previewLabel,
          source: "ableton_live", startBeat: 0, soloTracks: [scratch.handleId],
          requireStoppedTransport: true, mono: false,
          bridgeAdminToken: opts.bridgeAdminToken, _captureOverride: opts._captureOverride,
        });
        result.rmsDb = capture.prepared.rmsDb;
        if (capture.prepared.isSilent) throw new Error("Ableton returned near-silent audio for this candidate.");
        result.summary = capture.dsp?.summary;
        heard.add(soundKey);
        previews.push({ label: previewLabel, attachment: capture.prepared.attachment });
      } catch (err) {
        result.error = (err as Error).message;
      } finally {
        if (scratch) {
          scratch.mute = true;
          try {
            await host.song.deleteTrack(scratch);
          } catch (err) {
            throw new Error(`Could not remove muted temporary track "${scratch.name}" (${scratch.handleId}): ${(err as Error).message}`);
          }
        }
      }
    }

    signal?.throwIfAborted();
    const comparison = previews.length ? combineAuditionAudio(previews, { levelMatch: true }) : undefined;
    let comparisonWavPath: string | undefined;
    if (comparison) {
      const { capturesDir } = getNativeAudioTapPaths(storageDir);
      comparisonWavPath = path.join(capturesDir, `instrument_audition_${randomUUID()}.wav`);
      fs.writeFileSync(comparisonWavPath, Buffer.from(comparison.attachment.dataBase64, "base64"), { mode: 0o600 });
    }
    return {
      trackName: track.name,
      clipName: clip.name,
      clipId: clip.handleId,
      phraseBeats: phrase.duration,
      candidates: results,
      auditionedCount: previews.length,
      comparisonWavPath,
      comparison,
      ...(previews.length < 2 ? { warning: "Fewer than two candidates produced audio. Retry with other sounds for a comparison." } : {}),
    };
  } finally {
    activeAuditions.delete(host);
  }
}

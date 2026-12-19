import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  AudioClip,
  AudioTrack,
  Clip,
  ClipSlot,
  CuePoint,
  DataModelObject,
  Device,
  DeviceParameter,
  DrumChain,
  DrumRack,
  MidiClip,
  MidiTrack,
  RackDevice,
  Scene,
  Simpler,
  Song,
  TakeLane,
  Track,
  type ArrangementSelection,
  type ClipLoopSettings,
  type ClipSlotSelection,
  type ContextMenuScope,
  type ExtensionContext,
  type Handle,
  type NoteDescription,
} from "@ableton-extensions/sdk";
import {
  DEFAULT_TIME_SIGNATURE,
  type MidiNote,
  type TimeSignature,
} from "../core/music/theory.js";

// ─── Clean SDK-Independent Interfaces ────────────────────────────────────────

export interface LiveDeviceParameter {
  readonly handleId: string;
  readonly name: string;
  readonly min: number;
  readonly max: number;
  readonly isQuantized: boolean;
  readonly defaultValue: number;
  readonly valueItems: ReadonlyArray<{ name: string; shortName: string }>;
  getValue(): Promise<number>;
  setValue(value: number): Promise<void>;
}

export interface LiveDevice {
  readonly handleId: string;
  readonly kind: "device" | "simpler" | "drum_rack" | "rack";
  readonly name: string;
  readonly parameters: LiveDeviceParameter[];
  // Simpler extensions
  readonly sampleFilePath?: string | null;
  replaceSample?(filePath: string): Promise<void>;
  // Rack extensions
  readonly chains?: LiveChain[];
  insertChain?(index: number): Promise<LiveChain>;
}

export interface LiveChain {
  readonly handleId: string;
  readonly devices: LiveDevice[];
  receivingNote?: number;
  insertDevice(deviceName: string, index: number): Promise<LiveDevice>;
  deleteDevice(device: LiveDevice): Promise<void>;
}

export interface LiveTrackMixer {
  readonly volume: LiveDeviceParameter;
  readonly panning: LiveDeviceParameter;
  readonly sends: LiveDeviceParameter[];
}

export interface LiveClip {
  readonly handleId: string;
  readonly kind: "midi" | "audio";
  name: string;
  readonly startTime: number;
  readonly endTime: number;
  readonly duration: number;
  looping: boolean;
  color: number;
  muted: boolean;
}

export interface LiveMidiClip extends LiveClip {
  readonly kind: "midi";
  readonly startMarker?: number;
  readonly endMarker?: number;
  readonly loopStart?: number;
  readonly loopEnd?: number;
  notes: MidiNote[];
}

export interface LiveAudioClip extends LiveClip {
  readonly kind: "audio";
  readonly filePath: string;
  warping: boolean;
}

export interface LiveClipSlot {
  readonly handleId: string;
  readonly clip: LiveClip | null;
  deleteClip(): Promise<void>;
  createMidiClip(length: number): Promise<LiveMidiClip>;
  createAudioClip(args: {
    filePath: string;
    isWarped?: boolean;
    loopSettings?: ClipLoopSettings;
  }): Promise<LiveAudioClip>;
}

export interface LiveTakeLane {
  readonly handleId: string;
  name: string;
  readonly clips: LiveClip[];
  createMidiClip(startTime: number, duration: number): Promise<LiveMidiClip>;
}

export interface LiveTrack {
  readonly handleId: string;
  readonly kind: "midi" | "audio" | "other";
  name: string;
  mute: boolean;
  solo: boolean;
  readonly mutedViaSolo: boolean;
  arm: boolean;
  readonly clipSlots: LiveClipSlot[];
  readonly takeLanes: LiveTakeLane[];
  readonly arrangementClips: LiveClip[];
  readonly devices: LiveDevice[];
  readonly mixer: LiveTrackMixer;
  createTakeLane(): Promise<LiveTakeLane>;
  insertDevice(deviceName: string, index: number): Promise<LiveDevice>;
  deleteDevice(device: LiveDevice): Promise<void>;
  duplicateDevice(device: LiveDevice): Promise<LiveDevice>;
  deleteClip(clip: LiveClip): Promise<void>;
  clearClipsInRange(startTime: number, endTime: number): Promise<void>;
  createMidiClip?(startTime: number, duration: number): Promise<LiveMidiClip>;
  createAudioClip?(args: {
    filePath: string;
    startTime: number;
    duration?: number;
    isWarped?: boolean;
  }): Promise<LiveAudioClip>;
}

export interface LiveScene {
  readonly handleId: string;
  name: string;
  readonly tempo: number;
  readonly signatureNumerator: number;
  readonly signatureDenominator: number;
}

export interface LiveCuePoint {
  readonly handleId: string;
  readonly time: number;
  name: string;
}

export interface LiveSong {
  readonly tracks: LiveTrack[];
  readonly returnTracks: LiveTrack[];
  readonly mainTrack: LiveTrack;
  readonly scenes: LiveScene[];
  readonly cuePoints: LiveCuePoint[];
  tempo: number;
  readonly rootNote: number;
  readonly scaleName: string;
  readonly scaleMode: boolean;
  readonly scaleIntervals: number[];
  createAudioTrack(): Promise<LiveTrack>;
  createMidiTrack(): Promise<LiveTrack>;
  createScene(index: number): Promise<LiveScene>;
  deleteTrack(track: LiveTrack): Promise<void>;
  deleteScene(scene: LiveScene): Promise<void>;
  duplicateTrack(track: LiveTrack): Promise<LiveTrack>;
  createCuePoint(time: number): Promise<LiveCuePoint>;
  deleteCuePoint(cuePoint: LiveCuePoint): Promise<void>;
}

export type ResolvedTarget =
  | { kind: "midi_clip"; clip: LiveMidiClip }
  | { kind: "audio_clip"; clip: LiveAudioClip }
  | { kind: "midi_track"; track: LiveTrack }
  | { kind: "audio_track"; track: LiveTrack }
  | { kind: "drum_rack"; device: LiveDevice }
  | { kind: "simpler"; device: LiveDevice }
  | { kind: "scene"; scene: LiveScene }
  | { kind: "clip_slot"; slot: LiveClipSlot }
  | { kind: "unknown" };

export interface LiveArrangementSelection {
  timeStart: number;
  timeEnd: number;
  lanes: LiveTrack[];
}

export interface LiveUi {
  registerContextMenuAction(
    scope: ContextMenuScope<"1.0.0">,
    title: string,
    commandId: string,
  ): Promise<() => Promise<void>>;
  showModalDialog(url: string, width: number, height: number): Promise<string>;
  withinProgressDialog<T>(
    text: string,
    options: { progress?: number },
    callback: (
      update: (updateText: string, progress?: number) => Promise<void>,
      abortSignal: AbortSignal,
    ) => Promise<T>,
  ): Promise<T>;
}

export interface LiveResources {
  renderPreFxAudio(track: LiveTrack, startTime: number, endTime: number): Promise<string>;
  importIntoProject(filePath: string): Promise<string>;
}

export interface LiveEnvironment {
  readonly storageDirectory?: string;
  readonly tempDirectory?: string;
  readonly language?: string;
}

export interface LiveHost {
  readonly isSimulated: boolean;
  readonly song: LiveSong;
  readonly ui: LiveUi;
  readonly resources: LiveResources;
  readonly environment: LiveEnvironment;
  registerCommand(commandId: string, callback: (...args: unknown[]) => void): void;
  executeCommand(commandId: string, ...args: unknown[]): void;
  resolveTarget(arg: unknown): ResolvedTarget;
  resolveArrangementSelection(arg: unknown): LiveArrangementSelection;
  resolveClipSlotSelection(arg: unknown): LiveClipSlot[];
  withinTransaction<T>(fn: () => T): T;
}

// ─── Real Ableton SDK Implementation ─────────────────────────────────────────

function hid(obj: { handle: Handle }): string {
  return obj.handle.id.toString();
}

function wrapParam(p: DeviceParameter<"1.0.0">): LiveDeviceParameter {
  return {
    get handleId() {
      return hid(p);
    },
    get name() {
      return p.name;
    },
    get min() {
      return p.min;
    },
    get max() {
      return p.max;
    },
    get isQuantized() {
      return p.isQuantized;
    },
    get defaultValue() {
      return p.defaultValue;
    },
    get valueItems() {
      return p.valueItems;
    },
    getValue: () => p.getValue(),
    setValue: (v: number) => p.setValue(v),
  };
}

function wrapChain(c: RackDevice<"1.0.0">["chains"][number]): LiveChain {
  const isDrum = c instanceof DrumChain;
  return {
    get handleId() {
      return hid(c);
    },
    get devices() {
      return c.devices.map(wrapDevice);
    },
    get receivingNote() {
      return isDrum ? Number(c.receivingNote) : undefined;
    },
    set receivingNote(v: number | undefined) {
      if (isDrum && v !== undefined) c.receivingNote = Number(v);
    },
    insertDevice: async (name: string, index: number) => wrapDevice(await c.insertDevice(name, index)),
    deleteDevice: async (device: LiveDevice) => {
      const raw = c.devices.find((d) => hid(d) === device.handleId);
      if (raw) await c.deleteDevice(raw);
    },
  };
}

function wrapDevice(d: Device<"1.0.0">): LiveDevice {
  if (d instanceof DrumRack) {
    return {
      get handleId() {
        return hid(d);
      },
      kind: "drum_rack",
      get name() {
        return d.name;
      },
      get parameters() {
        return d.parameters.map(wrapParam);
      },
      get chains() {
        return d.chains.map(wrapChain);
      },
      insertChain: async (index: number) => {
        const inserted = await d.insertChain(index);
        // SDK insertChain returns Chain rather than DrumChain; look up the live DrumChain wrapper so receivingNote is writable!
        const drumChain =
          d.chains.find((ch) => hid(ch) === hid(inserted)) ??
          d.chains[index] ??
          inserted;
        return wrapChain(drumChain);
      },
    };
  }
  if (d instanceof RackDevice) {
    return {
      get handleId() {
        return hid(d);
      },
      kind: "rack",
      get name() {
        return d.name;
      },
      get parameters() {
        return d.parameters.map(wrapParam);
      },
      get chains() {
        return d.chains.map(wrapChain);
      },
      insertChain: async (index: number) => {
        const inserted = await d.insertChain(index);
        // SDK insertChain returns Chain rather than DrumChain; look up the live DrumChain wrapper so receivingNote is writable!
        const drumChain =
          d.chains.find((ch) => hid(ch) === hid(inserted)) ??
          d.chains[index] ??
          inserted;
        return wrapChain(drumChain);
      },
    };
  }
  if (d instanceof Simpler) {
    return {
      get handleId() {
        return hid(d);
      },
      kind: "simpler",
      get name() {
        return d.name;
      },
      get parameters() {
        return d.parameters.map(wrapParam);
      },
      get sampleFilePath() {
        return d.sample?.filePath ?? null;
      },
      replaceSample: async (filePath: string) => {
        await d.replaceSample(filePath);
      },
    };
  }
  return {
    get handleId() {
      return hid(d);
    },
    kind: "device",
    get name() {
      return d.name;
    },
    get parameters() {
      return d.parameters.map(wrapParam);
    },
  };
}

function wrapClip(c: Clip<"1.0.0">): LiveClip {
  if (c instanceof MidiClip) {
    const midi: LiveMidiClip = {
      get handleId() {
        return hid(c);
      },
      kind: "midi",
      get name() {
        return c.name;
      },
      set name(v: string) {
        c.name = v;
      },
      get startTime() {
        return c.startTime;
      },
      get endTime() {
        return c.endTime;
      },
      get duration() {
        return c.duration;
      },
      get startMarker() {
        return c.startMarker;
      },
      get endMarker() {
        return c.endMarker;
      },
      get loopStart() {
        return c.loopStart;
      },
      get loopEnd() {
        return c.loopEnd;
      },
      get looping() {
        return c.looping;
      },
      set looping(v: boolean) {
        c.looping = v;
      },
      get color() {
        return Number(c.color);
      },
      set color(v: number) {
        c.color = Number(v);
      },
      get muted() {
        return Boolean(c.muted);
      },
      set muted(v: boolean) {
        c.muted = v;
      },
      get notes(): MidiNote[] {
        return c.notes.map((n) => ({
          pitch: Number(n.pitch),
          startTime: Number(n.startTime),
          duration: Number(n.duration),
          velocity: n.velocity !== undefined ? Number(n.velocity) : 90,
          muted: Boolean(n.muted),
          ...(n.probability !== undefined ? { probability: Number(n.probability) } : {}),
          ...(n.velocityDeviation !== undefined ? { velocityDeviation: Number(n.velocityDeviation) } : {}),
          ...(n.releaseVelocity !== undefined ? { releaseVelocity: Number(n.releaseVelocity) } : {}),
        }));
      },
      set notes(v: MidiNote[]) {
        c.notes = v as NoteDescription[];
      },
    };
    return midi;
  }
  if (c instanceof AudioClip) {
    const audio: LiveAudioClip = {
      get handleId() {
        return hid(c);
      },
      kind: "audio",
      get name() {
        return c.name;
      },
      set name(v: string) {
        c.name = v;
      },
      get startTime() {
        return c.startTime;
      },
      get endTime() {
        return c.endTime;
      },
      get duration() {
        return c.duration;
      },
      get looping() {
        return c.looping;
      },
      set looping(v: boolean) {
        c.looping = v;
      },
      get color() {
        return Number(c.color);
      },
      set color(v: number) {
        c.color = Number(v);
      },
      get muted() {
        return Boolean(c.muted);
      },
      set muted(v: boolean) {
        c.muted = v;
      },
      get filePath() {
        return c.filePath;
      },
      get warping() {
        return c.warping;
      },
      set warping(v: boolean) {
        c.warping = v;
      },
    };
    return audio;
  }
  return {
    get handleId() {
      return hid(c);
    },
    kind: "midi",
    get name() {
      return c.name;
    },
    set name(v: string) {
      c.name = v;
    },
    get startTime() {
      return c.startTime;
    },
    get endTime() {
      return c.endTime;
    },
    get duration() {
      return c.duration;
    },
    get looping() {
      return c.looping;
    },
    set looping(v: boolean) {
      c.looping = v;
    },
    get color() {
      return Number(c.color);
    },
    set color(v: number) {
      c.color = Number(v);
    },
    get muted() {
      return Boolean(c.muted);
    },
    set muted(v: boolean) {
      c.muted = v;
    },
  };
}

function wrapClipSlot(cs: ClipSlot<"1.0.0">): LiveClipSlot {
  return {
    get handleId() {
      return hid(cs);
    },
    get clip() {
      return cs.clip ? wrapClip(cs.clip) : null;
    },
    deleteClip: () => cs.deleteClip(),
    createMidiClip: async (length: number) => wrapClip(await cs.createMidiClip(length)) as LiveMidiClip,
    createAudioClip: async (args) => wrapClip(await cs.createAudioClip(args)) as LiveAudioClip,
  };
}

let flipMutationQueue: Promise<unknown> = Promise.resolve();

function isTransientFlipError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return /invalid object reference|transaction|busy|cannot be performed|flip/i.test(msg);
}

function enqueueFlipMutation<T>(fn: () => Promise<T>): Promise<T> {
  const retryDelaysMs = [80, 180];
  const run = async (): Promise<T> => {
    let lastErr: unknown;
    for (let attempt = 0; attempt <= retryDelaysMs.length; attempt++) {
      try {
        return await fn();
      } catch (err) {
        lastErr = err;
        if (!isTransientFlipError(err) || attempt >= retryDelaysMs.length) {
          throw err;
        }
        await new Promise((r) => setTimeout(r, retryDelaysMs[attempt]));
      }
    }
    throw lastErr;
  };
  const next = flipMutationQueue.then(run, run);
  flipMutationQueue = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

function wrapTakeLane(tl: TakeLane<"1.0.0">): LiveTakeLane {
  return {
    get handleId() {
      return hid(tl);
    },
    get name() {
      return tl.name;
    },
    set name(v: string) {
      tl.name = v;
    },
    get clips() {
      return tl.clips.map(wrapClip);
    },
    createMidiClip: async (startTime: number, duration: number) =>
      wrapClip(await tl.createMidiClip(startTime, duration)) as LiveMidiClip,
  };
}

function wrapTrack(t: Track<"1.0.0">): LiveTrack {
  const kind: LiveTrack["kind"] =
    t instanceof MidiTrack ? "midi" : t instanceof AudioTrack ? "audio" : "other";
  return {
    get handleId() {
      return hid(t);
    },
    kind,
    get name() {
      return t.name;
    },
    set name(v: string) {
      t.name = v;
    },
    get mute() {
      return t.mute;
    },
    set mute(v: boolean) {
      t.mute = v;
    },
    get solo() {
      return t.solo;
    },
    set solo(v: boolean) {
      t.solo = v;
    },
    get mutedViaSolo() {
      return t.mutedViaSolo;
    },
    get arm() {
      return t.arm;
    },
    set arm(v: boolean) {
      t.arm = v;
    },
    get clipSlots() {
      return t.clipSlots.map(wrapClipSlot);
    },
    get takeLanes() {
      return t.takeLanes.map(wrapTakeLane);
    },
    get arrangementClips() {
      return t.arrangementClips.map(wrapClip);
    },
    get devices() {
      return t.devices.map(wrapDevice);
    },
    get mixer(): LiveTrackMixer {
      return {
        get volume() {
          return wrapParam(t.mixer.volume);
        },
        get panning() {
          return wrapParam(t.mixer.panning);
        },
        get sends() {
          return t.mixer.sends.map(wrapParam);
        },
      };
    },
    createTakeLane: () => enqueueFlipMutation(async () => wrapTakeLane(await t.createTakeLane())),
    insertDevice: (name: string, index: number) =>
      enqueueFlipMutation(async () => wrapDevice(await t.insertDevice(name, index))),
    deleteDevice: (device: LiveDevice) =>
      enqueueFlipMutation(async () => {
        const raw = t.devices.find((d) => hid(d) === device.handleId);
        if (raw) await t.deleteDevice(raw);
      }),
    duplicateDevice: (device: LiveDevice) =>
      enqueueFlipMutation(async () => {
        const raw = t.devices.find((d) => hid(d) === device.handleId);
        if (!raw) throw new Error(`Device ${device.name} no longer exists`);
        return wrapDevice(await t.duplicateDevice(raw));
      }),
    deleteClip: (clip: LiveClip) =>
      enqueueFlipMutation(async () => {
        const raw = t.arrangementClips.find((c) => hid(c) === clip.handleId);
        if (raw) await t.deleteClip(raw);
      }),
    clearClipsInRange: (startTime: number, endTime: number) => t.clearClipsInRange(startTime, endTime),
    ...(t instanceof MidiTrack
      ? {
          createMidiClip: (startTime: number, duration: number) =>
            enqueueFlipMutation(async () => wrapClip(await t.createMidiClip(startTime, duration)) as LiveMidiClip),
        }
      : {}),
    ...(t instanceof AudioTrack
      ? {
          createAudioClip: (args: {
            filePath: string;
            startTime: number;
            duration?: number;
            isWarped?: boolean;
          }) => enqueueFlipMutation(async () => wrapClip(await t.createAudioClip(args)) as LiveAudioClip),
        }
      : {}),
  };
}

function wrapScene(s: Scene<"1.0.0">): LiveScene {
  return {
    get handleId() {
      return hid(s);
    },
    get name() {
      return s.name;
    },
    set name(v: string) {
      s.name = v;
    },
    get tempo() {
      return Number(s.tempo);
    },
    get signatureNumerator() {
      return Number(s.signatureNumerator);
    },
    get signatureDenominator() {
      return Number(s.signatureDenominator);
    },
  };
}

function wrapCuePoint(cp: CuePoint<"1.0.0">): LiveCuePoint {
  return {
    get handleId() {
      return hid(cp);
    },
    get time() {
      return cp.time;
    },
    get name() {
      return cp.name;
    },
    set name(v: string) {
      cp.name = v;
    },
  };
}

export class RealLiveHost implements LiveHost {
  readonly isSimulated = false;

  constructor(private readonly ctx: ExtensionContext<"1.0.0">) {}

  get song(): LiveSong {
    const s: Song<"1.0.0"> = this.ctx.application.song;
    return {
      get tracks() {
        return s.tracks.map(wrapTrack);
      },
      get returnTracks() {
        return s.returnTracks.map(wrapTrack);
      },
      get mainTrack() {
        return wrapTrack(s.mainTrack);
      },
      get scenes() {
        return s.scenes.map(wrapScene);
      },
      get cuePoints() {
        return s.cuePoints.map(wrapCuePoint);
      },
      get tempo() {
        return s.tempo;
      },
      set tempo(v: number) {
        s.tempo = v;
      },
      get rootNote() {
        return Number(s.rootNote);
      },
      get scaleName() {
        return s.scaleName;
      },
      get scaleMode() {
        return Boolean(s.scaleMode);
      },
      get scaleIntervals() {
        return s.scaleIntervals.map(Number);
      },
      createAudioTrack: () => enqueueFlipMutation(async () => wrapTrack(await s.createAudioTrack())),
      createMidiTrack: () => enqueueFlipMutation(async () => wrapTrack(await s.createMidiTrack())),
      createScene: (index: number) => enqueueFlipMutation(async () => wrapScene(await s.createScene(index))),
      deleteTrack: (track: LiveTrack) =>
        enqueueFlipMutation(async () => {
          const raw = s.tracks.find((t) => hid(t) === track.handleId);
          if (raw) await s.deleteTrack(raw);
        }),
      deleteScene: (scene: LiveScene) =>
        enqueueFlipMutation(async () => {
          const raw = s.scenes.find((sc) => hid(sc) === scene.handleId);
          if (raw) await s.deleteScene(raw);
        }),
      duplicateTrack: (track: LiveTrack) =>
        enqueueFlipMutation(async () => {
          const raw = s.tracks.find((t) => hid(t) === track.handleId);
          if (!raw) throw new Error(`Track "${track.name}" not found`);
          return wrapTrack(await s.duplicateTrack(raw));
        }),
      createCuePoint: (time: number) => enqueueFlipMutation(async () => wrapCuePoint(await s.createCuePoint(time))),
      deleteCuePoint: (cuePoint: LiveCuePoint) =>
        enqueueFlipMutation(async () => {
          const raw = s.cuePoints.find((cp) => hid(cp) === cuePoint.handleId);
          if (raw) await s.deleteCuePoint(raw);
        }),
    };
  }

  get ui(): LiveUi {
    return {
      registerContextMenuAction: (scope, title, commandId) =>
        this.ctx.ui.registerContextMenuAction(scope, title, commandId),
      showModalDialog: (url, width, height) => this.ctx.ui.showModalDialog(url, width, height),
      withinProgressDialog: async <T>(
        text: string,
        options: { progress?: number },
        callback: (
          update: (updateText: string, progress?: number) => Promise<void>,
          abortSignal: AbortSignal,
        ) => Promise<T>,
      ): Promise<T> => {
        return (await this.ctx.ui.withinProgressDialog(text, options, callback)) as T;
      },
    };
  }

  get resources(): LiveResources {
    return {
      renderPreFxAudio: (track: LiveTrack, startTime: number, endTime: number) => {
        const raw = this.ctx.application.song.tracks.find((t) => hid(t) === track.handleId);
        if (!(raw instanceof AudioTrack)) {
          throw new Error(`Track "${track.name}" is not an AudioTrack`);
        }
        return this.ctx.resources.renderPreFxAudio(raw, startTime, endTime);
      },
      importIntoProject: (filePath: string) => this.ctx.resources.importIntoProject(filePath),
    };
  }

  get environment(): LiveEnvironment {
    return this.ctx.environment;
  }

  registerCommand(commandId: string, callback: (...args: unknown[]) => void): void {
    this.ctx.commands.registerCommand(commandId, callback);
  }

  executeCommand(commandId: string, ...args: unknown[]): void {
    this.ctx.commands.executeCommand(commandId, ...args);
  }

  resolveTarget(arg: unknown): ResolvedTarget {
    if (!arg || typeof arg !== "object") return { kind: "unknown" };
    try {
      const obj = this.ctx.getObjectFromHandle(arg as Handle, DataModelObject);
      if (obj instanceof MidiClip) return { kind: "midi_clip", clip: wrapClip(obj) as LiveMidiClip };
      if (obj instanceof AudioClip) return { kind: "audio_clip", clip: wrapClip(obj) as LiveAudioClip };
      if (obj instanceof MidiTrack) return { kind: "midi_track", track: wrapTrack(obj) };
      if (obj instanceof AudioTrack) return { kind: "audio_track", track: wrapTrack(obj) };
      if (obj instanceof DrumRack) return { kind: "drum_rack", device: wrapDevice(obj) };
      if (obj instanceof Simpler) return { kind: "simpler", device: wrapDevice(obj) };
      if (obj instanceof Scene) return { kind: "scene", scene: wrapScene(obj) };
      if (obj instanceof ClipSlot) return { kind: "clip_slot", slot: wrapClipSlot(obj) };
    } catch {
      return { kind: "unknown" };
    }
    return { kind: "unknown" };
  }

  resolveArrangementSelection(arg: unknown): LiveArrangementSelection {
    const sel = arg as ArrangementSelection;
    const lanes: LiveTrack[] = [];
    for (const h of sel?.selected_lanes ?? []) {
      try {
        const t = this.ctx.getObjectFromHandle(h, Track);
        lanes.push(wrapTrack(t));
      } catch {
        // skip unresolved handle
      }
    }
    return {
      timeStart: sel?.time_selection_start ?? 0,
      timeEnd: sel?.time_selection_end ?? 0,
      lanes,
    };
  }

  resolveClipSlotSelection(arg: unknown): LiveClipSlot[] {
    const sel = arg as ClipSlotSelection;
    const out: LiveClipSlot[] = [];
    for (const h of sel?.selected_clip_slots ?? []) {
      try {
        const cs = this.ctx.getObjectFromHandle(h, ClipSlot);
        out.push(wrapClipSlot(cs));
      } catch {
        // skip
      }
    }
    return out;
  }

  withinTransaction<T>(fn: () => T): T {
    return this.ctx.withinTransaction(fn);
  }
}

// ─── Faithful In-Memory Simulator (for tests, CLI demo, & chaos suite) ───────

let nextMemId = 1000;
function genId(prefix: string): string {
  nextMemId += 1;
  return `${prefix}_${nextMemId}`;
}

export class MemParam implements LiveDeviceParameter {
  readonly handleId: string;
  readonly name: string;
  readonly min: number;
  readonly max: number;
  readonly isQuantized: boolean;
  readonly defaultValue: number;
  readonly valueItems: ReadonlyArray<{ name: string; shortName: string }>;
  private value: number;

  constructor(opts: {
    name: string;
    min?: number;
    max?: number;
    defaultValue?: number;
    value?: number;
    isQuantized?: boolean;
    valueItems?: string[];
  }) {
    this.handleId = genId("param");
    this.name = opts.name;
    this.min = opts.min ?? 0;
    this.max = opts.max ?? 1;
    this.defaultValue = opts.defaultValue ?? (this.min + this.max) / 2;
    this.value = opts.value ?? this.defaultValue;
    this.isQuantized = opts.isQuantized ?? false;
    this.valueItems = (opts.valueItems ?? []).map((n) => ({ name: n, shortName: n }));
  }

  async getValue(): Promise<number> {
    return this.value;
  }

  async setValue(v: number): Promise<void> {
    this.value = Math.max(this.min, Math.min(this.max, v));
  }
}

function defaultParamsForDevice(name: string): MemParam[] {
  const lower = name.toLowerCase();
  if (lower.includes("eq")) {
    return [
      new MemParam({ name: "1 Filter On A", min: 0, max: 1, defaultValue: 0, isQuantized: true, valueItems: ["Off", "On"] }),
      new MemParam({ name: "1 Frequency A", min: 10, max: 22000, defaultValue: 100 }),
      new MemParam({ name: "1 Gain A", min: -15, max: 15, defaultValue: 0 }),
      new MemParam({ name: "2 Gain A", min: -15, max: 15, defaultValue: 0 }),
      new MemParam({ name: "4 Gain A", min: -15, max: 15, defaultValue: 0 }),
    ];
  }
  if (lower.includes("compressor")) {
    return [
      new MemParam({ name: "Threshold", min: -40, max: 0, defaultValue: -12 }),
      new MemParam({ name: "Ratio", min: 1, max: 20, defaultValue: 4 }),
      new MemParam({ name: "Attack", min: 0.01, max: 100, defaultValue: 10 }),
      new MemParam({ name: "Release", min: 1, max: 1000, defaultValue: 100 }),
      new MemParam({ name: "Dry/Wet", min: 0, max: 1, defaultValue: 1 }),
    ];
  }
  if (lower.includes("reverb") || lower.includes("delay") || lower.includes("echo")) {
    return [
      new MemParam({ name: "Decay Time", min: 0.2, max: 10, defaultValue: 1.8 }),
      new MemParam({ name: "Dry/Wet", min: 0, max: 1, defaultValue: 0.25 }),
    ];
  }
  if (lower.includes("saturator")) {
    return [
      new MemParam({ name: "Drive", min: 0, max: 36, defaultValue: 4 }),
      new MemParam({ name: "Dry/Wet", min: 0, max: 1, defaultValue: 0.5 }),
    ];
  }
  return [
    new MemParam({ name: "Filter Freq", min: 20, max: 20000, defaultValue: 4200 }),
    new MemParam({ name: "Filter Res", min: 0, max: 1, defaultValue: 0.2 }),
    new MemParam({ name: "Attack", min: 0.001, max: 10, defaultValue: 0.01 }),
    new MemParam({ name: "Decay", min: 0.01, max: 10, defaultValue: 0.5 }),
    new MemParam({ name: "Sustain", min: 0, max: 1, defaultValue: 0.8 }),
    new MemParam({ name: "Release", min: 0.01, max: 10, defaultValue: 0.3 }),
  ];
}

export class MemChain implements LiveChain {
  readonly handleId = genId("chain");
  readonly devices: MemDevice[] = [];
  receivingNote?: number;

  constructor(receivingNote?: number, devices: MemDevice[] = []) {
    this.receivingNote = receivingNote;
    this.devices = devices;
  }

  async insertDevice(deviceName: string, index: number): Promise<LiveDevice> {
    const dev = new MemDevice({
      name: deviceName,
      kind: deviceName.toLowerCase() === "simpler" ? "simpler" : "device",
      parameters: defaultParamsForDevice(deviceName),
    });
    const idx = Math.max(0, Math.min(this.devices.length, Math.round(index)));
    this.devices.splice(idx, 0, dev);
    return dev;
  }

  async deleteDevice(device: LiveDevice): Promise<void> {
    const idx = this.devices.findIndex((d) => d.handleId === device.handleId);
    if (idx >= 0) this.devices.splice(idx, 1);
  }
}

export class MemDevice implements LiveDevice {
  readonly handleId = genId("dev");
  readonly kind: LiveDevice["kind"];
  readonly name: string;
  readonly parameters: MemParam[];
  sampleFilePath: string | null;
  readonly chains: MemChain[];

  constructor(opts: {
    name: string;
    kind?: LiveDevice["kind"];
    parameters?: MemParam[];
    sampleFilePath?: string | null;
    chains?: MemChain[];
  }) {
    this.name = opts.name;
    this.kind = opts.kind ?? "device";
    this.parameters = opts.parameters ?? defaultParamsForDevice(opts.name);
    this.sampleFilePath = opts.sampleFilePath ?? null;
    this.chains = opts.chains ?? [];
  }

  async replaceSample(filePath: string): Promise<void> {
    this.sampleFilePath = filePath;
  }

  async insertChain(index: number): Promise<LiveChain> {
    const chain = new MemChain(36);
    const idx = Math.max(0, Math.min(this.chains.length, Math.round(index)));
    this.chains.splice(idx, 0, chain);
    return chain;
  }
}

export class MemMidiClip implements LiveMidiClip {
  readonly handleId = genId("mclip");
  readonly kind = "midi" as const;
  name: string;
  readonly startTime: number;
  readonly duration: number;
  looping = false;
  color = 0xff8c00;
  muted = false;
  notes: MidiNote[] = [];

  constructor(name: string, startTime: number, duration: number, notes: MidiNote[] = []) {
    this.name = name;
    this.startTime = startTime;
    this.duration = duration;
    this.notes = notes;
  }

  get endTime(): number {
    return this.startTime + this.duration;
  }
}

export class MemAudioClip implements LiveAudioClip {
  readonly handleId = genId("aclip");
  readonly kind = "audio" as const;
  name: string;
  readonly startTime: number;
  readonly duration: number;
  looping = false;
  color = 0x26c6da;
  muted = false;
  readonly filePath: string;
  warping = true;

  constructor(name: string, filePath: string, startTime: number, duration: number) {
    this.name = name;
    this.filePath = filePath;
    this.startTime = startTime;
    this.duration = duration;
  }

  get endTime(): number {
    return this.startTime + this.duration;
  }
}

export class MemClipSlot implements LiveClipSlot {
  readonly handleId = genId("slot");
  clip: LiveClip | null = null;

  async deleteClip(): Promise<void> {
    this.clip = null;
  }

  async createMidiClip(length: number): Promise<LiveMidiClip> {
    const clip = new MemMidiClip("Session Clip", 0, length);
    this.clip = clip;
    return clip;
  }

  async createAudioClip(args: { filePath: string }): Promise<LiveAudioClip> {
    const clip = new MemAudioClip(path.basename(args.filePath), args.filePath, 0, 16);
    this.clip = clip;
    return clip;
  }
}

export class MemTakeLane implements LiveTakeLane {
  readonly handleId = genId("tl");
  name = "Take Lane";
  readonly clips: LiveClip[] = [];

  async createMidiClip(startTime: number, duration: number): Promise<LiveMidiClip> {
    const clip = new MemMidiClip("Take Clip", startTime, duration);
    this.clips.push(clip);
    return clip;
  }
}

export class MemTrack implements LiveTrack {
  readonly handleId = genId("trk");
  readonly kind: LiveTrack["kind"];
  name: string;
  mute = false;
  solo = false;
  mutedViaSolo = false;
  arm = false;
  readonly clipSlots: MemClipSlot[] = [new MemClipSlot(), new MemClipSlot(), new MemClipSlot()];
  readonly takeLanes: MemTakeLane[] = [];
  readonly arrangementClips: LiveClip[] = [];
  readonly devices: MemDevice[] = [];
  readonly mixer: LiveTrackMixer;

  constructor(name: string, kind: LiveTrack["kind"]) {
    this.name = name;
    this.kind = kind;
    this.mixer = {
      volume: new MemParam({ name: "Track Volume", min: 0, max: 1, defaultValue: 0.85, value: 0.85 }),
      panning: new MemParam({ name: "Track Panning", min: -1, max: 1, defaultValue: 0, value: 0 }),
      sends: [new MemParam({ name: "Send A", min: 0, max: 1, defaultValue: 0, value: 0 })],
    };
  }

  async createTakeLane(): Promise<LiveTakeLane> {
    const lane = new MemTakeLane();
    lane.name = `Take ${this.takeLanes.length + 1}`;
    this.takeLanes.push(lane);
    return lane;
  }

  async insertDevice(deviceName: string, index: number): Promise<LiveDevice> {
    const lower = deviceName.toLowerCase();
    const kind: LiveDevice["kind"] =
      lower === "drum rack" ? "drum_rack" : lower === "simpler" ? "simpler" : "device";
    const dev = new MemDevice({ name: deviceName, kind, parameters: defaultParamsForDevice(deviceName) });
    const idx = Math.max(0, Math.min(this.devices.length, Math.round(index)));
    this.devices.splice(idx, 0, dev);
    return dev;
  }

  async deleteDevice(device: LiveDevice): Promise<void> {
    const idx = this.devices.findIndex((d) => d.handleId === device.handleId);
    if (idx >= 0) this.devices.splice(idx, 1);
  }

  async duplicateDevice(device: LiveDevice): Promise<LiveDevice> {
    const idx = this.devices.findIndex((d) => d.handleId === device.handleId);
    if (idx < 0) throw new Error(`Device ${device.name} not found`);
    const orig = this.devices[idx]!;
    const dup = new MemDevice({
      name: orig.name,
      kind: orig.kind,
      parameters: orig.parameters.map(
        (p) =>
          new MemParam({
            name: p.name,
            min: p.min,
            max: p.max,
            defaultValue: p.defaultValue,
            isQuantized: p.isQuantized,
            valueItems: p.valueItems.map((v) => v.name),
          }),
      ),
      sampleFilePath: orig.sampleFilePath,
    });
    this.devices.splice(idx + 1, 0, dup);
    return dup;
  }

  async deleteClip(clip: LiveClip): Promise<void> {
    const idx = this.arrangementClips.findIndex((c) => c.handleId === clip.handleId);
    if (idx >= 0) this.arrangementClips.splice(idx, 1);
  }

  async clearClipsInRange(startTime: number, endTime: number): Promise<void> {
    for (let i = this.arrangementClips.length - 1; i >= 0; i--) {
      const c = this.arrangementClips[i]!;
      if (c.startTime < endTime && c.endTime > startTime) {
        this.arrangementClips.splice(i, 1);
      }
    }
  }

  async createMidiClip(startTime: number, duration: number): Promise<LiveMidiClip> {
    if (this.kind !== "midi") throw new Error("Not a MIDI track");
    const clip = new MemMidiClip("New MIDI Clip", startTime, duration);
    this.arrangementClips.push(clip);
    return clip;
  }

  async createAudioClip(args: {
    filePath: string;
    startTime: number;
    duration?: number;
    isWarped?: boolean;
  }): Promise<LiveAudioClip> {
    if (this.kind !== "audio") throw new Error("Not an Audio track");
    const clip = new MemAudioClip(
      path.basename(args.filePath),
      args.filePath,
      args.startTime,
      args.duration ?? 16,
    );
    this.arrangementClips.push(clip);
    return clip;
  }
}

export function createTestWavBuffer(opts: {
  sampleRate?: number;
  durationSec?: number;
  amplitude?: number;
  freqHz?: number;
} = {}): Buffer {
  const sampleRate = opts.sampleRate ?? 44100;
  const durationSec = opts.durationSec ?? 0.5;
  const amp = opts.amplitude ?? 0.6;
  const freq = opts.freqHz ?? 220;
  const numSamples = Math.floor(sampleRate * durationSec);
  const channels = 2;
  const bitsPerSample = 16;
  const dataSize = numSamples * channels * (bitsPerSample / 8);
  const buf = Buffer.alloc(44 + dataSize);

  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8);
  buf.write("fmt ", 12);
  buf.writeUInt32LE(16, 16); // PCM fmt chunk size
  buf.writeUInt16LE(1, 20); // PCM format
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * channels * 2, 28);
  buf.writeUInt16LE(channels * 2, 32);
  buf.writeUInt16LE(bitsPerSample, 34);
  buf.write("data", 36);
  buf.writeUInt32LE(dataSize, 40);

  for (let i = 0; i < numSamples; i++) {
    const t = i / sampleRate;
    // Percussive pulse envelope every 0.25s for onset tests + sine tone
    const beatPhase = (t * 2) % 1;
    const env = beatPhase < 0.1 ? 1 : 0.35;
    const sample = Math.max(-1, Math.min(1, Math.sin(2 * Math.PI * freq * t) * amp * env));
    const int16 = Math.round(sample * 32767);
    const offset = 44 + i * 4;
    buf.writeInt16LE(int16, offset);
    buf.writeInt16LE(int16, offset + 2);
  }
  return buf;
}

export class InMemoryLiveHost implements LiveHost {
  readonly isSimulated = true;
  readonly environment: LiveEnvironment;
  readonly song: LiveSong;
  readonly ui: LiveUi;
  readonly resources: LiveResources;

  private readonly commands = new Map<string, (...args: unknown[]) => void>();
  private readonly modalResponses: string[] = [];
  readonly shownModals: Array<{ url: string; width: number; height: number }> = [];
  readonly registeredMenus: Array<{ scope: string; title: string; commandId: string }> = [];

  private readonly _tracks: MemTrack[] = [];
  private readonly _returnTracks: MemTrack[] = [];
  private readonly _mainTrack = new MemTrack("Main", "other");
  private readonly _scenes: LiveScene[] = [];
  private readonly _cuePoints: LiveCuePoint[] = [];
  tempo = 120;
  rootNote = 0; // C
  scaleName = "Minor";
  scaleMode = true;
  scaleIntervals = [0, 2, 3, 5, 7, 8, 10];

  constructor(opts?: {
    storageDir?: string;
    tempDir?: string;
    timeSignature?: TimeSignature;
  }) {
    const baseTmp = opts?.tempDir ?? fs.mkdtempSync(path.join(os.tmpdir(), "cadence-mem-"));
    const storageDir = opts?.storageDir ?? path.join(baseTmp, "storage");
    fs.mkdirSync(storageDir, { recursive: true });
    this.environment = {
      storageDirectory: storageDir,
      tempDirectory: baseTmp,
      language: "EN",
    };

    const sig = opts?.timeSignature ?? DEFAULT_TIME_SIGNATURE;
    this._scenes.push({
      handleId: genId("scene"),
      name: "Scene 1",
      tempo: this.tempo,
      signatureNumerator: sig.numerator,
      signatureDenominator: sig.denominator,
    });

    const host = this;
    this.song = {
      get tracks() {
        return host._tracks;
      },
      get returnTracks() {
        return host._returnTracks;
      },
      get mainTrack() {
        return host._mainTrack;
      },
      get scenes() {
        return host._scenes;
      },
      get cuePoints() {
        return host._cuePoints;
      },
      get tempo() {
        return host.tempo;
      },
      set tempo(v: number) {
        host.tempo = v;
      },
      get rootNote() {
        return host.rootNote;
      },
      get scaleName() {
        return host.scaleName;
      },
      get scaleMode() {
        return host.scaleMode;
      },
      get scaleIntervals() {
        return host.scaleIntervals;
      },
      createAudioTrack: async () => {
        const t = new MemTrack(`Audio ${host._tracks.length + 1}`, "audio");
        host._tracks.push(t);
        return t;
      },
      createMidiTrack: async () => {
        const t = new MemTrack(`MIDI ${host._tracks.length + 1}`, "midi");
        host._tracks.push(t);
        return t;
      },
      createScene: async (index: number) => {
        const s: LiveScene = {
          handleId: genId("scene"),
          name: `Scene ${host._scenes.length + 1}`,
          tempo: host.tempo,
          signatureNumerator: sig.numerator,
          signatureDenominator: sig.denominator,
        };
        if (index < 0 || index >= host._scenes.length) host._scenes.push(s);
        else host._scenes.splice(index, 0, s);
        return s;
      },
      deleteTrack: async (track: LiveTrack) => {
        const idx = host._tracks.findIndex((t) => t.handleId === track.handleId);
        if (idx >= 0) host._tracks.splice(idx, 1);
      },
      deleteScene: async (scene: LiveScene) => {
        const idx = host._scenes.findIndex((s) => s.handleId === scene.handleId);
        if (idx >= 0) host._scenes.splice(idx, 1);
      },
      duplicateTrack: async (track: LiveTrack) => {
        const idx = host._tracks.findIndex((t) => t.handleId === track.handleId);
        const dup = new MemTrack(`${track.name} Copy`, track.kind);
        host._tracks.splice(idx >= 0 ? idx + 1 : host._tracks.length, 0, dup);
        return dup;
      },
      createCuePoint: async (time: number) => {
        const cp: LiveCuePoint = { handleId: genId("cue"), time, name: "" };
        host._cuePoints.push(cp);
        return cp;
      },
      deleteCuePoint: async (cuePoint: LiveCuePoint) => {
        const idx = host._cuePoints.findIndex((c) => c.handleId === cuePoint.handleId);
        if (idx >= 0) host._cuePoints.splice(idx, 1);
      },
    };

    this.ui = {
      registerContextMenuAction: async (scope, title, commandId) => {
        this.registeredMenus.push({ scope, title, commandId });
        return async () => {};
      },
      showModalDialog: async (url, width, height) => {
        this.shownModals.push({ url, width, height });
        return this.modalResponses.shift() ?? JSON.stringify({ prompt: null, closed: true });
      },
      withinProgressDialog: async <T>(
        _text: string,
        _options: { progress?: number },
        callback: (
          update: (updateText: string, progress?: number) => Promise<void>,
          abortSignal: AbortSignal,
        ) => Promise<T>,
      ): Promise<T> => {
        const ac = new AbortController();
        return callback(async () => {}, ac.signal);
      },
    };

    this.resources = {
      renderPreFxAudio: async (track: LiveTrack, startTime: number, endTime: number) => {
        const dir = this.environment.tempDirectory ?? os.tmpdir();
        const wavPath = path.join(dir, `render_${track.handleId}_${startTime}_${endTime}.wav`);
        const durationSec = Math.max(0.25, ((endTime - startTime) / Math.max(40, this.tempo)) * 60);
        fs.writeFileSync(wavPath, createTestWavBuffer({ durationSec }));
        return wavPath;
      },
      importIntoProject: async (filePath: string) => filePath,
    };
  }

  queueModalResponse(jsonPayload: unknown): void {
    this.modalResponses.push(typeof jsonPayload === "string" ? jsonPayload : JSON.stringify(jsonPayload));
  }

  addSeedTrack(track: MemTrack): MemTrack {
    this._tracks.push(track);
    return track;
  }

  addReturnTrack(track: MemTrack): MemTrack {
    this._returnTracks.push(track);
    return track;
  }

  registerCommand(commandId: string, callback: (...args: unknown[]) => void): void {
    this.commands.set(commandId, callback);
  }

  executeCommand(commandId: string, ...args: unknown[]): void {
    const fn = this.commands.get(commandId);
    if (!fn) throw new Error(`Unknown command: ${commandId}`);
    fn(...args);
  }

  resolveTarget(arg: unknown): ResolvedTarget {
    if (!arg || typeof arg !== "object") return { kind: "unknown" };
    const candidate = arg as { kind?: string; handleId?: string };
    if (candidate instanceof MemMidiClip) return { kind: "midi_clip", clip: candidate };
    if (candidate instanceof MemAudioClip) return { kind: "audio_clip", clip: candidate };
    if (candidate instanceof MemTrack) {
      return candidate.kind === "audio"
        ? { kind: "audio_track", track: candidate }
        : { kind: "midi_track", track: candidate };
    }
    if (candidate instanceof MemDevice) {
      if (candidate.kind === "drum_rack") return { kind: "drum_rack", device: candidate };
      if (candidate.kind === "simpler") return { kind: "simpler", device: candidate };
    }
    if (candidate instanceof MemClipSlot) return { kind: "clip_slot", slot: candidate };
    if (candidate.handleId && this._scenes.some((s) => s.handleId === candidate.handleId)) {
      return { kind: "scene", scene: arg as LiveScene };
    }
    return { kind: "unknown" };
  }

  resolveArrangementSelection(arg: unknown): LiveArrangementSelection {
    const sel = arg as { timeStart?: number; timeEnd?: number; lanes?: LiveTrack[] };
    return {
      timeStart: sel?.timeStart ?? 0,
      timeEnd: sel?.timeEnd ?? 0,
      lanes: sel?.lanes ?? [],
    };
  }

  resolveClipSlotSelection(arg: unknown): LiveClipSlot[] {
    const sel = arg as { slots?: LiveClipSlot[] };
    return sel?.slots ?? [];
  }

  withinTransaction<T>(fn: () => T): T {
    return fn();
  }
}

export function createDemoLiveHost(storageDir?: string): InMemoryLiveHost {
  const host = new InMemoryLiveHost({ storageDir });
  host.tempo = 92;
  host.rootNote = 0; // C
  host.scaleName = "Minor";
  host.scaleMode = true;
  host.scaleIntervals = [0, 2, 3, 5, 7, 8, 10];

  const drums = new MemTrack("Drums", "midi");
  const drumRack = new MemDevice({
    name: "Kit-Core 808",
    kind: "drum_rack",
    chains: [
      new MemChain(36, [new MemDevice({ name: "Simpler", kind: "simpler", sampleFilePath: "/Samples/Kick-808.wav" })]),
      new MemChain(38, [new MemDevice({ name: "Simpler", kind: "simpler", sampleFilePath: "/Samples/Snare-Crisp.wav" })]),
      new MemChain(39, [new MemDevice({ name: "Simpler", kind: "simpler", sampleFilePath: "/Samples/Clap-Tight.wav" })]),
      new MemChain(42, [new MemDevice({ name: "Simpler", kind: "simpler", sampleFilePath: "/Samples/Hat-Closed.wav" })]),
      new MemChain(46, [new MemDevice({ name: "Simpler", kind: "simpler", sampleFilePath: "/Samples/Hat-Open.wav" })]),
    ],
  });
  drums.devices.push(drumRack);
  drums.arrangementClips.push(
    new MemMidiClip("Main Beat", 0, 16, [
      { pitch: 36, startTime: 0, duration: 0.125, velocity: 112 },
      { pitch: 38, startTime: 1, duration: 0.125, velocity: 102 },
      { pitch: 36, startTime: 2.5, duration: 0.125, velocity: 105 },
      { pitch: 38, startTime: 3, duration: 0.125, velocity: 100 },
    ]),
  );

  const chords = new MemTrack("Chords", "midi");
  chords.devices.push(new MemDevice({ name: "Electric", kind: "device" }));
  chords.arrangementClips.push(
    new MemMidiClip("Cm9 Pad", 0, 16, [
      { pitch: 48, startTime: 0, duration: 3.5, velocity: 85 },
      { pitch: 55, startTime: 0, duration: 3.5, velocity: 82 },
      { pitch: 58, startTime: 0, duration: 3.5, velocity: 80 },
      { pitch: 62, startTime: 0, duration: 3.5, velocity: 78 },
    ]),
  );

  const bass = new MemTrack("Bass", "midi");
  bass.devices.push(new MemDevice({ name: "Operator", kind: "device" }));

  const vox = new MemTrack("Vocal Loop", "audio");
  const wavPath = path.join(host.environment.tempDirectory!, "demo-vox.wav");
  fs.writeFileSync(wavPath, createTestWavBuffer({ durationSec: 2, amplitude: 0.85 }));
  vox.arrangementClips.push(new MemAudioClip("Demo Vox", wavPath, 0, 16));

  host.addSeedTrack(drums);
  host.addSeedTrack(chords);
  host.addSeedTrack(bass);
  host.addSeedTrack(vox);

  const ret = new MemTrack("A-Reverb", "audio");
  ret.devices.push(new MemDevice({ name: "Reverb", kind: "device" }));
  host.addReturnTrack(ret);

  return host;
}

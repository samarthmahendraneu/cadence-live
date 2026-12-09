import {
  DEFAULT_TIME_SIGNATURE,
  type MidiNote,
  type TimeSignature,
} from "../music/theory.js";

function encodeVarLen(value: number): number[] {
  let v = Math.max(0, Math.round(value));
  const bytes: number[] = [v & 0x7f];
  v >>>= 7;
  while (v > 0) {
    bytes.unshift((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  return bytes;
}

function readVarLen(buf: Buffer, offset: number, limit = buf.length): { value: number; nextOffset: number } {
  let value = 0;
  let pos = offset;
  for (let i = 0; i < 4 && pos < limit; i++) {
    const b = buf[pos++]!;
    value = (value << 7) | (b & 0x7f);
    if ((b & 0x80) === 0) {
      return { value, nextOffset: pos };
    }
  }
  throw new Error("Malformed MIDI variable-length quantity");
}

function truncateUtf8Safe(text: string, maxBytes: number): Buffer {
  const full = Buffer.from(text, "utf8");
  if (full.length <= maxBytes) return full;
  let end = maxBytes;
  while (end > 0 && (full[end]! & 0xc0) === 0x80) {
    end--;
  }
  return full.subarray(0, end);
}

export interface MidiControlChange {
  controller: number;
  value: number;
  beat: number;
  channel?: number;
}

export interface MidiCueMarker {
  name: string;
  time: number;
}

export interface MidiFileExportOptions {
  notes: MidiNote[];
  bpm?: number;
  timeSignature?: TimeSignature;
  ticksPerQuarter?: number;
  trackName?: string;
  cc?: MidiControlChange[];
}

export interface MultiTrackMidiExportOptions {
  tracks: Array<{
    name: string;
    notes: MidiNote[];
    channel?: number;
    cc?: MidiControlChange[];
  }>;
  bpm?: number;
  timeSignature?: TimeSignature;
  ticksPerQuarter?: number;
  cuePoints?: MidiCueMarker[];
}

interface RawEvent {
  tick: number;
  order: number;
  bytes: number[];
}

function encodeTrackChunk(events: RawEvent[]): Buffer {
  const sorted = [...events].sort((a, b) => a.tick - b.tick || a.order - b.order);
  const trackBytes: number[] = [];
  let prevTick = 0;
  for (const ev of sorted) {
    const delta = Math.max(0, ev.tick - prevTick);
    prevTick = ev.tick;
    trackBytes.push(...encodeVarLen(delta), ...ev.bytes);
  }
  trackBytes.push(0x00, 0xff, 0x2f, 0x00);

  const trkHeader = Buffer.alloc(8);
  trkHeader.write("MTrk", 0);
  trkHeader.writeUInt32BE(trackBytes.length, 4);
  return Buffer.concat([trkHeader, Buffer.from(trackBytes)]);
}

function pushTrackNotesAndCc(
  events: RawEvent[],
  notes: MidiNote[],
  ccList: MidiControlChange[] | undefined,
  ppq: number,
  channel: number,
): void {
  const ch = channel & 0x0f;
  for (const n of notes) {
    if (n.muted) continue;
    const pitch = Math.max(0, Math.min(127, Math.round(n.pitch)));
    const vel = Math.max(1, Math.min(127, Math.round(n.velocity ?? 90)));
    const startTick = Math.max(0, Math.round(n.startTime * ppq));
    const endTick = Math.max(startTick + 1, Math.round((n.startTime + n.duration) * ppq));

    events.push({ tick: startTick, order: 10, bytes: [0x90 | ch, pitch, vel] });
    events.push({ tick: endTick, order: 9, bytes: [0x80 | ch, pitch, 0] });
  }

  for (const cc of ccList ?? []) {
    if (
      typeof cc.controller !== "number" ||
      typeof cc.value !== "number" ||
      typeof cc.beat !== "number" ||
      !Number.isFinite(cc.beat)
    ) {
      continue;
    }
    const tick = Math.max(0, Math.round(cc.beat * ppq));
    const ctrl = Math.max(0, Math.min(127, Math.round(cc.controller)));
    const val = Math.max(0, Math.min(127, Math.round(cc.value)));
    const evCh = (cc.channel ?? ch) & 0x0f;
    events.push({ tick, order: 8, bytes: [0xb0 | evCh, ctrl, val] });
  }
}

export function encodeMidiFile(opts: MidiFileExportOptions): Buffer {
  const ppq = opts.ticksPerQuarter && Number.isFinite(opts.ticksPerQuarter) && opts.ticksPerQuarter > 0
    ? Math.round(opts.ticksPerQuarter)
    : 480;
  const rawBpm = opts.bpm !== undefined && Number.isFinite(opts.bpm) ? opts.bpm : 120;
  const bpm = Math.max(20, Math.min(400, rawBpm));
  const sig = opts.timeSignature ?? DEFAULT_TIME_SIGNATURE;

  const events: RawEvent[] = [];

  const usPerQuarter = Math.round(60_000_000 / bpm);
  events.push({
    tick: 0,
    order: 0,
    bytes: [0xff, 0x51, 0x03, (usPerQuarter >>> 16) & 0xff, (usPerQuarter >>> 8) & 0xff, usPerQuarter & 0xff],
  });

  const denPow = Math.max(0, Math.round(Math.log2(sig.denominator || 4)));
  events.push({
    tick: 0,
    order: 1,
    bytes: [0xff, 0x58, 0x04, sig.numerator & 0xff, denPow & 0xff, 24, 8],
  });

  if (opts.trackName) {
    const nameBytes = Array.from(truncateUtf8Safe(opts.trackName, 64));
    events.push({
      tick: 0,
      order: 2,
      bytes: [0xff, 0x03, ...encodeVarLen(nameBytes.length), ...nameBytes],
    });
  }

  pushTrackNotesAndCc(events, opts.notes, opts.cc, ppq, 0);

  const header = Buffer.alloc(14);
  header.write("MThd", 0);
  header.writeUInt32BE(6, 4);
  header.writeUInt16BE(0, 8);
  header.writeUInt16BE(1, 10);
  header.writeUInt16BE(ppq, 12);

  return Buffer.concat([header, encodeTrackChunk(events)]);
}

/**
 * Encode an SMF Format 1 multi-track Standard MIDI File with a conductor track
 * (tempo, time signature, cue markers FF 06) and N independent MIDI instrument tracks.
 */
export function encodeMultiTrackMidiFile(opts: MultiTrackMidiExportOptions): Buffer {
  const ppq = opts.ticksPerQuarter && Number.isFinite(opts.ticksPerQuarter) && opts.ticksPerQuarter > 0
    ? Math.round(opts.ticksPerQuarter)
    : 480;
  const rawBpm = opts.bpm !== undefined && Number.isFinite(opts.bpm) ? opts.bpm : 120;
  const bpm = Math.max(20, Math.min(400, rawBpm));
  const sig = opts.timeSignature ?? DEFAULT_TIME_SIGNATURE;

  const conductorEvents: RawEvent[] = [];
  const usPerQuarter = Math.round(60_000_000 / bpm);
  conductorEvents.push({
    tick: 0,
    order: 0,
    bytes: [0xff, 0x51, 0x03, (usPerQuarter >>> 16) & 0xff, (usPerQuarter >>> 8) & 0xff, usPerQuarter & 0xff],
  });
  const denPow = Math.max(0, Math.round(Math.log2(sig.denominator || 4)));
  conductorEvents.push({
    tick: 0,
    order: 1,
    bytes: [0xff, 0x58, 0x04, sig.numerator & 0xff, denPow & 0xff, 24, 8],
  });
  const condName = Array.from(truncateUtf8Safe("Tempo & Cue Map", 64));
  conductorEvents.push({
    tick: 0,
    order: 2,
    bytes: [0xff, 0x03, ...encodeVarLen(condName.length), ...condName],
  });

  for (const cp of opts.cuePoints ?? []) {
    if (!cp.name || !Number.isFinite(cp.time) || cp.time < 0) continue;
    const tick = Math.round(cp.time * ppq);
    const labelBytes = Array.from(truncateUtf8Safe(cp.name, 64));
    conductorEvents.push({
      tick,
      order: 3,
      bytes: [0xff, 0x06, ...encodeVarLen(labelBytes.length), ...labelBytes],
    });
  }

  const chunks: Buffer[] = [encodeTrackChunk(conductorEvents)];
  for (let i = 0; i < opts.tracks.length; i++) {
    const trk = opts.tracks[i]!;
    const events: RawEvent[] = [];
    const nameBytes = Array.from(truncateUtf8Safe(trk.name || `Track ${i + 1}`, 64));
    events.push({
      tick: 0,
      order: 0,
      bytes: [0xff, 0x03, ...encodeVarLen(nameBytes.length), ...nameBytes],
    });
    const ch = trk.channel !== undefined ? trk.channel : i % 16;
    pushTrackNotesAndCc(events, trk.notes, trk.cc, ppq, ch);
    chunks.push(encodeTrackChunk(events));
  }

  const header = Buffer.alloc(14);
  header.write("MThd", 0);
  header.writeUInt32BE(6, 4);
  header.writeUInt16BE(1, 8); // SMF Format 1
  header.writeUInt16BE(chunks.length, 10);
  header.writeUInt16BE(ppq, 12);

  return Buffer.concat([header, ...chunks]);
}

export interface DecodedMidiTrack {
  name?: string;
  notes: MidiNote[];
  cc: MidiControlChange[];
}

export interface DecodedMidiFile {
  format: number;
  ticksPerQuarter: number;
  bpm: number;
  timeSignature: TimeSignature;
  trackName?: string;
  notes: MidiNote[];
  cc: MidiControlChange[];
  cuePoints: MidiCueMarker[];
  tracks: DecodedMidiTrack[];
}

export function decodeMidiFile(buf: Buffer): DecodedMidiFile {
  if (buf.length < 14 || buf.toString("ascii", 0, 4) !== "MThd") {
    throw new Error("Invalid MIDI file header (expected MThd)");
  }
  const headerLen = buf.readUInt32BE(4);
  const format = buf.readUInt16BE(8);
  const trackCount = buf.readUInt16BE(10);
  const ppq = buf.readUInt16BE(12);
  if (ppq <= 0 || (ppq & 0x8000) !== 0) {
    throw new Error("Unsupported SMPTE MIDI time division");
  }

  let offset = 8 + headerLen;
  let bpm = 120;
  let timeSignature: TimeSignature = { ...DEFAULT_TIME_SIGNATURE };
  let firstTrackName: string | undefined;
  const allNotes: MidiNote[] = [];
  const allCc: MidiControlChange[] = [];
  const cuePoints: MidiCueMarker[] = [];
  const decodedTracks: DecodedMidiTrack[] = [];

  for (let t = 0; t < trackCount && offset + 8 <= buf.length; t++) {
    const chunkId = buf.toString("ascii", offset, offset + 4);
    const chunkLen = buf.readUInt32BE(offset + 4);
    const trkEnd = Math.min(buf.length, offset + 8 + chunkLen);
    let pos = offset + 8;

    if (chunkId !== "MTrk") {
      offset = trkEnd;
      continue;
    }

    let tick = 0;
    let runningStatus = 0;
    let thisTrackName: string | undefined;
    const trackNotes: MidiNote[] = [];
    const trackCc: MidiControlChange[] = [];
    const active = new Map<string, Array<{ startTick: number; velocity: number }>>();

    while (pos < trkEnd) {
      const vlq = readVarLen(buf, pos, trkEnd);
      tick += vlq.value;
      pos = vlq.nextOffset;
      if (pos >= trkEnd) break;

      let status = buf[pos]!;
      if (status < 0x80) {
        status = runningStatus;
      } else {
        pos++;
        if (status < 0xf0) runningStatus = status;
      }

      if (status === 0xff) {
        if (pos >= trkEnd) break;
        const metaType = buf[pos++]!;
        if (pos >= trkEnd) break;
        const lenInfo = readVarLen(buf, pos, trkEnd);
        pos = lenInfo.nextOffset;
        const metaEnd = Math.min(trkEnd, pos + lenInfo.value);
        if (metaType === 0x51 && lenInfo.value === 3 && pos + 3 <= trkEnd) {
          const us = (buf[pos]! << 16) | (buf[pos + 1]! << 8) | buf[pos + 2]!;
          if (us > 0) bpm = Math.round((60_000_000 / us) * 100) / 100;
        } else if (metaType === 0x58 && lenInfo.value >= 2 && pos + 2 <= trkEnd) {
          timeSignature = { numerator: buf[pos]!, denominator: Math.pow(2, buf[pos + 1]!) };
        } else if (metaType === 0x03) {
          const nm = buf.subarray(pos, metaEnd).toString("utf8");
          if (!thisTrackName) thisTrackName = nm;
          if (!firstTrackName) firstTrackName = nm;
        } else if (metaType === 0x06) {
          const marker = buf.subarray(pos, metaEnd).toString("utf8").trim();
          if (marker) {
            cuePoints.push({ name: marker, time: Number((tick / ppq).toFixed(4)) });
          }
        }
        pos = metaEnd;
        continue;
      }

      if (status === 0xf0 || status === 0xf7) {
        if (pos >= trkEnd) break;
        const lenInfo = readVarLen(buf, pos, trkEnd);
        pos = Math.min(trkEnd, lenInfo.nextOffset + lenInfo.value);
        continue;
      }

      const eventType = status & 0xf0;
      const ch = status & 0x0f;
      if (eventType === 0xc0 || eventType === 0xd0) {
        if (pos >= trkEnd) break;
        pos += 1;
        continue;
      }

      if (pos + 2 > trkEnd) break;
      const d1 = buf[pos++]!;
      const d2 = buf[pos++]!;

      if (eventType === 0x90 && d2 > 0) {
        const key = `${ch}_${d1}`;
        const queue = active.get(key) ?? [];
        queue.push({ startTick: tick, velocity: d2 });
        active.set(key, queue);
      } else if (eventType === 0x80 || (eventType === 0x90 && d2 === 0)) {
        const key = `${ch}_${d1}`;
        const queue = active.get(key);
        const on = queue?.shift();
        if (queue && queue.length === 0) active.delete(key);
        if (on) {
          const note: MidiNote = {
            pitch: d1,
            startTime: Number((on.startTick / ppq).toFixed(4)),
            duration: Number((Math.max(1, tick - on.startTick) / ppq).toFixed(4)),
            velocity: on.velocity,
            muted: false,
          };
          trackNotes.push(note);
          allNotes.push(note);
        }
      } else if (eventType === 0xb0) {
        const ccEv: MidiControlChange = {
          controller: d1,
          value: d2,
          beat: Number((tick / ppq).toFixed(4)),
          channel: ch,
        };
        trackCc.push(ccEv);
        allCc.push(ccEv);
      }
    }

    if (trackNotes.length > 0 || trackCc.length > 0 || format === 0 || (thisTrackName && t > 0)) {
      decodedTracks.push({
        name: thisTrackName,
        notes: trackNotes.sort((a, b) => a.startTime - b.startTime || a.pitch - b.pitch),
        cc: trackCc,
      });
    }

    offset = trkEnd;
  }

  return {
    format,
    ticksPerQuarter: ppq,
    bpm,
    timeSignature,
    trackName: firstTrackName,
    notes: allNotes.sort((a, b) => a.startTime - b.startTime || a.pitch - b.pitch),
    cc: allCc,
    cuePoints: cuePoints.sort((a, b) => a.time - b.time),
    tracks: decodedTracks,
  };
}

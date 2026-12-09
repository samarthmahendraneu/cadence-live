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
  // Back up if ending mid-UTF-8 multibyte sequence (continuation bytes 10xxxxxx)
  while (end > 0 && (full[end]! & 0xc0) === 0x80) {
    end--;
  }
  return full.subarray(0, end);
}

export interface MidiFileExportOptions {
  notes: MidiNote[];
  bpm?: number;
  timeSignature?: TimeSignature;
  ticksPerQuarter?: number;
  trackName?: string;
}

export function encodeMidiFile(opts: MidiFileExportOptions): Buffer {
  const ppq = opts.ticksPerQuarter && Number.isFinite(opts.ticksPerQuarter) && opts.ticksPerQuarter > 0
    ? Math.round(opts.ticksPerQuarter)
    : 480;
  const rawBpm = opts.bpm !== undefined && Number.isFinite(opts.bpm) ? opts.bpm : 120;
  const bpm = Math.max(20, Math.min(400, rawBpm));
  const sig = opts.timeSignature ?? DEFAULT_TIME_SIGNATURE;

  interface RawEvent {
    tick: number;
    order: number;
    bytes: number[];
  }

  const events: RawEvent[] = [];

  // Tempo meta event (FF 51 03 tt tt tt)
  const usPerQuarter = Math.round(60_000_000 / bpm);
  events.push({
    tick: 0,
    order: 0,
    bytes: [0xff, 0x51, 0x03, (usPerQuarter >>> 16) & 0xff, (usPerQuarter >>> 8) & 0xff, usPerQuarter & 0xff],
  });

  // Time signature meta event (FF 58 04 nn dd cc bb)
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

  for (const n of opts.notes) {
    if (n.muted) continue;
    const pitch = Math.max(0, Math.min(127, Math.round(n.pitch)));
    const vel = Math.max(1, Math.min(127, Math.round(n.velocity ?? 90)));
    const startTick = Math.max(0, Math.round(n.startTime * ppq));
    const endTick = Math.max(startTick + 1, Math.round((n.startTime + n.duration) * ppq));

    events.push({ tick: startTick, order: 10, bytes: [0x90, pitch, vel] });
    events.push({ tick: endTick, order: 9, bytes: [0x80, pitch, 0] });
  }

  events.sort((a, b) => a.tick - b.tick || a.order - b.order);

  const trackBytes: number[] = [];
  let prevTick = 0;
  for (const ev of events) {
    const delta = Math.max(0, ev.tick - prevTick);
    prevTick = ev.tick;
    trackBytes.push(...encodeVarLen(delta), ...ev.bytes);
  }
  trackBytes.push(0x00, 0xff, 0x2f, 0x00);

  const header = Buffer.alloc(14);
  header.write("MThd", 0);
  header.writeUInt32BE(6, 4);
  header.writeUInt16BE(0, 8);
  header.writeUInt16BE(1, 10);
  header.writeUInt16BE(ppq, 12);

  const trkHeader = Buffer.alloc(8);
  trkHeader.write("MTrk", 0);
  trkHeader.writeUInt32BE(trackBytes.length, 4);

  return Buffer.concat([header, trkHeader, Buffer.from(trackBytes)]);
}

export interface DecodedMidiFile {
  format: number;
  ticksPerQuarter: number;
  bpm: number;
  timeSignature: TimeSignature;
  trackName?: string;
  notes: MidiNote[];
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
  let trackName: string | undefined;
  const notes: MidiNote[] = [];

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
    // FIFO queue per channel+pitch so overlapping identical-pitch notes round-trip accurately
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
        } else if (metaType === 0x03 && !trackName) {
          trackName = buf.subarray(pos, metaEnd).toString("utf8");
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
          notes.push({
            pitch: d1,
            startTime: Number((on.startTick / ppq).toFixed(4)),
            duration: Number((Math.max(1, tick - on.startTick) / ppq).toFixed(4)),
            velocity: on.velocity,
            muted: false,
          });
        }
      }
    }

    offset = trkEnd;
  }

  return {
    format,
    ticksPerQuarter: ppq,
    bpm,
    timeSignature,
    trackName,
    notes: notes.sort((a, b) => a.startTime - b.startTime || a.pitch - b.pitch),
  };
}

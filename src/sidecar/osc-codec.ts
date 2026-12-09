export type OscArg = number | string | boolean;

function encodeOscString(value: string): Buffer {
  const raw = Buffer.from(value, "utf8");
  const totalLen = raw.length + 1;
  const paddedLen = (totalLen + 3) & ~3;
  const buf = Buffer.alloc(paddedLen); // zero-filled
  raw.copy(buf, 0);
  return buf;
}

function readOscString(buf: Buffer, offset: number): { value: string; nextOffset: number } {
  if (offset >= buf.length) {
    throw new Error("Truncated OSC string");
  }
  let end = offset;
  while (end < buf.length && buf[end] !== 0) {
    end++;
  }
  if (end >= buf.length) {
    throw new Error("Unterminated OSC string");
  }
  const value = buf.toString("utf8", offset, end);
  const nextOffset = ((end - offset + 1 + 3) & ~3) + offset;
  return { value, nextOffset };
}

export interface OscMessage {
  address: string;
  args: OscArg[];
}

/**
 * Encode an OSC 1.0 message packet.
 * Numbers default to int32 (`i`) when safe integers (unless forced float via `{ float: n }`),
 * or float32 (`f`) otherwise; strings -> `s`; booleans -> `T`/`F`.
 */
export type OscInputArg = OscArg | { type: "f" | "i"; value: number };

export function encodeOscMessage(address: string, args: OscInputArg[] = []): Buffer {
  if (!address.startsWith("/")) {
    throw new Error(`Invalid OSC address "${address}" (must start with '/')`);
  }
  const parts: Buffer[] = [encodeOscString(address)];
  let typeTags = ",";
  const argBuffers: Buffer[] = [];

  for (const arg of args) {
    if (typeof arg === "object" && arg !== null && "type" in arg) {
      if (arg.type === "i") {
        typeTags += "i";
        const b = Buffer.alloc(4);
        b.writeInt32BE(Math.round(arg.value), 0);
        argBuffers.push(b);
      } else {
        typeTags += "f";
        const b = Buffer.alloc(4);
        b.writeFloatBE(arg.value, 0);
        argBuffers.push(b);
      }
    } else if (typeof arg === "number") {
      if (Number.isInteger(arg) && arg >= -2147483648 && arg <= 2147483647) {
        typeTags += "i";
        const b = Buffer.alloc(4);
        b.writeInt32BE(arg, 0);
        argBuffers.push(b);
      } else {
        typeTags += "f";
        const b = Buffer.alloc(4);
        b.writeFloatBE(arg, 0);
        argBuffers.push(b);
      }
    } else if (typeof arg === "string") {
      typeTags += "s";
      argBuffers.push(encodeOscString(arg));
    } else if (typeof arg === "boolean") {
      typeTags += arg ? "T" : "F";
    } else {
      throw new Error(`Unsupported OSC argument type: ${typeof arg}`);
    }
  }

  parts.push(encodeOscString(typeTags));
  parts.push(...argBuffers);
  return Buffer.concat(parts);
}

export function decodeOscMessage(buf: Buffer): OscMessage {
  if (buf.length < 4) {
    throw new Error("Packet too short to be an OSC message");
  }
  const addr = readOscString(buf, 0);
  if (!addr.value.startsWith("/")) {
    throw new Error(`Invalid OSC address "${addr.value}"`);
  }
  if (addr.nextOffset >= buf.length) {
    return { address: addr.value, args: [] };
  }

  const tags = readOscString(buf, addr.nextOffset);
  const typeStr = tags.value.startsWith(",") ? tags.value.slice(1) : tags.value;
  let pos = tags.nextOffset;
  const args: OscArg[] = [];

  for (const ch of typeStr) {
    if (ch === "i") {
      if (pos + 4 > buf.length) throw new Error("Truncated OSC int32 argument");
      args.push(buf.readInt32BE(pos));
      pos += 4;
    } else if (ch === "f") {
      if (pos + 4 > buf.length) throw new Error("Truncated OSC float32 argument");
      args.push(buf.readFloatBE(pos));
      pos += 4;
    } else if (ch === "s") {
      const s = readOscString(buf, pos);
      args.push(s.value);
      pos = s.nextOffset;
    } else if (ch === "T") {
      args.push(true);
    } else if (ch === "F") {
      args.push(false);
    } else if (ch === "d") {
      if (pos + 8 > buf.length) throw new Error("Truncated OSC float64 argument");
      args.push(buf.readDoubleBE(pos));
      pos += 8;
    } else {
      throw new Error(`Unsupported OSC type tag '${ch}'`);
    }
  }

  return { address: addr.value, args };
}

// Type narrowing helper removed overhead
declare module "./osc-codec.js" {}

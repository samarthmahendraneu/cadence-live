import * as dgram from "node:dgram";
import { validateOscPolicy, type CadenceConfig } from "../core/config.js";
import {
  decodeOscMessage,
  encodeOscMessage,
  type OscArg,
  type OscInputArg,
  type OscMessage,
} from "./osc-codec.js";

export interface OscTransportState {
  isPlaying: boolean;
  tempo: number;
  currentBeat: number;
  loopEnabled: boolean;
}

export interface OscPingResult {
  enabled: boolean;
  connected: boolean;
  host: string;
  sendPort: number;
  receivePort: number;
  latencyMs?: number;
  error?: string;
}

/**
 * Pure-Node zero-dependency UDP OSC 1.0 client compatible with AbletonOSC (11000/11001)
 * and CadenceOSC. Disabled by default; lazily binds UDP socket on demand and closes cleanly.
 */
export class AbletonOscSidecar {
  private socket: dgram.Socket | null = null;
  private bindPromise: Promise<dgram.Socket> | null = null;
  private readonly waiters = new Map<
    string,
    Array<{ resolve: (msg: OscMessage) => void; reject: (err: Error) => void }>
  >();

  constructor(private config: Pick<CadenceConfig, "oscEnabled" | "oscHost" | "oscSendPort" | "oscReceivePort" | "bridgeAllowRemote">) {}

  updateConfig(
    next: Pick<CadenceConfig, "oscEnabled" | "oscHost" | "oscSendPort" | "oscReceivePort" | "bridgeAllowRemote">,
  ): void {
    const portChanged = next.oscReceivePort !== this.config.oscReceivePort || next.oscHost !== this.config.oscHost;
    this.config = next;
    if (!next.oscEnabled || portChanged) {
      this.close();
    }
  }

  isEnabled(): boolean {
    return this.config.oscEnabled;
  }

  private assertEnabled(): void {
    if (!this.config.oscEnabled) {
      throw new Error(
        "OSC sidecar is disabled. Enable it in Settings (or `cadence config set --osc-enabled true`) and select CadenceOSC / AbletonOSC in Live Preferences -> MIDI -> Control Surface.",
      );
    }
    validateOscPolicy(this.config);
  }

  private async getSocket(): Promise<dgram.Socket> {
    if (this.socket) return this.socket;
    if (this.bindPromise) return this.bindPromise;

    this.bindPromise = new Promise<dgram.Socket>((resolve, reject) => {
      const sock = dgram.createSocket("udp4");
      sock.on("error", (err) => {
        if (!this.socket) {
          this.bindPromise = null;
          try {
            sock.close();
          } catch {
            // ignore
          }
          reject(err);
        }
      });
      sock.on("message", (buf) => {
        try {
          const msg = decodeOscMessage(buf);
          const list = this.waiters.get(msg.address);
          if (list && list.length > 0) {
            const first = list.shift()!;
            if (list.length === 0) this.waiters.delete(msg.address);
            first.resolve(msg);
          }
        } catch {
          // Ignore malformed non-OSC UDP packets on local port
        }
      });

      const listenHost = this.config.oscHost === "localhost" ? "127.0.0.1" : this.config.oscHost;
      sock.bind(this.config.oscReceivePort, listenHost, () => {
        this.socket = sock;
        this.bindPromise = null;
        resolve(sock);
      });
    });

    return this.bindPromise;
  }

  async send(address: string, args: OscInputArg[] = []): Promise<void> {
    this.assertEnabled();
    const sock = await this.getSocket();
    const pkt = encodeOscMessage(address, args);
    const targetHost = this.config.oscHost === "localhost" ? "127.0.0.1" : this.config.oscHost;
    await new Promise<void>((resolve, reject) => {
      sock.send(pkt, this.config.oscSendPort, targetHost, (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  async request(
    address: string,
    args: OscInputArg[] = [],
    replyAddress = address,
    timeoutMs = 1500,
  ): Promise<OscArg[]> {
    this.assertEnabled();
    const sock = await this.getSocket();
    const pkt = encodeOscMessage(address, args);
    const targetHost = this.config.oscHost === "localhost" ? "127.0.0.1" : this.config.oscHost;

    return new Promise<OscArg[]>((resolve, reject) => {
      const entry = {
        resolve: (msg: OscMessage) => {
          clearTimeout(timer);
          resolve(msg.args);
        },
        reject: (err: Error) => {
          clearTimeout(timer);
          reject(err);
        },
      };

      const timer = setTimeout(() => {
        const list = this.waiters.get(replyAddress);
        if (list) {
          const idx = list.indexOf(entry);
          if (idx >= 0) list.splice(idx, 1);
          if (list.length === 0) this.waiters.delete(replyAddress);
        }
        reject(
          new Error(
            `OSC timeout (${timeoutMs}ms) waiting for reply on "${replyAddress}" (is Ableton Live running with CadenceOSC/AbletonOSC selected?)`,
          ),
        );
      }, timeoutMs);

      const existing = this.waiters.get(replyAddress) ?? [];
      existing.push(entry);
      this.waiters.set(replyAddress, existing);

      sock.send(pkt, this.config.oscSendPort, targetHost, (err) => {
        if (err) {
          clearTimeout(timer);
          const list = this.waiters.get(replyAddress);
          if (list) {
            const idx = list.indexOf(entry);
            if (idx >= 0) list.splice(idx, 1);
          }
          reject(err);
        }
      });
    });
  }

  async ping(timeoutMs = 1000): Promise<OscPingResult> {
    if (!this.config.oscEnabled) {
      return {
        enabled: false,
        connected: false,
        host: this.config.oscHost,
        sendPort: this.config.oscSendPort,
        receivePort: this.config.oscReceivePort,
        error: "OSC sidecar disabled in config",
      };
    }
    const t0 = performance.now();
    try {
      await this.request("/live/test", [], "/live/test", timeoutMs);
      return {
        enabled: true,
        connected: true,
        host: this.config.oscHost,
        sendPort: this.config.oscSendPort,
        receivePort: this.config.oscReceivePort,
        latencyMs: Number((performance.now() - t0).toFixed(2)),
      };
    } catch (err) {
      return {
        enabled: true,
        connected: false,
        host: this.config.oscHost,
        sendPort: this.config.oscSendPort,
        receivePort: this.config.oscReceivePort,
        error: (err as Error).message,
      };
    }
  }

  async play(): Promise<void> {
    await this.send("/live/song/start_playing");
  }

  async continuePlaying(): Promise<void> {
    await this.send("/live/song/continue_playing");
  }

  async stop(): Promise<void> {
    await this.send("/live/song/stop_playing");
  }

  async stopAllClips(): Promise<void> {
    await this.send("/live/song/stop_all_clips");
  }

  async setTempo(bpm: number): Promise<void> {
    const safe = Math.max(20, Math.min(400, bpm));
    await this.send("/live/song/set/tempo", [{ type: "f", value: safe }]);
  }

  async setPlayhead(beat: number): Promise<void> {
    await this.send("/live/song/set/current_song_time", [{ type: "f", value: Math.max(0, beat) }]);
  }

  async backToArranger(): Promise<void> {
    await this.send("/live/song/set/back_to_arranger");
  }

  async playRange(startBeat: number, lengthBeats: number, loopEnabled = true): Promise<void> {
    await this.send("/cadence/transport/play_range", [
      { type: "f", value: Math.max(0, startBeat) },
      { type: "f", value: Math.max(0.25, lengthBeats) },
      loopEnabled ? 1 : 0,
    ]);
  }

  async setLoop(enabled: boolean, startBeat?: number, lengthBeats?: number): Promise<void> {
    if (startBeat !== undefined) {
      await this.send("/live/song/set/loop_start", [{ type: "f", value: Math.max(0, startBeat) }]);
    }
    if (lengthBeats !== undefined) {
      await this.send("/live/song/set/loop_length", [{ type: "f", value: Math.max(0.25, lengthBeats) }]);
    }
    await this.send("/live/song/set/loop", [enabled ? 1 : 0]);
  }

  async getTransportState(timeoutMs = 1200): Promise<OscTransportState> {
    const [playingArgs, tempoArgs, beatArgs, loopArgs] = await Promise.all([
      this.request("/live/song/get/is_playing", [], "/live/song/get/is_playing", timeoutMs),
      this.request("/live/song/get/tempo", [], "/live/song/get/tempo", timeoutMs),
      this.request("/live/song/get/current_song_time", [], "/live/song/get/current_song_time", timeoutMs),
      this.request("/live/song/get/loop", [], "/live/song/get/loop", timeoutMs),
    ]);
    return {
      isPlaying: Boolean(playingArgs[0]),
      tempo: Number(tempoArgs[0] ?? 120),
      currentBeat: Number(beatArgs[0] ?? 0),
      loopEnabled: Boolean(loopArgs[0]),
    };
  }

  async fireClip(trackIndex: number, clipIndex: number): Promise<void> {
    await this.send("/live/clip_slot/fire", [Math.max(0, Math.round(trackIndex)), Math.max(0, Math.round(clipIndex))]);
  }

  async stopClip(trackIndex: number, clipIndex: number): Promise<void> {
    await this.send("/live/clip_slot/stop", [Math.max(0, Math.round(trackIndex)), Math.max(0, Math.round(clipIndex))]);
  }

  async fireScene(sceneIndex: number): Promise<void> {
    await this.send("/live/scene/fire", [Math.max(0, Math.round(sceneIndex))]);
  }

  async writeClipAutomation(
    trackIndex: number,
    clipIndex: number,
    deviceRef: number | string,
    paramRef: number | string,
    points: Array<{ time: number; value: number }>,
    timeoutMs = 1500,
  ): Promise<{ ok: boolean; writtenPoints: number; error?: string }> {
    const flatArgs: OscInputArg[] = [
      Math.max(0, Math.round(trackIndex)),
      Math.max(0, Math.round(clipIndex)),
      typeof deviceRef === "number" ? Math.max(0, Math.round(deviceRef)) : String(deviceRef),
      typeof paramRef === "number" ? Math.max(0, Math.round(paramRef)) : String(paramRef),
    ];
    for (const pt of points.slice(0, 64)) {
      flatArgs.push({ type: "f", value: Math.max(0, pt.time) });
      flatArgs.push({ type: "f", value: pt.value });
    }
    const reply = await this.request(
      "/cadence/clip/set_automation",
      flatArgs,
      "/cadence/clip/set_automation",
      timeoutMs,
    );
    const error = typeof reply[2] === "string" && reply[2].trim() ? reply[2].trim() : undefined;
    return {
      ok: Boolean(reply[0] ?? true),
      writtenPoints: Number(reply[1] ?? Math.min(64, points.length)),
      ...(error ? { error } : {}),
    };
  }

  async writeArrangementAutomation(
    trackIndex: number,
    clipIndex: number,
    deviceRef: number | string,
    paramRef: number | string,
    points: Array<{ time: number; value: number }>,
    timeoutMs = 2000,
  ): Promise<{ ok: boolean; writtenPoints: number; error?: string }> {
    const flatArgs: OscInputArg[] = [
      Math.max(0, Math.round(trackIndex)),
      Math.max(0, Math.round(clipIndex)),
      typeof deviceRef === "number" ? Math.max(0, Math.round(deviceRef)) : String(deviceRef),
      typeof paramRef === "number" ? Math.max(0, Math.round(paramRef)) : String(paramRef),
    ];
    for (const pt of points.slice(0, 64)) {
      flatArgs.push({ type: "f", value: Math.max(0, pt.time) });
      flatArgs.push({ type: "f", value: pt.value });
    }
    const reply = await this.request(
      "/cadence/arrangement/set_automation",
      flatArgs,
      "/cadence/arrangement/set_automation",
      timeoutMs,
    );
    const error = typeof reply[2] === "string" && reply[2].trim() ? reply[2].trim() : undefined;
    return {
      ok: Boolean(reply[0] ?? true),
      writtenPoints: Number(reply[1] ?? Math.min(64, points.length)),
      ...(error ? { error } : {}),
    };
  }

  async loadBrowserItem(
    trackIndex: number,
    query: string,
    category = "all",
    timeoutMs = 6000,
    exact?: { trackName: string },
  ): Promise<{ ok: boolean; loadedName: string }> {
    const targetIdx = trackIndex === -1 ? -1 : Math.max(0, Math.round(trackIndex));
    const address = exact ? "/cadence/browser/load_exact" : "/cadence/browser/load";
    const reply = await this.request(
      address,
      [targetIdx, query, category, ...(exact ? [exact.trackName] : [])],
      address,
      timeoutMs,
    );
    return {
      ok: Boolean(reply[0] ?? false),
      loadedName: String(reply[1] ?? ""),
    };
  }

  async listBrowserItems(
    category = "plugins",
    query = "",
    limit = 30,
    timeoutMs = 4500,
  ): Promise<string[]> {
    const reply = await this.request(
      "/cadence/browser/list",
      [category, query, Math.max(1, Math.min(60, Math.round(limit)))],
      "/cadence/browser/list",
      timeoutMs,
    );
    return reply.map((v) => String(v));
  }

  async getBrowserInventory(
    category = "plugins",
    limit = 150,
    timeoutMs = 4500,
  ): Promise<Array<{ name: string; folder: string }>> {
    const safeLimit = Math.max(1, Math.min(200, Math.round(limit)));
    const reply = await this.request(
      "/cadence/browser/inventory",
      [category, safeLimit],
      "/cadence/browser/inventory",
      timeoutMs,
    );
    const entries = reply.slice(1).map((v) => String(v));
    const out: Array<{ name: string; folder: string }> = [];
    for (const raw of entries) {
      const sep = raw.indexOf("|");
      const name = (sep >= 0 ? raw.slice(0, sep) : raw).trim();
      const folder = (sep >= 0 ? raw.slice(sep + 1) : "").trim();
      if (name) out.push({ name, folder });
    }
    return out;
  }

  showStatusMessage(message: string): void {
    if (!this.config.oscEnabled) return;
    const text = message.trim().slice(0, 180);
    if (!text) return;
    void this.send("/cadence/show_message", [text]).catch(() => {});
  }

  close(): void {
    for (const list of this.waiters.values()) {
      for (const w of list) {
        w.reject(new Error("OSC sidecar closed"));
      }
    }
    this.waiters.clear();
    if (this.socket) {
      try {
        this.socket.close();
      } catch {
        // ignore
      }
      this.socket = null;
    }
    this.bindPromise = null;
  }
}

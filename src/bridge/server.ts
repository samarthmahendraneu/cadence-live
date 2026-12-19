import * as http from "node:http";
import type * as net from "node:net";
import * as path from "node:path";
import { URL } from "node:url";
import { CadenceSessionAgent, type AgentMode } from "../agent/session-agent.js";
import { FxChainStore } from "../core/chains/store.js";
import {
  validateBridgeBindPolicy,
  type CadenceConfig,
} from "../core/config.js";
import {
  SlidingWindowRateLimiter,
  timingSafeTokenEqual,
  validateJsonContentType,
  validateLocalHostHeader,
  validateOriginHeader,
} from "../core/security.js";
import {
  isLibraryIndexStale,
  loadLibraryIndex,
  rescanLibrary,
} from "../core/library/indexer.js";
import { SkillRegistry } from "../core/skills/registry.js";
import type { SnapshotStore } from "../core/snapshots/store.js";
import { CADENCE_VERSION } from "../core/version.js";
import type { LiveHost } from "../live/adapter.js";
import type { LLMProvider } from "../providers/types.js";
import { AbletonOscSidecar } from "../sidecar/osc-client.js";
import studioHtml from "../ui/studio.html";
import { handleMcpJsonRpc, type AuthScope, type JsonRpcRequest, type MixABController } from "./mcp-handler.js";
import { handleRestRequest } from "./rest-handler.js";

const MAX_BODY_BYTES = 1024 * 1024; // 1 MB

export class CadenceBridgeServer {
  private server: http.Server | null = null;
  private readonly sockets = new Set<net.Socket>();
  private readonly limiter = new SlidingWindowRateLimiter(120, 60_000);
  private boundPort: number | null = null;
  private boundHost: string | null = null;
  private readonly storageDir: string;
  private readonly chains: FxChainStore;
  private readonly skills: SkillRegistry;
  private readonly osc: AbletonOscSidecar;
  private readonly agents = new Map<string, CadenceSessionAgent>();
  private readonly activeStreams = new Map<string, AbortController>();
  private readonly abState: MixABController = { current: "A", stateA: null, stateB: null };
  private readonly providerOverride?: LLMProvider;

  constructor(
    private readonly host: LiveHost,
    private readonly snapshots: SnapshotStore,
    private config: CadenceConfig,
    extra?: { storageDir?: string; skills?: SkillRegistry; providerOverride?: LLMProvider },
  ) {
    this.storageDir = extra?.storageDir ?? path.dirname(snapshots.snapshotsDir);
    this.chains = new FxChainStore(this.storageDir);
    this.skills = extra?.skills ?? new SkillRegistry(this.storageDir);
    this.osc = new AbletonOscSidecar(config);
    this.providerOverride = extra?.providerOverride;
  }

  isRunning(): boolean {
    return this.server !== null && this.server.listening;
  }

  getUrl(): string | null {
    if (!this.isRunning() || this.boundPort === null || !this.boundHost) return null;
    const displayHost = this.boundHost.includes(":") ? `[${this.boundHost}]` : this.boundHost;
    return `http://${displayHost}:${this.boundPort}`;
  }

  async syncWithConfig(nextConfig: CadenceConfig): Promise<void> {
    const needsRestart =
      nextConfig.bridgeEnabled !== this.isRunning() ||
      nextConfig.bridgeHost !== this.config.bridgeHost ||
      nextConfig.bridgePort !== this.config.bridgePort ||
      nextConfig.bridgeAdminToken !== this.config.bridgeAdminToken ||
      nextConfig.bridgeReadOnlyToken !== this.config.bridgeReadOnlyToken;

    this.config = nextConfig;
    this.osc.updateConfig(nextConfig);
    if (!nextConfig.bridgeEnabled) {
      await this.stop();
      return;
    }
    if (needsRestart) {
      await this.stop();
      await this.start();
    }
  }

  async start(): Promise<{ url: string; port: number }> {
    if (this.isRunning()) {
      return { url: this.getUrl()!, port: this.boundPort! };
    }

    validateBridgeBindPolicy(this.config);

    const server = http.createServer((req, res) => {
      void this.dispatch(req, res).catch((err) => {
        if (!res.headersSent) {
          this.sendJson(res, req, 500, { error: (err as Error).message });
        } else {
          res.end();
        }
      });
    });

    server.on("connection", (socket) => {
      this.sockets.add(socket);
      socket.on("close", () => this.sockets.delete(socket));
    });

    server.requestTimeout = 30_000;
    server.headersTimeout = 10_000;

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.config.bridgePort, this.config.bridgeHost, () => {
        server.removeListener("error", reject);
        resolve();
      });
    });

    const addr = server.address() as net.AddressInfo;
    this.server = server;
    this.boundHost = this.config.bridgeHost;
    this.boundPort = addr.port;
    void this.maybeAutoIndexLibrary();
    return { url: this.getUrl()!, port: addr.port };
  }

  private async maybeAutoIndexLibrary(): Promise<void> {
    try {
      const existing = loadLibraryIndex(this.storageDir, this.config.extraSampleDirs);
      if (!isLibraryIndexStale(existing)) return;
      // Wait briefly for Ableton Live + CadenceOSC to finish startup before live browser sync
      await new Promise((r) => setTimeout(r, 2000));
      if (!this.isRunning()) return;
      const { index, usedLiveBrowser } = await rescanLibrary({
        storageDir: this.storageDir,
        extraSampleDirs: this.config.extraSampleDirs,
        osc: this.osc,
      });
      console.log(
        `[Cadence] Auto-indexed library (${usedLiveBrowser ? "disk+live-browser" : "disk"}): ${index.plugins.length} plugins, ${index.presets?.length ?? 0} presets/effects, ${index.kits.length} drum kits.`,
      );
    } catch {
      // Non-fatal background auto-index
    }
  }

  async stop(): Promise<void> {
    for (const ctrl of this.activeStreams.values()) {
      ctrl.abort();
    }
    this.activeStreams.clear();
    this.osc.close();
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    this.boundPort = null;
    this.boundHost = null;

    for (const sock of this.sockets) {
      sock.destroy();
    }
    this.sockets.clear();

    await new Promise<void>((resolve) => {
      srv.close(() => resolve());
    });
  }

  private authenticate(req: http.IncomingMessage): AuthScope | null {
    const auth = req.headers.authorization;
    if (!auth || !auth.startsWith("Bearer ")) return null;
    const token = auth.slice(7).trim();
    if (timingSafeTokenEqual(token, this.config.bridgeAdminToken)) return "admin";
    if (timingSafeTokenEqual(token, this.config.bridgeReadOnlyToken)) return "readonly";
    return null;
  }

  private corsHeaders(req: http.IncomingMessage): Record<string, string> {
    const origin = req.headers.origin;
    if (origin && validateOriginHeader(origin)) {
      return {
        "Access-Control-Allow-Origin": origin,
        Vary: "Origin",
      };
    }
    return {};
  }

  private async dispatch(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    // 1. DNS rebinding & CSRF guards
    if (!validateLocalHostHeader(req.headers.host, this.config.bridgeHost)) {
      this.sendJson(res, req, 403, { error: "Forbidden Host header" });
      return;
    }
    if (!validateOriginHeader(req.headers.origin)) {
      this.sendJson(res, req, 403, { error: "Cross-origin browser requests are blocked" });
      return;
    }

    // 2. Rate limiting
    const clientKey = req.socket.remoteAddress ?? "local";
    if (!this.limiter.allow(clientKey)) {
      this.sendJson(res, req, 429, { error: "Rate limit exceeded" });
      return;
    }

    let url: URL;
    try {
      url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
    } catch {
      this.sendJson(res, req, 400, { error: "Malformed request URL or Host header" });
      return;
    }
    const method = (req.method ?? "GET").toUpperCase();

    // CORS preflight for local tools
    if (method === "OPTIONS") {
      res.writeHead(204, {
        ...this.corsHeaders(req),
        "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
        "Access-Control-Allow-Headers": "Authorization, Content-Type, Accept",
      });
      res.end();
      return;
    }

    if (method === "GET" && (url.pathname === "/studio" || url.pathname === "/studio/")) {
      const len = Buffer.byteLength(studioHtml, "utf8");
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Length": len,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      });
      res.end(studioHtml);
      return;
    }

    if (method === "GET" && url.pathname === "/api/v1/health") {
      this.sendJson(res, req, 200, {
        ok: true,
        name: "cadence-live",
        version: CADENCE_VERSION,
        liveAttached: !this.host.isSimulated,
        simulated: this.host.isSimulated,
        hostLabel: this.host.isSimulated ? "Demo Sandbox" : "Ableton Live 12",
        provider: this.config.provider,
        model: this.config.model,
        localCompact: this.config.localCompact,
        oscEnabled: this.config.oscEnabled,
        studioUrl: this.getUrl() ? `${this.getUrl()}/studio` : null,
        trackCount: this.host.song.tracks.length,
        tempo: this.host.song.tempo,
      });
      return;
    }

    // 3. Bearer Token Authentication required for all MCP & REST endpoints
    const scope = this.authenticate(req);
    if (!scope) {
      res.setHeader("WWW-Authenticate", 'Bearer realm="cadence-live"');
      this.sendJson(res, req, 401, { error: "Unauthorized: valid Bearer token required" });
      return;
    }

    // 4. Parse JSON body with Content-Type & size limit for POST
    let parsedBody: unknown = {};
    if (method === "POST") {
      if (!validateJsonContentType(req.headers["content-type"])) {
        this.sendJson(res, req, 415, { error: "Unsupported Media Type: expected application/json" });
        return;
      }
      const raw = await readBodyLimited(req, MAX_BODY_BYTES);
      if (raw === null) {
        this.sendJson(res, req, 413, { error: "Request body exceeds 1MB limit" });
        return;
      }
      try {
        parsedBody = raw ? JSON.parse(raw) : {};
      } catch {
        if (url.pathname === "/mcp") {
          this.sendJson(res, req, 400, {
            jsonrpc: "2.0",
            id: null,
            error: { code: -32700, message: "Parse error: malformed JSON body" },
          });
        } else {
          this.sendJson(res, req, 400, { error: "Malformed JSON body" });
        }
        return;
      }
    }

    // 5. MCP Streamable HTTP endpoint (2025-03-26)
    if (url.pathname === "/mcp") {
      if (method === "POST") {
        const result = await handleMcpJsonRpc(parsedBody as JsonRpcRequest, {
          host: this.host,
          snapshots: this.snapshots,
          scope,
          config: this.config,
          skills: this.skills,
          chains: this.chains,
          osc: this.osc,
          storageDir: this.storageDir,
          abState: this.abState,
        });
        if (result.status === 202 || result.body === null) {
          res.writeHead(202, this.corsHeaders(req));
          res.end();
          return;
        }
        this.sendJson(res, req, result.status, result.body);
        return;
      }
      if (method === "DELETE") {
        this.sendJson(res, req, 200, { ok: true });
        return;
      }
      this.sendJson(res, req, 405, { error: "Use POST /mcp for MCP JSON-RPC requests" });
      return;
    }

    // 5b. Streaming Chat SSE endpoint (live intermediate steps, reasoning & optional Ableton Live HUD)
    if (method === "POST" && url.pathname === "/api/v1/chat/stream") {
      await this.handleChatStream(
        req,
        res,
        (parsedBody && typeof parsedBody === "object" && !Array.isArray(parsedBody)
          ? parsedBody
          : {}) as Record<string, unknown>,
        scope,
      );
      return;
    }

    // 5c. Explicit abort endpoint for an in-flight streaming chat turn
    const abortMatch = method === "POST" ? url.pathname.match(/^\/api\/v1\/chat\/([^/]+)\/abort$/) : null;
    if (abortMatch) {
      const sessionId = decodeURIComponent(abortMatch[1]!);
      const ctrl = this.activeStreams.get(sessionId);
      if (ctrl) {
        ctrl.abort();
        this.sendJson(res, req, 200, { ok: true, aborted: true, sessionId });
      } else {
        this.sendJson(res, req, 200, { ok: true, aborted: false, sessionId });
      }
      return;
    }

    // 5d. Mid-step steering ("guide") endpoint for an in-flight streaming chat turn
    const guideMatch = method === "POST" ? url.pathname.match(/^\/api\/v1\/chat\/([^/]+)\/guide$/) : null;
    if (guideMatch) {
      const sessionId = decodeURIComponent(guideMatch[1]!);
      const bodyObj = (parsedBody && typeof parsedBody === "object" && !Array.isArray(parsedBody)
        ? parsedBody
        : {}) as Record<string, unknown>;
      const rawMsg = bodyObj.message ?? bodyObj.guidance ?? bodyObj.prompt;
      const message = typeof rawMsg === "string" ? rawMsg.trim() : "";
      if (!message) {
        this.sendJson(res, req, 400, { ok: false, queued: false, error: "message is required" });
        return;
      }
      if (message.length > 4000) {
        this.sendJson(res, req, 400, { ok: false, queued: false, error: "message must be 4000 characters or fewer" });
        return;
      }
      if (!this.activeStreams.has(sessionId)) {
        this.sendJson(res, req, 409, {
          ok: false,
          queued: false,
          error: "No active run to steer for this session",
        });
        return;
      }
      const pendingCount = this.getOrCreateAgent(sessionId).enqueueGuidance(message);
      this.sendJson(res, req, 200, { ok: true, queued: true, pendingCount, sessionId, message });
      return;
    }

    // 6. REST API v1 endpoints
    if (url.pathname.startsWith("/api/v1/")) {
      const result = await handleRestRequest({
        method,
        pathname: url.pathname,
        searchParams: url.searchParams,
        body: (parsedBody && typeof parsedBody === "object" && !Array.isArray(parsedBody)
          ? parsedBody
          : {}) as Record<string, unknown>,
        host: this.host,
        snapshots: this.snapshots,
        scope,
        config: this.config,
        getConfig: () => this.config,
        storageDir: this.storageDir,
        chains: this.chains,
        skills: this.skills,
        osc: this.osc,
        agents: this.agents,
        abState: this.abState,
        providerOverride: this.providerOverride,
      });
      if (result.contentType === "audio/midi" && Buffer.isBuffer(result.body)) {
        res.writeHead(result.status, {
          ...this.corsHeaders(req),
          "Content-Type": "audio/midi",
          "Content-Length": result.body.length,
          "Cache-Control": "no-store",
        });
        res.end(result.body);
        return;
      }
      this.sendJson(res, req, result.status, result.body);
      return;
    }

    this.sendJson(res, req, 404, { error: "Not found" });
  }

  private getOrCreateAgent(sessionId: string): CadenceSessionAgent {
    let agent = this.agents.get(sessionId);
    if (!agent) {
      if (this.agents.size >= 32) {
        const oldestKey = this.agents.keys().next().value;
        if (oldestKey) this.agents.delete(oldestKey);
      }
      agent = new CadenceSessionAgent({
        host: this.host,
        snapshots: this.snapshots,
        skills: this.skills,
        chains: this.chains,
        osc: this.osc,
        storageDir: this.storageDir,
        getConfig: () => this.config,
        providerOverride: this.providerOverride,
        abState: this.abState,
      });
      this.agents.set(sessionId, agent);
    }
    return agent;
  }

  private async handleChatStream(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    body: Record<string, unknown>,
    scope: AuthScope,
  ): Promise<void> {
    const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
    if (!prompt) {
      this.sendJson(res, req, 400, { error: "prompt is required" });
      return;
    }
    const reqMode: AgentMode = body.mode === "plan" || scope === "readonly" ? "plan" : "execute";
    if (body.mode === "execute" && scope !== "admin") {
      this.sendJson(res, req, 403, { error: "Read-only token may only run chat in mode='plan'" });
      return;
    }

    const sessionId =
      typeof body.sessionId === "string" && body.sessionId.trim()
        ? body.sessionId.trim().slice(0, 64)
        : "default";
    const showInLiveHud = Boolean(body.showInLiveHud);

    req.socket.setTimeout(0);
    res.setTimeout(0);
    res.writeHead(200, {
      ...this.corsHeaders(req),
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-store",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });

    let closed = false;
    const sendSse = (event: string, data: unknown): void => {
      if (closed || res.writableEnded) return;
      const payload = JSON.stringify(data, (_k, v) => (typeof v === "bigint" ? Number(v) : v));
      res.write(`event: ${event}\ndata: ${payload}\n\n`);
    };

    const controller = new AbortController();
    const prevStream = this.activeStreams.get(sessionId);
    if (prevStream) {
      prevStream.abort();
    }
    this.activeStreams.set(sessionId, controller);

    const onClose = () => {
      if (!res.writableEnded) {
        closed = true;
        controller.abort();
      }
    };
    res.on("close", onClose);

    const heartbeat = setInterval(() => {
      if (!closed && !res.writableEnded) res.write(": heartbeat\n\n");
    }, 12_000);

    try {
      const agent = this.getOrCreateAgent(sessionId);
      const executeTurn = (liveUpdate?: (text: string, pct?: number) => Promise<void>) =>
        agent.runTurn({
          prompt,
          mode: reqMode,
          scope,
          signal: controller.signal,
          onEvent: (ev) => {
            sendSse(ev.type, ev);
            if (liveUpdate && (ev.type === "thinking" || ev.type === "tool_start" || ev.type === "reasoning")) {
              const hudText =
                ev.type === "reasoning"
                  ? `Cadence: ${ev.label.slice(0, 96)}`
                  : `Cadence: ${ev.label}`;
              void liveUpdate(hudText, ev.progressPct);
            }
          },
        });

      const turnResult = showInLiveHud
        ? await this.host.ui.withinProgressDialog(
            reqMode === "plan" ? "Cadence — Planning session…" : "Cadence — Working in Live…",
            { progress: 5 },
            async (update, liveSignal) => {
              const onLiveAbort = () => controller.abort();
              liveSignal.addEventListener("abort", onLiveAbort, { once: true });
              try {
                return await executeTurn(update);
              } finally {
                liveSignal.removeEventListener("abort", onLiveAbort);
              }
            },
          )
        : await executeTurn();

      sendSse("result", { sessionId, ...(turnResult as object) });
    } catch (err) {
      sendSse("error", { error: (err as Error).message });
    } finally {
      clearInterval(heartbeat);
      res.removeListener("close", onClose);
      if (this.activeStreams.get(sessionId) === controller) {
        this.activeStreams.delete(sessionId);
      }
      if (!res.writableEnded) res.end();
    }
  }

  private sendJson(
    res: http.ServerResponse,
    req: http.IncomingMessage,
    status: number,
    payload: unknown,
  ): void {
    const json = JSON.stringify(payload, (_k, v) => (typeof v === "bigint" ? Number(v) : v));
    res.writeHead(status, {
      ...this.corsHeaders(req),
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(json),
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    });
    res.end(json);
  }
}

function readBodyLimited(req: http.IncomingMessage, maxBytes: number): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const cleanup = () => {
      req.removeListener("data", onData);
      req.removeListener("end", onEnd);
      req.removeListener("close", onClose);
      req.removeListener("error", onError);
    };

    const onData = (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        chunks.length = 0;
        req.pause();
        cleanup();
        resolve(null);
        return;
      }
      chunks.push(chunk);
    };

    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks).toString("utf8"));
    };

    const onClose = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks).toString("utf8"));
    };

    const onError = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    req.on("data", onData);
    req.on("end", onEnd);
    req.on("close", onClose);
    req.on("error", onError);
  });
}

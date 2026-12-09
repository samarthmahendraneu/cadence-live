import * as http from "node:http";
import type * as net from "node:net";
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
import type { SnapshotStore } from "../core/snapshots/store.js";
import type { LiveHost } from "../live/adapter.js";
import { handleMcpJsonRpc, type AuthScope, type JsonRpcRequest } from "./mcp-handler.js";
import { handleRestRequest } from "./rest-handler.js";

const MAX_BODY_BYTES = 1024 * 1024; // 1 MB

export class CadenceBridgeServer {
  private server: http.Server | null = null;
  private readonly sockets = new Set<net.Socket>();
  private readonly limiter = new SlidingWindowRateLimiter(120, 60_000);
  private boundPort: number | null = null;
  private boundHost: string | null = null;

  constructor(
    private readonly host: LiveHost,
    private readonly snapshots: SnapshotStore,
    private config: CadenceConfig,
  ) {}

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
          this.sendJson(res, 500, { error: (err as Error).message });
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
    return { url: this.getUrl()!, port: addr.port };
  }

  async stop(): Promise<void> {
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

  private async dispatch(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    // 1. DNS rebinding & CSRF guards
    if (!validateLocalHostHeader(req.headers.host, this.config.bridgeHost)) {
      this.sendJson(res, 403, { error: "Forbidden Host header" });
      return;
    }
    if (!validateOriginHeader(req.headers.origin)) {
      this.sendJson(res, 403, { error: "Cross-origin browser requests are blocked" });
      return;
    }

    // 2. Rate limiting
    const clientKey = req.socket.remoteAddress ?? "local";
    if (!this.limiter.allow(clientKey)) {
      this.sendJson(res, 429, { error: "Rate limit exceeded" });
      return;
    }

    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
    const method = (req.method ?? "GET").toUpperCase();

    // CORS preflight for local tools (no wildcard allow-all for arbitrary origins)
    if (method === "OPTIONS") {
      res.writeHead(204, {
        "Access-Control-Allow-Origin": req.headers.origin ?? "http://127.0.0.1",
        "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
        "Access-Control-Allow-Headers": "Authorization, Content-Type, Accept",
      });
      res.end();
      return;
    }

    // Health endpoint reports honest connection & runtime status without exposing secrets or track data
    if (method === "GET" && url.pathname === "/api/v1/health") {
      this.sendJson(res, 200, {
        ok: true,
        name: "cadence-live",
        version: "1.0.0",
        liveAttached: !this.host.isSimulated,
        simulated: this.host.isSimulated,
        provider: this.config.provider,
        model: this.config.model,
        trackCount: this.host.song.tracks.length,
      });
      return;
    }

    // 3. Bearer Token Authentication required for all MCP & REST endpoints
    const scope = this.authenticate(req);
    if (!scope) {
      res.setHeader("WWW-Authenticate", 'Bearer realm="cadence-live"');
      this.sendJson(res, 401, { error: "Unauthorized: valid Bearer token required" });
      return;
    }

    // 4. Parse JSON body with Content-Type & size limit for POST
    let parsedBody: unknown = {};
    if (method === "POST") {
      if (!validateJsonContentType(req.headers["content-type"])) {
        this.sendJson(res, 415, { error: "Unsupported Media Type: expected application/json" });
        return;
      }
      const raw = await readBodyLimited(req, MAX_BODY_BYTES);
      if (raw === null) {
        this.sendJson(res, 413, { error: "Request body exceeds 1MB limit" });
        return;
      }
      try {
        parsedBody = raw ? JSON.parse(raw) : {};
      } catch {
        this.sendJson(res, 400, { error: "Malformed JSON body" });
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
        });
        if (result.status === 202 || result.body === null) {
          res.writeHead(202);
          res.end();
          return;
        }
        this.sendJson(res, result.status, result.body);
        return;
      }
      if (method === "DELETE") {
        this.sendJson(res, 200, { ok: true });
        return;
      }
      this.sendJson(res, 405, { error: "Use POST /mcp for MCP JSON-RPC requests" });
      return;
    }

    // 6. REST API v1 endpoints
    if (url.pathname.startsWith("/api/v1/")) {
      const result = await handleRestRequest({
        method,
        pathname: url.pathname,
        body: (parsedBody && typeof parsedBody === "object" && !Array.isArray(parsedBody)
          ? parsedBody
          : {}) as Record<string, unknown>,
        host: this.host,
        snapshots: this.snapshots,
        scope,
      });
      if (result.contentType === "audio/midi" && Buffer.isBuffer(result.body)) {
        res.writeHead(result.status, {
          "Content-Type": "audio/midi",
          "Content-Length": result.body.length,
          "Cache-Control": "no-store",
        });
        res.end(result.body);
        return;
      }
      this.sendJson(res, result.status, result.body);
      return;
    }

    this.sendJson(res, 404, { error: "Not found" });
  }

  private sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
    const json = JSON.stringify(payload);
    res.writeHead(status, {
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
    let oversized = false;
    req.on("data", (chunk: Buffer) => {
      if (oversized) return;
      total += chunk.length;
      if (total > maxBytes) {
        oversized = true;
        resolve(null);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!oversized) resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", reject);
  });
}

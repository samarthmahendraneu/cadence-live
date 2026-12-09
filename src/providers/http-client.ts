import * as http from "node:http";
import * as https from "node:https";
import { URL } from "node:url";
import { redactSecrets } from "../core/security.js";

export interface HttpJsonOptions {
  url: string;
  method?: "GET" | "POST";
  headers?: Record<string, string>;
  body?: unknown;
  timeoutMs: number;
  maxRetries: number;
  maxResponseBytes?: number;
  signal?: AbortSignal;
  secretsToRedact?: string[];
}

export interface HttpJsonResponse<T = unknown> {
  status: number;
  data: T;
  raw: string;
}

export class ProviderHttpError extends Error {
  readonly status: number;
  readonly retryable: boolean;

  constructor(message: string, status: number, retryable: boolean) {
    super(message);
    this.name = "ProviderHttpError";
    this.status = status;
    this.retryable = retryable;
  }
}

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error("Request aborted"));
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("Request aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function singleHttpJsonRequest<T>(opts: HttpJsonOptions): Promise<HttpJsonResponse<T>> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(opts.url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return reject(new Error(`Unsupported provider protocol: ${parsed.protocol}`));
    }

    const client = parsed.protocol === "https:" ? https : http;
    const payload = opts.body !== undefined ? JSON.stringify(opts.body) : undefined;
    const maxBytes = opts.maxResponseBytes ?? 5 * 1024 * 1024;
    const secrets = opts.secretsToRedact ?? [];

    let settled = false;
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      opts.signal?.removeEventListener("abort", onAbort);
      reject(err);
    };

    const headers: Record<string, string | number> = {
      Accept: "application/json",
      ...(opts.headers ?? {}),
    };
    if (payload !== undefined) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = Buffer.byteLength(payload);
    }

    const req = client.request(
      {
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === "https:" ? 443 : 80),
        path: `${parsed.pathname}${parsed.search}`,
        method: opts.method ?? (payload !== undefined ? "POST" : "GET"),
        headers,
        timeout: opts.timeoutMs,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const chunks: Buffer[] = [];
        let total = 0;

        res.on("data", (chunk: Buffer) => {
          total += chunk.length;
          if (total > maxBytes) {
            res.destroy();
            fail(new ProviderHttpError(`Response exceeded ${maxBytes} bytes`, status || 502, false));
            return;
          }
          chunks.push(chunk);
        });

        res.on("end", () => {
          if (settled) return;
          settled = true;
          clearTimeout(deadlineTimer);
          opts.signal?.removeEventListener("abort", onAbort);
          const raw = Buffer.concat(chunks).toString("utf8");
          let parsedJson: unknown;
          try {
            parsedJson = raw ? JSON.parse(raw) : {};
          } catch {
            const safeRaw = redactSecrets(raw.slice(0, 300), secrets);
            if (status >= 400) {
              reject(new ProviderHttpError(`HTTP ${status}: ${safeRaw}`, status, isRetryableStatus(status)));
              return;
            }
            reject(new ProviderHttpError(`Invalid JSON response from provider (${safeRaw})`, status, false));
            return;
          }

          if (status >= 400) {
            const errMsg = extractErrorMessage(parsedJson) ?? raw.slice(0, 400);
            const safeMsg = redactSecrets(errMsg, secrets);
            reject(new ProviderHttpError(`HTTP ${status}: ${safeMsg}`, status, isRetryableStatus(status)));
            return;
          }

          resolve({ status, data: parsedJson as T, raw });
        });

        res.on("close", () => {
          if (!settled) {
            fail(new ProviderHttpError("Provider closed connection prematurely", status || 502, true));
          }
        });

        res.on("error", (err) => {
          fail(new ProviderHttpError(redactSecrets(err.message, secrets), 0, true));
        });
      },
    );

    const deadlineTimer = setTimeout(() => {
      req.destroy();
      fail(new ProviderHttpError(`Provider total deadline exceeded (${opts.timeoutMs}ms)`, 408, true));
    }, opts.timeoutMs);

    const onAbort = () => {
      clearTimeout(deadlineTimer);
      req.destroy(new Error("Request aborted"));
      fail(new Error("Request aborted"));
    };

    if (opts.signal) {
      if (opts.signal.aborted) {
        clearTimeout(deadlineTimer);
        req.destroy();
        fail(new Error("Request aborted"));
        return;
      }
      opts.signal.addEventListener("abort", onAbort, { once: true });
    }

    req.on("timeout", () => {
      clearTimeout(deadlineTimer);
      req.destroy();
      fail(new ProviderHttpError(`Provider request timed out after ${opts.timeoutMs}ms`, 408, true));
    });
    req.on("error", (err) => {
      clearTimeout(deadlineTimer);
      fail(new ProviderHttpError(redactSecrets(err.message, secrets), 0, true));
    });

    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

function extractErrorMessage(data: unknown): string | null {
  if (!data || typeof data !== "object") return null;
  const record = data as Record<string, unknown>;
  if (typeof record.error === "string") return record.error;
  if (record.error && typeof record.error === "object") {
    const msg = (record.error as Record<string, unknown>).message;
    if (typeof msg === "string") return msg;
  }
  if (typeof record.message === "string") return record.message;
  return null;
}

export async function requestJsonWithRetry<T>(opts: HttpJsonOptions): Promise<HttpJsonResponse<T>> {
  const attempts = Math.max(1, opts.maxRetries + 1);
  let lastError: unknown;

  for (let attempt = 0; attempt < attempts; attempt++) {
    if (opts.signal?.aborted) throw new Error("Request aborted");
    try {
      return await singleHttpJsonRequest<T>(opts);
    } catch (err) {
      lastError = err;
      const retryable = err instanceof ProviderHttpError ? err.retryable : false;
      if (!retryable || attempt === attempts - 1) {
        throw err;
      }
      const backoffMs = Math.min(8_000, 500 * Math.pow(2, attempt));
      await sleep(backoffMs, opts.signal);
    }
  }

  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

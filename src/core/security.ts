import * as crypto from "node:crypto";
import * as dns from "node:dns";
import * as fs from "node:fs";
import * as http from "node:http";
import * as https from "node:https";
import * as net from "node:net";
import * as path from "node:path";
import { URL } from "node:url";

// ─── IP & SSRF Guards ────────────────────────────────────────────────────────

function ipv4ToUint32(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let num = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const n = Number(p);
    if (n < 0 || n > 255) return null;
    num = (num * 256) + n;
  }
  return num >>> 0;
}

function inIpv4Cidr(ipNum: number, base: string, prefixLen: number): boolean {
  const baseNum = ipv4ToUint32(base);
  if (baseNum === null) return false;
  const mask = prefixLen === 0 ? 0 : (~0 << (32 - prefixLen)) >>> 0;
  return (ipNum & mask) === (baseNum & mask);
}

function expandIpv6(ip: string): number[] | null {
  const zoneIdx = ip.indexOf("%");
  const clean = zoneIdx >= 0 ? ip.slice(0, zoneIdx) : ip;
  if (!clean.includes(":")) return null;

  // Handle embedded IPv4 tail like ::ffff:127.0.0.1
  let work = clean;
  const lastColon = work.lastIndexOf(":");
  const tail = work.slice(lastColon + 1);
  if (tail.includes(".")) {
    const v4 = ipv4ToUint32(tail);
    if (v4 === null) return null;
    const hi = ((v4 >>> 16) & 0xffff).toString(16);
    const lo = (v4 & 0xffff).toString(16);
    work = `${work.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = work.split("::");
  if (halves.length > 2) return null;

  const parseSide = (s: string): number[] | null => {
    if (!s) return [];
    const groups = s.split(":");
    const out: number[] = [];
    for (const g of groups) {
      if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return null;
      out.push(parseInt(g, 16));
    }
    return out;
  };

  if (halves.length === 1) {
    const groups = parseSide(halves[0]!);
    return groups && groups.length === 8 ? groups : null;
  }

  const left = parseSide(halves[0]!);
  const right = parseSide(halves[1]!);
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...Array<number>(missing).fill(0), ...right];
}

export function isPrivateOrReservedIp(rawIp: string): boolean {
  const ip = rawIp.trim().replace(/^\[|\]$/g, "").split("%")[0] ?? "";
  const ipType = net.isIP(ip);
  if (ipType === 0) return true; // Fail closed on invalid IP strings

  if (ipType === 4) {
    const n = ipv4ToUint32(ip);
    if (n === null) return true;
    return (
      inIpv4Cidr(n, "0.0.0.0", 8) ||       // "This" network
      inIpv4Cidr(n, "10.0.0.0", 8) ||      // Private RFC1918
      inIpv4Cidr(n, "100.64.0.0", 10) ||   // CGNAT RFC6598
      inIpv4Cidr(n, "127.0.0.0", 8) ||     // Loopback
      inIpv4Cidr(n, "169.254.0.0", 16) ||  // Link-local / cloud metadata
      inIpv4Cidr(n, "172.16.0.0", 12) ||   // Private RFC1918
      inIpv4Cidr(n, "192.0.0.0", 24) ||    // IETF protocol assignments
      inIpv4Cidr(n, "192.0.2.0", 24) ||    // TEST-NET-1
      inIpv4Cidr(n, "192.168.0.0", 16) ||  // Private RFC1918
      inIpv4Cidr(n, "198.18.0.0", 15) ||   // Benchmark
      inIpv4Cidr(n, "198.51.100.0", 24) || // TEST-NET-2
      inIpv4Cidr(n, "203.0.113.0", 24) ||  // TEST-NET-3
      inIpv4Cidr(n, "224.0.0.0", 4) ||     // Multicast
      inIpv4Cidr(n, "240.0.0.0", 4)        // Reserved / broadcast
    );
  }

  const groups = expandIpv6(ip);
  if (!groups) return true;

  const isAllZero = groups.every((g) => g === 0);
  if (isAllZero) return true; // :: unspecified

  const isLoopback = groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1;
  if (isLoopback) return true; // ::1

  // IPv4-mapped ::ffff:0:0/96 or IPv4-compatible ::0:0/96
  const isV4Mapped =
    groups.slice(0, 5).every((g) => g === 0) && (groups[5] === 0xffff || groups[5] === 0);
  if (isV4Mapped) {
    const v4Num = ((groups[6]! << 16) | groups[7]!) >>> 0;
    const v4Str = [
      (v4Num >>> 24) & 0xff,
      (v4Num >>> 16) & 0xff,
      (v4Num >>> 8) & 0xff,
      v4Num & 0xff,
    ].join(".");
    return isPrivateOrReservedIp(v4Str);
  }

  // Unique local fc00::/7
  if ((groups[0]! & 0xfe00) === 0xfc00) return true;
  // Link-local fe80::/10
  if ((groups[0]! & 0xffc0) === 0xfe80) return true;
  // Multicast ff00::/8
  if ((groups[0]! & 0xff00) === 0xff00) return true;
  // Documentation 2001:db8::/32
  if (groups[0] === 0x2001 && groups[1] === 0x0db8) return true;
  // Discard-only 100::/64
  if (groups[0] === 0x0100 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0) return true;
  // NAT64 64:ff9b::/96 and local-use NAT64 64:ff9b:1::/48
  if (groups[0] === 0x0064 && groups[1] === 0xff9b) return true;
  // 6to4 2002::/16 (embeds IPv4 in groups[1..2])
  if (groups[0] === 0x2002) return true;
  // Teredo 2001:0000::/32
  if (groups[0] === 0x2001 && groups[1] === 0x0000) return true;

  return false;
}

export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  return (
    normalized === "127.0.0.1" ||
    normalized === "::1" ||
    normalized === "0:0:0:0:0:0:0:1" ||
    normalized === "localhost"
  );
}

// ─── HTML Stripping & Safe Fetch (SSRF-hardened) ─────────────────────────────

export function stripHtmlToText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<\/(p|div|br|li|tr|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export type DnsLookupFn = (
  hostname: string,
) => Promise<Array<{ address: string; family: number }>>;

const defaultDnsLookup: DnsLookupFn = async (hostname) => {
  const records = await dns.promises.lookup(hostname, { all: true });
  return records.map((r) => ({ address: r.address, family: r.family }));
};

export interface SafeFetchOptions {
  allowWebFetch: boolean;
  allowlist?: string[];
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  rawHtml?: boolean;
  signal?: AbortSignal;
  dnsLookup?: DnsLookupFn;
  /** Internal test hook only: allow loopback in controlled test harnesses */
  _allowLoopbackForTest?: boolean;
}

function matchesAllowlist(hostname: string, allowlist: string[]): boolean {
  const h = hostname.toLowerCase();
  return allowlist.some((pattern) => {
    const p = pattern.trim().toLowerCase();
    if (!p) return false;
    if (p.startsWith("*.")) {
      const base = p.slice(2);
      return h === base || h.endsWith(`.${base}`);
    }
    return h === p;
  });
}

export async function safeFetchText(
  rawUrl: string,
  opts: SafeFetchOptions,
): Promise<{ url: string; text: string; contentType: string }> {
  if (!opts.allowWebFetch) {
    throw new Error(
      "Web fetching is disabled by security policy. Enable allowWebFetch in Cadence Settings to fetch external URLs.",
    );
  }

  const maxRedirects = opts.maxRedirects ?? 3;
  const maxBytes = opts.maxBytes ?? 200_000;
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const lookup = opts.dnsLookup ?? defaultDnsLookup;

  let currentUrl = rawUrl;

  for (let hop = 0; hop <= maxRedirects; hop++) {
    if (opts.signal?.aborted) {
      throw new Error("Request aborted");
    }

    let parsed: URL;
    try {
      parsed = new URL(currentUrl);
    } catch {
      throw new Error(`Invalid URL: ${currentUrl}`);
    }

    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error(`Blocked URL protocol "${parsed.protocol}" (only http/https allowed)`);
    }

    if (parsed.username || parsed.password) {
      throw new Error("URLs with embedded credentials are not allowed");
    }

    const hostname = parsed.hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "").toLowerCase();
    if (!hostname) throw new Error("URL hostname is empty");

    if (opts.allowlist && opts.allowlist.length > 0 && !matchesAllowlist(hostname, opts.allowlist)) {
      throw new Error(`Host "${hostname}" is not in webAllowlist`);
    }

    // Resolve all IPs before connecting and reject any private/reserved address
    let resolvedIps: Array<{ address: string; family: number }>;
    if (net.isIP(hostname) !== 0) {
      resolvedIps = [{ address: hostname, family: net.isIP(hostname) }];
    } else {
      if (hostname === "localhost" || hostname.endsWith(".localhost") || hostname.endsWith(".local")) {
        if (!opts._allowLoopbackForTest) {
          throw new Error(`Blocked local hostname "${hostname}"`);
        }
      }
      resolvedIps = await lookup(hostname);
      if (resolvedIps.length === 0) {
        throw new Error(`DNS lookup returned no addresses for "${hostname}"`);
      }
    }

    for (const rec of resolvedIps) {
      if (isPrivateOrReservedIp(rec.address) && !opts._allowLoopbackForTest) {
        throw new Error(
          `Blocked SSRF target "${hostname}" resolved to private/reserved IP ${rec.address}`,
        );
      }
    }

    const pinned = resolvedIps[0]!;
    const result = await fetchFromPinnedIp(parsed, pinned.address, pinned.family, {
      timeoutMs,
      maxBytes,
      signal: opts.signal,
    });

    if (result.redirectLocation) {
      if (hop === maxRedirects) {
        throw new Error(`Too many redirects (>${maxRedirects})`);
      }
      currentUrl = new URL(result.redirectLocation, currentUrl).toString();
      continue;
    }

    const isHtml = /text\/html|application\/xhtml/i.test(result.contentType);
    const cleaned = isHtml && !opts.rawHtml ? stripHtmlToText(result.body) : result.body;
    return {
      url: currentUrl,
      text: (cleaned.length > maxBytes ? cleaned.slice(0, maxBytes) : cleaned) || "(empty response)",
      contentType: result.contentType,
    };
  }

  throw new Error("Redirect limit exceeded");
}

function fetchFromPinnedIp(
  parsed: URL,
  pinnedIp: string,
  family: number,
  opts: { timeoutMs: number; maxBytes: number; signal?: AbortSignal },
): Promise<{ body: string; contentType: string; redirectLocation?: string }> {
  return new Promise((resolve, reject) => {
    const isHttps = parsed.protocol === "https:";
    const client = isHttps ? https : http;
    const defaultPort = isHttps ? 443 : 80;
    const port = parsed.port ? Number(parsed.port) : defaultPort;

    let settled = false;
    const finishErr = (err: Error) => {
      if (settled) return;
      settled = true;
      opts.signal?.removeEventListener("abort", onAbort);
      reject(err);
    };

    const req = client.request(
      {
        host: pinnedIp,
        port,
        path: `${parsed.pathname}${parsed.search}`,
        method: "GET",
        family,
        servername:
          isHttps && net.isIP(parsed.hostname.replace(/^\[|\]$/g, "")) === 0
            ? parsed.hostname
            : undefined,
        headers: {
          Host: parsed.host,
          "User-Agent": "Cadence-Ableton/1.0 (+https://github.com)",
          Accept: "text/html,application/xhtml+xml,application/json,text/plain;q=0.9,*/*;q=0.8",
          Connection: "close",
        },
        timeout: opts.timeoutMs,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400 && res.headers.location) {
          res.resume();
          if (!settled) {
            settled = true;
            opts.signal?.removeEventListener("abort", onAbort);
            resolve({
              body: "",
              contentType: String(res.headers["content-type"] ?? ""),
              redirectLocation: res.headers.location,
            });
          }
          return;
        }
        if (status >= 400) {
          res.resume();
          finishErr(new Error(`HTTP ${status} fetching ${parsed.origin}${parsed.pathname}`));
          return;
        }

        const contentType = String(res.headers["content-type"] ?? "");
        const chunks: Buffer[] = [];
        let total = 0;
        let truncated = false;

        res.on("data", (chunk: Buffer) => {
          if (truncated) return;
          if (total + chunk.length <= opts.maxBytes) {
            chunks.push(chunk);
            total += chunk.length;
          } else {
            const remaining = opts.maxBytes - total;
            if (remaining > 0) chunks.push(chunk.subarray(0, remaining));
            total = opts.maxBytes;
            truncated = true;
            res.destroy();
          }
        });

        const finalize = () => {
          if (settled) return;
          settled = true;
          opts.signal?.removeEventListener("abort", onAbort);
          resolve({
            body: Buffer.concat(chunks).toString("utf8"),
            contentType,
          });
        };

        res.on("end", finalize);
        res.on("close", () => {
          if (truncated) finalize();
        });
        res.on("error", (err) => finishErr(err));
      },
    );

    const onAbort = () => {
      req.destroy(new Error("Request aborted"));
      finishErr(new Error("Request aborted"));
    };

    if (opts.signal) {
      if (opts.signal.aborted) {
        req.destroy();
        finishErr(new Error("Request aborted"));
        return;
      }
      opts.signal.addEventListener("abort", onAbort, { once: true });
    }

    req.on("timeout", () => {
      req.destroy();
      finishErr(new Error(`Timeout after ${opts.timeoutMs}ms fetching ${parsed.hostname}`));
    });
    req.on("error", (err) => finishErr(err));
    req.end();
  });
}

// ─── Path Containment & Atomic File Helpers ──────────────────────────────────

function resolveExistingRealPath(target: string): string {
  const abs = path.resolve(target);
  if (fs.existsSync(abs)) {
    return fs.realpathSync(abs);
  }
  const parent = path.dirname(abs);
  if (parent === abs) return abs;
  return path.join(resolveExistingRealPath(parent), path.basename(abs));
}

export function assertPathInside(rootDir: string, candidatePath: string): string {
  const resolvedRoot = resolveExistingRealPath(rootDir);
  const resolvedCandidate = path.isAbsolute(candidatePath)
    ? resolveExistingRealPath(candidatePath)
    : resolveExistingRealPath(path.join(resolvedRoot, candidatePath));

  const rel = path.relative(resolvedRoot, resolvedCandidate);
  if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) {
    return resolvedCandidate;
  }
  throw new Error(`Path escapes allowed directory: ${candidatePath}`);
}

export function writeFileAtomic(filePath: string, content: string | Buffer, mode = 0o600): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(6).toString("hex")}`;
  try {
    fs.writeFileSync(tmpPath, content, { mode });
    fs.renameSync(tmpPath, filePath);
    try {
      fs.chmodSync(filePath, mode);
    } catch {
      // Ignore chmod errors on platforms/filesystems without POSIX mode support
    }
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // best-effort cleanup
    }
    throw err;
  }
}

// ─── Tokens, Secret Redaction & HTTP Bridge Guards ───────────────────────────

export function generateToken(prefix = "cad"): string {
  return `${prefix}_${crypto.randomBytes(24).toString("base64url")}`;
}

export function timingSafeTokenEqual(a: string, b: string): boolean {
  if (!a || !b) return false;
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) {
    // Perform dummy comparison to avoid leaking length via timing
    crypto.timingSafeEqual(bufA, bufA);
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

export function redactSecrets(input: string, extraSecrets: Array<string | undefined> = []): string {
  let out = input;
  for (const secret of extraSecrets) {
    if (secret && secret.length >= 6) {
      out = out.split(secret).join("[REDACTED]");
    }
  }
  // Redact common API key patterns
  out = out
    .replace(/sk-(?:proj-|ant-|or-v1-)?[A-Za-z0-9_-]{12,}/g, "[REDACTED_KEY]")
    .replace(/AIza[0-9A-Za-z_-]{20,}/g, "[REDACTED_KEY]")
    .replace(/cad_(?:adm|ro)_[A-Za-z0-9_-]{10,}/g, "[REDACTED_TOKEN]")
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/-]{8,}/gi, "$1[REDACTED]");
  return out;
}

export function validateLocalHostHeader(
  hostHeader: string | undefined,
  boundHost: string,
): boolean {
  if (!hostHeader) return false;
  const trimmed = hostHeader.trim().toLowerCase();
  let cleanHost = "";
  let portPart: string | undefined;

  if (trimmed.startsWith("[")) {
    const closeIdx = trimmed.indexOf("]");
    if (closeIdx < 2) return false;
    cleanHost = trimmed.slice(1, closeIdx);
    const rest = trimmed.slice(closeIdx + 1);
    if (rest) {
      if (!/^:\d+$/.test(rest)) return false;
      portPart = rest.slice(1);
    }
  } else {
    const parts = trimmed.split(":");
    if (parts.length > 2) return false; // Reject unbracketed IPv6 like "::1"
    cleanHost = parts[0] ?? "";
    if (parts[1] !== undefined) {
      if (!/^\d+$/.test(parts[1])) return false;
      portPart = parts[1];
    }
  }

  if (portPart !== undefined) {
    const portNum = Number(portPart);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return false;
  }

  const cleanBound = boundHost.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (isLoopbackHost(cleanBound)) {
    return isLoopbackHost(cleanHost);
  }
  return cleanHost === cleanBound || isLoopbackHost(cleanHost);
}

export function validateOriginHeader(originHeader: string | undefined): boolean {
  // Non-browser clients (curl, Claude Desktop, Node) omit Origin -> allow.
  if (!originHeader) return true;
  try {
    const parsed = new URL(originHeader);
    return isLoopbackHost(parsed.hostname);
  } catch {
    return false;
  }
}

export function validateJsonContentType(contentType: string | undefined): boolean {
  if (!contentType) return false;
  const mime = contentType.split(";")[0]?.trim().toLowerCase();
  return mime === "application/json";
}

export class SlidingWindowRateLimiter {
  private readonly hits = new Map<string, number[]>();
  private readonly maxKeys: number;

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    maxKeys = 512,
  ) {
    this.maxKeys = maxKeys;
  }

  allow(key: string, now = Date.now()): boolean {
    const cutoff = now - this.windowMs;
    const prev = this.hits.get(key) ?? [];
    const recent = prev.filter((ts) => ts > cutoff);
    if (recent.length >= this.limit) {
      this.hits.delete(key);
      this.hits.set(key, recent);
      return false;
    }
    recent.push(now);
    // Refresh insertion order for O(1) LRU eviction
    this.hits.delete(key);
    this.hits.set(key, recent);

    if (this.hits.size > this.maxKeys) {
      // First purge expired entries; if still over cap, evict oldest keys
      for (const [k, list] of this.hits) {
        if (list.every((ts) => ts <= cutoff)) this.hits.delete(k);
        if (this.hits.size <= this.maxKeys) break;
      }
      while (this.hits.size > this.maxKeys) {
        const oldestKey = this.hits.keys().next().value;
        if (oldestKey === undefined) break;
        this.hits.delete(oldestKey);
      }
    }
    return true;
  }
}

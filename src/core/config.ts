import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  generateToken,
  isLoopbackHost,
  redactSecrets,
  writeFileAtomic,
} from "./security.js";

export type ProviderId =
  | "openai"
  | "anthropic"
  | "gemini"
  | "openrouter"
  | "ollama"
  | "custom";

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface CadenceConfig {
  provider: ProviderId;
  model: string;
  apiKey: string;
  baseUrl: string;
  timeoutMs: number;
  maxRetries: number;
  allowWebFetch: boolean;
  webAllowlist: string[];
  bridgeEnabled: boolean;
  bridgeHost: string;
  bridgePort: number;
  bridgeAllowRemote: boolean;
  bridgeAdminToken: string;
  bridgeReadOnlyToken: string;
  oscEnabled: boolean;
  oscHost: string;
  oscSendPort: number;
  oscReceivePort: number;
  localCompact: boolean;
  extraSampleDirs: string[];
  logLevel: LogLevel;
}

export const VALID_PROVIDERS: ReadonlySet<ProviderId> = new Set([
  "openai",
  "anthropic",
  "gemini",
  "openrouter",
  "ollama",
  "custom",
]);

export const DEFAULT_MODELS: Record<ProviderId, string> = {
  openai: "gpt-4.1",
  anthropic: "claude-sonnet-4-20250514",
  gemini: "gemini-2.5-flash",
  openrouter: "openai/gpt-4.1",
  ollama: "llama3.1",
  custom: "gpt-4.1",
};

export const DEFAULT_BASE_URLS: Record<ProviderId, string> = {
  openai: "https://api.openai.com/v1",
  anthropic: "https://api.anthropic.com/v1",
  gemini: "https://generativelanguage.googleapis.com/v1beta",
  openrouter: "https://openrouter.ai/api/v1",
  ollama: "http://127.0.0.1:11434/v1",
  custom: "http://127.0.0.1:1234/v1",
};

export function defaultStorageDir(): string {
  return path.join(os.homedir(), ".cadence");
}

function clampInt(raw: unknown, min: number, max: number, fallback: number): number {
  const n = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

export function parseBoolStrict(raw: unknown): boolean | null {
  if (typeof raw === "boolean") return raw;
  if (typeof raw === "string") {
    const s = raw.trim().toLowerCase();
    if (s === "true" || s === "1" || s === "yes" || s === "on") return true;
    if (s === "false" || s === "0" || s === "no" || s === "off") return false;
  }
  return null;
}

function parseBool(raw: unknown, fallback: boolean): boolean {
  return parseBoolStrict(raw) ?? fallback;
}

export function isProviderId(v: unknown): v is ProviderId {
  return typeof v === "string" && VALID_PROVIDERS.has(v as ProviderId);
}

function isLogLevel(v: unknown): v is LogLevel {
  return v === "debug" || v === "info" || v === "warn" || v === "error";
}

export function createDefaultConfig(): CadenceConfig {
  return {
    provider: "openai",
    model: DEFAULT_MODELS.openai,
    apiKey: "",
    baseUrl: DEFAULT_BASE_URLS.openai,
    timeoutMs: 45_000,
    maxRetries: 2,
    allowWebFetch: false, // fail-closed
    webAllowlist: [],
    bridgeEnabled: false, // opt-in
    bridgeHost: "127.0.0.1",
    bridgePort: 38421,
    bridgeAllowRemote: false,
    bridgeAdminToken: generateToken("cad_adm"),
    bridgeReadOnlyToken: generateToken("cad_ro"),
    oscEnabled: false, // opt-in optional AbletonOSC / CadenceOSC sidecar
    oscHost: "127.0.0.1",
    oscSendPort: 11000,
    oscReceivePort: 11001,
    localCompact: false,
    extraSampleDirs: [],
    logLevel: "info",
  };
}

export function validateBridgeBindPolicy(
  cfg: Pick<CadenceConfig, "bridgeHost" | "bridgeAllowRemote" | "bridgeAdminToken">,
): void {
  if (!isLoopbackHost(cfg.bridgeHost)) {
    if (!cfg.bridgeAllowRemote) {
      throw new Error(
        `Refusing to bind bridge to non-loopback host "${cfg.bridgeHost}" without bridgeAllowRemote=true`,
      );
    }
    if (!cfg.bridgeAdminToken || cfg.bridgeAdminToken.length < 20) {
      throw new Error("Non-loopback bridge binding requires a strong bridgeAdminToken (>= 20 chars)");
    }
  }
}

export function validateOscPolicy(
  cfg: Pick<CadenceConfig, "oscHost" | "bridgeAllowRemote" | "oscSendPort" | "oscReceivePort">,
): void {
  if (!isLoopbackHost(cfg.oscHost) && !cfg.bridgeAllowRemote) {
    throw new Error(
      `Refusing to target non-loopback OSC host "${cfg.oscHost}" without bridgeAllowRemote=true`,
    );
  }
  if (!Number.isInteger(cfg.oscSendPort) || cfg.oscSendPort < 1 || cfg.oscSendPort > 65535) {
    throw new Error("oscSendPort must be an integer between 1 and 65535");
  }
  if (!Number.isInteger(cfg.oscReceivePort) || cfg.oscReceivePort < 0 || cfg.oscReceivePort > 65535) {
    throw new Error("oscReceivePort must be an integer between 0 and 65535");
  }
}

export interface ConfigStoreResult {
  config: CadenceConfig;
  configPath: string;
  quarantinedFile?: string;
}

export class ConfigManager {
  readonly storageDir: string;
  readonly configPath: string;

  constructor(storageDir?: string) {
    this.storageDir = storageDir !== undefined && storageDir !== ""
      ? storageDir
      : process.env.CADENCE_STORAGE_DIR || defaultStorageDir();
    this.configPath = path.join(this.storageDir, "config.json");
  }

  /** Load persisted config.json + defaults WITHOUT merging ephemeral env secrets. */
  loadPersisted(): ConfigStoreResult {
    const defaults = createDefaultConfig();
    let persisted: Partial<CadenceConfig> = {};
    let quarantinedFile: string | undefined;

    if (fs.existsSync(this.configPath)) {
      try {
        const raw = fs.readFileSync(this.configPath, "utf8");
        const parsed = JSON.parse(raw) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          persisted = parsed as Partial<CadenceConfig>;
        } else {
          throw new Error("config.json is not a JSON object");
        }
      } catch {
        const ts = new Date().toISOString().replace(/[:.]/g, "-");
        const rand = crypto.randomBytes(3).toString("hex");
        quarantinedFile = path.join(this.storageDir, `config.corrupt.${ts}.${rand}.json`);
        try {
          fs.renameSync(this.configPath, quarantinedFile);
        } catch {
          // ignore if rename fails
        }
      }
    }

    const provider: ProviderId = isProviderId(persisted.provider) ? persisted.provider : defaults.provider;
    const config: CadenceConfig = {
      provider,
      model: (typeof persisted.model === "string" && persisted.model.trim()) || DEFAULT_MODELS[provider],
      apiKey: typeof persisted.apiKey === "string" ? persisted.apiKey.trim() : "",
      baseUrl: (typeof persisted.baseUrl === "string" && persisted.baseUrl.trim()) || DEFAULT_BASE_URLS[provider],
      timeoutMs: clampInt(persisted.timeoutMs, 3_000, 300_000, defaults.timeoutMs),
      maxRetries: clampInt(persisted.maxRetries, 0, 5, defaults.maxRetries),
      allowWebFetch: parseBool(persisted.allowWebFetch, defaults.allowWebFetch),
      webAllowlist: Array.isArray(persisted.webAllowlist)
        ? persisted.webAllowlist.filter((s): s is string => typeof s === "string" && s.trim().length > 0)
        : [],
      bridgeEnabled: parseBool(persisted.bridgeEnabled, defaults.bridgeEnabled),
      bridgeHost:
        (typeof persisted.bridgeHost === "string" && persisted.bridgeHost.trim()) || defaults.bridgeHost,
      bridgePort: clampInt(persisted.bridgePort, 1, 65535, defaults.bridgePort),
      bridgeAllowRemote: parseBool(persisted.bridgeAllowRemote, defaults.bridgeAllowRemote),
      bridgeAdminToken:
        (typeof persisted.bridgeAdminToken === "string" && persisted.bridgeAdminToken.trim()) ||
        defaults.bridgeAdminToken,
      bridgeReadOnlyToken:
        (typeof persisted.bridgeReadOnlyToken === "string" && persisted.bridgeReadOnlyToken.trim()) ||
        defaults.bridgeReadOnlyToken,
      oscEnabled: parseBool(persisted.oscEnabled, defaults.oscEnabled),
      oscHost: (typeof persisted.oscHost === "string" && persisted.oscHost.trim()) || defaults.oscHost,
      oscSendPort: clampInt(persisted.oscSendPort, 1, 65535, defaults.oscSendPort),
      oscReceivePort: clampInt(persisted.oscReceivePort, 1, 65535, defaults.oscReceivePort),
      localCompact: parseBool(persisted.localCompact, defaults.localCompact),
      extraSampleDirs: Array.isArray(persisted.extraSampleDirs)
        ? persisted.extraSampleDirs.filter((s): s is string => typeof s === "string" && s.trim().length > 0)
        : [],
      logLevel: isLogLevel(persisted.logLevel) ? persisted.logLevel : defaults.logLevel,
    };

    // Persist clean initial defaults (without env vars) so bridge tokens stay stable across restarts
    if (!fs.existsSync(this.configPath) && !quarantinedFile) {
      try {
        this.save(config);
      } catch {
        // Ignore if storageDir is read-only
      }
    }

    return { config, configPath: this.configPath, quarantinedFile };
  }

  /** Load persisted config and apply ephemeral environment variable overrides in memory. */
  load(env: NodeJS.ProcessEnv = process.env): ConfigStoreResult {
    const base = this.loadPersisted();
    const p = base.config;

    const providerEnv = env.CADENCE_PROVIDER?.trim().toLowerCase();
    const provider: ProviderId = isProviderId(providerEnv) ? providerEnv : p.provider;
    const providerOverridden = provider !== p.provider;

    const model =
      env.CADENCE_MODEL?.trim() ||
      (providerOverridden ? DEFAULT_MODELS[provider] : p.model);

    const baseUrl =
      env.CADENCE_BASE_URL?.trim() ||
      (provider === "ollama" && env.OLLAMA_HOST?.trim()
        ? `${env.OLLAMA_HOST.replace(/\/+$/, "")}/v1`
        : "") ||
      (providerOverridden ? DEFAULT_BASE_URLS[provider] : p.baseUrl);

    const apiKey = resolveEnvApiKey(provider, env) || (providerOverridden ? "" : p.apiKey);

    const webAllowlist = env.CADENCE_WEB_ALLOWLIST
      ? env.CADENCE_WEB_ALLOWLIST.split(",").map((s) => s.trim()).filter(Boolean)
      : p.webAllowlist;

    return {
      configPath: base.configPath,
      quarantinedFile: base.quarantinedFile,
      config: {
        provider,
        model,
        apiKey,
        baseUrl,
        timeoutMs: clampInt(env.CADENCE_TIMEOUT_MS, 3_000, 300_000, p.timeoutMs),
        maxRetries: clampInt(env.CADENCE_MAX_RETRIES, 0, 5, p.maxRetries),
        allowWebFetch: parseBool(env.CADENCE_ALLOW_WEB_FETCH, p.allowWebFetch),
        webAllowlist,
        bridgeEnabled: parseBool(env.CADENCE_BRIDGE_ENABLED, p.bridgeEnabled),
        bridgeHost: env.CADENCE_BRIDGE_HOST?.trim() || p.bridgeHost,
        bridgePort: clampInt(env.CADENCE_BRIDGE_PORT, 1, 65535, p.bridgePort),
        bridgeAllowRemote: parseBool(env.CADENCE_BRIDGE_ALLOW_REMOTE, p.bridgeAllowRemote),
        bridgeAdminToken: env.CADENCE_BRIDGE_TOKEN?.trim() || p.bridgeAdminToken,
        bridgeReadOnlyToken: env.CADENCE_BRIDGE_READONLY_TOKEN?.trim() || p.bridgeReadOnlyToken,
        oscEnabled: parseBool(env.CADENCE_OSC_ENABLED, p.oscEnabled),
        oscHost: env.CADENCE_OSC_HOST?.trim() || p.oscHost,
        oscSendPort: clampInt(env.CADENCE_OSC_SEND_PORT, 1, 65535, p.oscSendPort),
        oscReceivePort: clampInt(env.CADENCE_OSC_RECEIVE_PORT, 1, 65535, p.oscReceivePort),
        localCompact: parseBool(env.CADENCE_LOCAL_COMPACT, p.localCompact),
        extraSampleDirs: env.CADENCE_EXTRA_SAMPLE_DIRS
          ? env.CADENCE_EXTRA_SAMPLE_DIRS.split(",").map((s) => s.trim()).filter(Boolean)
          : p.extraSampleDirs,
        logLevel: isLogLevel(env.CADENCE_LOG_LEVEL) ? env.CADENCE_LOG_LEVEL : p.logLevel,
      },
    };
  }

  save(config: CadenceConfig): void {
    validateBridgeBindPolicy(config);
    validateOscPolicy(config);
    writeFileAtomic(this.configPath, JSON.stringify(config, null, 2) + "\n", 0o600);
  }

  update(patch: Partial<CadenceConfig>, env: NodeJS.ProcessEnv = process.env): CadenceConfig {
    // Update ONLY persisted config — never leak ephemeral env secrets into config.json!
    const current = this.loadPersisted().config;

    if (patch.provider !== undefined && !isProviderId(patch.provider)) {
      throw new Error(
        `Invalid provider "${String(patch.provider)}". Valid: ${[...VALID_PROVIDERS].join(", ")}`,
      );
    }
    const nextProvider = patch.provider ?? current.provider;
    const providerChanged = nextProvider !== current.provider;

    if (patch.timeoutMs !== undefined) {
      if (!Number.isFinite(patch.timeoutMs) || patch.timeoutMs < 3_000 || patch.timeoutMs > 300_000) {
        throw new Error("timeoutMs must be between 3000 and 300000 ms");
      }
    }
    if (patch.maxRetries !== undefined) {
      if (!Number.isFinite(patch.maxRetries) || patch.maxRetries < 0 || patch.maxRetries > 5) {
        throw new Error("maxRetries must be between 0 and 5");
      }
    }
    if (patch.bridgePort !== undefined) {
      if (!Number.isInteger(patch.bridgePort) || patch.bridgePort < 1 || patch.bridgePort > 65535) {
        throw new Error("bridgePort must be an integer between 1 and 65535");
      }
    }
    if (patch.model !== undefined && patch.model.trim() === "") {
      throw new Error("model cannot be empty");
    }
    if (patch.baseUrl !== undefined && patch.baseUrl.trim() === "") {
      throw new Error("baseUrl cannot be empty");
    }

    const nextApiKey =
      patch.apiKey !== undefined
        ? patch.apiKey.trim()
        : providerChanged
          ? "" // Prevent sending old provider's key to new provider
          : current.apiKey;

    const nextPersisted: CadenceConfig = {
      provider: nextProvider,
      model: patch.model !== undefined ? patch.model.trim() : providerChanged ? DEFAULT_MODELS[nextProvider] : current.model,
      apiKey: nextApiKey,
      baseUrl: patch.baseUrl !== undefined ? patch.baseUrl.trim() : providerChanged ? DEFAULT_BASE_URLS[nextProvider] : current.baseUrl,
      timeoutMs: patch.timeoutMs !== undefined ? Math.round(patch.timeoutMs) : current.timeoutMs,
      maxRetries: patch.maxRetries !== undefined ? Math.round(patch.maxRetries) : current.maxRetries,
      allowWebFetch: patch.allowWebFetch !== undefined ? Boolean(patch.allowWebFetch) : current.allowWebFetch,
      webAllowlist: Array.isArray(patch.webAllowlist) ? patch.webAllowlist : current.webAllowlist,
      bridgeEnabled: patch.bridgeEnabled !== undefined ? Boolean(patch.bridgeEnabled) : current.bridgeEnabled,
      bridgeHost: patch.bridgeHost !== undefined ? patch.bridgeHost.trim() : current.bridgeHost,
      bridgePort: patch.bridgePort !== undefined ? patch.bridgePort : current.bridgePort,
      bridgeAllowRemote:
        patch.bridgeAllowRemote !== undefined ? Boolean(patch.bridgeAllowRemote) : current.bridgeAllowRemote,
      bridgeAdminToken:
        patch.bridgeAdminToken !== undefined && patch.bridgeAdminToken.trim()
          ? patch.bridgeAdminToken.trim()
          : current.bridgeAdminToken,
      bridgeReadOnlyToken:
        patch.bridgeReadOnlyToken !== undefined && patch.bridgeReadOnlyToken.trim()
          ? patch.bridgeReadOnlyToken.trim()
          : current.bridgeReadOnlyToken,
      oscEnabled: patch.oscEnabled !== undefined ? Boolean(patch.oscEnabled) : current.oscEnabled,
      oscHost: patch.oscHost !== undefined && patch.oscHost.trim() ? patch.oscHost.trim() : current.oscHost,
      oscSendPort: patch.oscSendPort !== undefined ? Math.round(patch.oscSendPort) : current.oscSendPort,
      oscReceivePort: patch.oscReceivePort !== undefined ? Math.round(patch.oscReceivePort) : current.oscReceivePort,
      localCompact: patch.localCompact !== undefined ? Boolean(patch.localCompact) : current.localCompact,
      extraSampleDirs: Array.isArray(patch.extraSampleDirs)
        ? patch.extraSampleDirs.filter((s): s is string => typeof s === "string" && s.trim().length > 0)
        : current.extraSampleDirs,
      logLevel: isLogLevel(patch.logLevel) ? patch.logLevel : current.logLevel,
    };

    this.save(nextPersisted);
    return this.load(env).config;
  }
}

function resolveEnvApiKey(provider: ProviderId, env: NodeJS.ProcessEnv): string {
  if (env.CADENCE_API_KEY?.trim()) return env.CADENCE_API_KEY.trim();
  switch (provider) {
    case "openai":
      return env.OPENAI_API_KEY?.trim() ?? "";
    case "anthropic":
      return env.ANTHROPIC_API_KEY?.trim() ?? "";
    case "gemini":
      return env.GEMINI_API_KEY?.trim() ?? env.GOOGLE_API_KEY?.trim() ?? "";
    case "openrouter":
      return env.OPENROUTER_API_KEY?.trim() ?? "";
    case "ollama":
      return env.OLLAMA_API_KEY?.trim() ?? "";
    case "custom":
      return env.OPENAI_API_KEY?.trim() ?? "";
  }
}

function maskSecretValue(secret: string): string {
  if (!secret) return "(not set)";
  if (secret.length <= 8) return "***";
  if (secret.length < 12) return `${secret.slice(0, 2)}…${secret.slice(-2)}`;
  return `${secret.slice(0, 4)}…${secret.slice(-4)}`;
}

export function sanitizeConfigForDisplay(config: CadenceConfig): Record<string, unknown> {
  return {
    provider: config.provider,
    model: config.model,
    apiKeyConfigured: config.apiKey.length > 0,
    apiKeyMasked: maskSecretValue(config.apiKey),
    baseUrl: config.baseUrl,
    timeoutMs: config.timeoutMs,
    maxRetries: config.maxRetries,
    allowWebFetch: config.allowWebFetch,
    webAllowlist: config.webAllowlist,
    bridgeEnabled: config.bridgeEnabled,
    bridgeHost: config.bridgeHost,
    bridgePort: config.bridgePort,
    bridgeAllowRemote: config.bridgeAllowRemote,
    bridgeAdminTokenMasked: redactSecrets(
      maskSecretValue(config.bridgeAdminToken),
      [config.bridgeAdminToken, config.bridgeReadOnlyToken],
    ),
    bridgeReadOnlyTokenMasked: redactSecrets(
      maskSecretValue(config.bridgeReadOnlyToken),
      [config.bridgeAdminToken, config.bridgeReadOnlyToken],
    ),
    oscEnabled: config.oscEnabled,
    oscHost: config.oscHost,
    oscSendPort: config.oscSendPort,
    oscReceivePort: config.oscReceivePort,
    localCompact: config.localCompact,
    extraSampleDirs: config.extraSampleDirs,
    logLevel: config.logLevel,
  };
}

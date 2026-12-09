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
  logLevel: LogLevel;
}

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

function parseBool(raw: unknown, fallback: boolean): boolean {
  if (typeof raw === "boolean") return raw;
  if (typeof raw === "string") {
    const s = raw.trim().toLowerCase();
    if (s === "true" || s === "1" || s === "yes" || s === "on") return true;
    if (s === "false" || s === "0" || s === "no" || s === "off") return false;
  }
  return fallback;
}

function isProviderId(v: unknown): v is ProviderId {
  return (
    v === "openai" ||
    v === "anthropic" ||
    v === "gemini" ||
    v === "openrouter" ||
    v === "ollama" ||
    v === "custom"
  );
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
    logLevel: "info",
  };
}

export function validateBridgeBindPolicy(cfg: Pick<CadenceConfig, "bridgeHost" | "bridgeAllowRemote" | "bridgeAdminToken">): void {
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

export interface ConfigStoreResult {
  config: CadenceConfig;
  configPath: string;
  quarantinedFile?: string;
}

export class ConfigManager {
  readonly storageDir: string;
  readonly configPath: string;

  constructor(storageDir?: string) {
    this.storageDir = storageDir || process.env.CADENCE_STORAGE_DIR || defaultStorageDir();
    this.configPath = path.join(this.storageDir, "config.json");
  }

  load(env: NodeJS.ProcessEnv = process.env): ConfigStoreResult {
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
        quarantinedFile = path.join(this.storageDir, `config.corrupt.${ts}.json`);
        try {
          fs.renameSync(this.configPath, quarantinedFile);
        } catch {
          // ignore if rename fails
        }
      }
    }

    const providerEnv = env.CADENCE_PROVIDER?.trim().toLowerCase();
    const provider: ProviderId = isProviderId(providerEnv)
      ? providerEnv
      : isProviderId(persisted.provider)
        ? persisted.provider
        : defaults.provider;

    const model =
      env.CADENCE_MODEL?.trim() ||
      (typeof persisted.model === "string" && persisted.model.trim()) ||
      DEFAULT_MODELS[provider];

    const baseUrl =
      env.CADENCE_BASE_URL?.trim() ||
      (provider === "ollama" && env.OLLAMA_HOST?.trim() ? `${env.OLLAMA_HOST.replace(/\/+$/, "")}/v1` : "") ||
      (typeof persisted.baseUrl === "string" && persisted.baseUrl.trim()) ||
      DEFAULT_BASE_URLS[provider];

    const apiKey = resolveEnvApiKey(provider, env) || (typeof persisted.apiKey === "string" ? persisted.apiKey.trim() : "");

    const webAllowlist = env.CADENCE_WEB_ALLOWLIST
      ? env.CADENCE_WEB_ALLOWLIST.split(",").map((s) => s.trim()).filter(Boolean)
      : Array.isArray(persisted.webAllowlist)
        ? persisted.webAllowlist.filter((s): s is string => typeof s === "string" && s.trim().length > 0)
        : [];

    const config: CadenceConfig = {
      provider,
      model,
      apiKey,
      baseUrl,
      timeoutMs: clampInt(env.CADENCE_TIMEOUT_MS ?? persisted.timeoutMs, 3_000, 300_000, defaults.timeoutMs),
      maxRetries: clampInt(env.CADENCE_MAX_RETRIES ?? persisted.maxRetries, 0, 5, defaults.maxRetries),
      allowWebFetch: parseBool(env.CADENCE_ALLOW_WEB_FETCH ?? persisted.allowWebFetch, defaults.allowWebFetch),
      webAllowlist,
      bridgeEnabled: parseBool(env.CADENCE_BRIDGE_ENABLED ?? persisted.bridgeEnabled, defaults.bridgeEnabled),
      bridgeHost:
        env.CADENCE_BRIDGE_HOST?.trim() ||
        (typeof persisted.bridgeHost === "string" && persisted.bridgeHost.trim()) ||
        defaults.bridgeHost,
      bridgePort: clampInt(env.CADENCE_BRIDGE_PORT ?? persisted.bridgePort, 1, 65535, defaults.bridgePort),
      bridgeAllowRemote: parseBool(
        env.CADENCE_BRIDGE_ALLOW_REMOTE ?? persisted.bridgeAllowRemote,
        defaults.bridgeAllowRemote,
      ),
      bridgeAdminToken:
        env.CADENCE_BRIDGE_TOKEN?.trim() ||
        (typeof persisted.bridgeAdminToken === "string" && persisted.bridgeAdminToken.trim()) ||
        defaults.bridgeAdminToken,
      bridgeReadOnlyToken:
        env.CADENCE_BRIDGE_READONLY_TOKEN?.trim() ||
        (typeof persisted.bridgeReadOnlyToken === "string" && persisted.bridgeReadOnlyToken.trim()) ||
        defaults.bridgeReadOnlyToken,
      logLevel: isLogLevel(env.CADENCE_LOG_LEVEL)
        ? env.CADENCE_LOG_LEVEL
        : isLogLevel(persisted.logLevel)
          ? persisted.logLevel
          : defaults.logLevel,
    };

    // Persist initial tokens once if no config file existed yet so tokens stay stable across restarts
    if (!fs.existsSync(this.configPath) && !quarantinedFile) {
      try {
        this.save(config);
      } catch {
        // Ignore if storageDir is read-only during tests
      }
    }

    return { config, configPath: this.configPath, quarantinedFile };
  }

  save(config: CadenceConfig): void {
    validateBridgeBindPolicy(config);
    writeFileAtomic(this.configPath, JSON.stringify(config, null, 2) + "\n", 0o600);
  }

  update(patch: Partial<CadenceConfig>, env: NodeJS.ProcessEnv = process.env): CadenceConfig {
    const current = this.load(env).config;
    const nextProvider = isProviderId(patch.provider) ? patch.provider : current.provider;
    const providerChanged = nextProvider !== current.provider;

    const next: CadenceConfig = {
      ...current,
      ...patch,
      provider: nextProvider,
      model:
        patch.model?.trim() ||
        (providerChanged ? DEFAULT_MODELS[nextProvider] : current.model),
      baseUrl:
        patch.baseUrl?.trim() ||
        (providerChanged ? DEFAULT_BASE_URLS[nextProvider] : current.baseUrl),
      timeoutMs: clampInt(patch.timeoutMs ?? current.timeoutMs, 3_000, 300_000, current.timeoutMs),
      maxRetries: clampInt(patch.maxRetries ?? current.maxRetries, 0, 5, current.maxRetries),
      bridgePort: clampInt(patch.bridgePort ?? current.bridgePort, 1, 65535, current.bridgePort),
    };
    this.save(next);
    return next;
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

export function sanitizeConfigForDisplay(config: CadenceConfig): Record<string, unknown> {
  return {
    provider: config.provider,
    model: config.model,
    apiKeyConfigured: config.apiKey.length > 0,
    apiKeyMasked: config.apiKey ? `${config.apiKey.slice(0, 4)}…${config.apiKey.slice(-4)}` : "(not set)",
    baseUrl: config.baseUrl,
    timeoutMs: config.timeoutMs,
    maxRetries: config.maxRetries,
    allowWebFetch: config.allowWebFetch,
    webAllowlist: config.webAllowlist,
    bridgeEnabled: config.bridgeEnabled,
    bridgeHost: config.bridgeHost,
    bridgePort: config.bridgePort,
    bridgeAllowRemote: config.bridgeAllowRemote,
    bridgeAdminTokenMasked: redactSecrets(config.bridgeAdminToken),
    bridgeReadOnlyTokenMasked: redactSecrets(config.bridgeReadOnlyToken),
    logLevel: config.logLevel,
  };
}

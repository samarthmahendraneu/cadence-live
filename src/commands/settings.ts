import { sanitizeConfigForDisplay, type ProviderId } from "../core/config.js";
import { generateToken, redactSecrets } from "../core/security.js";
import { testProviderConnection } from "../providers/index.js";
import {
  injectUiData,
  safeDataHtmlUrl,
  safeParseModalJson,
  showReportDialog,
  UI_TEMPLATES,
  type CommandRuntime,
} from "./context.js";

export async function settingsCommand(runtime: CommandRuntime): Promise<void> {
  const { config } = runtime.configManager.load();
  const display = sanitizeConfigForDisplay(config);

  const html = injectUiData(UI_TEMPLATES.settings, {
    ...display,
    bridgeHost: config.bridgeHost,
    bridgeAdminToken: config.bridgeAdminToken,
    bridgeReadOnlyToken: config.bridgeReadOnlyToken,
    bridgeRunning: runtime.bridgeControl?.isRunning() ?? false,
    bridgeUrl: runtime.bridgeControl?.getUrl() ?? null,
  });

  const raw = await runtime.host.ui.showModalDialog(safeDataHtmlUrl(html), 560, 560);
  const res = safeParseModalJson<{
    action?: "cancel" | "save" | "test";
    patch?: {
      provider?: ProviderId;
      model?: string;
      apiKey?: string;
      baseUrl?: string;
      timeoutMs?: number;
      allowWebFetch?: boolean;
      bridgeEnabled?: boolean;
      bridgePort?: number;
      rotateTokens?: boolean;
    };
  }>(raw);

  if (!res || !res.action || res.action === "cancel" || !res.patch) return;

  const updated = runtime.configManager.update({
    provider: res.patch.provider,
    model: res.patch.model,
    ...(res.patch.apiKey !== undefined ? { apiKey: res.patch.apiKey } : {}),
    baseUrl: res.patch.baseUrl,
    timeoutMs: res.patch.timeoutMs,
    allowWebFetch: res.patch.allowWebFetch,
    bridgeEnabled: res.patch.bridgeEnabled,
    bridgePort: res.patch.bridgePort,
    ...(res.patch.rotateTokens
      ? {
          bridgeAdminToken: generateToken("cad_adm"),
          bridgeReadOnlyToken: generateToken("cad_ro"),
        }
      : {}),
  });

  if (runtime.bridgeControl) {
    await runtime.bridgeControl.syncWithConfig(updated);
  }

  if (res.action === "test") {
    try {
      const testResult = await runtime.host.ui.withinProgressDialog(
        `Cadence — Testing ${updated.provider}/${updated.model}…`,
        {},
        async (_update, signal) => testProviderConnection(updated, signal),
      );
      await showReportDialog(runtime, {
        title: "Connection Verified",
        subtitle: `${updated.provider} · ${testResult.model} · ${testResult.latencyMs}ms`,
        body: `Reply: ${testResult.message}\n\nSettings saved to:\n${runtime.configManager.configPath}`,
      });
    } catch (err) {
      const msg = redactSecrets((err as Error).message, [
        updated.apiKey,
        updated.bridgeAdminToken,
        updated.bridgeReadOnlyToken,
      ]);
      await showReportDialog(runtime, {
        title: "Connection Test Failed (Settings Saved)",
        subtitle: `${updated.provider} · ${updated.model}`,
        body: `${msg}\n\nSettings were saved to:\n${runtime.configManager.configPath}`,
        isError: true,
      });
    }
  }
}

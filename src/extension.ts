import { initialize, type ActivationContext } from "@ableton-extensions/sdk";
import { ConfigManager } from "./core/config.js";
import { SnapshotStore } from "./core/snapshots/store.js";
import { RealLiveHost } from "./live/adapter.js";
import { buildSessionContext } from "./live/context-builder.js";

export function activate(activation: ActivationContext): void {
  const sdkCtx = initialize(activation, "1.0.0");
  const host = new RealLiveHost(sdkCtx);
  const configManager = new ConfigManager(host.environment.storageDirectory);
  const { config } = configManager.load();
  const snapshots = new SnapshotStore(configManager.storageDir);

  host.registerCommand("cadence.status", () => {
    const overview = buildSessionContext(host.song);
    console.log(`[Cadence] Active (${config.provider}/${config.model})\n${overview}`);
    console.log(`[Cadence] Snapshots available: ${snapshots.list().length}`);
  });

  void host.ui.registerContextMenuAction("Scene", "Cadence: Status", "cadence.status");
  console.log(`[Cadence] v1.0.0 Phase 1 core initialized (${config.provider}/${config.model}).`);
}

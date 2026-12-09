import { ConfigManager, sanitizeConfigForDisplay } from "../core/config.js";
import { createDemoLiveHost } from "../live/adapter.js";
import { buildSessionContext } from "../live/context-builder.js";

const args = process.argv.slice(2);
const cmd = args[0] ?? "help";
const asJson = args.includes("--json");

if (cmd === "status") {
  const mgr = new ConfigManager();
  const { config } = mgr.load();
  const out = { version: "1.0.0", config: sanitizeConfigForDisplay(config) };
  console.log(asJson ? JSON.stringify(out, null, 2) : `Cadence v1.0.0 (${config.provider}/${config.model})`);
} else if (cmd === "inspect") {
  const host = createDemoLiveHost();
  console.log(buildSessionContext(host.song));
} else {
  console.log("Cadence CLI v1.0.0 — commands: status [--json], inspect");
}

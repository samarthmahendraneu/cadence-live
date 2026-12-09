import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import initPySource from "../../sidecar/CadenceOSC/__init__.py";
import cadenceOscPySource from "../../sidecar/CadenceOSC/cadence_osc.py";
import { assertPathInside, writeFileAtomic } from "../core/security.js";

export function defaultUserRemoteScriptsDirs(platform = process.platform, homeDir = os.homedir()): string[] {
  if (platform === "darwin") {
    return [path.join(homeDir, "Music", "Ableton", "User Library", "Remote Scripts")];
  }
  if (platform === "win32") {
    return [path.join(homeDir, "Documents", "Ableton", "User Library", "Remote Scripts")];
  }
  return [path.join(homeDir, "Ableton", "User Library", "Remote Scripts")];
}

export function installCadenceOscSidecar(targetBaseDir?: string): {
  installedDir: string;
  files: string[];
} {
  const baseDir = targetBaseDir?.trim()
    ? path.resolve(targetBaseDir.trim())
    : defaultUserRemoteScriptsDirs()[0]!;
  const targetDir = path.join(baseDir, "CadenceOSC");
  fs.mkdirSync(targetDir, { recursive: true, mode: 0o755 });

  const initPath = assertPathInside(targetDir, "__init__.py");
  const mainPath = assertPathInside(targetDir, "cadence_osc.py");

  writeFileAtomic(initPath, initPySource, 0o644);
  writeFileAtomic(mainPath, cadenceOscPySource, 0o644);

  return {
    installedDir: targetDir,
    files: [initPath, mainPath],
  };
}

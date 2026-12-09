import * as esbuild from "esbuild";
import * as fs from "node:fs";
import * as path from "node:path";

const manifest = JSON.parse(fs.readFileSync("manifest.json", "utf8")) as {
  entry: string;
  version: string;
  name: string;
};
const production = process.argv.includes("--production");

fs.mkdirSync(path.dirname(manifest.entry), { recursive: true });

// 1. Bundle Ableton Extension Host entrypoint (CJS, inlines HTML & Markdown skills)
await esbuild.build({
  entryPoints: ["src/extension.ts"],
  outfile: manifest.entry,
  bundle: true,
  format: "cjs",
  platform: "node",
  target: "node22",
  sourcesContent: false,
  logLevel: "info",
  minify: production,
  sourcemap: !production,
  loader: { ".html": "text", ".md": "text", ".py": "text" },
  external: ["fsevents"],
});

// 2. Bundle companion CLI + MCP stdio bridge (ESM executable)
await esbuild.build({
  entryPoints: ["src/cli/index.ts"],
  outfile: "dist/cli.mjs",
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node22",
  sourcesContent: false,
  logLevel: "info",
  minify: production,
  sourcemap: !production,
  loader: { ".html": "text", ".md": "text", ".py": "text" },
  banner: {
    js: "#!/usr/bin/env node\nimport { createRequire as __cadenceCreateRequire } from 'node:module';\nconst require = __cadenceCreateRequire(import.meta.url);\n",
  },
  external: ["fsevents"],
});

fs.chmodSync("dist/cli.mjs", 0o755);

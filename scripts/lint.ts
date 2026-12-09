import * as fs from "node:fs";
import * as path from "node:path";

const ROOT = process.cwd();
const errors: string[] = [];

function checkVersionSync(): void {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")) as {
    version: string;
    name: string;
  };
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "manifest.json"), "utf8")) as {
    version: string;
    name: string;
    entry: string;
  };
  if (pkg.version !== manifest.version) {
    errors.push(`Version mismatch: package.json (${pkg.version}) !== manifest.json (${manifest.version})`);
  }
  if (!manifest.entry || !manifest.name) {
    errors.push("manifest.json must specify non-empty name and entry");
  }
}

function walkFiles(dir: string, exts: string[]): string[] {
  if (!fs.existsSync(dir)) return [];
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "dist" || entry.name === ".git") continue;
      results.push(...walkFiles(full, exts));
    } else if (exts.some((ext) => entry.name.endsWith(ext))) {
      results.push(full);
    }
  }
  return results;
}

function checkSourceHygiene(): void {
  const files = walkFiles(path.join(ROOT, "src"), [".ts", ".html"]);
  const forbiddenPatterns: Array<{ pattern: RegExp; reason: string; files?: RegExp }> = [
    { pattern: /\bTODO\b|\bFIXME\b|\bPLACEHOLDER\b/, reason: "Unfinished TODO/FIXME/PLACEHOLDER marker" },
    { pattern: /gpt-5\.5/, reason: "Invalid hardcoded model gpt-5.5" },
    { pattern: /sk-proj-[A-Za-z0-9_-]{15,}|sk-ant-[A-Za-z0-9_-]{15,}/, reason: "Possible hardcoded API key" },
    { pattern: /0\.0\.0\.0/, reason: "Unconditional 0.0.0.0 literal in src (use explicit opt-in checks)", files: /\.ts$/ },
  ];

  for (const file of files) {
    const rel = path.relative(ROOT, file);
    const content = fs.readFileSync(file, "utf8");
    const lines = content.split("\n");

    lines.forEach((line, idx) => {
      for (const rule of forbiddenPatterns) {
        if (rule.files && !rule.files.test(rel)) continue;
        // Allow security.ts to check 0.0.0.0 CIDR range
        if (rule.reason.includes("0.0.0.0") && rel.endsWith("security.ts")) continue;
        if (rule.pattern.test(line)) {
          errors.push(`${rel}:${idx + 1} — ${rule.reason}`);
        }
      }
    });

    if (file.endsWith(".ts") && !rel.endsWith(".d.ts")) {
      // Ensure no raw `eval(` or `new Function(`
      if (/\beval\s*\(|new\s+Function\s*\(/.test(content)) {
        errors.push(`${rel} — Forbidden dynamic code execution (eval / new Function)`);
      }
    }
  }
}

checkVersionSync();
checkSourceHygiene();

if (errors.length > 0) {
  console.error("Lint checks failed:");
  for (const err of errors) console.error(`  ✗ ${err}`);
  process.exit(1);
}

console.log("Lint checks passed (version sync + source hygiene).");

import * as http from "node:http";
import * as https from "node:https";
import * as readline from "node:readline";

export interface McpStdioOptions {
  url: string;
  token: string;
  timeoutMs?: number;
}

function postJsonRpc(urlStr: string, token: string, payload: string, timeoutMs: number): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(urlStr);
    const client = parsed.protocol === "https:" ? https : http;
    const req = client.request(
      {
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === "https:" ? 443 : 80),
        path: `${parsed.pathname}${parsed.search}`,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          Authorization: `Bearer ${token}`,
          "Content-Length": Buffer.byteLength(payload),
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") });
        });
      },
    );
    req.on("timeout", () => {
      req.destroy();
      reject(new Error(`Timed out connecting to ${urlStr}`));
    });
    req.on("error", reject);
    req.write(payload);
    req.end();
  });
}

export async function runMcpStdioBridge(opts: McpStdioOptions): Promise<void> {
  const timeoutMs = opts.timeoutMs ?? 30_000;
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

  for await (const rawLine of rl) {
    const line = rawLine.trim();
    if (!line) continue;

    let msgId: string | number | null = null;
    try {
      const parsed = JSON.parse(line) as { id?: string | number | null };
      msgId = parsed.id ?? null;
    } catch {
      process.stdout.write(
        JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }) + "\n",
      );
      continue;
    }

    try {
      const res = await postJsonRpc(opts.url, opts.token, line, timeoutMs);
      if (res.status === 202 || !res.body.trim()) continue;
      process.stdout.write(res.body.trim() + "\n");
    } catch (err) {
      if (msgId !== null) {
        process.stdout.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msgId,
            error: { code: -32000, message: `Bridge error: ${(err as Error).message}` },
          }) + "\n",
        );
      }
    }
  }
}

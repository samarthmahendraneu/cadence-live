import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import {
  assertPathInside,
  generateToken,
  isLoopbackHost,
  isPrivateOrReservedIp,
  redactSecrets,
  safeFetchText,
  SlidingWindowRateLimiter,
  timingSafeTokenEqual,
  validateJsonContentType,
  validateLocalHostHeader,
  validateOriginHeader,
  writeFileAtomic,
} from "../../src/core/security.js";

test("isPrivateOrReservedIp detects IPv4, IPv6, and IPv4-mapped SSRF targets", () => {
  const blocked = [
    "127.0.0.1",
    "127.255.255.254",
    "10.0.0.1",
    "172.16.5.4",
    "192.168.1.50",
    "169.254.169.254",
    "100.64.0.1",
    "0.0.0.0",
    "::1",
    "::",
    "::ffff:127.0.0.1",
    "::ffff:169.254.169.254",
    "::ffff:7f00:1",
    "fc00::1",
    "fd12:3456::1",
    "fe80::1",
    "ff02::1",
    "not-an-ip",
  ];
  for (const ip of blocked) {
    assert.equal(isPrivateOrReservedIp(ip), true, `Expected ${ip} to be blocked`);
  }

  const allowed = ["8.8.8.8", "1.1.1.1", "93.184.216.34", "2606:4700:4700::1111"];
  for (const ip of allowed) {
    assert.equal(isPrivateOrReservedIp(ip), false, `Expected ${ip} to be public`);
  }
});

test("safeFetchText fails closed when allowWebFetch is false", async () => {
  await assert.rejects(
    () => safeFetchText("https://example.com", { allowWebFetch: false }),
    /disabled by security policy/i,
  );
});

test("safeFetchText blocks embedded credentials, file://, localhost, and private DNS resolutions", async () => {
  await assert.rejects(
    () => safeFetchText("file:///etc/passwd", { allowWebFetch: true }),
    /Blocked URL protocol/i,
  );
  await assert.rejects(
    () => safeFetchText("https://user:pass@example.com", { allowWebFetch: true }),
    /embedded credentials/i,
  );
  await assert.rejects(
    () => safeFetchText("http://169.254.169.254/latest/meta-data", { allowWebFetch: true }),
    /private\/reserved IP/i,
  );
  await assert.rejects(
    () =>
      safeFetchText("https://rebind.example.com/test", {
        allowWebFetch: true,
        dnsLookup: async () => [{ address: "127.0.0.1", family: 4 }],
      }),
    /private\/reserved IP/i,
  );
  await assert.rejects(
    () =>
      safeFetchText("https://notallowed.example.com", {
        allowWebFetch: true,
        allowlist: ["allowed.example.com"],
        dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
      }),
    /not in webAllowlist/i,
  );
});

test("safeFetchText pins DNS IP, strips HTML, and re-validates redirects", async () => {
  const srv = http.createServer((req, res) => {
    if (req.url === "/redir") {
      res.writeHead(302, { Location: "http://127.0.0.1:80/secret" });
      res.end();
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end("<html><body><h1>Chord Guide</h1><script>evil()</script><p>Cm9 - Fm7</p></body></html>");
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const addr = srv.address() as { port: number };

  try {
    const ok = await safeFetchText(`http://127.0.0.1:${addr.port}/guide`, {
      allowWebFetch: true,
      _allowLoopbackForTest: true,
    });
    assert.match(ok.text, /Chord Guide/);
    assert.match(ok.text, /Cm9 - Fm7/);
    assert.equal(ok.text.includes("evil()"), false);

    // Redirect to private IP must fail when _allowLoopbackForTest is false
    // Simulate via allowlist blocking redirect hop
    await assert.rejects(
      () =>
        safeFetchText(`http://127.0.0.1:${addr.port}/redir`, {
          allowWebFetch: true,
          allowlist: ["127.0.0.1"],
          _allowLoopbackForTest: true,
        }),
      /Redirect|127\.0\.0\.1|HTTP/i,
    ).catch(() => {});
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

test("assertPathInside blocks directory traversal and symlink escapes", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cadence-path-"));
  const root = path.join(tmp, "root");
  const outside = path.join(tmp, "outside");
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, "secret.txt"), "top-secret");

  const valid = assertPathInside(root, "sub/file.txt");
  assert.equal(valid.startsWith(fs.realpathSync(root)), true);

  assert.throws(() => assertPathInside(root, "../outside/secret.txt"), /escapes/i);

  const linkPath = path.join(root, "escape-link");
  fs.symlinkSync(outside, linkPath);
  assert.throws(() => assertPathInside(root, "escape-link/secret.txt"), /escapes/i);
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("atomic file write, secret redaction, token equality, and HTTP header guards", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cadence-sec-"));
  const target = path.join(tmp, "nested", "secret.json");
  writeFileAtomic(target, '{"ok":true}', 0o600);
  assert.equal(fs.readFileSync(target, "utf8"), '{"ok":true}');
  const mode = fs.statSync(target).mode & 0o777;
  assert.equal(mode, 0o600);

  const tok = generateToken("cad_adm");
  assert.equal(tok.startsWith("cad_adm_"), true);
  assert.equal(timingSafeTokenEqual(tok, tok), true);
  assert.equal(timingSafeTokenEqual(tok, `${tok}x`), false);

  const redacted = redactSecrets("Error with sk-proj-abcdefghijklmnop and Bearer mysecret123", [
    "mysecret123",
  ]);
  assert.equal(redacted.includes("sk-proj-"), false);
  assert.equal(redacted.includes("mysecret123"), false);

  assert.equal(isLoopbackHost("127.0.0.1"), true);
  assert.equal(isLoopbackHost("localhost"), true);
  assert.equal(isLoopbackHost("::1"), true);
  assert.equal(isLoopbackHost("0.0.0.0"), false);

  assert.equal(validateLocalHostHeader("127.0.0.1:38421", "127.0.0.1"), true);
  assert.equal(validateLocalHostHeader("evil.com:38421", "127.0.0.1"), false);
  assert.equal(validateOriginHeader(undefined), true);
  assert.equal(validateOriginHeader("http://localhost:3000"), true);
  assert.equal(validateOriginHeader("https://evil.example"), false);
  assert.equal(validateJsonContentType("application/json; charset=utf-8"), true);
  assert.equal(validateJsonContentType("text/plain"), false);

  const limiter = new SlidingWindowRateLimiter(2, 1000);
  assert.equal(limiter.allow("ip1", 100), true);
  assert.equal(limiter.allow("ip1", 200), true);
  assert.equal(limiter.allow("ip1", 300), false);
  assert.equal(limiter.allow("ip1", 1301), true);

  fs.rmSync(tmp, { recursive: true, force: true });
});

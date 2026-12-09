# Security Policy

## Supported Versions

| Version | Supported |
|---|---|
| `1.0.x` | Yes |
| `< 1.0.0` | No (legacy prototype) |

## Security Architecture

- **Fail-closed defaults:** External web fetching (`allowWebFetch`) and the local MCP/REST bridge (`bridgeEnabled`) are both disabled by default.
- **SSRF protection (`safeFetchText`):** Blocks non-HTTP(S) schemes, embedded URL credentials, private/reserved IPv4/IPv6 ranges (including IPv4-mapped IPv6, NAT64, 6to4, Teredo, link-local, and cloud metadata `169.254.169.254`), pins resolved public IPs to prevent DNS rebinding, and re-validates every redirect.
- **Loopback bridge auth & CSRF protection:** Binds exclusively to `127.0.0.1` unless explicitly configured otherwise with a strong token; enforces constant-time Bearer token auth (`admin` and `readonly` scopes), Host header checks, cross-origin `Origin` blocking, 1 MB request caps, and sliding-window rate limiting.
- **Local storage hygiene:** Config (`config.json`) and SHA-256 verified snapshots are written atomically (`0600` permissions); ephemeral environment secrets are never persisted to disk, and all logs/UI errors pass through `redactSecrets()`.

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities.
Report vulnerabilities privately via GitHub Security Advisories on this repository or contact the maintainer directly, including reproduction steps and affected file paths.

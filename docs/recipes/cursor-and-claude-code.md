# Recipe: Cursor & Claude Code + Cadence MCP

Pair **Cursor** or **Claude Code** with Cadence's Streamable HTTP (`2025-03-26`) or `mcp-stdio` bridge to script Ableton arrangements, mix balances, and `.mid` exports right from your editor.

## Option A — Direct Streamable HTTP (`2025-03-26`)

```json
{
  "mcpServers": {
    "cadence": {
      "type": "http",
      "url": "http://127.0.0.1:38421/mcp",
      "headers": {
        "Authorization": "Bearer cad_adm_your_token"
      }
    }
  }
}
```

## Option B — Read-Only Guest Access (`bridgeReadOnlyToken`)

Share inspection, audio DSP analysis, and `.mid` export **without allowing any mutations** by using the Read-Only Token from Cadence Settings:

```json
{
  "mcpServers": {
    "cadence-readonly": {
      "command": "cadence",
      "args": [
        "mcp-stdio",
        "--url",
        "http://127.0.0.1:38421/mcp",
        "--token",
        "cad_ro_your_readonly_token"
      ]
    }
  }
}
```

Any attempt by a read-only client to call `set_tempo`, `create_midi_clip`, or `set_mixer` is rejected with HTTP `403` / JSON-RPC `-32003`.

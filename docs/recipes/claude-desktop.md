# Recipe: Claude Desktop + Cadence (MCP `2025-03-26`)

Connect **Claude Desktop** directly to your live Ableton Live 12 session with zero Max for Live devices and zero MIDI Remote Scripts.

## 1. Enable the Loopback Bridge in Ableton Live

1. Open **Ableton Live 12 Suite** with `Cadence.ablx` installed.
2. Right-click any **MIDI Track**, **Audio Track**, or **Scene** → **Cadence: Settings & MCP Bridge**.
3. Check **Enable local MCP/REST Bridge (127.0.0.1 loopback only)**.
4. Click **Copy Claude/Cursor MCP Config** and click **Save**.

## 2. Paste into `claude_desktop_config.json`

- **macOS:** `~/Library/Application Support/Claude/claude_desktop_config.json`
- **Windows:** `%APPDATA%\Claude\claude_desktop_config.json`

```json
{
  "mcpServers": {
    "cadence": {
      "command": "cadence",
      "args": [
        "mcp-stdio",
        "--url",
        "http://127.0.0.1:38421/mcp",
        "--token",
        "cad_adm_your_copied_token"
      ]
    }
  }
}
```

*(If you haven't linked `cadence` globally via `npm link`, set `"command": "node"` and `"args": ["/absolute/path/to/dist/cli.mjs", "mcp-stdio", ...]`, or run `cadence bridge start --demo` to test offline without Ableton.)*

## 3. Try These Prompts in Claude Desktop

- *"Inspect my Ableton session (`get_session_overview`) and tell me which tracks are missing headroom."*
- *"Run `analyze_audio_track` on my Vocal Loop and tell me if anything is clipping."*
- *"Create a new MIDI track called `Sub Bass` with `Operator` and write a 4-bar bassline locked to the session scale."*
- *"Create 3 Take Lane variations on my Lead track so I can comp them."*

# hollow-mcp

MCP server for Hollow. Gives any MCP-compatible AI agent a serverless browser.

No Chromium. No BaaS. No GPU.

## Install

Add to your MCP client config. Claude Desktop (`claude_desktop_config.json`), Claude Code (`.mcp.json`), and Cursor (`~/.cursor/mcp.json`) all take the same shape:

```json
{
  "mcpServers": {
    "hollow": {
      "command": "npx",
      "args": ["-y", "hollow-mcp"]
    }
  }
}
```

Claude Code one-liner:

```bash
claude mcp add hollow -- npx -y hollow-mcp
```

## Tools

| Tool | Description |
|------|-------------|
| `hollow_search` | Search the web (Brave), structured results with snippets and clickable element IDs |
| `hollow_perceive` | Load a URL, get a GDG Spatial map |
| `hollow_act` | Click, fill, navigate, scroll |
| `hollow_session_get` | Check current session state |
| `hollow_session_close` | End a session |

Bot-challenge pages come back with a named `challenge` flag and capped confidence, so the agent knows it is looking at a captcha, not content.

## Configuration

| Env var | Default | Description |
|---------|---------|-------------|
| `HOLLOW_ENDPOINT` | `https://hollow-tan-omega.vercel.app` | Hollow instance URL |
| `TRANSPORT` | `stdio` | Set to `http` for HTTP mode |
| `PORT` | `3000` | HTTP port (when `TRANSPORT=http`) |

Use your own Hollow instance: [github.com/Badgerion/hollow](https://github.com/Badgerion/hollow)

## License

Apache 2.0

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
| `hollow_tab_open` | Open a tab in a profile (creates profile on first use), optionally load a URL |
| `hollow_tab_list` | List tabs in a profile |
| `hollow_tab_close` | Close a tab, profile state survives |
| `hollow_tab_perceive` | Perceive or navigate in a tab, cookies and storage restored |
| `hollow_tab_act` | Act in a tab, including quarantined downloads when granted |
| `hollow_tab_act_sequence` | Atomic multi-action sequence with idempotency key, reselect-and-submit |
| `hollow_vault_file_create` | Store a file in the profile upload vault (base64), returns a fileId reference |
| `hollow_tab_upload` | Attach vault files via native input, dynamic chooser, drag-drop, or pending chooser resolve/cancel; needs the tab upload capability |
| `hollow_tab_screenshot` | Optional PNG representation render of a tab for vision agents: layout boxes, colors, text, ID badges matching the map. Not browser pixels; the map remains primary |

Bot-challenge pages come back with a named `challenge` flag and capped confidence, so the agent knows it is looking at a captcha, not content. Error state pages (unavailable, closed, not found, denied) come back with an `errorState` flag and confidence capped at 0.4.

Act tools return `outcome` commit verification: status `committed`, `no-change`, `navigated`, `mismatch`, or `unknown`, with read-back evidence (field value, checked state, expected href vs actual URL, page delta, same-origin mutations) and `evidenceGrade` strong, moderate, weak, or none with `evidenceReasons`. Weak evidence (page text changed alone) reports `unknown`, never `committed`; landing on a challenge wall or error page reports `mismatch` even when the URL matches the href. Confidence is map quality only, never action success. Branch on `outcome.committed`; `no-change`, `mismatch`, and `unknown` mean the act is not verified done. Act tools also return `execution`: `keeper-live` when the act dispatched on the retained live page (JS state preserved, no script re-execution) or `rebuilt` when the page was rebuilt from its checkpoint. Keeper hits are best-effort on hosted hollow, where instances freeze between requests; self-hosted holds last the keeper TTL.

Act and perceive tools also support selective replay reconstruction. JS-held state (seat selections, dropdown picks) is journaled per act with a replay class from observed evidence: pure-local entries replay on keeper miss so page JavaScript recreates its state, restorative values read back, server-reconcile entries (cart adds, uploads) check fresh server-visible state and replay only when the effect is demonstrably absent, and submit or payment barriers are never replayed. Responses carry a `reconstruction` summary (complete, partial, skipped, or barrier, with per-step outcomes) printed before the map. Pass `reconstruct: true` to force rebuild plus replay, `reconstruct: false` to disable, and `replayClass` on an action to raise caution for that interaction.

## Configuration

| Env var | Default | Description |
|---------|---------|-------------|
| `HOLLOW_ENDPOINT` | `https://hollow-tan-omega.vercel.app` | Hollow instance URL |
| `TRANSPORT` | `stdio` | Set to `http` for HTTP mode |
| `PORT` | `3000` | HTTP port (when `TRANSPORT=http`) |

Use your own Hollow instance: [github.com/Badgerion/hollow](https://github.com/Badgerion/hollow)

## License

Apache 2.0

Frames: perceive and act responses carry `frames` (origin, access,
load status) when the page has iframes. Same-origin frame elements
appear in the map frame section with act IDs. Cross-origin frames
are placeholders only; their content is not accessible, matching
browser origin rules.

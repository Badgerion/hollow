# Hollow

**Web perception for AI agents. Through math, not pixels.**

[![License](https://img.shields.io/badge/license-Apache%202.0-blue.svg)](LICENSE)
[![npm](https://img.shields.io/badge/npm-hollow--sdk-red.svg)](https://npmjs.com/package/hollow-sdk)
[![PyPI](https://img.shields.io/badge/PyPI-hollow--sdk-blue.svg)](https://pypi.org/project/hollow-sdk/)
[![MCP](https://img.shields.io/badge/MCP-hollow--mcp-purple.svg)](https://npmjs.com/package/hollow-mcp)

---

The standard way to give an AI agent a browser is to run a real browser — headless Chrome, Puppeteer, a BaaS provider — and either take screenshots for a vision model or dump the DOM so the model can parse it.

Both approaches were designed for humans. Screenshots because humans see. DOM dumps because humans read HTML. Neither was designed for the question an AI agent actually needs answered: **what is on this page, where is it, and what can I do with it?**

Hollow answers that question differently. It strips the browser down to the one step that produces spatial information — layout calculation — and runs that as a serverless function. No rendering. No pixels. No running machine.

```bash
curl -X POST https://hollow-tan-omega.vercel.app/api/perceive \
  -H "Content-Type: application/json" \
  -d '{"url": "https://news.ycombinator.com"}'
```

```json
{
  "sessionId": "sess:abc123",
  "gdgMap": "[Viewport: 1280x800]\n\n[nav: flex-row y:0 h:44]\n  [1] a \"new\"   x:0  w:24\n  [2] a \"past\"  x:24 w:28\n  [3] a \"comments\" x:52 w:64\n...",
  "confidence": 1.00,
  "tier": "hollow"
}
```

The agent reads the map. Decides. Acts. The function terminates. Nothing idles.

---

## Try it
**[hollow-tan-omega.vercel.app/mirror](https://hollow-tan-omega.vercel.app/mirror)**

Matrix Mirror is the observability UI. Type any URL, watch it load in the Ghost DOM, see every element tagged and addressable, watch every routing decision in the agent log.

Scan the QR code from any active session. Paste the system prompt into Claude, GPT, or Gemini. Working browser in 30 seconds. No API key. No setup.

The public demo runs on free tiers, so it is rate limited per IP: perceive allows a burst of 30 and refills at 20/min (300/hour cap), act a burst of 40 refilling at 30/min (450/hour cap), with a shared daily ceiling across both. That is plenty for trying it and for a real perceive-act agent loop. Responses carry `X-RateLimit-*` headers, and a 429 tells you which limit you hit. For unlimited use, deploy your own instance below, it also runs free.

![BBC News in the Matrix Mirror Ghost DOM, numbered element badges, 0.85 confidence, HOLLOW tier](docs/screenshots/bbc-ghost-dom.png)

*BBC News perceived in the Ghost DOM: 185 addressable elements, 0.85 confidence, HOLLOW tier, live.*

![Brave Search results in the Matrix Mirror, Ghost DOM badges on results, 0.95 confidence, TEXT tier](docs/screenshots/brave-search.png)

*Search works through Hollow via Brave: real results with badged, clickable links, 0.95 confidence, TEXT tier. Google and DuckDuckGo serve bot walls to datacenter IPs, Brave allows it.*

---

## The problem with the current approach

Every existing tool for AI browser agents carries the weight of a human browser:

**Screenshots + vision models** — the agent sees the page the way a human does, which means the model spends tokens describing what things look like instead of reasoning about what they are. Slow. Expensive. Brittle on dense UIs.

**Headless Chrome / Puppeteer / BaaS** — a real browser process running on a real machine. 300MB binary, 2–4 second cold starts, a persistent server to maintain. The browser was built to sit in front of screens. Running it headlessly is a good option, but not purpose built for cash and compute efficiency.

**Raw HTML / curl + parser** — fast and cheap, but JavaScript-rendered content doesn't exist in raw HTML. Most modern sites are applications, not documents. curl gets you an empty div on any React SPA.

---

## What Hollow does instead

A browser pipeline has two separable concerns: **layout** (where things are) and **painting** (how things look — requires a GPU and a screen).

Hollow keeps the layout step and drops everything after it.

It uses Happy DOM to execute JavaScript and build the DOM tree, then hollow's own native flexbox layout engine (`lib/hollow/yoga`, TypeScript, no external layout dependency) to calculate exact coordinates for every element. The result is a structured spatial tree called a [Graphical Density Grounding](https://github.com/Badgerion/GDG-browser) Spatial map: element IDs, positions, relationships. Everything an agent needs to reason and act and nothing it doesn't.

```
[Viewport: 1280x800]

[nav: flex-row y:0 h:44]
  [1] a "Home"          x:0    w:80   h:44
  [2] a "Login"         x:80   w:80   h:44

[main: flex-col y:44]
  [3] input:email       x:40   y:84   w:400  h:44
  [4] button "Submit"   x:40   y:140  w:400  h:48
```

No GPU. No screen. No process. A serverless function that runs, calculates, and terminates.

---



## Not every site needs the same approach

For sites where standard DOM parsing isn't enough, Hollow has a routing engine that picks the right approach automatically:

| Tier | How | When |
|------|-----|------|
| **HOLLOW** | Happy DOM + native layout | Most of the web |
| **VDOM** | React Fiber tree extraction | SPAs that don't need to render |
| **TEXT** | Direct extraction | Text-heavy pages — HN, Reddit, docs |
| **CACHE** | Wayback Machine / Bing | WAF-blocked or paywalled sites |
| **MOBILE** | iOS/Android API | Twitter/X, Reddit, Spotify |
| **PARTIAL** | Graceful degradation | Everything else |

Coverage is ~90–95% of agent tasks. The remaining 5–10% — hardware-verified WAFs, sites requiring proof of a real GPU — route to a human checkpoint. Those are almost always tasks that warrant human sign-off anyway.

---

## See it working

**[hollow-tan-omega.vercel.app/mirror](https://hollow-tan-omega.vercel.app/mirror)**

![info.cern.ch, the first website, in the Matrix Mirror wearing the Ghost DOM base skin, 1.00 confidence, HOLLOW tier](docs/screenshots/cern-ghost-skin.png)

*info.cern.ch, the first website ever made, perceived at 1.00 confidence, HOLLOW tier. Unstyled pages get a readable Ghost DOM base skin; pages with their own CSS keep it.*

![DuckDuckGo bot challenge in the Matrix Mirror, header showing 0.15 confidence, PARTIAL tier](docs/screenshots/ddg-challenge.png)

*When a site bot-checks Hollow, it says so: DuckDuckGo's challenge page scores 0.15 confidence, PARTIAL tier, with a named challenge flag, instead of a confident-looking map of a captcha.*

More screenshots in [docs/screenshots](docs/screenshots): Brave as the Mirror default, Hacker News with 198+ badges.

The Matrix Mirror is the observability UI. Type any URL, watch it load, see every element tagged and addressable. The agent log shows every routing decision, confidence score, and action in real time.

An AI agent ran 15 steps across 4 concurrent browser tabs — summarised a Hacker News comment thread, compared Reddit and HN simultaneously. 9/10 benchmark tasks completed.

Scan the QR code from any active session. Paste the system prompt into Claude, GPT, or Gemini. It has a working browser in 5 seconds. No API key. No setup.

---

## SDKs and integrations

| Package | Install | Description |
|---------|---------|-------------|
| **[hollow-sdk](https://npmjs.com/package/hollow-sdk)** | `npm install hollow-sdk` | TypeScript/Node SDK |
| **[hollow-sdk](https://pypi.org/project/hollow-sdk/)** | `pip install hollow-sdk` | Python SDK |
| **[hollow-mcp](https://npmjs.com/package/hollow-mcp)** | `npx hollow-mcp` | MCP server for Claude Desktop |


---
## Integrations

### Claude Desktop (MCP)

Add to `claude_desktop_config.json`:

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

Restart Claude Desktop. Claude gets `hollow_search`, `hollow_perceive`, `hollow_act`, `hollow_session_get`, and `hollow_session_close` as native tools.

### TypeScript / Node

```bash
npm install hollow-sdk
```

```typescript
import { HollowClient, runAgent, AnthropicAdapter } from 'hollow-sdk'

const hollow = new HollowClient()

// Single page
const page = await hollow.perceive('https://news.ycombinator.com')
console.log(page.gdgMap)

// Agent task — works with any model
const result = await runAgent(hollow, {
  task: 'What are the top 3 stories on HN right now?',
  model: new AnthropicAdapter(),   // or OpenAIAdapter, or your own
  onStep: (step) => console.log(`Step ${step.step}: ${step.tier}`)
})
console.log(result)
```

### Python

```bash
pip install hollow-sdk
```

```python
from hollow import HollowClient, run_agent, AnthropicAdapter

client = HollowClient()

# Single page
page = client.perceive('https://news.ycombinator.com')
print(page.gdg_map)

# Agent task
result = run_agent(
  client,
  task='What are the top 3 stories on HN right now?',
  model=AnthropicAdapter(),   # or OpenAIAdapter, or your own
  on_step=lambda s: print(f'Step {s.step}: {s.tier}')
)
print(result)
```

### Any AI via system prompt

Paste this into any AI that supports HTTP tool calls:

```
You have access to Hollow, a serverless web intelligence layer.
Endpoint: https://hollow-tan-omega.vercel.app

To load a page:
POST /api/perceive { "url": "https://..." }
→ returns sessionId, gdgMap, confidence, tier

To interact:
POST /api/act { "sessionId": "sess:...", "action": { "type": "click", "elementId": 3 } }
Action types: navigate, click, fill, scroll, select, hover, key

Element IDs like [1], [2] in the gdgMap are actionable.
To search the web: GET /api/search?q=your+query returns clean results plus a sessionId.
Perceive a result url directly (direct destination), or click its elementId.
```

---

## API

**POST /api/perceive**: load a page, start or resume a session

```json
{ "url": "https://...", "sessionId": "optional", "expectedVersion": "optional" }
→ { "sessionId", "stateVersion", "gdgMap", "confidence", "tier", "jsErrors" }
```

**POST /api/act**: interact with the current page

```json
{ "sessionId": "sess:abc123", "action": { "type": "click", "elementId": 3 } }
→ { "sessionId", "stateVersion", "gdgMap", "confidence", "tier", "outcome", "actTimings", "execution" }
```

Actions include click, fill, select, key, scroll, hover, submit, and
download. Unknown or malformed actions return 400, never silent success.

### Outcome verification

Every act returns `outcome`, read back after the act settles. Confidence
describes map quality only. Branch on `outcome.committed`:

- `committed`: intended change verified (field value, checked state,
  selected option, corroborated page delta, same-origin mutation,
  popup, or download)
- `navigated`: landed at the expected destination
- `no-change`: nothing observable changed, do not assume it worked
- `mismatch`: wrong destination, challenge or error page, or wrong value
- `unknown`: evidence inconclusive

`evidenceGrade` is `strong`, `moderate`, `weak`, or `none`, with
`evidenceReasons`. Page text changing alone is weak and reports
`unknown`, because timers change text on their own. Telemetry POSTs
never count as mutation evidence. Combobox fills surface pickable
`surfacedOptions`; the `key` action (ArrowDown, then Enter) commits by
keyboard when options cannot be clicked.

`actTimings` breaks down load, rebuild, dispatch, settle, and
re-perception against an 8s budget. Busy pages (`aria-busy`, visible
progressbar) extend settle, bounded at 15s.

### Continuity

Repeat acts may run on a keeper-held live page (`execution:
keeper-live`, bounded TTL, LRU eviction) instead of rebuilding. The
checkpoint is written after every act and stays the source of truth.
Hosted keeper hits are best-effort, since routing is not sticky.

On keeper miss, selective replay rebuilds functional state from the
interaction journal: `pure-local` steps replay, `restorative` values
restore and read back, `server-reconcile` steps check server-visible
state first and replay only if the effect is absent, `never` steps
(submit, payment, send, delete) are barriers and never replay, and
`unknown` steps are reported, not guessed. Passwords are never
journaled. Pass `reconstruct: false` for raw checkpoint state.
Responses carry a `reconstruction` summary with per-step results.

Iframes run through hollow's own frame runtime: SSRF checks per hop,
frame-ancestors respected, sandbox enforced, caps on count and size.
Same-origin frame elements join the map. Cross-origin frames run and
postMessage, but their content is never mapped; the map shows a
placeholder.

### Search and sessions

**GET /api/search?q=...** perceives Brave Search and returns structured
results with direct destination URLs and map elementIds. Challenge and
error pages are flagged (`challenge`, `errorState`) with confidence
capped, so a bot wall never scores like content. Near-empty pages are
capped too, with the reason in `confidenceDeductions`.

`domDelta` (full HTML beside the map) is opt-in via
`"includeDomDelta": true` on perceive. It costs several times the
map's tokens, so it is off by default.

Checkpoints are versioned: pass `expectedVersion` and a mismatch
returns 409 with `currentVersion` instead of acting on stale state.
Sessions carry a cookie jar, captured on every fetch and redirect hop,
scoped by domain and path, values never logged or returned.

- **GET /mirror**: Matrix Mirror observability UI
- **GET /api/stream/:sessionId**: SSE event stream
- **GET /api/session/:sessionId**: current session state
- **DELETE /session/:sessionId**: close session, free Redis state

### V2 browser layer: profiles and tabs

V2 is additive: v1 endpoints keep working, and a v1 session is an
ephemeral default profile. In v2 the cookie jar is profile-scoped and
shared by that profile's tabs, like a real browser.

| Endpoint | Purpose |
|---|---|
| `POST /api/v2/profiles` | Create profile (settings: userAgent, locale, timezone, viewport). profileId is a bearer capability |
| `GET/PATCH /api/v2/profiles/:id` | Public view (cookie domains and counts, never values), update settings and per-origin permissions |
| `GET /api/v2/profiles/:id/history` | Navigation history across tabs |
| `GET/PUT /api/v2/profiles/:id/storage` | Origin-partitioned localStorage, sessionStorage, and IndexedDB snapshots, injected before page scripts and harvested after |
| `GET /api/v2/profiles/:id/downloads` | Downloads shelf, reference metadata only |
| `GET /api/v2/profiles/:id/downloads/:downloadId` | Captured bytes, owning profile only |
| `POST /api/v2/profiles/:id/files` | Upload a file to the profile vault (10MB cap, quarantine checks) |
| `POST /api/v2/tabs` | Open a tab with per-tab capabilities (`navigate`, `fill`, `submit` on; `download`, `script`, `upload` off) |
| `GET/PATCH/DELETE /api/v2/tabs/:tabId` | Tab state, grants, close. Carries navigation stack, form values (never passwords), `stateVersion` |
| `POST /api/v2/tabs/:tabId/perceive` and `/act` | Same pipeline as v1, profile jar and storage merged in and back. Act adds `back`, `forward`, `download` |
| `POST /api/v2/tabs/:tabId/act/sequence` | Atomic actions in one execution, `idempotencyKey` prevents double-submit on retry |
| `POST /api/v2/tabs/:tabId/chooser` | Resolve or cancel a pending file chooser |
| `GET /api/v2/tabs/:tabId/history` and `/events` | Per-tab history and event log |
| `GET /api/v2/tabs/:tabId/screenshot` | PNG representation render with element ID badges. Labeled as a render, not a browser screenshot |
| `POST/GET/DELETE /api/v2/tabs/:tabId/connections` | Keeper-held WebSocket/EventSource wires with resume |

Browser surface details:

- **Scroll and hover are real**, offsets persist in the checkpoint.
- **Pop-ups become tabs** in the same profile with `openerTabId`
  recorded, so OAuth-style flows work.
- **Native form submission** runs the browser form algorithm (GET,
  urlencoded, multipart, text/plain), with validation errors surfaced.
- **Uploads** resolve vault references only, never raw paths. Native
  inputs, dynamic choosers, and drag-and-drop all work, multi-file
  included. Every upload ends with `uploadOutcome` verification or a
  structured failure naming where it stopped.
- **Downloads** are captured server-side with SSRF guard, 10MB cap,
  and quarantine type checks.
- **Live connections**: the keeper holds wires, not browsers. On
  serverless hosting a wire lives up to the function limit per
  registration; resume data persists on the tab.

New integrations should create a profile, open tabs, and perceive/act
in tabs so cookies, history, and state survive interruptions.

---

## Deploy your own

```bash
git clone https://github.com/Badgerion/hollow
cd hollow && npm install
```

```env
UPSTASH_REDIS_REST_URL=your_url
UPSTASH_REDIS_REST_TOKEN=your_token
```

```bash
vercel deploy
```

No binaries. No Docker. No Chromium. A standard Next.js deploy. Sessions stored in Upstash Redis with automatic TTL expiry.

---

## Benchmark

Measured Dec 2026, 18 perceive tasks, 3 runs each, median reported.
Full methodology, raw data, and limitations: [benchmarks/BENCHMARK.md](benchmarks/BENCHMARK.md).

| System | Median latency | Median output tokens | Perceive success |
|---|---|---|---|
| hollow (live, Vercel) | 858 ms | 3,929 | 54/54 |
| Playwright (local Chromium, aria snapshot) | 550 ms | 3,695 | 54/54 |
| Firecrawl (markdown scrape, read-only) | 248 ms | 1,244 | 54/54 |

Read that honestly: Firecrawl is fastest and smallest for reading pages,
and cannot act. Playwright warm is faster than hollow live on small
pages. hollow wins where pages are heavy (BBC News 1,311 ms vs
Playwright 2,320 ms; Wikipedia article 14,578 tokens vs 187,301 for a
Playwright aria snapshot) and needs no browser binary or idle machine.
Act tasks (click and fill, single run each): hollow 5/5, Playwright 5/5,
Firecrawl N/A (read-only). The first act run scored hollow 2/5, one dead
Redis and two code bugs the benchmark exposed; all three were fixed and
the history is in the benchmark file, unhidden.


## Security

hollow fetches arbitrary URLs for agents, so two attack classes get explicit treatment:

- **SSRF.** Every fetch target, initial URL and each redirect hop, must be a public http(s) address. Loopback, private, link-local (including cloud metadata), CGNAT, and reserved ranges are refused for IPv4 and IPv6, including IPv4-mapped and NAT64 forms. Hostnames are resolved and refused if any answer is non-public, and page scripts loading subresources go through the same guard. Self-hosters who deliberately perceive LAN services can set `HOLLOW_ALLOW_PRIVATE_HOSTS=1`. Residual risk: a DNS answer can change between check and connect (rebinding race); the subresource path validates at connect time, the main fetch path does not pin IPs.
- **Prompt injection.** Everything hollow returns from a page is untrusted content written by that page. Responses carry `contentTrust: "untrusted-page-content"`, map labels are whitespace-collapsed and length-capped so page text cannot forge map structure, and the MCP server and Connect prompt tell the agent to treat page text as data, not instructions. The final defense still lives in the agent: hollow can label the boundary, it cannot make a model respect it.
- **Sessions.** Session IDs are UUIDs and act as bearer capabilities. They are never listed publicly; `GET /api/sessions` returns origins and metadata only. Cookie values are stored per session, never logged, and expire with the session.

Found a hole? Open an issue. Challenge markers and SSRF bypasses are both welcome contributions.

## Known issues

- Heavy pages (over 400 elements) use pruned layout: actionable elements, headings, leaf text, and structural ancestors are laid out with wrapper chains collapsed, coordinates approximate and labeled as such in the map. Element IDs stay complete. Pages with more than 850 actionable elements still fall back to a structure-only map with IDs and text but no coordinates.

- IndexedDB is a snapshot shim, not a storage engine: no blocked or versionchange coordination between connections, deleteDatabase does not wait for open connections, and durability is checkpoint durability (writes since the last harvest are lost if an execution dies mid-flight, same as web storage). Blob, File, and CryptoKey values work during an execution but do not persist; the harvest report counts them as skipped.

- Resolved: Happy DOM 14.12.3 retained owner documents for some node classes, keeping closed pages reachable in long-lived processes (one native context and roughly 240 KB per closed page). Upgraded to Happy DOM 21.0.4; `npm run test:reclaim` now passes 1,000 open-close cycles with flat heap and context counts.

- Layout is hollow's own flexbox engine (`lib/hollow/yoga`), replacing the external prebuilt layout package in Dec 2026 so the core algorithm is inspectable and fixable in this repo. It covers the surface hollow uses (flex direction/wrap/justify/align, grow/shrink/basis, percent and min/max sizing, margins/padding/borders, absolute positioning) with border-box semantics and integer pixel-grid rounding. Known deviations from the previous engine, found by differential testing on randomized trees: single-feature families match 95-100% of node coordinates exactly; adversarial all-features trees match about half exactly (about two thirds within 5px), with remaining gaps in min/max freeze redistribution, wrap align-content spacing, and one grow/shrink interaction. `npm run test:yoga-parity` pins the semantics hollow depends on. No measure functions, aspect ratio, or gap: hollow never sets them.

## Contributing

Most valuable right now, easiest first rung to hardest:

- **Challenge markers:** new bot-wall signatures for `lib/hollow/challenge.ts`. Small, self-contained, and every new wall someone hits is one to add.
- **Search engine adapters:** Brave works via `/api/search`. Other engines that serve plain results to datacenter IPs need a parser for their results HTML into hollow's structured results. Nobody builds an engine; adapters parse existing ones.
- **Mobile API registry entries:** sites whose web pages are JS shells but whose mobile JSON APIs return structured data, like the Reddit bypass in `lib/hollow/router.ts`. Each entry expands walled-garden coverage.
- **Site fixtures:** perceive regression tests against real page shapes. They protect the benchmark numbers above.
- **Mirror themes:** pure CSS gradients in the theme switcher. Fun, screenshot-able, zero risk.
- **Happy DOM polyfills:** the deepest work. Each one expands native coverage, for those who want the internals.

Not sure where to start? Open an issue with the site or wall you hit, and it becomes a fixture, a marker, or an adapter.

---

## License

Apache 2.0. See [LICENSE](LICENSE).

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

**POST /api/perceive** — load a page, start or resume a session

```json
{ "url": "https://...", "sessionId": "optional", "stateId": "optional",
  "expectedVersion": "optional" }
→ { "sessionId", "stateVersion", "gdgMap", "confidence", "tier", "jsErrors" }
```

**POST /api/act** — interact with the current page

```json
{
  "sessionId": "sess:abc123",
  "action": { "type": "click", "elementId": 3 },
  "expectedVersion": "optional",
  "intervention": "optional human instruction"
}
→ { "sessionId", "stateVersion", "gdgMap", "confidence", "tier", "outcome", "actTimings", "execution" }
```

Every act response carries `outcome`, commit verification read back
after the act settles. Confidence describes map quality only, never
whether the action worked. Branch on `outcome.committed`:

```json
"outcome": {
  "status": "no-change",
  "committed": false,
  "action": "click",
  "elementId": 26,
  "target": "Add to cart",
  "evidenceGrade": "none",
  "evidenceReasons": ["no observable change"],
  "evidence": { "textChanged": false, "statusChanged": false,
                "sameOriginMutations": 0, "requestsDuringAct": 4 },
  "warning": "No observable change after this act..."
}
```

Statuses: `committed` (intended change verified: field value,
checked state, selected option, corroborated page delta, same-origin
mutating request, popup, or download), `no-change` (nothing
observable changed, do not assume it took effect), `navigated`
(landed at the expected destination), `mismatch` (landed somewhere
materially different from the clicked href, landed on a challenge
wall or error page, or a field holds a different value than
intended), and `unknown` (evidence inconclusive, for example hover
or a text-only page change). Every outcome carries `evidenceGrade`
(`strong`, `moderate`, `weak`, `none`) with `evidenceReasons`:
read-back and status-plus-mutation evidence is strong, a single
corroborating signal is moderate, and page text changing alone is
weak and reports `unknown`, never `committed`, because timers and
injected widgets change text on their own. Rotating volatile text
(numbers, times, counters) is not evidence at all. Link clicks
report `expectedHref` against `actualUrl` with ordinary redirects
tolerated. Autocomplete option clicks report the combobox value
before and after, so a pick that never commits is visible instead
of silent. A combobox fill whose dropdown opens carries
`surfacedOptions` (elementId plus label) in the outcome evidence,
so the pickable options are named without hunting the map. When
options cannot be clicked, the `key` action is the keyboard commit
path: `{ "type": "key", "elementId": 54, "key": "ArrowDown" }` to
highlight (aria-activedescendant movement is reported), then
`Enter` to commit, verified by combobox value read-back with
`selectionCommitted` in the evidence. Enter in an add-item input
verifies by item creation instead: a new item element carrying the
exact typed value, plus the input cleared, is strong evidence in
`itemCreation`; an item appearing while the input keeps its value
is moderate. Exact-value appearance only, so rotating page text
containing the value never counts. Sequences return per-action `outcomes` plus the final
`outcome`, and a top-level `warning` appears whenever an outcome is
`no-change`, `mismatch`, or `unknown` with a warning.

Every act also carries `actTimings`: load, page rebuild (parse and
JS settle), checkpoint fingerprinting, dispatch and settle, and
post-act perception, with `totalMs` against an 8s budget
(`budgetExceeded` flags a slow act, outcome still says whether it
committed). Median target is under 3s on form pages. Rebuilding
page scripts so real handlers exist is the latency floor on
script-heavy pages; settle waits are quiescence-based with caps,
so acts degrade to a partial outcome with a warning instead of
dying at the invocation limit. A page that reports itself busy
(`aria-busy` or a visible progressbar, the search-results shape)
extends the settle cap, bounded at 15s, so the act returns results
instead of checkpointing a spinner. Telemetry POSTs (log,
analytics, beacon, collect, metrics paths) never count as
same-origin mutation evidence in outcomes or journal
classification: they record that an act happened, they do not
change server state to reconcile.

Repeat acts on the same tab may dispatch on a keeper-held live
page instead of rebuilding: the live document and its JS state
are retained in-process for a bounded TTL (default 180s, capped
page count and size, LRU eviction), keyed by profile and tab.
The checkpoint is still written after every act and remains the
source of truth; navigation, a real form submission, an act
error, expiry, or a checkpoint version mismatch discards the
held page and the next act rebuilds. `execution` in the response
(and in `actTimings`) says which path served the act:
`keeper-live` or `rebuilt`. Hosted hollow only gets keeper hits
while a warm instance serves the repeat act, since instances
freeze between requests and routing is not sticky; self-hosted
holds last the full TTL. JS-held state surviving repeat acts is
the continuity win, faster repeat acts are the latency win.

Selective replay reconstruction covers the keeper-miss case. Every
executed act appends an interaction journal entry to the checkpoint:
target fingerprint, preconditions, observed outcome and same-origin
mutations (method, path template, status only; passwords never
journaled, uploads by vault reference and filename), and a replay
class derived from that evidence. `pure-local` entries (no mutation,
committed) replay so the site's own JavaScript recreates its
internal state, a seat selection in a closure or a dropdown pick.
`restorative` field values restore and read back. `server-reconcile`
entries (a same-origin mutation was observed, uploads included)
check fresh server-visible state first and replay only when the
effect is demonstrably absent; indeterminate presence stops
reconstruction rather than risking a duplicate. `never` entries
(submit, payment, send, delete, publish) are terminal barriers and
are never replayed. `unknown` entries (weak evidence, password
fills) are reported unreconstructed, never guessed. Agents may pass
`replayClass` on an action to raise caution; lowering caution below
observed evidence is rejected.

Acts reconstruct by default on keeper miss. `reconstruct: true`
forces rebuild plus replay, `reconstruct: false` acts on raw
checkpoint state, and perceive with `reconstruct: true` returns the
reconstructed map. Responses carry a `reconstruction` summary:
status `complete`, `partial`, `skipped`, or `barrier`, planned,
replayed, skipped-satisfied, and reconciled-present counts, per-step
outcome and grade, and the stop reason when partial. Ambiguous
replay targets stop reconstruction instead of guessing, and a
checkpoint version mismatch aborts before any replay.

Iframes load through hollow's own frame runtime, not the DOM
runtime's socket stack. Every frame gets a synchronous blank
window, so about:blank side-channel frames frameworks write into
work, and srcdoc and data: documents load without network.
http(s) frame documents are fetched with SSRF checks on every
redirect hop, X-Frame-Options and frame-ancestors respected, and
count, depth, size, time, and concurrency caps, so ad-frame piles
cannot hold a perceive hostage; frames still loading past the
settle budget report `status: "loading"` in the `frames` list.
Cookies travel only to same-site frames. Sandbox is enforced:
without `allow-scripts` frame scripts do not run, without
`allow-same-origin` the frame is opaque-origin. Same-origin frame
elements join the map in a frame section with canonical act IDs.
Cross-origin frames run and can postMessage with correct origin
and source, but their content is never mapped or checkpointed;
the map shows a placeholder with origin and status. Frame
documents are not checkpointed: a rebuild reloads the frame from
its source, keeper-held live pages keep frame windows alive.

**GET /api/search?q=...**: search the web through Hollow

Perceives Brave Search results and returns clean structured results.
Google serves a JS wall and DuckDuckGo serves a bot challenge to
datacenter fetches, so Brave is the engine that works serverlessly.
Bot-challenge and JS-wall pages are detected on every perceive: the
response carries a `challenge` flag and confidence is capped low
instead of scoring the challenge page as content. Error state pages
(unavailable, closed, not found, access denied) carry an
`errorState` flag (`kind`, `reason`, `message`) with confidence
capped at 0.4, so an unavailable form never scores like a loaded
one. Detection requires the error to be the primary content of a
short, link-poor page, so articles and docs that merely mention
errors are not flagged.

```json
GET /api/search?q=best+coffee+victoria+bc
→ { "query", "engine": "brave", "sessionId", "confidence",
    "results": [{ "title", "url", "redirectUrl", "snippet", "elementId" }],
    "resultCount" }
```

Results are extracted from the results page HTML and joined to map
elementIds. Result anchors carry cloaked redirect URLs; Hollow
resolves them server-side (redirect parameters, cite breadcrumb, and
the redirect hop itself) so `url` is the direct destination and
`redirectUrl` keeps the cloaked link. Perceive `url` to reach the
page; clicking `elementId` follows the cloaked link and may land on
a redirect interstitial. If no
results can be extracted, `resultCount` is 0, `confidence` is capped at
0.4, and the response carries a `warning` plus a retry hint instead of a
click hint.

`domDelta` (the full perceived HTML beside the map) is opt-in: pass
`"includeDomDelta": true` on `POST /api/perceive` to receive it. It is
omitted by default from perceive and act responses, since it costs
several times the map's tokens. Confidence is also capped when a page
serves near-empty content (few or no actionable elements and a tiny
map): the cap reason appears in `confidenceDeductions` and as a header
line in the map, so an empty page never scores like a loaded one.

**GET /mirror** — Matrix Mirror observability UI

**GET /api/stream/:sessionId** — SSE event stream

**GET /api/session/:sessionId** — current session state

**DELETE /session/:sessionId** — close session, free Redis state

Session checkpoints are versioned and read-after-write consistent:
persistence completes before the response is sent, every response
carries `stateVersion`, and a later perceive or act may pass it back as
`expectedVersion`. A mismatch returns 409 with `currentVersion` instead
of silently acting on a stale checkpoint, so an agent can re-perceive
and reconcile. Omitting `expectedVersion` keeps the old behavior.

Sessions carry a cookie jar. `Set-Cookie` is captured on every fetch
(including redirect hops), stored with the session in Redis, and sent
back on later perceives, acts, and searches in the same session,
scoped by domain and path with expired cookies dropped. Non-HttpOnly
cookies are injected into `document.cookie` before page scripts run;
HttpOnly cookies travel in request headers only. The jar is capped,
dies with the session TTL, and cookie values are never logged or
returned in API responses. `GET /api/search` accepts an optional
`sessionId` to search inside an existing session.

`stateId` is the Hydra inlet — an optional hook for injecting cookies, auth tokens, and localStorage before the pipeline runs. Hydrated cookies merge into the session jar before the fetch, and the updated jar is dehydrated back after it.

### V2 browser layer: profiles and tabs (rebuild phases 1 to 3)

Hollow is being rebuilt to be structured like a real browser: Profile
over Tab over ephemeral page execution. V2 is additive. Every v1
endpoint above keeps working unchanged, and a v1 session maps to an
ephemeral default profile whose cookie jar stays session-scoped, so
anonymous v1 callers never share cookies with each other. In v2 the jar
is profile-scoped and shared by that profile's tabs, the way tabs in
Chrome share one cookie jar.

- **POST /api/v2/profiles** `{ settings?: { userAgent, locale, timezone, viewport } }`
  creates a profile. The profileId is a bearer capability, like a
  session ID. Settings apply to tab execution: user agent and locale
  in fetch headers and `navigator`, viewport in layout, timezone in
  `Intl` formatting.
- **GET /api/v2/profiles/:profileId** public view: settings, permissions,
  cookie count and domains (never values), storage origins, counts.
- **PATCH /api/v2/profiles/:profileId** update settings and per-origin
  permissions (`download`, `submit`, `clipboard`, `notifications`).
- **GET /api/v2/profiles/:profileId/history** navigation history across
  tabs, newest first. `?tabId=` filters, `?limit=` caps.
- **GET/PUT /api/v2/profiles/:profileId/storage** origin-partitioned
  localStorage/sessionStorage snapshots (continuity level C). Tab
  perceive/act injects the target origin partition before page scripts
  run and harvests it back after, capped at 200 keys and 8KB per value.
  One origin's storage never seeds another, including across redirects.
  The same partition carries IndexedDB: a shim over the snapshot store
  (Happy DOM ships none) restores databases before page scripts and
  harvests them after, so open/upgrade, transactions, indexes, key
  ranges, and cursors persist across acts. Caps: 8 databases, 20
  stores each, 2,000 records, 64KB per record, 1MB per origin. Values
  that cannot ride a snapshot (Blob, File, CryptoKey) stay live for the
  current execution and are skipped at harvest; perceive/act responses
  carry `storageReport.indexedDB` with counts and skip reasons, never
  values.
- **GET /api/v2/profiles/:profileId/downloads** downloads shelf. A tab
  act `{ type: "download", url | elementId }` with the download
  capability granted, or clicking an anchor with a `download`
  attribute, captures the file server-side: SSRF guard per hop, 10MB
  streaming cap, quarantine type check (executables, scripts, and HTML
  rejected even when mislabeled). The agent gets reference metadata
  (filename, bytes, sha256, status), never raw path access.
- **POST /api/v2/tabs** `{ profileId, url?, capabilities? }` opens a tab.
  Capabilities are per-tab grants: `navigate`, `fill`, `submit` default
  on; `download` and `script` (script injection) default off and are
  enforced with 403 `capability_denied`. Creating a tab does not fetch.
- **GET /api/v2/tabs?profileId=...** list tabs. **GET/PATCH/DELETE
  /api/v2/tabs/:tabId** read state, update grants or status, close tab.
  Tab state carries navigation stack with back/forward, current URL and
  title, form values (passwords never stored), chosen element IDs, and
  `stateVersion`.
- **POST /api/v2/tabs/:tabId/perceive** `{ url?, expectedVersion? }` and
  **POST /api/v2/tabs/:tabId/act** `{ action, expectedVersion? }` run the
  same pipeline as v1, with the profile jar and origin storage merged
  in before and back after, stack and history updated. Act adds
  `back`, `forward`, and `download`. The `expectedVersion` contract is
  identical to v1: mismatch is 409 with `currentVersion`.
- **POST /api/v2/tabs/:tabId/act/sequence**
  `{ actions, expectedVersion?, idempotencyKey? }` executes actions
  atomically in one page execution (continuity level E), so JS state
  survives between them: `{ type: "reselect" }` clicks the tab's last
  chosen element, then a submit click carries the choice. A repeated
  `idempotencyKey` replays the recorded outcome instead of executing,
  so a retry after a disconnect never double-submits.
- **GET /api/v2/tabs/:tabId/history** and **/events**: per-tab history
  and event log.
- **GET /api/v2/tabs/:tabId/screenshot** `?fullPage=&width=&labels=&expectedVersion=`
  returns a PNG representation render of the tab checkpoint for vision
  agents: layout boxes, page colors, text, and element ID badges
  matching the GDG map IDs (blue click, amber fill, purple select).
  It is not a browser screenshot and says so in the image header, PNG
  metadata, and `X-Hollow-Render` response header: hollow has no
  pixels, so images are labeled placeholders, canvas/video/iframe
  regions are hatched opaque, fonts are a bitmap approximation, and
  text height is estimated and overlapping rows are
  reflowed for legibility (counted in `X-Hollow-Estimated-Boxes`). Read-only: no page fetch, no page JS
  re-run, no `stateVersion` bump; cached in memory by `stateVersion`, viewport
  crop at the tab scroll position by default, full page capped at
  4000px. Heavy pages render the pruned layout; structure-only pages
  render an ID-ordered list with no fake geometry. The map stays
  primary; the render is the optional visual check when layout is
  ambiguous from text alone. MCP exposes it as
  `hollow_tab_screenshot` returning image content.

Phase 3 adds the rest of the browser surface:

- **Scroll and hover are real.** `scroll` moves window or element
  offsets, fires scroll events, and persists offsets in the session
  checkpoint; perceive reports `scrollState`. `hover` dispatches
  mouseover/mouseenter/mousemove so menus and tooltips trigger.
  Unknown or malformed actions return an explicit 400, never silent
  success.
- **Pop-ups become tabs.** `window.open` and `target=_blank` clicks
  spawn a new tab in the same profile with `openerTabId` recorded and
  a `tab-opened` event on both tabs; the opener does not navigate.
  Act responses carry `openedTabs`, and the agent perceives and acts
  in the pop-up tab (OAuth-style flows work end to end).
- **Native form submission.** Submit-button clicks and
  `{ type: "submit", elementId }` gather successful controls and run
  the browser form algorithm: GET query, POST urlencoded, multipart,
  or text/plain, redirect following with cookie capture on every hop
  (303 and 301/302 POST become GET, 307/308 preserve), client
  validation blocking with `validationErrors`, and server validation
  extracted from the re-rendered page. Page JS that calls
  `preventDefault` keeps control, as in a browser.
- **Upload file manager.** `POST /api/v2/profiles/:profileId/files`
  (multipart `file` field, or JSON `filename`/`contentType`/
  `dataBase64`/`lastModified?`) stores a file in the profile vault
  with quarantine type checks and a 10MB cap; bytes are never logged
  or listed, and `lastModified` is preserved on constructed `File`
  objects. With the `upload` tab capability granted,
  `{ type: "upload", elementId?, fileIds }` resolves the authorized
  vault references, runs a policy check (capability, accept
  attribute, size, multiple), constructs real `File` objects, and
  branches by mechanism: native file input, dynamic chooser
  interception for custom buttons that create hidden inputs, or,
  with `{ type: "drop-file", elementId, fileIds }`, drag-and-drop
  events carrying a `DataTransfer`. Multi-file is first class:
  `fileIds` arrays on set-file, upload, and drop-file (single
  `fileId` still works), inputs without the `multiple` attribute
  reject more than one file with a structured `too-many-files`
  failure, re-selection replaces the prior selection and always
  fires input/change (deterministic for agents, where a human
  picker might treat re-selection as a cancel), and an empty
  `fileIds` array clears the selection. Proven against a real
  production React bundle with a real dropzone library
  (`npm run test:react-upload`): synthetic `onChange` state,
  controlled-input reset and re-pick, chooser resolve into
  `acceptedFiles`, and multi-file drop through the library's own
  `DataTransfer` handling, bytes verified at the server.
- **File chooser events.** Clicking a file input, its label, or a
  custom upload button does not block on a picker: the act response
  carries `fileChooser` (`elementId`, `multiple`, `accept`,
  `capture`, `chooserId`), the tab checkpoints it as a pending
  chooser with a `file-chooser-opened` event, and it survives across
  acts. `POST /api/v2/tabs/:tabId/chooser` `{ fileIds }` resolves it
  (upload capability required; dynamic inputs are re-triggered so
  their change listener is alive), `{ cancel: true }` fires the
  `cancel` event pages listen for. `GET` on the same route returns
  the pending descriptor. Disabled inputs never open a chooser, and
  resolving with none pending is a structured 409
  `no-pending-chooser`, never a silent no-op. Page JS uploads through fetch
  `FormData`, XHR, presigned PUT, and chunked `Blob.slice` requests
  are intercepted by the network engine: SSRF-guarded, cookie jar
  applied, route classified (multipart / presigned-put / chunked),
  upload session ID captured and checkpointed in tab state for
  resumable flows. Every act ends with terminal verification:
  `uploadOutcome` reports `verified` with the server acceptance
  signal, `submitted` when the file reached page state only, or a
  structured failure exit (`unauthorized-reference`, `policy-denied`,
  `no-mechanism`, `server-reject`, `verification-fail`) naming the
  flowchart node where it stopped. No mechanism found is a
  first-class outcome, not a silent no-op.
- **Download retrieval.** `GET
  /api/v2/profiles/:profileId/downloads/:downloadId` returns captured
  bytes to the owning profile only (cross-profile is 404), with safe
  content type, attachment disposition, `nosniff`, and no-store.
- **Keeper tier for live connections.** Tabs carry a live-connection
  registry: page WebSocket/EventSource attempts are recorded (the
  page execution itself never holds a wire), and
  `POST /api/v2/tabs/:tabId/connections` registers a wire with the
  keeper, which holds a real WebSocket or EventSource client,
  tracks last event ID and subscriptions, detects drops, drives the
  tab through `live -> blipping -> reconciling -> live`, and
  reconnects with resume data: a resume payload for WebSocket, the
  standard `Last-Event-ID` header for EventSource (kind inferred
  from the URL scheme, profile cookie jar applied, `retry:` honored,
  redirects SSRF-checked per hop with cookies dropped cross-origin).
  `GET` lists the registry with `heldByKeeper`;
  `DELETE .../connections/:connectionId` disconnects and keeps the
  resume record. Honest deployment limit: on serverless hosting the
  registration holds the instance open with waitUntil, so a wire
  lives up to the function maxDuration (60s) per registration; the
  registry and resume data persist on the tab, and re-registering
  reconnects from lastEventId. A long-lived process (self-hosted) holds wires
  indefinitely. Perceive/act stays serverless; the keeper holds
  wires, not browsers.

Migration: nothing to migrate. V1 sessions keep working as ephemeral
default-profile tabs. New integrations should create a profile, open
tabs, and perceive/act in tabs so cookies, history, and state survive
across sites and interruptions.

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

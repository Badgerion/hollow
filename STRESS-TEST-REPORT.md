# Hollow stress test report

Date: 2026-12-25. Live target: https://hollow-tan-omega.vercel.app, commit 303618f.
Local: npm install clean, `npx tsc --noEmit` passes, `npm run build` passes,
`npm run test:perceive` passes (confidence 1.00 on the spec page).

Verdict: hollow did not work perfectly. The core idea works and small pages
are excellent, but large pages returned empty maps, two of fourteen live
requests hit the 60s function timeout, act discarded its own mutations, and
session resume was broken by an ID prefix mismatch. All of those are fixed
locally below. Live re-test needs a deploy.

## Live stress test matrix (before fixes)

| Case | URL | Status | Latency | Tier | Conf | Map chars | Actionable IDs | Coordinates | Notes |
|---|---|---|---|---|---|---|---|---|---|
| Text | news.ycombinator.com | 200 | 3.7s | text | 0.95 | 10137 | 166 | 0 | Correct tier for HN. No coordinates by design in text tier. |
| Text | en.wikipedia.org/wiki/Artificial_intelligence | 200 | 12.7s | text | 0.95 | 41312 | 200 (capped) | 0 | Slow for a text extract. Fetch bound. |
| Blog | overreacted.io | 200 | 9.9s | partial | 0.00 | 3606 | 61 | 1 | Usable map, confidence floored to zero. |
| React SPA | react.dev | 504 | 60.2s | none | none | 0 | 0 | 0 | FUNCTION_INVOCATION_TIMEOUT. |
| E-commerce | amazon.com product | 200 | 2.0s | partial | none | 0 | 0 | 0 | error fetch_failed (Amazon blocks). Clean JSON, no map. |
| Login form | github.com/login | 200 | 26.4s | partial | 0.50 | 3769 | 33 | 33 | Inputs present, very slow, duplicate Reload links. |
| JS news | bbc.com/news | 200 | 20.0s | partial | 0.65 | 20 | 0 | 0 | Empty map: viewport header only. Worst failure. |
| Table | Wikipedia population list | 200 | 6.9s | text | 0.95 | 18739 | 200 (capped) | 0 | Table content only as paragraphs and links. |
| Invalid URL | "not a url" | 400 | 0.2s | none | none | 0 | 0 | 0 | Correct. |
| 404 | example.com/nope | 200 | 0.4s | partial | none | 0 | 0 | 0 | error fetch_failed, HTTP status in body. |
| Large page | Wikipedia films 2023 | 200 | 11.8s | text | 0.95 | 18272 | 200 (capped) | 0 | Works, slow. |
| Redirect | http://github.com | 504 | 60.2s | none | none | 0 | 0 | 0 | FUNCTION_INVOCATION_TIMEOUT. |
| Simple | example.com | 200 | 3.7s | hollow | 1.00 | 76 | 1 | 1 | Perfect, but 3.7s for a trivial page (cold start). |
| Search form | duckduckgo.com/html | 200 | 3.6s | hollow | 0.95 | 1007 | 4 | 4 | Works. Hidden input listed as actionable. |
| Act click | example.com element 1 | 200 | 19.5s | hollow | 1.00 | 76 | 2 | 2 | Click did not navigate. Same page returned, link duplicated. |
| Concurrent | 10 parallel example.com | 200 x10 | 3.1 to 12.0s | hollow | 1.00 | 76 | 1 | 1 | No failures. Three requests took about 12s. Rate limit is 10 per minute per IP, so this test sat exactly at the limit. |
| Act bad session | sess:nope | 404 | fast | none | none | 0 | 0 | 0 | Correct. |
| Perceive empty body | {} | 400 | fast | none | none | 0 | 0 | 0 | Correct. |
| Perceive url wrong type | url: 123 | 400 | fast | none | none | 0 | 0 | 0 | Correct. |
| Act missing action | no action | 400 | fast | none | none | 0 | 0 | 0 | Correct. |

Latency note: HN at 3.7s and 5.3s on repeat, Wikipedia text tier at 12.7s.
Text tier skips Happy DOM and Yoga, so that time is fetch (got-scraping with
15s timeout, native fetch fallback on failure can double it), session save,
and cold start. Locally the same HN perceive takes 0.7s total.

## Bugs found, with evidence

1. Empty maps on any page over 400 DOM elements (critical).
   `calculateLayout` returns an empty layoutMap above MAX_YOGA_ELEMENTS=400,
   with a comment claiming GDG falls back to structure-only mode. No such
   fallback existed: `buildElementTree` returned null for every element
   without a layout box. BBC returned a 20 character map at confidence 0.65.
   Most real pages exceed 400 elements, so the spatial tier was empty on
   most of the web.
2. Act discarded its own mutation (critical).
   `app/api/act/route.ts` applied fill/click to a rebuilt DOM, closed it,
   then re-perceived by URL, refetching the original page. Fill state and
   click effects were always lost. Clicking a link never navigated.
3. Session resume broken by prefix mismatch (critical).
   Sessions save under the bare UUID, the API returns `sess:<uuid>`, act
   strips the prefix, but pipeline `loadSession(req.sessionId)` did not.
   Any client passing back the returned sessionId missed the stored session.
   Related: perceive with an existing session ignored a new URL, so
   navigate could never leave the stored page.
4. Confidence floored by uncapped deductions (high).
   Each JS error cost 0.10 with no cap, transforms and CSS variables
   likewise. overreacted.io returned a usable 61 element map at confidence
   0.00. Conversely an empty map scored 0.65 because nothing deducted for
   zero actionable elements.
5. No time budget inside the pipeline (high).
   Fetch up to 15s (twice on got-scraping failure), JS wait up to 10s,
   grid resolver walking every element resolving computed styles, GDG
   resolving styles again per element, cache bypass on consent walls even
   at high confidence. react.dev and github.com hit the 60s Vercel limit.
   Locally BBC spent 21s in the grid step and 14s in GDG before fixes.
6. Unhandled socket crash in proxied environments (high, local/self-host).
   got-scraping and Happy DOM subresource loading use direct sockets and
   ignore HTTP(S)_PROXY. Behind a proxy the TLS failure is an unhandled
   EPROTO error event that crashes the whole process instead of falling
   back. Reproduced locally on example.com.
7. Act waitUntilComplete unbounded (medium). A page with timers or
   long-polling could hang an action until the function timeout.
8. SSRF surface (medium). /api/perceive fetched any URL including
   loopback and private literal hosts, any scheme.
9. Network errors not structured (low). Native fetch timeouts threw raw
   errors, surfacing as 500 instead of the clean fetch_failed payload.
10. Config drift (low). vercel.json capped perceive/act at 30s while the
    routes declare 60s. .env.example did not mention the UPSTASH variables
    the rate limiter needs, or REDIS_URL, or the in-memory fallback.
11. License contradiction (fixed per Gb). LICENSE is already pure
    Apache 2.0, copyright 2026 Artiqal Labs, and package.json says
    Apache-2.0. README line 283 added a restrictive clause: personal use,
    research, open source, internal business use, reach out for a
    commercial license. That contradiction is the likely reason GitHub
    reports the license as Other/NOASSERTION instead of Apache-2.0, since
    the LICENSE file itself is canonical. Clause removed, README now says
    Apache 2.0 and links LICENSE. No other copy of the clause exists in
    app/ or elsewhere (site footer already says Apache 2.0).

## Fixes made

- README.md: license clause removed, Apache 2.0 period.
- lib/hollow/gdg-spatial.ts: structure-only fallback. Elements without a
  layout box emit with zero geometry so IDs and text survive on large
  pages. Structure-only mode also skips per-element computed style
  resolution, which was the dominant GDG cost on big pages.
- lib/hollow/pipeline.ts: session ID prefix stripped before load; a new
  URL or supplied HTML wins over the stored page (navigate and act work);
  grid resolver skipped when layout was skipped; cache bypass only when
  confidence is low or a consent wall left under 10 actionable elements;
  zero actionable elements deducts 0.50.
- app/api/act/route.ts: mutated DOM captured and re-perceived as HTML, so
  fill and click state persists; clicking an anchor navigates to its href;
  post-action JS wait capped at 5s.
- lib/hollow/confidence.ts: JS error deductions capped at 0.30 total,
  transform and CSS variable deductions capped at 0.15 each, same pattern
  as the existing absolute/fixed cap.
- lib/hollow/css-resolver.ts: per-element style cache (WeakMap). Styles
  are static within a pipeline pass and were resolved up to three times
  per element.
- lib/hollow/dom.ts: JS execution wait cap 10s to 5s, timeout handle
  cleared; subresource file loading disabled when a proxy is configured,
  preventing the unhandled EPROTO crash.
- lib/hollow/network.ts: got-scraping skipped when a proxy is configured;
  native fetch failures wrapped as structured NetworkFetchError.
- app/api/perceive/route.ts: SSRF guard, http/https only, loopback and
  private literal hosts rejected with 400.
- lib/hollow/session.ts: bumpSession accepts the new URL so navigate
  updates the stored session URL.
- vercel.json: perceive/act maxDuration aligned to 60s with the routes.
- .env.example: documents UPSTASH variables, REDIS_URL, and the
  in-memory session fallback. Local running needs no secrets; sessions
  persist across instances only with Redis configured.

## Verification after fixes (local, same pipeline code)

| Case | Before (live) | After (local) |
|---|---|---|
| react.dev | 504 timeout at 60s, empty | 1.1s, hollow, conf 0.85, 144 actionable, 23911 map chars |
| bbc.com/news | 20.0s, empty map, 0 actionable | 6.4s, hollow, conf 0.85, 190 actionable, 22686 map chars |
| github.com/login | 26.4s, partial, conf 0.50 | 0.8s, hollow, conf 0.95, 33 actionable |
| overreacted.io | 9.9s, partial, conf 0.00 | 1.2s, hollow, conf 1.00, 61 actionable |
| news.ycombinator.com | 3.7s, text, conf 0.95 | 0.7s, text, conf 0.95, 166 actionable |
| Form fill persistence | lost on act | mutated HTML re-perceive keeps input, verified locally |

Caveat: local runs sit behind a proxy, so external JS/CSS file loading is
now disabled locally and inline scripts plus SSR HTML carry the page. Live
Vercel has no proxy and still loads subresources, so live latencies will be
higher than local. The empty-map, act, session, and confidence fixes are
environment independent. Live numbers need a deploy to confirm.

`npx tsc --noEmit` passes. `npm run build` passes. `npm run test:perceive`
passes at confidence 1.00.

## Remaining issues, ranked

1. Live deploy needed to verify timeout fixes under real subresource
   loading. react.dev and github.com were the 60s timeouts.
2. Coordinates are zero in structure-only mode (pages over 400 elements).
   IDs and text are real, geometry is not. Raising the Yoga cap or laying
   out only the actionable subtree would restore geometry; both need
   latency testing on Vercel before shipping.
3. Text tier has no coordinates and caps links at 200, headings at 30,
   paragraphs at 60, with no truncation marker in the map. Agents cannot
   tell the map was cut.
4. Hidden inputs are listed as actionable (DuckDuckGo, GitHub login).
   isActionable does not check input type hidden or visibility in
   structure-only mode.
5. Amazon class blocking returns fetch_failed with no cache fallback
   attempted on the sequential path. Cache bypass only runs after a
   successful fetch with low confidence.
6. Rate limit 10 per minute per IP will throttle any real agent loop.
   It is a beta guard, but it should be documented in the README API
   section, and act is not rate limited at all.
7. SSRF guard covers literal private hosts only. DNS rebinding and
   redirects to private hosts are not checked.
8. domDelta returns the full page HTML on every perceive, which makes
   responses large (Wikipedia map plus full HTML). Consider making it
   opt-in.
9. Confidence is still heuristic: text tier is hard coded 0.95, cache
   0.70, vdom 0.85, regardless of content quality.

## Push status

Commits are local in ~/workspace/hollow-fix. Not pushed: gh is not logged
in on this machine and no push was authorized. To ship: `gh auth login`
once, then `git push origin main` from ~/workspace/hollow-fix, then deploy
on Vercel (or let the Git integration deploy) and re-run the live matrix.

## Post-deploy follow-up (Dec 25, 2026 evening MST)

First fix commit 6b52498 was pushed and deployed. Live re-test showed
react.dev fixed (11.4s, partial, conf 0.60, 144 actionable, but fake
x:0 y:0 w:0 h:0 boxes) and BBC still empty (14.5s, partial, conf 0.15,
20-char map). GitHub license API still returned NOASSERTION.

### Root cause: BBC

Not consent, not routing, not the structure-only fallback. The live
response domDelta proved it: after Happy DOM executed BBC's external JS,
body contained exactly one element, an empty div#__next, zero anchors.
BBC's React hydration wipes the server-rendered content inside Happy DOM
(JS errors plus the 5s execution timeout), so the spatial pipeline had
nothing to map: elementCount 1, actionableCount 0. Locally this never
reproduced because external JS/CSS loading is disabled behind this
machine's proxy, so SSR content survived and BBC gave 190 actionable.

### Fixes in 5bd30a5

1. Empty-map guard in pipeline step 6b: when the spatial map yields zero
   actionable elements, fall back to text extraction of the originally
   fetched HTML and label the map as such. Tier becomes text, deduction
   0.15, cache bypass skipped, session stores the original HTML instead
   of the wiped DOM. Same guard added to the cached-HTML path.
2. Structure-only maps now say so in the header and omit coordinates
   entirely instead of printing fake 0,0,0,0 boxes. Actionable lines
   carry href where present.
3. LICENSE replaced with the canonical Apache 2.0 text from GitHub's
   license API, copyright line filled in the appendix. The old file was
   a paraphrase of Apache terms throughout, which is why licensee
   detection failed. Terms unchanged in substance: Apache 2.0, period.

### Verification

Local: tsc clean, build passes, test:perceive passes. Simulated
hydration wipe (script clears the content div) now returns text tier,
3 actionable, instead of an empty map. BBC local 7.1s, 190 actionable,
structure-only header present, zero fake boxes. react.dev local 1.1s,
144 actionable. HN 0.6s text conf 0.95. GitHub login 0.8s conf 0.95,
33 actionable.

Live after Vercel deploy of 5bd30a5, two runs each:
- bbc.com/news: 15.2s and 15.5s, tier text, conf 0.50, 200 actionable
  links, 22111 map chars. Was 14.5s, conf 0.15, 0 actionable, 20 chars.
- react.dev: 11.7s and 11.4s, tier partial, conf 0.60, 144 actionable,
  24192 map chars, structure-only header, zero fake coordinate boxes.
- License API: spdx_id now Apache-2.0.

### Remaining

- BBC and react.dev live latency is still 11 to 16s, dominated by
  external subresource loading and the 5s JS wait. Content is correct
  now, speed is not.
- Text fallback IDs are link-order only, so act elementId resolution
  (interactive-element order) can mismatch on fallback sessions, same
  pre-existing issue as the text tier.
- Items 3 to 9 above still stand. Item 2 is now labeled honestly but
  geometry on large pages is still absent.

## Latency round (Dec 25, 2026 evening MST)

Baseline live, 3 runs each, wall clock: BBC 15.4 to 16.7s (text fallback,
conf 0.50, 200 actionable), react.dev 11.4 to 11.7s (partial, conf 0.60,
144), HN 3.5 to 5.2s (text, conf 0.95, 166), GitHub login 38.6 to 41.4s
(partial, conf 0.50, 33), overreacted 12.8 to 12.9s (hollow, conf 0.80,
61), Wikipedia AI 17.9 to 19.1s (text, conf 0.95, 200).

Where the time was going, from the timings field plus wall clock:
- Fetch was never the problem: 0.02 to 0.7s. Direct curl floor under 1.2s
  for every target site.
- Happy DOM: BBC 9.9s, react.dev 6.3s. External subresource loading plus
  the fixed 5s JS wait. BBC hydration then wiped the DOM, so the wait
  bought a text fallback.
- Yoga/CSS: GitHub login 32s in layout. getComputedStyle over loaded
  external stylesheets on a small page.
- Session save, invisible in timings because total was stamped before it:
  HN total 78ms but wall 3.6s, Wikipedia total 27ms but wall 18s. Two
  causes stacked: brotli quality 11 (about 6s on a 2.4MB page locally,
  28ms at quality 4) and Redis latency that grows per request on a warm
  instance (160ms to 3.9s over 12 sequential perceives, event loop lag
  about 1ms, heap stable). Root cause found via /api/health: the
  configured Redis Cloud host no longer resolves in DNS (ENOTFOUND, the
  instance is gone), so every Redis command was queueing into retries.
  Sessions were only ever surviving in per-instance memory, which is
  also why Matrix Mirror showed "Session not found" and never populated
  the Ghost DOM: perceive, stream, and session endpoints land on
  different instances with no shared store.

Optimizations shipped:
1. Timings now include parse, jsWait, session, sessionDetail
   (compress/kv/index), eventLoopLagMs, heapUsedMb, and total is stamped
   after session save.
2. SSR-rich pages (15+ actionable elements in server HTML) skip external
   JS/CSS file loading; inline scripts still run. This preserves SSR
   content instead of letting hydration destroy it, and removes the
   subresource cost. Act still loads external bundles for real handlers.
3. JS settle wait is quiet/wipe aware: cap 1.5s SSR-rich, 3s otherwise,
   stops after 300ms of stable actionable count, bails early on
   hydration wipe. Iframes no longer load.
4. Confidence honesty: geometry from inline styles without external
   stylesheets deducts 0.05 with the reason named. Structure-only maps
   keep their existing 0.15 deduction.
5. Session compression brotli quality 4, index write parallel, then
   per-session index key (no read-modify-write), SSE publishes batched
   into one multi-value RPUSH per 400ms, separate Redis connection role
   for events.
6. Redis circuit breaker: after a connection error, fall back to
   in-memory for 60s instead of paying retry latency on every request.
   Session persistence is bounded at 800ms on the response path with the
   remainder handed to waitUntil, and a synchronous in-memory copy keeps
   immediate act calls working.
7. Matrix Mirror renders from the perceive response itself (stashed in
   sessionStorage), navigate/refresh/ghost-click apply results directly,
   and the stream endpoint sends a session snapshot (dom_delta, gdg_map,
   confidence, tier) on connect. Mirror no longer depends on Redis.
8. includeDomDelta: false option to omit full page HTML from responses.

Live after deploy, 3 runs each, wall clock:
- BBC: 2.88s, 2.85s, 1.50s, then 1.45s and 1.24s. Hollow tier (was text
  fallback), conf 0.85 (was 0.50), 190 actionable, 21558 map chars.
- react.dev: 0.94s, 0.87s, 0.73s, then 0.97s and 0.86s. Hollow (was
  partial), conf 0.85 (was 0.60), 144 actionable, 24168 chars.
- HN: 0.73s, 0.57s, 0.62s, then 0.63s and 0.44s. Text, conf 0.95, 167.
- GitHub login: 0.79s, 0.63s, 0.50s (was about 40s). Hollow, conf 0.90,
  33 actionable. Act fill verified live, value persisted in domDelta.
- overreacted: 0.82s, 0.79s, 0.67s (was about 12.9s). Hollow, conf
  0.95, 61 actionable.
- Wikipedia AI: 1.45s, 1.60s, 1.60s (was about 18s). Text, conf 0.95,
  200 actionable. Remaining wall time is mostly domDelta transfer of a
  2.4MB page; includeDomDelta false removes it.

Local verification: tsc clean, build passes, test:perceive passes.
Local matrix: BBC 1.12s hollow conf 0.85 190, react.dev 0.53s 144,
HN 0.61s text 166, GitHub login 0.76s conf 0.90 33, overreacted 1.27s
61, Wikipedia 0.95s 200. Form fill persistence, session resume,
hydration-wipe text fallback, and delayed-render SPA shell all verified
locally. Live stream check: connect event says Session found and the
snapshot dom_delta for HN arrives immediately.

Remaining floor and open items:
- Redis is dead until Gb provisions a replacement (Upstash REST env vars
  KV_REST_API_URL/TOKEN or UPSTASH_REDIS_REST_URL/TOKEN, or a live
  REDIS_URL). Until then sessions are per-instance memory: act works
  when it lands on the same warm instance (verified live), cross-instance
  session GET and the sessions list can miss, and SSE events only reach
  same-instance subscribers. Mirror rendering no longer depends on it.
- BBC wall clock still exceeds pipeline total by about 1 to 1.7s on
  some runs: domDelta transfer (383KB HTML) plus rate-limit check.
- Act on GitHub login took 6.5 to 12.3s live because act loads external
  bundles for real handlers and re-perceives. Perceive is fast; act is
  the next latency target.
- Text tier still truncates at 200 links with no marker, hidden inputs
  still listed actionable, rate limit still 10/min per IP.

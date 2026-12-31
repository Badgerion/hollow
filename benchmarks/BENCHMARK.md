# Benchmark: hollow vs Playwright vs Firecrawl

Date: 2026-12-26. Raw data: results-live.json,
results-firecrawl.json, results-act.json, results.csv. Runner: bench.js,
firecrawl.js. Reproduce: see "Running it yourself" below.

## Task-success benchmark (primary, Dec 30 audit)

Map-returned is not task success. The primary benchmark is now
complete workflows: cold recovery after keeper loss, stale-target
rejection, concurrent duplicate idempotency (counter increments
once), capability enforcement on every dispatcher, page JS geometry
agreeing with the map, multi-tab profile merge, tab-scoped
sessionStorage. Runner: `scripts/test-audit-fixes.ts`
(13 checks, all passing Dec 30) plus `benchmarks/task-benchmark.ts`.
The perceive numbers below are retained as secondary context.

## Headline (median across 18 perceive tasks, 3 runs each)

| System | Median latency | Median output tokens | Median actionable elements | Perceive success |
|---|---|---|---|---|
| hollow (live, Vercel) | 858 ms | 3,929 | 167 | 54/54 runs, 18/18 tasks |
| Playwright (local Chromium, aria snapshot) | 550 ms | 3,695 | 106 | 54/54 runs, 18/18 tasks |
| Firecrawl (markdown scrape, keyless tier) | 248 ms | 1,244 | 28 links | 54/54 runs, 18/18 tasks |

Playwright browser launch (cold start, excluded from per-task latency):
88 ms, plus a Chromium download of
about 100 MB on first install. hollow has no browser to launch; its cold
start is a serverless function invocation, included in the numbers above
whenever Vercel scaled from zero.

## Perceive results (median of 3)

| Task | hollow ms | hollow tok | tier | Playwright ms | Playwright tok | Firecrawl ms | Firecrawl tok |
|---|---|---|---|---|---|---|---|
| Hacker News | 560 | 3,861 | text | 315 | 9,092 | 703 | 4,424 |
| Wikipedia article | 1,207 | 14,578 | text | 1,854 | 187,301 | 1,556 | 138,603 |
| Wikipedia population table | 980 | 14,193 | text | 1,328 | 89,517 | 924 | 81,903 |
| react.dev | 875 | 4,981 | hollow | 831 | 5,595 | 248 | 3,296 |
| BBC News | 1,311 | 5,405 | hollow | 2,320 | 8,256 | 253 | 4,512 |
| GitHub login | 913 | 1,047 | hollow | 520 | 278 | 181 | 110 |
| overreacted.io | 858 | 1,425 | hollow | 375 | 3,695 | 286 | 2,551 |
| example.com | 620 | 34 | hollow | 251 | 245 | 149 | 220 |
| MDN JavaScript | 539 | 7,148 | text | 233 | 6,341 | 270 | 3,299 |
| Next.js docs | 791 | 3,455 | hollow | 473 | 3,652 | 180 | 888 |
| books.toscrape product | 2,019 | 264 | hollow | 346 | 710 | 168 | 390 |
| quotes.toscrape | 858 | 1,702 | hollow | 321 | 1,434 | 189 | 1,244 |
| python.org | 855 | 5,435 | hollow | 578 | 4,974 | 178 | 469 |
| nodejs.org | 795 | 1,764 | hollow | 1,302 | 1,611 | 241 | 761 |
| vercel.com | 1,855 | 3,929 | hollow | 1,391 | 2,922 | 214 | 693 |
| Stripe pricing | 1,148 | 5,793 | text | 1,172 | 9,528 | 306 | 1,414 |
| httpbin form | 723 | 443 | hollow | 343 | 248 | 215 | 42 |
| wikipedia.org | 534 | 4,344 | text | 550 | 2,805 | 283 | 724 |

## Act results (single run each; Firecrawl is read-only, N/A)

| Task | hollow | Playwright | Firecrawl |
|---|---|---|---|
| wikipedia.org click English | 3159 ms | 2426 ms | N/A (read-only) |
| HN click new | 1339 ms | 657 ms | N/A (read-only) |
| quotes.toscrape click Login | 1984 ms | 2291 ms | N/A (read-only) |
| GitHub login fill username | 1556 ms | 115 ms | N/A (read-only) |
| books.toscrape click Travel category | 2271 ms | 618 ms | N/A (read-only) |

Act history, honestly: the first act run scored hollow 2/5. One failure
was session not found because hollow's configured Redis instance was
dead and sessions lived in per-instance memory. The other two were code
bugs found by this benchmark: a filled value never appeared in the map
(fill set the value property, which outerHTML does not serialize, and
the map showed no field values), and the books.toscrape Travel link
rendered blank because its label is wrapped in a strong tag and text
extraction only read direct text nodes. Redis was replaced with a live
Upstash instance, both bugs were fixed, and the act tasks were rerun
live on 2026-12-26: hollow 5/5,
Playwright 5/5. Perceive numbers above are from the
original run and were not rerun.

## Methodology

Perceive task: given a URL, return a representation an agent can act on.

- hollow: POST https://hollow-tan-omega.vercel.app/api/perceive with
  includeDomDelta false. Output measured is the gdgMap string. Actionable
  count is numbered element IDs in the map.
- Playwright: local headless Chromium (playwright-core, chromium headless
  shell), viewport 1280x800, goto with waitUntil domcontentloaded, then
  body ariaSnapshot(). That is the same accessibility snapshot Playwright
  MCP returns from browser_snapshot, so it stands in for Playwright MCP
  without the MCP transport overhead. Actionable count is link, button,
  textbox and similar roles in the snapshot.
- Firecrawl: POST https://api.firecrawl.dev/v2/scrape, formats markdown,
  keyless tier. Output measured is the markdown. Actionable count is
  markdown links, which is not equivalent to actable elements: Firecrawl
  output cannot be clicked or filled. It is a reading representation.

Tokens counted with gpt-tokenizer, cl100k_base encoding, on the exact
output string each system returns to an agent. Latency is wall clock from
request start to full response, median of 3 runs per task.
Success means a non-empty representation with at least one actionable
element (Firecrawl: non-empty markdown). Failed runs stay in the raw data.

## Fairness and limitations, honestly

- Asymmetry: hollow is measured live on Vercel, so its latency includes
  network round trips to Vercel plus Vercel fetching the target site.
  Playwright runs on the benchmark machine and fetches target sites
  directly. Firecrawl is a hosted API, like hollow. A local hollow run
  was attempted; the production build currently fails locally with a
  pipeline-worker module resolution error, so no local hollow numbers are
  reported rather than estimated ones.
- Playwright waits for domcontentloaded only. Waiting for network idle
  would make Playwright slower and its snapshots more complete on some
  SPAs. hollow and Firecrawl apply their own settle logic.
- Token counts are not quality. Playwright and Firecrawl return full page
  text, so on Wikipedia they return 80k to 187k tokens, more than most
  context windows want per step. hollow truncates text tier at 200 links
  and returns a spatial map instead of prose, so it is not a drop-in
  replacement when the agent needs the article text itself.
- Firecrawl markdown is usually the smallest output on marketing and
  docs pages because it strips navigation and chrome. It also cannot
  act. hollow and Playwright can.
- Act tasks are single runs and hollow act depends on session storage.
  The first act run hit a dead Redis instance and scored 2/5; see Act
  history above. The rerun uses a live Upstash Redis. Single runs are
  still single runs: act reliability over many repetitions is unmeasured.
- One machine, one network, one day. Target sites change. Rerun before
  quoting.
- Cost: Firecrawl scrape is 1 credit per page; free tier is 1,000
  credits a month, paid plans work out to roughly $0.60 to $3.20 per
  1,000 credits depending on plan and billing (firecrawl.dev/pricing,
  checked Dec 2026). Playwright is free software; cost is the machine
  running Chromium, roughly 300 MB binary plus per-browser memory.
  hollow self-hosted is a Next.js serverless deploy; cost is function
  invocations, no browser fleet. No per-request price is claimed for
  hollow because none is published.

## Running it yourself

    cd benchmarks
    npm install
    npx playwright-core install chromium-headless-shell
    node bench.js            # hollow live + Playwright, paced for rate limit
    node firecrawl.js        # Firecrawl, keyless or FIRECRAWL_API_KEY=...
    node report.js           # regenerate this file and results.csv

Hollow live is rate limited to 10 perceive requests per minute per IP,
so bench.js paces live runs. Set HOLLOW_URL to your own deployment and
PACE_MS=0 to run unpaced.

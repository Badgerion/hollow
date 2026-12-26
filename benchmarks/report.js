// Generates BENCHMARK.md + results.csv from results-live.json,
// results-firecrawl.json, results-act.json. Run after bench.js/firecrawl.js.
const fs = require('fs'); const path = require('path');
const live = JSON.parse(fs.readFileSync(path.join(__dirname, 'results-live.json'), 'utf8'));
const fc = JSON.parse(fs.readFileSync(path.join(__dirname, 'results-firecrawl.json'), 'utf8'));
const act = JSON.parse(fs.readFileSync(path.join(__dirname, 'results-act.json'), 'utf8'));
const fcByName = Object.fromEntries(fc.perceive.map(r => [r.name, r]));
const median = a => { const s=[...a].sort((x,y)=>x-y); return s.length?s[Math.floor(s.length/2)]:null; };
const fmt = n => n == null ? 'FAIL' : n.toLocaleString('en-US');

function agg(sys, src) {
  const rows = src.perceive.map(r => r[sys + 'Median']).filter(m => m && m.ms != null);
  const total = src.perceive.length * (src.meta.runs || 3);
  const ok = src.perceive.reduce((a, r) => a + r[sys].filter(x => x.ok).length, 0);
  return { ms: median(rows.map(r => r.ms)), tokens: median(rows.map(r => r.tokens)),
    actionable: median(rows.map(r => r.actionable)), success: `${ok}/${total}`,
    tasksOk: rows.length + '/' + src.perceive.length };
}
const H = agg('hollow', live), P = agg('playwright', live), F = agg('firecrawl', fc);

let md = `# Benchmark: hollow vs Playwright vs Firecrawl

Date: ${live.meta.date.slice(0, 10)}. Raw data: results-live.json,
results-firecrawl.json, results-act.json, results.csv. Runner: bench.js,
firecrawl.js. Reproduce: see "Running it yourself" below.

## Headline (median across ${live.perceive.length} perceive tasks, ${live.meta.runs} runs each)

| System | Median latency | Median output tokens | Median actionable elements | Perceive success |
|---|---|---|---|---|
| hollow (live, Vercel) | ${fmt(H.ms)} ms | ${fmt(H.tokens)} | ${fmt(H.actionable)} | ${H.success} runs, ${H.tasksOk} tasks |
| Playwright (local Chromium, aria snapshot) | ${fmt(P.ms)} ms | ${fmt(P.tokens)} | ${fmt(P.actionable)} | ${P.success} runs, ${P.tasksOk} tasks |
| Firecrawl (markdown scrape, ${fc.meta.mode}) | ${fmt(F.ms)} ms | ${fmt(F.tokens)} | ${fmt(F.actionable)} links | ${F.success} runs, ${F.tasksOk} tasks |

Playwright browser launch (cold start, excluded from per-task latency):
${live.coldStart.playwrightBrowserLaunchMs} ms, plus a Chromium download of
about 100 MB on first install. hollow has no browser to launch; its cold
start is a serverless function invocation, included in the numbers above
whenever Vercel scaled from zero.

## Perceive results (median of ${live.meta.runs})

| Task | hollow ms | hollow tok | tier | Playwright ms | Playwright tok | Firecrawl ms | Firecrawl tok |
|---|---|---|---|---|---|---|---|
`;
for (const r of live.perceive) {
  const f = fcByName[r.name];
  const tier = (r.hollow.find(x => x.ok) || {}).tier || '-';
  md += `| ${r.name} | ${fmt(r.hollowMedian.ms)} | ${fmt(r.hollowMedian.tokens)} | ${tier} | ${fmt(r.playwrightMedian.ms)} | ${fmt(r.playwrightMedian.tokens)} | ${fmt(f?.firecrawlMedian.ms)} | ${fmt(f?.firecrawlMedian.tokens)} |\n`;
}
md += `
## Act results (single run each; Firecrawl is read-only, N/A)

| Task | hollow | Playwright | Firecrawl |
|---|---|---|---|
`;
for (const r of act.act) {
  const h = r.hollow.ok ? `${r.hollow.ms} ms` : `FAIL: ${r.hollow.error || 'verification failed'}`;
  const p = r.playwright.ok ? `${r.playwright.ms} ms` : `FAIL: ${r.playwright.error || 'verification failed'}`;
  md += `| ${r.name} | ${h} | ${p} | N/A (read-only) |\n`;
}
md += `
Act history, honestly: the first act run scored hollow 2/5. One failure
was session not found because hollow's configured Redis instance was
dead and sessions lived in per-instance memory. The other two were code
bugs found by this benchmark: a filled value never appeared in the map
(fill set the value property, which outerHTML does not serialize, and
the map showed no field values), and the books.toscrape Travel link
rendered blank because its label is wrapped in a strong tag and text
extraction only read direct text nodes. Redis was replaced with a live
Upstash instance, both bugs were fixed, and the act tasks were rerun
live on ${act.meta.date.slice(0, 10)}: hollow ${act.act.filter(r => r.hollow.ok).length}/${act.act.length},
Playwright ${act.act.filter(r => r.playwright.ok).length}/${act.act.length}. Perceive numbers above are from the
original run and were not rerun.

## Methodology

Perceive task: given a URL, return a representation an agent can act on.

- hollow: POST ${live.meta.hollowUrl}/api/perceive with
  includeDomDelta false. Output measured is the gdgMap string. Actionable
  count is numbered element IDs in the map.
- Playwright: local headless Chromium (playwright-core, chromium headless
  shell), viewport 1280x800, goto with waitUntil domcontentloaded, then
  body ariaSnapshot(). That is the same accessibility snapshot Playwright
  MCP returns from browser_snapshot, so it stands in for Playwright MCP
  without the MCP transport overhead. Actionable count is link, button,
  textbox and similar roles in the snapshot.
- Firecrawl: POST https://api.firecrawl.dev/v2/scrape, formats markdown,
  ${fc.meta.mode}. Output measured is the markdown. Actionable count is
  markdown links, which is not equivalent to actable elements: Firecrawl
  output cannot be clicked or filled. It is a reading representation.

Tokens counted with gpt-tokenizer, cl100k_base encoding, on the exact
output string each system returns to an agent. Latency is wall clock from
request start to full response, median of ${live.meta.runs} runs per task.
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
`;
fs.writeFileSync(path.join(__dirname, 'BENCHMARK.md'), md);

let csv = 'task,type,url,system,run,ok,ms,tokens,actionable,tier,confidence,error\n';
for (const r of live.perceive) for (const sys of ['hollow', 'playwright'])
  r[sys].forEach((x, i) => { csv += [r.name, r.type, r.url, sys, i + 1, x.ok, x.ms ?? '', x.tokens ?? '', x.actionable ?? '', x.tier ?? '', x.confidence ?? '', JSON.stringify(x.error ?? '')].join(',') + '\n'; });
for (const r of fc.perceive) r.firecrawl.forEach((x, i) => {
  csv += [r.name, r.type, r.url, 'firecrawl', i + 1, x.ok, x.ms ?? '', x.tokens ?? '', x.actionable ?? '', '', '', JSON.stringify(x.error ?? '')].join(',') + '\n'; });
fs.writeFileSync(path.join(__dirname, 'results.csv'), csv);
console.log('headline hollow', H, 'playwright', P, 'firecrawl', F);
console.log('wrote BENCHMARK.md and results.csv');

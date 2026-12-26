#!/usr/bin/env node
/**
 * hollow vs Playwright (MCP-equivalent aria snapshot) vs Firecrawl benchmark.
 *
 * Perceive task = given a URL, return a representation an agent can act on.
 *   hollow:     POST /api/perceive {url, includeDomDelta:false} -> gdgMap
 *   playwright: goto (domcontentloaded) + body ariaSnapshot()
 *               (the same snapshot Playwright MCP's browser_snapshot returns)
 *   firecrawl:  POST https://api.firecrawl.dev/v2/scrape {url, formats:['markdown']}
 *               (read-only; requires FIRECRAWL_API_KEY, skipped honestly without one)
 *
 * Act tasks run for hollow and playwright only. Firecrawl is read-only: N/A.
 *
 * Usage:
 *   node bench.js                 # hollow live + playwright (+ firecrawl if key)
 *   HOLLOW_URL=http://localhost:3100 node bench.js --label local
 *   RUNS=3 node bench.js          # repetitions per task (median reported)
 *
 * Hollow live is rate limited to 10 perceive/min/IP, so live runs pace
 * requests. Set PACE_MS=0 for local hollow.
 */
const fs = require('fs');
const path = require('path');
const { encode } = require('gpt-tokenizer'); // cl100k_base
const { startProxy } = require('./proxy');

const HOLLOW_URL = process.env.HOLLOW_URL || 'https://hollow-tan-omega.vercel.app';
const LABEL = process.argv.includes('--label') ? process.argv[process.argv.indexOf('--label') + 1]
  : (HOLLOW_URL.includes('localhost') ? 'local' : 'live');
const RUNS = Number(process.env.RUNS || 3);
const PACE_MS = Number(process.env.PACE_MS ?? (HOLLOW_URL.includes('localhost') ? 0 : 6500));
const FIRECRAWL_KEY = process.env.FIRECRAWL_API_KEY || '';
const FIRECRAWL_ON = process.env.FIRECRAWL === '1' || !!FIRECRAWL_KEY; // keyless tier works, capped per IP/day

const PERCEIVE_TASKS = [
  ['text', 'Hacker News', 'https://news.ycombinator.com/'],
  ['text', 'Wikipedia article', 'https://en.wikipedia.org/wiki/Artificial_intelligence'],
  ['table', 'Wikipedia population table', 'https://en.wikipedia.org/wiki/List_of_countries_and_dependencies_by_population'],
  ['spa', 'react.dev', 'https://react.dev/'],
  ['news', 'BBC News', 'https://www.bbc.com/news'],
  ['form', 'GitHub login', 'https://github.com/login'],
  ['blog', 'overreacted.io', 'https://overreacted.io/'],
  ['simple', 'example.com', 'https://example.com/'],
  ['docs', 'MDN JavaScript', 'https://developer.mozilla.org/en-US/docs/Web/JavaScript'],
  ['docs', 'Next.js docs', 'https://nextjs.org/docs'],
  ['ecommerce', 'books.toscrape product', 'https://books.toscrape.com/catalogue/a-light-in-the-attic_1000/index.html'],
  ['listing', 'quotes.toscrape', 'https://quotes.toscrape.com/'],
  ['marketing', 'python.org', 'https://www.python.org/'],
  ['marketing', 'nodejs.org', 'https://nodejs.org/en'],
  ['marketing', 'vercel.com', 'https://vercel.com/'],
  ['pricing', 'Stripe pricing', 'https://stripe.com/pricing'],
  ['form', 'httpbin form', 'https://httpbin.org/forms/post'],
  ['portal', 'wikipedia.org', 'https://www.wikipedia.org/'],
];

// act: find target in representation, act, verify. hollowFind receives gdgMap
// text and returns elementId; playwright uses role/text locators.
const ACT_TASKS = [
  { name: 'wikipedia.org click English', url: 'https://www.wikipedia.org/',
    hollowFind: (m) => idFor(m, /English/),
    pw: async (p) => { await p.getByRole('link', { name: /english/i }).first().click(); },
    verifyText: /wikipedia|main page/i },
  { name: 'HN click new', url: 'https://news.ycombinator.com/',
    hollowFind: (m) => idFor(m, /\bnew\b/),
    pw: async (p) => { await p.getByRole('link', { name: 'new', exact: true }).first().click(); },
    verifyText: /Hacker News/i },
  { name: 'quotes.toscrape click Login', url: 'https://quotes.toscrape.com/',
    hollowFind: (m) => idFor(m, /Login/),
    pw: async (p) => { await p.getByRole('link', { name: 'Login' }).click(); },
    verifyText: /login|username/i },
  { name: 'GitHub login fill username', url: 'https://github.com/login', fill: 'benchmark-user',
    hollowFind: (m) => idFor(m, /input:(text|email)/i),
    pw: async (p) => { await p.getByLabel(/username or email/i).fill('benchmark-user'); },
    verifyText: /benchmark-user|sign in|username/i },
  { name: 'books.toscrape click Travel category', url: 'https://books.toscrape.com/',
    hollowFind: (m) => idFor(m, /Travel/),
    pw: async (p) => { await p.getByRole('link', { name: 'Travel', exact: true }).click(); },
    verifyText: /travel/i },
];

function idFor(map, re) {
  for (const line of map.split('\n')) {
    const m = line.match(/\[(\d+)\]/);
    if (m && re.test(line)) return Number(m[1]);
  }
  return null;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tokens = (s) => encode(s || '').length;
const median = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : null; };

async function hollowPerceive(url) {
  const t = Date.now();
  const res = await fetch(`${HOLLOW_URL}/api/perceive`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url, includeDomDelta: false }),
    signal: AbortSignal.timeout(70000),
  });
  const data = await res.json().catch(() => ({}));
  const ms = Date.now() - t;
  const map = data.gdgMap || '';
  const actionable = (map.match(/\[\d+\]/g) || []).length;
  return { ms, ok: res.ok && map.length > 0 && actionable > 0, status: res.status,
    tier: data.tier || null, confidence: data.confidence ?? null,
    chars: map.length, tokens: tokens(map), actionable,
    sessionId: data.sessionId || null, map,
    error: data.error || (res.ok ? null : `HTTP ${res.status}`) };
}

async function firecrawlPerceive(url) {
  const t = Date.now();
  const res = await fetch('https://api.firecrawl.dev/v2/scrape', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(FIRECRAWL_KEY ? { Authorization: `Bearer ${FIRECRAWL_KEY}` } : {}) },
    body: JSON.stringify({ url, formats: ['markdown'] }),
    signal: AbortSignal.timeout(70000),
  });
  const data = await res.json().catch(() => ({}));
  const ms = Date.now() - t;
  const md = data?.data?.markdown || '';
  const links = (md.match(/\[[^\]]*\]\([^)]+\)/g) || []).length;
  return { ms, ok: res.ok && md.length > 0, status: res.status, chars: md.length,
    tokens: tokens(md), actionable: links, error: data?.error || (res.ok ? null : `HTTP ${res.status}`) };
}

async function main() {
  const results = { meta: { date: new Date().toISOString(), hollowUrl: HOLLOW_URL, label: LABEL,
    runs: RUNS, tokenizer: 'gpt-tokenizer cl100k_base', firecrawl: FIRECRAWL_ON ? (FIRECRAWL_KEY ? 'run with key' : 'run keyless') : 'skipped',
    node: process.version, platform: process.platform + ' ' + process.arch },
    perceive: [], act: [], coldStart: {} };

  // Playwright setup (browser launch = cold start, reported separately)
  const { chromium } = require('playwright-core');
  const px = await startProxy();
  let t = Date.now();
  const browser = await chromium.launch({ args: ['--no-sandbox'] });
  results.coldStart.playwrightBrowserLaunchMs = Date.now() - t;
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 },
    ignoreHTTPSErrors: true, ...(px ? { proxy: { server: `http://127.0.0.1:${px.port}` } } : {}) });
  const page = await ctx.newPage();

  async function pwPerceive(url) {
    const t0 = Date.now();
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
    const aria = await page.locator('body').ariaSnapshot();
    const ms = Date.now() - t0;
    const actionable = (aria.match(/- (link|button|textbox|checkbox|radio|combobox|searchbox|switch|tab|menuitem)/g) || []).length;
    return { ms, ok: aria.length > 0 && actionable > 0, chars: aria.length,
      tokens: tokens(aria), actionable, error: null };
  }

  for (const [type, name, url] of (process.env.ACT_ONLY ? [] : PERCEIVE_TASKS)) {
    const row = { type, name, url, hollow: [], playwright: [], firecrawl: [] };
    for (let i = 0; i < RUNS; i++) {
      try { const r = await hollowPerceive(url); delete r.map; delete r.sessionId; row.hollow.push(r); }
      catch (e) { row.hollow.push({ ok: false, error: String(e.message || e).slice(0, 200) }); }
      if (PACE_MS) await sleep(PACE_MS);
      try { row.playwright.push(await pwPerceive(url)); }
      catch (e) { row.playwright.push({ ok: false, error: String(e.message || e).split('\n')[0].slice(0, 200) }); }
      if (FIRECRAWL_ON) {
        try { row.firecrawl.push(await firecrawlPerceive(url)); }
        catch (e) { row.firecrawl.push({ ok: false, error: String(e.message || e).slice(0, 200) }); }
      }
    }
    for (const sys of ['hollow', 'playwright', 'firecrawl']) {
      const okRuns = row[sys].filter((r) => r.ok);
      row[sys + 'Median'] = okRuns.length ? {
        ms: median(okRuns.map((r) => r.ms)), tokens: median(okRuns.map((r) => r.tokens)),
        actionable: median(okRuns.map((r) => r.actionable)),
        success: `${okRuns.length}/${row[sys].length}`,
      } : { success: `0/${row[sys].length}` };
    }
    results.perceive.push(row);
    console.log(name, '| hollow', row.hollowMedian.ms ?? 'FAIL', 'ms', row.hollowMedian.tokens ?? '-', 'tok',
      '| pw', row.playwrightMedian.ms ?? 'FAIL', 'ms', row.playwrightMedian.tokens ?? '-', 'tok',
      FIRECRAWL_ON ? `| fc ${row.firecrawlMedian.ms ?? 'FAIL'} ms ${row.firecrawlMedian.tokens ?? '-'} tok` : '');
  }

  // Act tasks: one run each (stateful)
  for (const task of (process.env.PERCEIVE_ONLY ? [] : ACT_TASKS)) {
    const row = { name: task.name, url: task.url, firecrawl: 'N/A (read-only)' };
    try {
      const before = await hollowPerceive(task.url);
      if (PACE_MS) await sleep(PACE_MS);
      const id = task.hollowFind(before.map || '');
      if (!id) throw new Error('target element not found in gdgMap');
      const t0 = Date.now();
      const action = task.fill ? { type: 'fill', elementId: id, value: task.fill }
        : { type: 'click', elementId: id };
      const res = await fetch(`${HOLLOW_URL}/api/act`, { method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: before.sessionId, action, includeDomDelta: false }),
        signal: AbortSignal.timeout(70000) });
      const data = await res.json().catch(() => ({}));
      const map = data.gdgMap || '';
      row.hollow = { ok: res.ok && task.verifyText.test(map), ms: Date.now() - t0,
        perceiveMs: before.ms, tier: data.tier || null, error: data.error || null };
    } catch (e) { row.hollow = { ok: false, error: String(e.message || e).slice(0, 200) }; }
    try {
      await page.goto(task.url, { waitUntil: 'domcontentloaded', timeout: 45000 });
      const t0 = Date.now();
      await task.pw(page);
      await page.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {});
      const aria = await page.locator('body').ariaSnapshot();
      row.playwright = { ok: task.verifyText.test(aria) || task.verifyText.test(page.url()),
        ms: Date.now() - t0, finalUrl: page.url(), error: null };
    } catch (e) { row.playwright = { ok: false, error: String(e.message || e).split('\n')[0].slice(0, 200) }; }
    results.act.push(row);
    console.log('ACT', task.name, '| hollow', row.hollow.ok ? row.hollow.ms + 'ms' : 'FAIL ' + row.hollow.error,
      '| pw', row.playwright.ok ? row.playwright.ms + 'ms' : 'FAIL ' + row.playwright.error);
  }

  await browser.close(); if (px) px.close();
  const out = path.join(__dirname, `results-${LABEL}.json`);
  fs.writeFileSync(out, JSON.stringify(results, null, 2));
  console.log('wrote', out);
}
main().catch((e) => { console.error(e); process.exit(1); });

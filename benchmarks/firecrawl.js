// Firecrawl-only perceive run (keyless tier or FIRECRAWL_API_KEY).
// Writes results-firecrawl.json with same task list as bench.js.
const fs = require('fs'); const path = require('path');
const { encode } = require('gpt-tokenizer');
const TASKS = [
  ['text','Hacker News','https://news.ycombinator.com/'],
  ['text','Wikipedia article','https://en.wikipedia.org/wiki/Artificial_intelligence'],
  ['table','Wikipedia population table','https://en.wikipedia.org/wiki/List_of_countries_and_dependencies_by_population'],
  ['spa','react.dev','https://react.dev/'],
  ['news','BBC News','https://www.bbc.com/news'],
  ['form','GitHub login','https://github.com/login'],
  ['blog','overreacted.io','https://overreacted.io/'],
  ['simple','example.com','https://example.com/'],
  ['docs','MDN JavaScript','https://developer.mozilla.org/en-US/docs/Web/JavaScript'],
  ['docs','Next.js docs','https://nextjs.org/docs'],
  ['ecommerce','books.toscrape product','https://books.toscrape.com/catalogue/a-light-in-the-attic_1000/index.html'],
  ['listing','quotes.toscrape','https://quotes.toscrape.com/'],
  ['marketing','python.org','https://www.python.org/'],
  ['marketing','nodejs.org','https://nodejs.org/en'],
  ['marketing','vercel.com','https://vercel.com/'],
  ['pricing','Stripe pricing','https://stripe.com/pricing'],
  ['form','httpbin form','https://httpbin.org/forms/post'],
  ['portal','wikipedia.org','https://www.wikipedia.org/'],
];
const RUNS = Number(process.env.RUNS || 3);
const KEY = process.env.FIRECRAWL_API_KEY || '';
const median = (a) => { const s=[...a].sort((x,y)=>x-y); return s.length?s[Math.floor(s.length/2)]:null; };
(async () => {
  const out = { meta: { date: new Date().toISOString(), mode: KEY ? 'api key' : 'keyless tier',
    endpoint: 'https://api.firecrawl.dev/v2/scrape', runs: RUNS, tokenizer: 'gpt-tokenizer cl100k_base' }, perceive: [] };
  for (const [type, name, url] of TASKS) {
    const runs = [];
    for (let i = 0; i < RUNS; i++) {
      const t = Date.now();
      try {
        const res = await fetch('https://api.firecrawl.dev/v2/scrape', { method: 'POST',
          headers: { 'Content-Type': 'application/json', ...(KEY ? { Authorization: `Bearer ${KEY}` } : {}) },
          body: JSON.stringify({ url, formats: ['markdown'] }), signal: AbortSignal.timeout(70000) });
        const data = await res.json().catch(() => ({}));
        const md = data?.data?.markdown || '';
        runs.push({ ms: Date.now() - t, ok: res.ok && md.length > 0, status: res.status,
          chars: md.length, tokens: encode(md).length,
          actionable: (md.match(/\[[^\]]*\]\([^)]+\)/g) || []).length,
          error: data?.error || (res.ok ? null : `HTTP ${res.status}`) });
      } catch (e) { runs.push({ ok: false, error: String(e.message || e).slice(0, 200) }); }
    }
    const ok = runs.filter(r => r.ok);
    const med = ok.length ? { ms: median(ok.map(r=>r.ms)), tokens: median(ok.map(r=>r.tokens)),
      actionable: median(ok.map(r=>r.actionable)), success: `${ok.length}/${runs.length}` }
      : { success: `0/${runs.length}` };
    out.perceive.push({ type, name, url, firecrawl: runs, firecrawlMedian: med });
    console.log(name, '| fc', med.ms ?? 'FAIL', 'ms', med.tokens ?? '-', 'tok', med.success,
      ok.length ? '' : JSON.stringify(runs[0]));
  }
  fs.writeFileSync(path.join(__dirname, 'results-firecrawl.json'), JSON.stringify(out, null, 2));
  console.log('wrote results-firecrawl.json');
})();

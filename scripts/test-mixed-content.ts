/**
 * Mixed-content text extraction: direct text beside inline element
 * children, and small inline leaves, must survive into the map.
 * Regression shape: a quote span rendered, its byline span wrapping
 * a small element rendered as an empty shell, author lost. Same for
 * a tags div wrapping href-less anchors, and direct text in a
 * paragraph that also holds a link.
 *
 * Run: npm run test:mixed-content
 */

delete process.env.UPSTASH_REDIS_REST_URL;
delete process.env.UPSTASH_REDIS_REST_TOKEN;
delete process.env.REDIS_URL;
process.env.HOLLOW_ALLOW_PRIVATE_HOSTS = '1';
process.env.VERCEL = '1';
for (const k of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy',
  'ALL_PROXY', 'all_proxy', 'NODE_USE_ENV_PROXY']) delete process.env[k];

import { perceiveCore } from '../lib/hollow/pipeline';

let passed = 0;
let failed = 0;
function check(label: string, cond: boolean, detail = '') {
  if (cond) { passed++; console.log(`  ok ${label}`); }
  else { failed++; console.log(`  FAIL ${label}${detail ? `, ${detail}` : ''}`); }
}
const count = (haystack: string, needle: string) =>
  haystack.split(needle).length - 1;

async function main() {
  const quotes = Array.from({ length: 10 }, (_, i) => `
    <div class="quote">
      <span class="text">Quote number ${i} with enough words to read.</span>
      <span>by <small class="author">Author ${i}</small></span>
      <div class="tags">Tags: <a class="tag">alpha${i}</a> <a class="tag">beta${i}</a></div>
    </div>`).join('');
  const html = `<html><head><title>Quotes</title></head><body>
    <h1><a href="/">Quotes</a></h1>
    ${quotes}
    <div class="quote">
      <span class="text">A quote with an about link.</span>
      <span>by <small>Linked Author</small> <a href="/about">(about)</a></span>
    </div>
    <p class="muted">Quotes by: <a href="https://example.com">Example Source</a></p>
    <span>Visible <small style="display:none">Hidden Name</small> tail</span>
    <div><span>${'Long inline sentence that keeps going. '.repeat(12)}</span>
    <small>Trailing Attribution</small></div>
    <div><div><div><div><div><form><div><div><label>Username</label><input name="u"></div><div></div><div><span></span></div><button>Log in</button></div></form></div></div></div></div></div>
    </body></html>`;

  const r = await perceiveCore({ html, url: 'https://example.com/quotes', includeDomDelta: false });
  const map = r.gdgMap;
  console.log(map.slice(0, 3000));

  for (let i = 0; i < 10; i++) {
    check(`quote ${i} present`, map.includes(`Quote number ${i}`));
    check(`author ${i} present exactly once`,
      count(map, `Author ${i}`) === 1, `count=${count(map, `Author ${i}`)}`);
    check(`tags ${i} present`, map.includes(`alpha${i}`) && map.includes(`beta${i}`));
  }
  check('byline renders as one ordered line',
    /span "by Author 0"/.test(map), map.slice(0, 1200));
  check('tags render with direct text',
    /div "Tags: alpha0 beta0"/.test(map), map.slice(0, 1200));
  check('author beside actionable link survives',
    map.includes('Linked Author') && map.includes('(about)'), map.slice(-1200));
  check('direct text beside link survives',
    map.includes('Quotes by:') && map.includes('Example Source'), map.slice(-1200));
  check('hidden inline leaf does not leak',
    !map.includes('Hidden Name'), map.slice(-1200));
  check('long inline subtree still surfaces attribution',
    map.includes('Trailing Attribution'), map.slice(-1200));
  check('div soup collapsed, no generic div headers', !/^\s*\[div/m.test(map), map.slice(-1500));
  check('form structure preserved', map.includes('[form'));
  check('actionable inside soup surfaced', map.includes('Log in') && map.includes('name:u'));
  check('map size sane', map.length < 8000, `len=${map.length}`);

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch(err => { console.error(err); process.exit(1); });

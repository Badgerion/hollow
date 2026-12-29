/**
 * Act latency: timing breakdown on every act, quiescence settle
 * instead of waiting on every page timer, JS-disabled checkpoint
 * re-reads that do not burn a settle window, and the act budget.
 *
 * Run: npm run test:act-latency
 */
delete process.env.UPSTASH_REDIS_REST_URL;
delete process.env.UPSTASH_REDIS_REST_TOKEN;
delete process.env.REDIS_URL;
process.env.HOLLOW_ALLOW_PRIVATE_HOSTS = '1';
process.env.VERCEL = '1';
for (const k of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy',
  'ALL_PROXY', 'all_proxy', 'NODE_USE_ENV_PROXY']) delete process.env[k];

import { perceiveCore } from '../lib/hollow/pipeline';
import { performAct, ACT_BUDGET_MS, type ActTimings } from '../lib/hollow/act';
import { buildDOM } from '../lib/hollow/dom';

let passed = 0;
let failed = 0;
function check(label: string, cond: boolean, detail = '') {
  if (cond) { passed++; console.log(`  ok ${label}`); }
  else { failed++; console.log(`  FAIL ${label}${detail ? `, ${detail}` : ''}`); }
}
function idFor(map: string, pattern: RegExp): number {
  const m = map.match(pattern);
  return m ? Number(m[1]) : -1;
}

async function main() {
  // A. JS-disabled checkpoint re-read pays no settle window.
  const t0 = Date.now();
  const reread = await buildDOM(
    '<html><body><button>Hi</button><script>window.x=1</script></body></html>',
    'https://example.com/', { externalResources: 'none', disableJavaScriptEvaluation: true });
  const rereadMs = Date.now() - t0;
  reread.window.happyDOM.close();
  check('A checkpoint re-read jsWait near zero', reread.timings.jsWaitMs < 150,
    `jsWait=${reread.timings.jsWaitMs}`);
  check('A checkpoint re-read fast', rereadMs < 1000, `${rereadMs}ms`);

  // B. Page with perpetual timers/beacon churn: fill must not wait
  // on them, and must carry the timing breakdown within budget.
  const html = `<html><head><title>Form</title></head><body>
    <label for="name">Name</label><input id="name" type="text">
    <button id="slow">Save</button>
    <button id="delayed">Delayed save</button>
    <div id="msg" role="status"></div>
    <script>
      setInterval(() => { document.title = 'tick ' + Date.now(); }, 300);
      setTimeout(() => {}, 30000);
      document.getElementById('slow').addEventListener('click', () => {
        document.getElementById('msg').textContent = 'Saved now';
      });
      document.getElementById('delayed').addEventListener('click', () => {
        setTimeout(() => {
          document.getElementById('msg').textContent = 'Saved after delay';
        }, 500);
      });
    </script></body></html>`;
  const p0 = await perceiveCore({ html, url: 'https://example.com/form' });
  const nameId = idFor(p0.gdgMap, /\[(\d+)\] input:text/);
  const slowId = idFor(p0.gdgMap, /\[(\d+)\] button "Save"/);
  const delayedId = idFor(p0.gdgMap, /\[(\d+)\] button "Delayed save"/);
  check('B ids resolved', [nameId, slowId, delayedId].every(i => i > 0), p0.gdgMap.slice(0, 500));

  const fillStart = Date.now();
  const fill = await performAct(p0.sessionId, { type: 'fill', elementId: nameId, value: 'Ada' });
  const fillMs = Date.now() - fillStart;
  const ft = fill.payload.actTimings as ActTimings;
  check('B fill committed', (fill.payload.outcome as { committed: boolean }).committed === true);
  check('B fill does not wait on page timers', fillMs < 3000, `${fillMs}ms`);
  check('B actTimings breakdown present',
    !!ft && ft.loadMs >= 0 && ft.rebuildMs >= 0 && ft.dispatchMs >= 0 &&
    ft.postPerceiveMs >= 0 && ft.totalMs >= fillMs - 500,
    JSON.stringify(ft));
  check('B budget fields', ft.budgetMs === ACT_BUDGET_MS && ft.budgetExceeded === false,
    JSON.stringify(ft));

  // C. Click with immediate render on a timer-churning page.
  const clickStart = Date.now();
  const click = await performAct(p0.sessionId, { type: 'click', elementId: slowId });
  const clickMs = Date.now() - clickStart;
  check('C click committed', (click.payload.outcome as { committed: boolean }).committed === true,
    JSON.stringify(click.payload.outcome));
  check('C click settle bounded', clickMs < 4000, `${clickMs}ms`);

  // D. Click whose render lands 500ms later, no network: grace
  // window must still catch it as committed.
  const delayed = await performAct(p0.sessionId, { type: 'click', elementId: delayedId });
  check('D delayed render committed',
    (delayed.payload.outcome as { committed: boolean }).committed === true,
    JSON.stringify(delayed.payload.outcome));
  check('D delayed text in map',
    String(delayed.payload.gdgMap).includes('Saved after delay'));

  // E. Search-style act: click renders a progressbar, results land
  // after the ordinary 2.5s settle cap. Busy-aware settle must wait
  // for the indicator to clear instead of checkpointing the spinner.
  const searchHtml = `<html><head><title>Search</title></head><body>
    <button id="go">Search</button><div id="out"></div>
    <script>
      document.getElementById('go').addEventListener('click', () => {
        document.getElementById('out').innerHTML =
          '<div role="progressbar" aria-label="Loading results"></div>';
        setTimeout(() => {
          document.getElementById('out').innerHTML =
            '<div role="status">Result price 472</div>';
        }, 3500);
      });
    </script></body></html>`;
  const p1 = await perceiveCore({ html: searchHtml, url: 'https://example.com/search' });
  const goId = idFor(p1.gdgMap, /\[(\d+)\] button "Search"/);
  const searchStart = Date.now();
  const search = await performAct(p1.sessionId, { type: 'click', elementId: goId });
  const searchMs = Date.now() - searchStart;
  check('E busy settle waits past ordinary cap', searchMs >= 3000, `${searchMs}ms`);
  check('E results in map, not spinner',
    String(search.payload.gdgMap).includes('Result price 472'),
    String(search.payload.gdgMap).slice(0, 400));

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
main().catch(err => { console.error(err); process.exit(1); });

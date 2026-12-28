/**
 * Keeper-held live pages: repeat acts dispatch on the retained
 * live document (JS state survives, scripts do not re-execute),
 * expiry/version/isolation/eviction fall back to rebuild honestly,
 * outcome and actTimings.execution say which path served the act.
 *
 * Run: npm run test:keeper-live
 */
delete process.env.UPSTASH_REDIS_REST_URL;
delete process.env.UPSTASH_REDIS_REST_TOKEN;
delete process.env.REDIS_URL;
process.env.HOLLOW_ALLOW_PRIVATE_HOSTS = '1';
process.env.VERCEL = '1';
for (const k of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy',
  'ALL_PROXY', 'all_proxy', 'NODE_USE_ENV_PROXY']) delete process.env[k];

import { perceiveCore } from '../lib/hollow/pipeline';
import { performAct, type ActTimings } from '../lib/hollow/act';
import {
  retainLivePage, acquireLivePage, invalidateLivePage, liveKeeperStats,
  hashString, hashJson,
} from '../lib/hollow/live-keeper';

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
const timings = (r: { payload: Record<string, unknown> }) =>
  r.payload.actTimings as ActTimings;
const committed = (r: { payload: Record<string, unknown> }) =>
  (r.payload.outcome as { committed: boolean }).committed === true;

async function main() {
  // A. JS state survives repeat acts; script runs once.
  const htmlA = `<html><head><title>Counter</title></head><body>
    <button id="inc">Increment</button><div id="msg" role="status">runs=0 count=0</div>
    <script>
      window.__runs = (window.__runs || 0) + 1;
      let count = 0;
      const render = () => {
        document.getElementById('msg').textContent =
          'runs=' + window.__runs + ' count=' + count;
      };
      document.getElementById('inc').addEventListener('click', () => { count++; render(); });
      render();
    </script></body></html>`;
  const a0 = await perceiveCore({ html: htmlA, url: 'https://example.com/counter' });
  const incId = idFor(a0.gdgMap, /\[(\d+)\] button "Increment"/);
  const a1 = await performAct(a0.sessionId, { type: 'click', elementId: incId });
  check('A first act rebuilt', timings(a1).execution === 'rebuilt',
    JSON.stringify(timings(a1)));
  check('A first act committed count=1',
    committed(a1) && String(a1.payload.gdgMap).includes('count=1'));
  const a2 = await performAct(a0.sessionId, { type: 'click', elementId: incId });
  check('A second act keeper-live', timings(a2).execution === 'keeper-live' &&
    timings(a2).keeperHit === true && timings(a2).rebuildMs === 0,
    JSON.stringify(timings(a2)));
  check('A JS state survived, script not re-run',
    committed(a2) && String(a2.payload.gdgMap).includes('runs=1 count=2'),
    String(a2.payload.gdgMap).slice(0, 400));
  check('A payload execution field', a2.payload.execution === 'keeper-live');

  // B. Widget selection in one act, submit in the next: the
  // JS-held choice carries across acts on the keeper path.
  const htmlB = `<html><head><title>Seats</title></head><body>
    <button id="seat">Seat A1</button><button id="go">Confirm</button>
    <div id="msg" role="status">chosen none</div>
    <script>
      let chosen = 'none';
      document.getElementById('seat').addEventListener('click', () => {
        chosen = 'A1';
        document.getElementById('msg').textContent = 'picked A1';
      });
      document.getElementById('go').addEventListener('click', () => {
        document.getElementById('msg').textContent = 'confirmed ' + chosen;
      });
    </script></body></html>`;
  const b0 = await perceiveCore({ html: htmlB, url: 'https://example.com/seats' });
  const seatId = idFor(b0.gdgMap, /\[(\d+)\] button "Seat A1"/);
  const goId = idFor(b0.gdgMap, /\[(\d+)\] button "Confirm"/);
  await performAct(b0.sessionId, { type: 'click', elementId: seatId });
  const b2 = await performAct(b0.sessionId, { type: 'click', elementId: goId });
  check('B cross-act JS choice committed',
    timings(b2).execution === 'keeper-live' && committed(b2) &&
    String(b2.payload.gdgMap).includes('confirmed A1'),
    String(b2.payload.gdgMap).slice(0, 400));

  // C. Re-perceive bumps version without changing the page: hash
  // match keeps the live page. A changed checkpoint discards it.
  await perceiveCore({ sessionId: a0.sessionId });
  const c1 = await performAct(a0.sessionId, { type: 'click', elementId: incId });
  check('C re-perceive hash match still keeper-live',
    timings(c1).execution === 'keeper-live' &&
    String(c1.payload.gdgMap).includes('count=3'),
    JSON.stringify(timings(c1)));
  const changed = await perceiveCore({
    html: htmlA.replace('Increment', 'Increment now'),
    url: 'https://example.com/counter', sessionId: a0.sessionId,
  });
  const inc2Id = idFor(changed.gdgMap, /\[(\d+)\] button "Increment now"/);
  const c2 = await performAct(a0.sessionId, { type: 'click', elementId: inc2Id });
  check('C changed checkpoint discards keeper, rebuilt',
    timings(c2).execution === 'rebuilt', JSON.stringify(timings(c2)));

  // D. Expiry falls back to rebuild.
  process.env.HOLLOW_KEEPER_TTL_SECONDS = '1';
  const d0 = await perceiveCore({ html: htmlA, url: 'https://example.com/expiry' });
  const dInc = idFor(d0.gdgMap, /\[(\d+)\] button "Increment"/);
  await performAct(d0.sessionId, { type: 'click', elementId: dInc });
  await new Promise(r => setTimeout(r, 1200));
  process.env.HOLLOW_KEEPER_TTL_SECONDS = '180';
  const d2 = await performAct(d0.sessionId, { type: 'click', elementId: dInc });
  check('D expired keeper rebuilt', timings(d2).execution === 'rebuilt',
    JSON.stringify(timings(d2)));

  // E. Isolation: a different profile/tab key never hits another
  // key's live page, even for the same session checkpoint.
  const e0 = await perceiveCore({ html: htmlA, url: 'https://example.com/iso' });
  const eInc = idFor(e0.gdgMap, /\[(\d+)\] button "Increment"/);
  await performAct(e0.sessionId, { type: 'click', elementId: eInc },
    undefined, undefined, { keeperKey: 'profile:A:tab:1' });
  const e2 = await performAct(e0.sessionId, { type: 'click', elementId: eInc },
    undefined, undefined, { keeperKey: 'profile:B:tab:2' });
  check('E other profile/tab key rebuilt, no leakage',
    timings(e2).execution === 'rebuilt', JSON.stringify(timings(e2)));

  // F. Eviction cap: held pages never exceed the max, oldest goes.
  process.env.HOLLOW_KEEPER_MAX_PAGES = '2';
  const sessions: string[] = [];
  for (let i = 0; i < 3; i++) {
    const p = await perceiveCore({ html: htmlA, url: `https://example.com/evict${i}` });
    const id = idFor(p.gdgMap, /\[(\d+)\] button "Increment"/);
    await performAct(p.sessionId, { type: 'click', elementId: id });
    sessions.push(p.sessionId);
  }
  check('F held pages capped', liveKeeperStats().held <= 2,
    JSON.stringify(liveKeeperStats()));
  const fId = 1;
  const fAgain = await performAct(sessions[0], { type: 'click', elementId: fId });
  check('F evicted page rebuilt', timings(fAgain).execution === 'rebuilt',
    JSON.stringify(timings(fAgain)));
  delete process.env.HOLLOW_KEEPER_MAX_PAGES;

  // G. Navigation mismatch and invalidation tear down the window.
  let closes = 0;
  const fakeDom = {
    window: { happyDOM: { close: () => { closes++; } } },
  } as never;
  retainLivePage({
    key: 'test:nav', sessionId: 's1', url: 'https://example.com/a',
    version: 3, htmlHash: hashString('x'), storageHash: null,
    settingsHash: null, dom: fakeDom, jsErrorsReported: 0, bytes: 10,
  });
  const navMiss = acquireLivePage('test:nav', {
    sessionId: 's1', url: 'https://example.com/b', version: 3,
    htmlHash: hashString('x'), storageHash: null, settingsHash: null,
  });
  check('G url mismatch discards and tears down',
    navMiss.entry === null && navMiss.missReason === 'url-mismatch' && closes === 1 && !liveKeeperStats().keys.includes('test:nav'));
  retainLivePage({
    key: 'test:inv', sessionId: 's1', url: 'https://example.com/a',
    version: 3, htmlHash: hashString('x'), storageHash: null,
    settingsHash: null, dom: fakeDom, jsErrorsReported: 0, bytes: 10,
  });
  invalidateLivePage('test:inv');
  check('G invalidate tears down', closes === 2);

  // H. Concurrent acts on one tab serialize on the live document.
  const h0 = await perceiveCore({ html: htmlA, url: 'https://example.com/race' });
  const hInc = idFor(h0.gdgMap, /\[(\d+)\] button "Increment"/);
  await performAct(h0.sessionId, { type: 'click', elementId: hInc });
  const [h1, h2] = await Promise.all([
    performAct(h0.sessionId, { type: 'click', elementId: hInc }),
    performAct(h0.sessionId, { type: 'click', elementId: hInc }),
  ]);
  check('H concurrent acts both committed keeper-live',
    committed(h1) && committed(h2) &&
    timings(h1).execution === 'keeper-live' &&
    timings(h2).execution === 'keeper-live');
  check('H serialized count reached 3',
    String(h2.payload.gdgMap).includes('count=3'),
    String(h2.payload.gdgMap).slice(0, 400));

  // I. Storage/settings hashes are key-order canonical.
  check('I hashJson key order canonical',
    hashJson({ local: { b: '2', a: '1' }, session: {} }) ===
    hashJson({ session: {}, local: { a: '1', b: '2' } }));

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
main().catch(err => { console.error(err); process.exit(1); });

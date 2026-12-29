/**
 * Selective interaction replay: journal classification, compaction,
 * presence grading, and reconstruction across forced keeper loss.
 * Headline invariant: reconstruction succeeds with zero duplicate
 * server effects. Nothing here touches a real service; cart,
 * upload, and submit fixtures are a local server.
 *
 * Run: npm run test:replay
 */
delete process.env.UPSTASH_REDIS_REST_URL;
delete process.env.UPSTASH_REDIS_REST_TOKEN;
delete process.env.REDIS_URL;
process.env.HOLLOW_ALLOW_PRIVATE_HOSTS = '1';
process.env.VERCEL = '1';
for (const k of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy',
  'ALL_PROXY', 'all_proxy', 'NODE_USE_ENV_PROXY']) delete process.env[k];

import { createServer, type Server } from 'http';
import { perceiveCore } from '../lib/hollow/pipeline';
import { performAct, performActSequence, reconstructSession } from '../lib/hollow/act';
import { loadSession } from '../lib/hollow/session';
import { invalidateLivePage } from '../lib/hollow/live-keeper';
import {
  appendJournal, buildJournalEntry, classifyReplay, gradePresence, observedMutations,
  planReconstruction, resolveReplayClass, resolveReplayTarget,
  templatePath, type JournalEntry,
} from '../lib/hollow/journal';
import type { ReconstructionReport } from '../lib/hollow/journal';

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
const recon = (r: { payload: Record<string, unknown> }) =>
  r.payload.reconstruction as ReconstructionReport | undefined;
const bare = (sessionId: string) => sessionId.replace(/^sess:/, '');
const loseKeeper = (sessionId: string) =>
  invalidateLivePage(`session:${bare(sessionId)}`);
async function journalOf(sessionId: string) {
  const session = await loadSession(bare(sessionId));
  return session?.journal;
}

function unitTests() {
  console.log('unit: classification');
  const committed = {
    status: 'committed' as const, committed: true, action: 'click',
    evidenceGrade: 'strong' as const, evidenceReasons: [], evidence: {},
  };
  check('click no mutation is pure-local',
    classifyReplay({ action: { type: 'click' }, outcome: committed, mutations: [], navigated: false, formSubmitted: false }).class === 'pure-local');
  check('click with mutation is server-reconcile',
    classifyReplay({ action: { type: 'click' }, outcome: committed, mutations: [{ method: 'POST', path: '/cart' }], navigated: false, formSubmitted: false }).class === 'server-reconcile');
  check('submit is never',
    classifyReplay({ action: { type: 'submit' }, outcome: committed, mutations: [], navigated: false, formSubmitted: false }).class === 'never');
  check('semantic payment label is never',
    classifyReplay({ action: { type: 'click' }, outcome: committed, mutations: [], navigated: false, formSubmitted: false, targetLabel: 'Pay now' }).class === 'never');
  check('weak click is unknown',
    classifyReplay({ action: { type: 'click' }, outcome: { ...committed, committed: false, status: 'unknown', evidenceGrade: 'weak' }, mutations: [], navigated: false, formSubmitted: false }).class === 'unknown');
  check('password fill is unknown',
    classifyReplay({ action: { type: 'fill', value: 'secret' }, outcome: committed, mutations: [], navigated: false, formSubmitted: false, inputType: 'password' }).class === 'unknown');
  check('plain fill is restorative',
    classifyReplay({ action: { type: 'fill', value: 'Ada' }, outcome: committed, mutations: [], navigated: false, formSubmitted: false, inputType: 'text' }).class === 'restorative');
  check('combobox fill is pure-local',
    classifyReplay({ action: { type: 'fill', value: 'Vic' }, outcome: committed, mutations: [], navigated: false, formSubmitted: false, isCombobox: true }).class === 'pure-local');
  check('upload is server-reconcile',
    classifyReplay({ action: { type: 'set-file', fileIds: ['f1'] }, outcome: committed, mutations: [], navigated: false, formSubmitted: false, uploadStatus: 'verified' }).class === 'server-reconcile');
  check('enter key is unknown',
    classifyReplay({ action: { type: 'key', key: 'Enter' }, outcome: committed, mutations: [], navigated: false, formSubmitted: false }).class === 'unknown');
  // Telemetry POSTs are not server state: a fill firing a log
  // beacon must not classify server-reconcile.
  const tele = observedMutations('https://example.com/flights', [
    { method: 'POST', url: 'https://example.com/log', status: 200, via: 'fetch' as const, route: 'fetch' as const, at: 0 },
    { method: 'POST', url: 'https://example.com/analytics/collect', status: 200, via: 'fetch' as const, route: 'fetch' as const, at: 0 },
  ]);
  check('telemetry excluded from mutations', tele.mutations.length === 0,
    JSON.stringify(tele));
  const real = observedMutations('https://example.com/flights', [
    { method: 'POST', url: 'https://example.com/log', status: 200, via: 'fetch' as const, route: 'fetch' as const, at: 0 },
    { method: 'POST', url: 'https://example.com/cart/add', status: 200, via: 'fetch' as const, route: 'fetch' as const, at: 0 },
    { method: 'POST', url: 'https://example.com/catalog/search', status: 200, via: 'fetch' as const, route: 'fetch' as const, at: 0 },
  ]);
  check('state mutations kept, catalog not telemetry', real.mutations.length === 2,
    JSON.stringify(real));
  check('combobox fill with suggest RPC stays pure-local',
    classifyReplay({ action: { type: 'fill', value: 'Vic' }, outcome: committed, mutations: [{ method: 'POST', path: '/rpc/suggest' }], navigated: false, formSubmitted: false, isCombobox: true }).class === 'pure-local');
  check('plain fill with autosave stays restorative',
    classifyReplay({ action: { type: 'fill', value: 'Ada' }, outcome: committed, mutations: [{ method: 'POST', path: '/draft' }], navigated: false, formSubmitted: false, inputType: 'text' }).class === 'restorative');

  console.log('unit: override and templating');
  check('override upward accepted',
    resolveReplayClass('pure-local', 'never').class === 'never');
  const down = resolveReplayClass('server-reconcile', 'pure-local');
  check('override downward rejected', down.class === 'server-reconcile' && down.downwardRejected);
  check('mutation path templated, query stripped',
    templatePath('https://example.com/cart/12345/items?token=secret') === '/cart/:id/items');
  check('uuid path templated',
    templatePath('https://example.com/x/123e4567-e89b-12d3-a456-426614174000') === '/x/:id');

  console.log('unit: compaction and plan');
  const entry = (over: Partial<JournalEntry>): JournalEntry => ({
    seq: 0, at: new Date().toISOString(), kind: 'act',
    page: { url: 'https://example.com/a', checkpointVersion: 1 },
    action: { type: 'click' }, preconditions: [], expected: {},
    observed: { outcomeStatus: 'committed', evidenceGrade: 'strong', evidenceReasons: [], sameOriginMutations: [], crossOriginBeacons: 0, navigated: false },
    replay: { class: 'pure-local', basis: 'test', expectedResult: 'x' },
    ...over,
  });
  const fp = (text: string) => ({
    tag: 'input', type: 'text', role: '', id: '', name: 'n', ariaLabel: '',
    href: '', text: '', label: text, placeholder: '', path: 'body:nth(1) > input:nth(1)',
  });
  let journal = appendJournal(undefined, [
    entry({ action: { type: 'fill', value: 'one', targetFingerprint: fp('Name') },
      replay: { class: 'restorative', basis: 't', expectedResult: 'x' } }),
    entry({ action: { type: 'fill', value: 'two', targetFingerprint: fp('Name') },
      replay: { class: 'restorative', basis: 't', expectedResult: 'x' } }),
  ]);
  check('later fill supersedes earlier',
    journal.entries.length === 1 && journal.entries[0].action.value === 'two');
  journal = appendJournal(journal, [
    entry({ action: { type: 'click' },
      replay: { class: 'server-reconcile', basis: 't', expectedResult: 'x' } }),
    entry({ kind: 'navigation', action: { type: 'navigate', url: 'https://example.com/b' },
      observed: { outcomeStatus: 'navigated', evidenceGrade: 'strong', evidenceReasons: [], sameOriginMutations: [], crossOriginBeacons: 0, navigated: true } }),
  ]);
  check('navigation keeps carried server-reconcile only',
    journal.entries.length === 2 &&
    journal.entries[0].carried === true &&
    journal.entries[1].kind === 'navigation',
    JSON.stringify(journal.entries.map(e => [e.kind, e.replay.class, e.carried])));
  const barrierJournal = appendJournal(undefined, [
    entry({}),
    entry({ kind: 'barrier', replay: { class: 'never', basis: 't', expectedResult: 'x' } }),
  ]);
  const plan = planReconstruction(barrierJournal);
  check('same-page barrier keeps prior step, plan stops at barrier',
    plan.steps.length === 1 && plan.barrierSeq !== null);
  const many = appendJournal(undefined,
    Array.from({ length: 130 }, () => entry({})));
  check('bounds cap entries and flag truncation',
    many.entries.length <= 100 && many.truncated === true);
  const protectedJournal = appendJournal(undefined,
    Array.from({ length: 105 }, () => entry({
      kind: 'barrier', replay: { class: 'never', basis: 't', expectedResult: 'x' },
    })));
  check('barrier entries never silently dropped',
    protectedJournal.entries.length === 105 && protectedJournal.truncated === true);

  console.log('unit: presence and ambiguity');
  const cartEntry = entry({
    replay: { class: 'server-reconcile', basis: 't', expectedResult: 'x' },
    expected: { statusAdded: ['Cart, contains 1 item'] },
  });
  check('presence present strong',
    gradePresence(cartEntry, { statusLabels: ['Cart, contains 1 item'], text: '', chipLabels: [] }).verdict === 'present');
  check('presence absent on contradictory label',
    gradePresence(cartEntry, { statusLabels: ['Cart, empty'], text: '', chipLabels: [] }).verdict === 'absent');
  check('presence indeterminate without evidence',
    gradePresence(cartEntry, { statusLabels: [], text: 'hello', chipLabels: [] }).verdict === 'indeterminate');
  check('presence indeterminate when fresh load failed',
    gradePresence(cartEntry, null).verdict === 'indeterminate');
  const btn = (path: string) => ({
    tag: 'button', type: '', role: '', id: '', name: '', ariaLabel: '',
    href: '', text: 'Add', label: 'Add', placeholder: '', path,
  });
  const resolution = resolveReplayTarget(
    btn('body:nth(1) > button:nth(1)'),
    [btn('body:nth(1) > button:nth(1)'), btn('body:nth(1) > button:nth(2)')]);
  check('identical buttons are ambiguous', resolution.ambiguous === true);

  const built = buildJournalEntry({
    action: { type: 'fill', elementId: 1, value: 'hunter2' },
    pageUrl: 'https://example.com/login',
    checkpointVersion: 2,
    inputType: 'password',
    navigated: false,
    formSubmitted: false,
    network: [{ method: 'POST', url: 'https://example.com/login?token=abc', via: 'fetch', route: 'fetch', status: 200, at: 0 }],
  });
  check('password never journaled, mutation path clean',
    !JSON.stringify(built).includes('hunter2') &&
    !JSON.stringify(built).includes('token=abc'));
}

const seatHtml = `<html><head><title>Seats</title></head><body>
  <button id="seat" aria-pressed="false">Seat A1</button>
  <button id="go">Confirm seat</button>
  <div id="msg" role="status">chosen none</div>
  <script>
    let chosen = 'none';
    const seat = document.getElementById('seat');
    seat.addEventListener('click', () => {
      chosen = chosen === 'A1' ? 'none' : 'A1';
      seat.setAttribute('aria-pressed', chosen === 'A1' ? 'true' : 'false');
      document.getElementById('msg').textContent =
        chosen === 'A1' ? 'picked A1' : 'chosen none';
    });
    document.getElementById('go').addEventListener('click', () => {
      document.getElementById('msg').textContent = 'confirmed ' + chosen;
    });
  </script></body></html>`;

async function seatTests() {
  console.log('integration: seat selection across keeper loss');
  const p0 = await perceiveCore({ html: seatHtml, url: 'https://example.com/seats' });
  const seatId = idFor(p0.gdgMap, /\[(\d+)\] button "Seat A1"/);
  const goId = idFor(p0.gdgMap, /\[(\d+)\] button "Confirm seat"/);
  await performAct(p0.sessionId, { type: 'click', elementId: seatId });
  const journal = await journalOf(p0.sessionId);
  check('journal recorded pure-local seat click',
    journal?.entries.length === 1 &&
    journal.entries[0].replay.class === 'pure-local' &&
    journal.entries[0].action.targetFingerprint?.label === 'Seat A1',
    JSON.stringify(journal?.entries.map(e => e.replay)));
  loseKeeper(p0.sessionId);
  const a2 = await performAct(p0.sessionId, { type: 'click', elementId: goId });
  check('reconstruction complete on keeper miss',
    recon(a2)?.status === 'complete' && recon(a2)?.replayed === 1,
    JSON.stringify(recon(a2)));
  check('JS-held selection survived to submit',
    String(a2.payload.gdgMap).includes('confirmed A1'));

  console.log('integration: reconstruct false control');
  const c0 = await perceiveCore({ html: seatHtml, url: 'https://example.com/seats-control' });
  const cSeat = idFor(c0.gdgMap, /\[(\d+)\] button "Seat A1"/);
  const cGo = idFor(c0.gdgMap, /\[(\d+)\] button "Confirm seat"/);
  await performAct(c0.sessionId, { type: 'click', elementId: cSeat });
  loseKeeper(c0.sessionId);
  const c2 = await performAct(c0.sessionId, { type: 'click', elementId: cGo },
    undefined, undefined, { reconstruct: false });
  check('without reconstruction selection is lost (control)',
    String(c2.payload.gdgMap).includes('confirmed none') &&
    recon(c2) === undefined);

  console.log('integration: version mismatch aborts');
  const v0 = await perceiveCore({ html: seatHtml, url: 'https://example.com/seats-version' });
  const vSeat = idFor(v0.gdgMap, /\[(\d+)\] button "Seat A1"/);
  const v1 = await performAct(v0.sessionId, { type: 'click', elementId: vSeat });
  let conflict = false;
  try {
    await reconstructSession(v0.sessionId, (v1.payload.stateVersion as number) + 5);
  } catch (err) {
    conflict = (err as { code?: string }).code === 'session_version_conflict';
  }
  check('expectedVersion mismatch aborts reconstruction', conflict);

  console.log('integration: override upward to barrier');
  const o0 = await perceiveCore({ html: seatHtml, url: 'https://example.com/seats-override' });
  const oSeat = idFor(o0.gdgMap, /\[(\d+)\] button "Seat A1"/);
  await performAct(o0.sessionId,
    { type: 'click', elementId: oSeat, replayClass: 'never' });
  const oJournal = await journalOf(o0.sessionId);
  check('agent override upward journaled as barrier',
    oJournal?.entries[0].kind === 'barrier' &&
    oJournal.entries[0].replay.class === 'never');
  loseKeeper(o0.sessionId);
  const o2 = await reconstructSession(o0.sessionId);
  check('barrier reconstruction replays nothing',
    recon(o2)?.status === 'barrier' && recon(o2)?.replayed === 0,
    JSON.stringify(recon(o2)));

  console.log('integration: downward override rejected');
  const d0 = await perceiveCore({ html: seatHtml, url: 'https://example.com/seats-down' });
  const dGo = idFor(d0.gdgMap, /\[(\d+)\] button "Confirm seat"/);
  const d1 = await performAct(d0.sessionId,
    { type: 'submit', elementId: dGo, replayClass: 'pure-local' });
  check('submit with pure-local override is 400', d1.status === 400,
    JSON.stringify(d1.payload));
}

async function dropdownAndFillTests() {
  console.log('integration: custom dropdown pick across keeper loss');
  const html = `<html><head><title>Pick</title></head><body>
    <button id="open" aria-expanded="false">Choose colour</button>
    <div id="list" role="listbox"></div>
    <button id="go">Confirm colour</button>
    <div id="msg" role="status">colour none</div>
    <script>
      let colour = 'none';
      const open = document.getElementById('open');
      const list = document.getElementById('list');
      open.addEventListener('click', () => {
        const expanded = open.getAttribute('aria-expanded') === 'true';
        open.setAttribute('aria-expanded', expanded ? 'false' : 'true');
        list.innerHTML = expanded ? '' :
          '<button role="option" aria-selected="false" id="opt-red">Red</button>' +
          '<button role="option" aria-selected="false" id="opt-blue">Blue</button>';
        if (!expanded) {
          document.getElementById('opt-red').addEventListener('click', (e) => {
            colour = 'Red';
            e.target.setAttribute('aria-selected', 'true');
            document.getElementById('msg').textContent = 'picked Red';
          });
        }
      });
      document.getElementById('go').addEventListener('click', () => {
        document.getElementById('msg').textContent = 'confirmed ' + colour;
      });
    </script></body></html>`;
  const p0 = await perceiveCore({ html, url: 'https://example.com/pick' });
  const openId = idFor(p0.gdgMap, /\[(\d+)\] button "Choose colour"/);
  const a1 = await performAct(p0.sessionId, { type: 'click', elementId: openId });
  const redId = idFor(String(a1.payload.gdgMap), /\[(\d+)\] [^\n]*"Red"/);
  check('dropdown opened with option id', redId > 0, String(a1.payload.gdgMap).slice(0, 300));
  const a2 = await performAct(p0.sessionId, { type: 'click', elementId: redId });
  check('option pick ran on keeper path',
    a2.payload.execution === 'keeper-live' &&
    String(a2.payload.gdgMap).includes('picked Red'),
    `${a2.payload.execution} ${JSON.stringify(a2.payload.outcome)}`);
  const goId = idFor(String(a2.payload.gdgMap), /\[(\d+)\] button "Confirm colour"/);
  loseKeeper(p0.sessionId);
  const a3 = await performAct(p0.sessionId, { type: 'click', elementId: goId });
  check('dropdown reconstruction complete',
    recon(a3)?.status === 'complete', JSON.stringify(recon(a3)));
  check('dropdown JS choice survived',
    String(a3.payload.gdgMap).includes('confirmed Red'),
    `${JSON.stringify(a3.payload.outcome)} ${String(a3.payload.gdgMap).slice(0, 400)}`);

  console.log('integration: restorative fill and sequence journal');
  const formHtml = `<html><head><title>Form</title></head><body>
    <label for="name">Name</label><input id="name" name="name" type="text">
    <button id="save">Save draft</button>
    <div id="msg" role="status">unsaved</div>
    <script>
      document.getElementById('save').addEventListener('click', () => {
        document.getElementById('msg').textContent =
          'saved ' + document.getElementById('name').value;
      });
    </script></body></html>`;
  const f0 = await perceiveCore({ html: formHtml, url: 'https://example.com/form' });
  const nameId = idFor(f0.gdgMap, /\[(\d+)\] input[^\n]*"Name"/) ||
    idFor(f0.gdgMap, /\[(\d+)\][^\n]*Name/);
  const saveId = idFor(f0.gdgMap, /\[(\d+)\] button "Save draft"/);
  const seq = await performActSequence(f0.sessionId, [
    { type: 'fill', elementId: nameId, value: 'Ada' },
  ]);
  check('fill act ok', seq.status === 200, JSON.stringify(seq.payload).slice(0, 200));
  const fJournal = await journalOf(f0.sessionId);
  check('fill journaled restorative',
    fJournal?.entries[0].replay.class === 'restorative');
  loseKeeper(f0.sessionId);
  const f2 = await performAct(f0.sessionId, { type: 'click', elementId: saveId });
  check('restorative reconstruction satisfied or replayed',
    recon(f2)?.status === 'complete' &&
    ((recon(f2)?.skippedSatisfied ?? 0) + (recon(f2)?.replayed ?? 0)) >= 1,
    JSON.stringify(recon(f2)));
  check('filled value survived keeper loss',
    String(f2.payload.gdgMap).includes('saved Ada'));

  console.log('integration: ambiguous target stops');
  const ambHtml = `<html><head><title>Amb</title></head><body>
    <button>Add</button><button>Add</button>
    <div id="msg" role="status">none</div>
    <script>
      document.querySelectorAll('button').forEach((b, i) => {
        b.addEventListener('click', () => {
          document.getElementById('msg').textContent = 'added ' + i;
        });
      });
    </script></body></html>`;
  const m0 = await perceiveCore({ html: ambHtml, url: 'https://example.com/amb' });
  const addId = idFor(m0.gdgMap, /\[(\d+)\] button "Add"/);
  await performAct(m0.sessionId, { type: 'click', elementId: addId });
  loseKeeper(m0.sessionId);
  const m2 = await reconstructSession(m0.sessionId);
  check('ambiguous reconstruction partial, no guess',
    recon(m2)?.status === 'partial' &&
    recon(m2)?.replayed === 0 &&
    String(recon(m2)?.stopReason).includes('ambiguous'),
    JSON.stringify(recon(m2)));

  console.log('integration: password journal');
  const pwHtml = `<html><head><title>Login</title></head><body>
    <label for="pw">Password</label><input id="pw" name="pw" type="password">
    </body></html>`;
  const w0 = await perceiveCore({ html: pwHtml, url: 'https://example.com/login' });
  const pwId = idFor(w0.gdgMap, /\[(\d+)\][^\n]*Password/);
  await performAct(w0.sessionId, { type: 'fill', elementId: pwId, value: 'hunter2' });
  const wJournal = await journalOf(w0.sessionId);
  check('password value absent from journal',
    !!wJournal && !JSON.stringify(wJournal).includes('hunter2') &&
    wJournal.entries[0].replay.class === 'unknown');
  loseKeeper(w0.sessionId);
  const w2 = await reconstructSession(w0.sessionId);
  check('password entry unreconstructed, partial honest',
    recon(w2)?.status === 'partial' &&
    recon(w2)?.steps[0].outcome === 'unreconstructed',
    JSON.stringify(recon(w2)));
}

async function serverTests() {
  let cartQty = 0;
  let cartPosts = 0;
  let uploads: string[] = [];
  let uploadPosts = 0;
  let submitPosts = 0;
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const send = (body: string, type = 'text/html') => {
      res.writeHead(200, { 'Content-Type': type });
      res.end(body);
    };
    if (url.pathname === '/cart-page') {
      const label = cartQty > 0 ? `Cart, contains ${cartQty} item` : 'Cart, empty';
      send(`<html><head><title>Shop</title></head><body>
        <a href="/cart-page" aria-label="${label}">${label}</a>
        <button id="add">Add to cart</button>
        <div id="msg" role="status">${label}</div>
        <script>
          document.getElementById('add').addEventListener('click', async () => {
            const r = await fetch('/api/cart', { method: 'POST' });
            const data = await r.json();
            const label = 'Cart, contains ' + data.qty + ' item';
            document.getElementById('msg').textContent = label;
            document.querySelector('a').setAttribute('aria-label', label);
          });
        </script></body></html>`);
      return;
    }
    if (url.pathname === '/api/cart' && req.method === 'POST') {
      cartQty++;
      cartPosts++;
      send(JSON.stringify({ qty: cartQty }), 'application/json');
      return;
    }
    if (url.pathname === '/clear-cart') {
      cartQty = 0;
      send('cleared', 'text/plain');
      return;
    }
    if (url.pathname === '/upload-page') {
      const list = uploads.length
        ? uploads.map(u => `<div>${u}</div>`).join('')
        : '<div>No files uploaded</div>';
      send(`<html><head><title>Upload</title></head><body>
        <label for="file">Resume</label><input id="file" type="file">
        <div id="list">${list}</div>
        <div id="msg" role="status">${uploads.length ? 'uploaded ' + uploads[0] : 'no upload yet'}</div>
        <script>
          document.getElementById('file').addEventListener('change', async (e) => {
            const name = e.target.files[0] ? e.target.files[0].name : '';
            if (!name) return;
            await fetch('/api/upload?name=' + encodeURIComponent(name), { method: 'POST' });
            document.getElementById('msg').textContent = 'uploaded ' + name;
            document.getElementById('list').innerHTML = '<div>' + name + '</div>';
          });
        </script></body></html>`);
      return;
    }
    if (url.pathname === '/api/upload' && req.method === 'POST') {
      uploads.push(url.searchParams.get('name') ?? 'file');
      uploadPosts++;
      send(JSON.stringify({ ok: true }), 'application/json');
      return;
    }
    if (url.pathname === '/clear-uploads') {
      uploads = [];
      send('cleared', 'text/plain');
      return;
    }
    if (url.pathname === '/submit-page') {
      send(`<html><head><title>Apply</title></head><body>
        <form method="POST" action="/api/submit">
          <label for="name">Name</label><input id="name" name="name" value="Ada">
          <button id="send" type="submit">Submit application</button>
        </form></body></html>`);
      return;
    }
    if (url.pathname === '/api/submit' && req.method === 'POST') {
      submitPosts++;
      let body = '';
      req.on('data', c => { body += c; });
      req.on('end', () => send(
        '<html><head><title>Done</title></head><body><h1>Application received</h1></body></html>'));
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    console.log('integration: cart server-reconcile, zero duplicates');
    const p0 = await perceiveCore({ url: `${base}/cart-page` });
    const addId = idFor(p0.gdgMap, /\[(\d+)\] button "Add to cart"/);
    await performAct(p0.sessionId, { type: 'click', elementId: addId });
    check('cart add posted once, qty 1', cartPosts === 1 && cartQty === 1,
      `posts=${cartPosts} qty=${cartQty}`);
    const cJournal = await journalOf(p0.sessionId);
    check('cart add journaled server-reconcile',
      cJournal?.entries[0].replay.class === 'server-reconcile' &&
      cJournal.entries[0].observed.sameOriginMutations[0]?.path === '/api/cart',
      JSON.stringify(cJournal?.entries[0]?.replay));
    loseKeeper(p0.sessionId);
    const r1 = await reconstructSession(p0.sessionId);
    check('presence present skips replay',
      recon(r1)?.reconciledPresent === 1 && recon(r1)?.replayed === 0,
      JSON.stringify(recon(r1)));
    check('zero duplicate cart posts', cartPosts === 1 && cartQty === 1);
    await fetch(`${base}/clear-cart`);
    loseKeeper(p0.sessionId);
    const r2 = await reconstructSession(p0.sessionId);
    check('presence absent replays add',
      recon(r2)?.replayed === 1 && cartQty === 1 && cartPosts === 2,
      `${JSON.stringify(recon(r2))} qty=${cartQty} posts=${cartPosts}`);

    console.log('integration: upload presence, zero duplicates');
    const u0 = await perceiveCore({ url: `${base}/upload-page` });
    const fileId = idFor(u0.gdgMap, /\[(\d+)\][^\n]*Resume/);
    const files = {
      'vault-1': {
        filename: 'resume.pdf', contentType: 'application/pdf',
        bytes: Buffer.from('%PDF-test'),
      },
    };
    await performAct(u0.sessionId,
      { type: 'set-file', elementId: fileId, fileId: 'vault-1' },
      undefined, undefined, { files });
    check('upload posted once', uploadPosts === 1 && uploads[0] === 'resume.pdf',
      `posts=${uploadPosts} uploads=${uploads}`);
    const uJournal = await journalOf(u0.sessionId);
    check('upload journaled server-reconcile with filename only',
      uJournal?.entries[0].replay.class === 'server-reconcile' &&
      uJournal.entries[0].action.filenames?.[0] === 'resume.pdf' &&
      !JSON.stringify(uJournal).includes('%PDF'));
    loseKeeper(u0.sessionId);
    const ur1 = await reconstructSession(u0.sessionId, undefined, { files });
    check('upload present skips replay, zero duplicates',
      recon(ur1)?.reconciledPresent === 1 && uploadPosts === 1,
      `${JSON.stringify(recon(ur1))} posts=${uploadPosts}`);
    await fetch(`${base}/clear-uploads`);
    loseKeeper(u0.sessionId);
    const ur2 = await reconstructSession(u0.sessionId, undefined, { files });
    check('upload absent replays once',
      recon(ur2)?.replayed === 1 && uploadPosts === 2 &&
      uploads[0] === 'resume.pdf',
      `${JSON.stringify(recon(ur2))} posts=${uploadPosts}`);

    console.log('integration: submit barrier, zero duplicates');
    const s0 = await perceiveCore({ url: `${base}/submit-page` });
    const sendId = idFor(s0.gdgMap, /\[(\d+)\] button "Submit application"/);
    await performAct(s0.sessionId, { type: 'click', elementId: sendId });
    check('submit posted once', submitPosts === 1, `posts=${submitPosts}`);
    const sJournal = await journalOf(s0.sessionId);
    check('submit journaled barrier never',
      sJournal?.entries.some(e => e.kind === 'barrier' && e.replay.class === 'never') === true,
      JSON.stringify(sJournal?.entries.map(e => [e.kind, e.replay.class])));
    loseKeeper(s0.sessionId);
    const sr = await reconstructSession(s0.sessionId);
    check('barrier reconstruction never resubmits',
      recon(sr)?.status === 'barrier' && recon(sr)?.replayed === 0 &&
      submitPosts === 1,
      `${JSON.stringify(recon(sr))} posts=${submitPosts}`);
  } finally {
    server.close();
  }
}

async function main() {
  unitTests();
  await seatTests();
  await dropdownAndFillTests();
  await serverTests();
  console.log(`\nreplay: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().then(() => process.exit(0)).catch(err => {
  console.error(err);
  process.exit(1);
});

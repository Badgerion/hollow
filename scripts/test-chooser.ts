/**
 * File chooser event model + multi-file tests.
 * Clicking a file input (directly, through a label, or through a
 * custom button creating a hidden input) opens a pending chooser on
 * the tab; resolve attaches vault files, cancel fires the cancel
 * event. Disabled inputs never emit. Multi-file: fileIds arrays,
 * multiple enforcement, replace and clear semantics, lastModified
 * preserved. Local fixture server only. Run: npm run test:chooser
 */

delete process.env.KV_REST_API_URL;
delete process.env.KV_REST_API_TOKEN;
delete process.env.UPSTASH_REDIS_REST_URL;
delete process.env.UPSTASH_REDIS_REST_TOKEN;
delete process.env.REDIS_URL;
process.env.HOLLOW_ALLOW_PRIVATE_HOSTS = '1';
process.env.VERCEL = '1';

import { createServer } from 'http';
import { createHash } from 'crypto';

let passed = 0;
let failed = 0;
function check(label: string, cond: boolean, detail = '') {
  if (cond) { passed++; console.log(`  ok ${label}`); }
  else { failed++; console.log(`  FAIL ${label}${detail ? `, ${detail}` : ''}`); }
}

async function main() {
  const b = await import('../lib/hollow/browser');
  const { saveSession, newSession } = await import('../lib/hollow/session');
  const { tabAct, resolveTabChooser } = await import('../lib/hollow/tab-runtime');

  const hits: { method: string; url: string; body: string }[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', c => chunks.push(c as Buffer));
    req.on('end', () => {
      hits.push({
        method: req.method ?? '', url: req.url ?? '',
        body: Buffer.concat(chunks).toString('latin1'),
      });
      if ((req.url ?? '').startsWith('/form-docs')) {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end(`<html><body><form method="POST" enctype="multipart/form-data" action="${base}/form-docs"><input type="file" name="docs" multiple><button type="submit">Send</button></form><p>submitted</p></body></html>`);
        return;
      }
      res.writeHead(200, {
        'content-type': 'application/json',
        'access-control-allow-origin': '*',
        'access-control-allow-headers': '*',
        'access-control-allow-methods': '*',
      });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;
  // base is read by the fixture handler at request time

  const profile = await b.createProfile({});
  const LM = 1700000000000;
  for (const [id, filename, text] of [
    ['file-a', 'a.txt', 'alpha bytes'],
    ['file-b', 'b.txt', 'bravo bytes'],
    ['file-c', 'c.txt', 'charlie bytes'],
  ] as const) {
    const bytes = Buffer.from(text);
    await b.recordVaultFile(profile, {
      id, filename, contentType: 'text/plain', bytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      at: Date.now(), lastModified: LM,
    }, bytes);
  }

  async function makeTab(html: string, url = `${base}/page`) {
    const tab = await b.createTab(profile.profileId, {
      url, capabilities: { upload: true, download: true },
    });
    await saveSession({ ...newSession(tab.tabId, url, html), version: 0 });
    return tab;
  }
  type Outcome = { status?: string; mechanism?: string; fileIds?: string[];
    failure?: { code: string; node: string } };
  const outcomeOf = (payload: Record<string, unknown>) => payload.uploadOutcome as Outcome | undefined;
  const chooserOf = (payload: Record<string, unknown>) =>
    payload.fileChooser as { chooserId?: string; elementId?: number; multiple?: boolean;
      accept?: string | null; capture?: string | null; pending?: boolean } | undefined;

  console.log('1 single input: click opens pending chooser, resolve attaches');
  const singleTab = await makeTab(`<html><body>
    <input type="file" id="f" accept=".txt"><p id="s">idle</p>
    <script>document.getElementById('f').addEventListener('change', async function(e){
      const fd = new FormData(); fd.append('file', e.target.files[0]);
      const r = await fetch('${base}/up-single', { method: 'POST', body: fd });
      document.getElementById('s').textContent = 'got ' + e.target.files[0].name + ' ' + r.status;
    });</script></body></html>`);
  const click1 = await tabAct(profile, singleTab, { type: 'click', elementId: 1 });
  const chooser1 = chooserOf(click1.payload);
  check('click returns pending fileChooser descriptor', click1.status === 200 &&
    chooser1?.pending === true && chooser1?.elementId === 1 &&
    chooser1?.multiple === false && chooser1?.accept === '.txt' && !!chooser1?.chooserId,
    JSON.stringify(chooser1));
  let tabState = await b.getTab(singleTab.tabId);
  check('pending chooser checkpointed on tab with opened event',
    tabState?.pendingChooser?.chooserId === chooser1?.chooserId &&
    !!tabState?.events.some(e => e.type === 'file-chooser-opened' &&
      (e.data as { multiple?: boolean })?.multiple === false));
  // Pending survives an unrelated act.
  await tabAct(profile, singleTab, { type: 'scroll', y: 100 });
  tabState = await b.getTab(singleTab.tabId);
  check('pending chooser survives across acts', !!tabState?.pendingChooser);
  const resolved1 = await resolveTabChooser(profile, singleTab, { fileIds: ['file-a'] });
  check('resolve attaches and verifies upload', resolved1.status === 200 &&
    outcomeOf(resolved1.payload)?.status === 'verified' &&
    outcomeOf(resolved1.payload)?.fileIds?.join() === 'file-a' &&
    hits.some(h => h.url === '/up-single' && h.body.includes('alpha bytes')),
    JSON.stringify(outcomeOf(resolved1.payload)));
  tabState = await b.getTab(singleTab.tabId);
  check('pending cleared, resolved event, selection recorded as array',
    tabState?.pendingChooser === null &&
    tabState.events.some(e => e.type === 'file-chooser-resolved') &&
    tabState.fileSelections['1']?.join() === 'file-a');
  const noPending = await resolveTabChooser(profile, singleTab, { fileIds: ['file-a'] });
  check('resolve with no pending chooser is structured 409',
    noPending.status === 409 && noPending.payload.code === 'no-pending-chooser');

  console.log('2 multiple input via label: descriptor, multi resolve, lastModified');
  const multiTab = await makeTab(`<html><body>
    <label for="mf" onclick="void 0">Attach documents</label>
    <input type="file" id="mf" multiple accept=".txt" capture="environment"><p id="s">idle</p>
    <script>document.getElementById('mf').addEventListener('change', async function(e){
      const names = Array.from(e.target.files).map(f => f.name + '@' + f.lastModified).join(',');
      const fd = new FormData();
      for (const f of e.target.files) fd.append('docs', f);
      const r = await fetch('${base}/up-multi', { method: 'POST', body: fd });
      document.getElementById('s').textContent = 'files ' + names + ' ' + r.status;
    });</script></body></html>`);
  const click2 = await tabAct(profile, multiTab, { type: 'click', elementId: 1 });
  const chooser2 = chooserOf(click2.payload);
  check('label click opens chooser for the input', click2.status === 200 &&
    chooser2?.pending === true && chooser2?.elementId === 2 &&
    chooser2?.multiple === true && chooser2?.accept === '.txt' &&
    chooser2?.capture === 'environment',
    JSON.stringify(chooser2));
  const resolved2 = await resolveTabChooser(profile, multiTab, { fileIds: ['file-a', 'file-b'] });
  const multiHit = hits.find(h => h.url === '/up-multi');
  check('multi resolve uploads both files', resolved2.status === 200 &&
    outcomeOf(resolved2.payload)?.status === 'verified' &&
    outcomeOf(resolved2.payload)?.fileIds?.join() === 'file-a,file-b' &&
    !!multiHit && multiHit.body.includes('filename="a.txt"') &&
    multiHit.body.includes('filename="b.txt"') &&
    multiHit.body.includes('alpha bytes') && multiHit.body.includes('bravo bytes'),
    JSON.stringify(outcomeOf(resolved2.payload)));
  check('lastModified preserved on constructed Files',
    String(resolved2.payload.gdgMap).includes(`a.txt@${LM}`) &&
    String(resolved2.payload.gdgMap).includes(`b.txt@${LM}`),
    String(resolved2.payload.gdgMap).slice(0, 400));

  console.log('3 single input rejects multiple, then cancel fires cancel event');
  const cancelTab = await makeTab(`<html><body>
    <input type="file" id="f"><p id="s">idle</p>
    <script>
      const f = document.getElementById('f');
      f.addEventListener('cancel', function(){
        document.getElementById('s').textContent = 'chooser cancelled';
      });
      f.addEventListener('change', function(){
        document.getElementById('s').textContent = 'changed ' + f.files.length;
      });
    </script></body></html>`);
  await tabAct(profile, cancelTab, { type: 'click', elementId: 1 });
  const tooMany = await resolveTabChooser(profile, cancelTab, { fileIds: ['file-a', 'file-b'] });
  check('single input rejects two files with structured failure',
    tooMany.status === 422 && outcomeOf(tooMany.payload)?.failure?.code === 'too-many-files',
    JSON.stringify(outcomeOf(tooMany.payload)));
  tabState = await b.getTab(cancelTab.tabId);
  check('pending chooser survives a rejected resolve', !!tabState?.pendingChooser);
  const cancelled = await resolveTabChooser(profile, cancelTab, { cancel: true });
  const cancelInfo = cancelled.payload.chooserCancelled as { cancelEventFired?: boolean } | undefined;
  check('cancel fires cancel event on the input', cancelled.status === 200 &&
    cancelInfo?.cancelEventFired === true &&
    String(cancelled.payload.gdgMap).includes('chooser cancelled'),
    JSON.stringify(cancelInfo));
  tabState = await b.getTab(cancelTab.tabId);
  check('pending cleared with cancelled event',
    tabState?.pendingChooser === null &&
    tabState.events.some(e => e.type === 'file-chooser-cancelled'));

  console.log('4 button-triggered hidden input');
  const btnTab = await makeTab(`<html><body>
    <button id="btn">Attach</button><p id="s">idle</p>
    <script>document.getElementById('btn').addEventListener('click', function(){
      const input = document.createElement('input');
      input.type = 'file'; input.multiple = true; input.style.display = 'none';
      input.addEventListener('change', async function(e){
        const fd = new FormData();
        for (const f of e.target.files) fd.append('docs', f);
        const r = await fetch('${base}/up-button', { method: 'POST', body: fd });
        document.getElementById('s').textContent = 'button got ' + e.target.files.length + ' ' + r.status;
      });
      document.body.appendChild(input);
      input.click();
    });</script></body></html>`);
  const click4 = await tabAct(profile, btnTab, { type: 'click', elementId: 1 });
  const chooser4 = chooserOf(click4.payload);
  check('custom button click opens pending chooser (multiple)',
    click4.status === 200 && chooser4?.pending === true && chooser4?.multiple === true,
    JSON.stringify(chooser4));
  const resolved4 = await resolveTabChooser(profile, btnTab, { fileIds: ['file-a', 'file-c'] });
  check('resolve attaches to the dynamic input across acts',
    resolved4.status === 200 && outcomeOf(resolved4.payload)?.status === 'verified' &&
    hits.some(h => h.url === '/up-button' && h.body.includes('alpha bytes') &&
      h.body.includes('charlie bytes')),
    JSON.stringify(outcomeOf(resolved4.payload)));

  console.log('5 disabled input never emits');
  const disabledTab = await makeTab(`<html><body>
    <input type="file" id="f" disabled><p id="s">idle</p></body></html>`);
  const click5 = await tabAct(profile, disabledTab, { type: 'click', elementId: 1 });
  tabState = await b.getTab(disabledTab.tabId);
  check('disabled click opens no chooser', click5.status === 200 &&
    !chooserOf(click5.payload) && !tabState?.pendingChooser &&
    !tabState?.events.some(e => e.type === 'file-chooser-opened'));

  console.log('6 set-file multi, replace, clear, legacy fileId, form submit');
  const formTab = await makeTab(`<html><body>
    <form method="POST" enctype="multipart/form-data" action="${base}/form-docs">
      <input type="file" name="docs" multiple>
      <button type="submit">Send</button>
    </form></body></html>`);
  const setMulti = await tabAct(profile, formTab, { type: 'set-file', elementId: 1, fileIds: ['file-a', 'file-b'] });
  check('set-file accepts fileIds array', setMulti.status === 200 &&
    outcomeOf(setMulti.payload)?.fileIds?.join() === 'file-a,file-b');
  const submit1 = await tabAct(profile, formTab, { type: 'click', elementId: 2 });
  const formHit1 = hits.filter(h => h.url === '/form-docs').pop();
  check('form submit carries both files', submit1.status === 200 && !!formHit1 &&
    formHit1.body.includes('filename="a.txt"') && formHit1.body.includes('filename="b.txt"'),
    formHit1?.body.slice(0, 300));
  const replace = await tabAct(profile, formTab, { type: 'set-file', elementId: 1, fileIds: ['file-c'] });
  check('re-selection replaces prior selection', replace.status === 200);
  tabState = await b.getTab(formTab.tabId);
  check('selection record replaced', tabState?.fileSelections['1']?.join() === 'file-c');
  await tabAct(profile, formTab, { type: 'click', elementId: 2 });
  const formHit2 = hits.filter(h => h.url === '/form-docs').pop();
  check('submit after replace carries only the new file', !!formHit2 &&
    formHit2.body.includes('filename="c.txt"') && !formHit2.body.includes('filename="a.txt"'));
  const cleared = await tabAct(profile, formTab, { type: 'set-file', elementId: 1, fileIds: [] });
  tabState = await b.getTab(formTab.tabId);
  check('empty fileIds clears selection', cleared.status === 200 &&
    !tabState?.fileSelections['1']);
  const legacy = await tabAct(profile, formTab, { type: 'upload', elementId: 1, fileId: 'file-a' });
  check('legacy single fileId still works', legacy.status === 200 &&
    outcomeOf(legacy.payload)?.fileIds?.join() === 'file-a');
  const singleReject = await tabAct(profile, cancelTab, { type: 'set-file', elementId: 1, fileIds: ['file-a', 'file-b'] });
  check('set-file on single input rejects multiple',
    singleReject.status === 422 &&
    outcomeOf(singleReject.payload)?.failure?.code === 'too-many-files');

  console.log('7 drop-file multiple');
  const dropTab = await makeTab(`<html><body>
    <div id="zone" tabindex="0">Drop here</div><p id="s">idle</p>
    <script>
      const zone = document.getElementById('zone');
      zone.addEventListener('dragover', function(e){ e.preventDefault(); });
      zone.addEventListener('drop', async function(e){
        e.preventDefault();
        const fd = new FormData();
        for (const f of e.dataTransfer.files) fd.append('docs', f);
        const r = await fetch('${base}/up-drop-multi', { method: 'POST', body: fd });
        document.getElementById('s').textContent = 'dropped ' + e.dataTransfer.files.length + ' ' + r.status;
      });
    </script></body></html>`);
  const drop = await tabAct(profile, dropTab, { type: 'drop-file', elementId: 1, fileIds: ['file-a', 'file-b'] });
  check('drop carries multiple files', drop.status === 200 &&
    outcomeOf(drop.payload)?.status === 'verified' &&
    hits.some(h => h.url === '/up-drop-multi' && h.body.includes('alpha bytes') &&
      h.body.includes('bravo bytes')));

  server.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch(err => { console.error(err); process.exit(1); });

export {};

/**
 * Upload mechanisms matrix tests (phase 3, Gb flowchart).
 * 1 native input + multipart, 2 dynamic chooser, 3 drag-drop,
 * 4 React-style delegated uploader, 5 immediate fetch/XHR FormData,
 * 6 presigned PUT, 7 chunked Blob.slice, 8 resumable session
 * checkpoint across acts. Structured failure exits at every node.
 * Local fixture server only. Run: npm run test:uploads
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
  const { tabAct } = await import('../lib/hollow/tab-runtime');

  const hits: { method: string; url: string; body: string; headers: Record<string, string> }[] = [];
  let chunkFailOnce = true;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', c => chunks.push(c as Buffer));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('latin1');
      const headers = Object.fromEntries(
        Object.entries(req.headers).map(([k, v]) => [k, String(v)]));
      hits.push({ method: req.method ?? '', url: req.url ?? '', body, headers });
      const u = new URL(req.url ?? '/', 'http://127.0.0.1');
      res.setHeader('access-control-allow-origin', '*');
      res.setHeader('access-control-allow-headers', '*');
      res.setHeader('access-control-allow-methods', '*');
      if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
      if (u.pathname === '/presign') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ uploadUrl: `/put-target?sig=abc`, uploadId: 'presign-1' }));
      } else if (u.pathname === '/chunk') {
        const idx = Number(u.searchParams.get('chunk'));
        if (idx === 1 && chunkFailOnce) {
          chunkFailOnce = false;
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'chunk store busy' }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, uploadId: headers['x-upload-id'] ?? 'chunk-session-1', chunk: idx }));
      } else if (u.pathname === '/reject') {
        res.writeHead(413, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'too large' }));
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, id: 'srv-1' }));
      }
    });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;

  const profile = await b.createProfile({});
  const fileBytes = Buffer.from('0123456789ABCDEF upload fixture bytes');
  await b.recordVaultFile(profile, {
    id: 'file-1', filename: 'data.txt', contentType: 'text/plain',
    bytes: fileBytes.length,
    sha256: createHash('sha256').update(fileBytes).digest('hex'),
    at: Date.now(),
  }, fileBytes);

  async function makeTab(html: string, url = `${base}/page`) {
    const tab = await b.createTab(profile.profileId, {
      url, capabilities: { upload: true, download: true },
    });
    await saveSession({ ...newSession(tab.tabId, url, html), version: 0 });
    return tab;
  }
  type Outcome = { status?: string; mechanism?: string; failure?: { code: string; node: string };
    network?: { route?: string; uploadSessionId?: string; bytesSent?: number; requests?: unknown[] };
    verification?: { signal: string } };
  const outcomeOf = (payload: Record<string, unknown>) => payload.uploadOutcome as Outcome | undefined;

  console.log('1 native input + immediate fetch FormData (mechanisms 1+5)');
  const nativeTab = await makeTab(`<html><body>
    <input type="file" id="f"><p id="s">idle</p>
    <script>document.getElementById('f').addEventListener('change', async function(e){
      const fd = new FormData(); fd.append('file', e.target.files[0]);
      const r = await fetch('${base}/upload-fetch', { method: 'POST', body: fd });
      document.getElementById('s').textContent = 'uploaded ' + r.status;
    });</script></body></html>`);
  const native = await tabAct(profile, nativeTab, { type: 'upload', elementId: 1, fileId: 'file-1' });
  const nativeOutcome = outcomeOf(native.payload);
  check('native upload verified via fetch multipart', native.status === 200 &&
    nativeOutcome?.status === 'verified' && nativeOutcome?.network?.route === 'multipart',
    JSON.stringify(nativeOutcome));
  check('server received file bytes', hits.some(h => h.url === '/upload-fetch' &&
    h.body.includes('upload fixture bytes') && h.body.includes('filename="data.txt"')));

  console.log('2 dynamic chooser custom button');
  const dynTab = await makeTab(`<html><body>
    <button id="btn">Attach file</button><p id="s">idle</p>
    <script>document.getElementById('btn').addEventListener('click', function(){
      const input = document.createElement('input');
      input.type = 'file'; input.style.display = 'none';
      input.addEventListener('change', async function(e){
        const fd = new FormData(); fd.append('file', e.target.files[0]);
        const r = await fetch('${base}/upload-dynamic', { method: 'POST', body: fd });
        document.getElementById('s').textContent = 'dynamic uploaded ' + r.status;
      });
      document.body.appendChild(input);
      input.click();
    });</script></body></html>`);
  const dyn = await tabAct(profile, dynTab, { type: 'upload', elementId: 1, fileId: 'file-1' });
  const dynOutcome = outcomeOf(dyn.payload);
  check('dynamic chooser intercepted and verified', dyn.status === 200 &&
    dynOutcome?.mechanism === 'dynamic-chooser' && dynOutcome?.status === 'verified',
    JSON.stringify(dynOutcome));

  console.log('3 drag and drop');
  const dropTab = await makeTab(`<html><body>
    <div id="zone" tabindex="0">Drop files here</div><p id="s">idle</p>
    <script>
      const zone = document.getElementById('zone');
      zone.addEventListener('dragover', function(e){ e.preventDefault(); });
      zone.addEventListener('drop', async function(e){
        e.preventDefault();
        const file = e.dataTransfer.files[0];
        const fd = new FormData(); fd.append('file', file);
        const r = await fetch('${base}/upload-drop', { method: 'POST', body: fd });
        document.getElementById('s').textContent = 'dropped ' + file.name + ' ' + r.status;
      });
    </script></body></html>`);
  const drop = await tabAct(profile, dropTab, { type: 'drop-file', elementId: 1, fileId: 'file-1' });
  const dropOutcome = outcomeOf(drop.payload);
  check('drop with DataTransfer verified', drop.status === 200 &&
    dropOutcome?.mechanism === 'drag-drop' && dropOutcome?.status === 'verified',
    JSON.stringify(dropOutcome));

  console.log('4 React-style delegated uploader');
  const reactTab = await makeTab(`<html><body><div id="root">
    <label>Upload <input type="file" id="rf"></label><p id="s">idle</p></div>
    <script>
      // React attaches listeners at the root and relies on bubbling.
      const state = { fileName: null };
      document.getElementById('root').addEventListener('change', async function(e){
        if (e.target.id !== 'rf') return;
        state.fileName = e.target.files[0].name;
        document.getElementById('s').textContent = 'state ' + state.fileName;
        const fd = new FormData(); fd.append('file', e.target.files[0]);
        await fetch('${base}/upload-react', { method: 'POST', body: fd });
      });
    </script></body></html>`);
  const react = await tabAct(profile, reactTab, { type: 'upload', elementId: 1, fileId: 'file-1' });
  check('delegated change reaches root listener, state updates, verified',
    react.status === 200 && outcomeOf(react.payload)?.status === 'verified' &&
    String(react.payload.gdgMap).includes('state data.txt'),
    JSON.stringify(outcomeOf(react.payload)));

  console.log('5 immediate XHR upload');
  const xhrTab = await makeTab(`<html><body>
    <input type="file" id="f"><p id="s">idle</p>
    <script>document.getElementById('f').addEventListener('change', function(e){
      const fd = new FormData(); fd.append('file', e.target.files[0]);
      const xhr = new XMLHttpRequest();
      xhr.open('POST', '${base}/upload-xhr');
      xhr.onload = function(){ document.getElementById('s').textContent = 'xhr ' + xhr.status; };
      xhr.send(fd);
    });</script></body></html>`);
  const xhr = await tabAct(profile, xhrTab, { type: 'upload', elementId: 1, fileId: 'file-1' });
  check('XHR FormData recorded and verified', xhr.status === 200 &&
    outcomeOf(xhr.payload)?.status === 'verified' &&
    hits.some(h => h.url === '/upload-xhr' && h.body.includes('upload fixture')));

  console.log('6 presigned PUT direct cloud upload');
  const putTab = await makeTab(`<html><body>
    <input type="file" id="f"><p id="s">idle</p>
    <script>document.getElementById('f').addEventListener('change', async function(e){
      const file = e.target.files[0];
      const presign = await (await fetch('${base}/presign')).json();
      const r = await fetch('${base}' + presign.uploadUrl, {
        method: 'PUT', body: file, headers: { 'Content-Type': file.type },
      });
      document.getElementById('s').textContent = 'put ' + r.status;
    });</script></body></html>`);
  const put = await tabAct(profile, putTab, { type: 'upload', elementId: 1, fileId: 'file-1' });
  const putOutcome = outcomeOf(put.payload);
  check('presigned PUT route classified and verified', put.status === 200 &&
    putOutcome?.status === 'verified' && putOutcome?.network?.route === 'presigned-put',
    JSON.stringify(putOutcome));
  check('PUT carried raw file bytes', hits.some(h => h.method === 'PUT' &&
    h.url.startsWith('/put-target') && h.body.includes('upload fixture bytes')));

  console.log('7 chunked Blob.slice + 8 resumable checkpoint');
  const chunkHtml = `<html><body>
    <input type="file" id="f"><button id="resume">Resume</button><p id="s">idle</p>
    <script>
      async function sendChunks(file, from) {
        const size = 8;
        const total = Math.ceil(file.size / size);
        for (let i = from; i < total; i++) {
          const part = file.slice(i * size, (i + 1) * size);
          const r = await fetch('${base}/chunk?chunk=' + i, {
            method: 'POST', body: part,
            headers: { 'X-Upload-Id': 'chunk-session-1', 'Content-Type': 'application/octet-stream' },
          });
          if (!r.ok) {
            localStorage.setItem('uploadProgress', String(i));
            document.getElementById('s').textContent = 'paused at ' + i;
            return;
          }
        }
        localStorage.setItem('uploadProgress', 'done');
        document.getElementById('s').textContent = 'chunked complete';
      }
      document.getElementById('f').addEventListener('change', function(e){
        window.__file = e.target.files[0];
        sendChunks(e.target.files[0], 0);
      });
      document.getElementById('resume').addEventListener('click', function(){
        const from = parseInt(localStorage.getItem('uploadProgress') || '0', 10);
        if (window.__file) sendChunks(window.__file, from);
      });
    </script></body></html>`;
  const chunkTab = await makeTab(chunkHtml);
  const chunk1 = await tabAct(profile, chunkTab, { type: 'upload', elementId: 1, fileId: 'file-1' });
  const chunkOutcome1 = outcomeOf(chunk1.payload);
  check('chunk failure surfaces as server reject with session id',
    chunkOutcome1?.status === 'failed' &&
    chunkOutcome1?.failure?.code === 'server-reject' &&
    chunkOutcome1?.network?.uploadSessionId === 'chunk-session-1',
    JSON.stringify(chunkOutcome1));
  const tabAfterChunk = await b.getTab(chunkTab.tabId);
  check('upload session checkpointed in tab',
    !!tabAfterChunk?.uploadSessions.some(u => u.id === 'chunk-session-1'));
  // Resume in a later act: file re-attached from selection, page
  // progress in storage partition carries the resume point. The page
  // needs its file again, so re-upload triggers change with progress.
  const chunk2 = await tabAct(profile, chunkTab, { type: 'upload', elementId: 1, fileId: 'file-1' });
  const chunkHits = hits.filter(h => h.url.startsWith('/chunk'));
  check('chunked upload completes, all parts sent',
    chunkHits.length >= 5 && String(chunk2.payload.gdgMap).includes('chunked complete'),
    `hits=${chunkHits.length} outcome=${JSON.stringify(outcomeOf(chunk2.payload))}`);

  console.log('structured failure exits');
  const unauth = await tabAct(profile, nativeTab, { type: 'upload', elementId: 1, fileId: 'not-mine' });
  check('unauthorized reference exit at resolve node', unauth.status === 404 &&
    outcomeOf(unauth.payload)?.failure?.code === 'unauthorized-reference' &&
    outcomeOf(unauth.payload)?.failure?.node === 'resolve');
  const acceptTab = await makeTab(`<html><body><input type="file" id="f" accept="image/png"></body></html>`);
  const policy = await tabAct(profile, acceptTab, { type: 'upload', elementId: 1, fileId: 'file-1' });
  check('policy denied on accept mismatch', policy.status === 422 &&
    outcomeOf(policy.payload)?.failure?.code === 'policy-denied' &&
    outcomeOf(policy.payload)?.failure?.node === 'policy');
  const noMechTab = await makeTab(`<html><body><button id="b">Do nothing</button></body></html>`);
  const noMech = await tabAct(profile, noMechTab, { type: 'upload', elementId: 1, fileId: 'file-1' });
  check('no mechanism is first-class outcome', noMech.status === 422 &&
    outcomeOf(noMech.payload)?.failure?.code === 'no-mechanism');
  const rejectTab = await makeTab(`<html><body>
    <input type="file" id="f">
    <script>document.getElementById('f').addEventListener('change', async function(e){
      const fd = new FormData(); fd.append('file', e.target.files[0]);
      await fetch('${base}/reject', { method: 'POST', body: fd });
    });</script></body></html>`);
  const rejected = await tabAct(profile, rejectTab, { type: 'upload', elementId: 1, fileId: 'file-1' });
  check('server reject exit at network node',
    outcomeOf(rejected.payload)?.failure?.code === 'server-reject' &&
    outcomeOf(rejected.payload)?.failure?.node === 'network');
  const ssrfTab = await makeTab(`<html><body>
    <input type="file" id="f">
    <script>document.getElementById('f').addEventListener('change', async function(e){
      try {
        await fetch('http://169.254.169.254/latest/meta-data/', {
          method: 'PUT', body: e.target.files[0],
        });
      } catch (err) { document.title = 'blocked'; }
    });</script></body></html>`);
  delete process.env.HOLLOW_ALLOW_PRIVATE_HOSTS;
  const ssrf = await tabAct(profile, ssrfTab, { type: 'upload', elementId: 1, fileId: 'file-1' });
  process.env.HOLLOW_ALLOW_PRIVATE_HOSTS = '1';
  const ssrfRequests = ssrf.payload.networkRequests as { error?: string }[] | undefined;
  check('SSRF guard blocks metadata PUT target',
    !!ssrfRequests?.some(r => r.error === 'URL not allowed'),
    JSON.stringify(ssrfRequests));

  server.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch(err => { console.error(err); process.exit(1); });

export {};

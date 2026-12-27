/**
 * Rebuild phase 3 tests: scroll/hover real behavior, pop-ups to tabs,
 * uploads from vault, native form POST/GET/multipart, download
 * retrieval, keeper blip/reconnect against a local socket server.
 * Local fixture servers only. Run: npm run test:phase3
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
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

async function main() {
  const b = await import('../lib/hollow/browser');
  const { saveSession, newSession, loadSession } = await import('../lib/hollow/session');
  const { performAct } = await import('../lib/hollow/act');
  const { tabAct } = await import('../lib/hollow/tab-runtime');
  const { getKeeper, ConnectionKeeper } = await import('../lib/hollow/keeper');

  // ── Local HTTP fixture ────────────────────────────────────────────────
  const hits: { method: string; url: string; body: string; contentType: string }[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', c => chunks.push(c as Buffer));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('latin1');
      hits.push({
        method: req.method ?? '', url: req.url ?? '', body,
        contentType: String(req.headers['content-type'] ?? ''),
      });
      const u = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (u.pathname === '/search') {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end(`<html><head><title>Results</title></head><body><h1>Results for ${u.searchParams.get('q')}</h1></body></html>`);
      } else if (u.pathname === '/login') {
        res.writeHead(303, {
          location: '/welcome',
          'set-cookie': 'session=abc123; Path=/; HttpOnly',
        });
        res.end();
      } else if (u.pathname === '/welcome') {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end(`<html><head><title>Welcome</title></head><body><h1>Welcome back</h1><p>cookie ${req.headers.cookie ?? 'none'}</p></body></html>`);
      } else if (u.pathname === '/apply') {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end(`<html><head><title>Applied</title></head><body><h1>Application received</h1></body></html>`);
      } else if (u.pathname === '/bad') {
        res.writeHead(422, { 'content-type': 'text/html' });
        res.end(`<html><body><form><input name="email" aria-invalid="true" aria-describedby="email-err"><p id="email-err">Email already registered</p></form></body></html>`);
      } else {
        res.writeHead(404, { 'content-type': 'text/html' });
        res.end('<html><body>not found</body></html>');
      }
    });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;

  async function seedSession(html: string, url: string): Promise<string> {
    const id = `test-${Math.random().toString(36).slice(2)}`;
    await saveSession({ ...newSession(id, url, html), version: 0 });
    return id;
  }

  console.log('scroll real behavior, persisted');
  const tall = `<html><head><title>Tall</title></head><body><div style="height:4000px">top</div><button>Bottom</button></body></html>`;
  const sScroll = await seedSession(tall, 'https://fixture.example/tall');
  const sc1 = await performAct(sScroll, { type: 'scroll', y: 600 });
  check('window scroll moves offsets', sc1.status === 200 &&
    (sc1.payload.scrollState as { y: number })?.y === 600, JSON.stringify(sc1.payload.scrollState));
  const sc2 = await performAct(sScroll, { type: 'scroll', deltaY: 200 });
  check('scroll delta accumulates from checkpoint', sc2.status === 200 &&
    (sc2.payload.scrollState as { y: number })?.y === 800, JSON.stringify(sc2.payload.scrollState));
  const scrollSession = await loadSession(sScroll);
  check('scroll persisted in checkpoint overlay',
    (scrollSession?.html ?? '').includes('data-hollow-scroll="800,0"'));

  console.log('hover real behavior');
  const hoverHtml = `<html><body><button id="menu">Menu</button><div id="sub" style="display:none">Secret submenu</div>
    <script>
      document.getElementById('menu').addEventListener('mouseover', function(){
        document.getElementById('sub').style.display = 'block';
        document.getElementById('sub').textContent = 'Revealed submenu item';
      });
    </script></body></html>`;
  const sHover = await seedSession(hoverHtml, 'https://fixture.example/hover');
  const hov = await performAct(sHover, { type: 'hover', elementId: 1 });
  check('hover triggers mouseover menu', hov.status === 200 &&
    String(hov.payload.gdgMap).includes('Revealed submenu item'));

  console.log('no silent success');
  const sErr = await seedSession('<html><body><button>x</button></body></html>', 'https://fixture.example/');
  const unknown = await performAct(sErr, { type: 'teleport' as never, elementId: 1 });
  check('unknown action explicit 400', unknown.status === 400 &&
    String(unknown.payload.error).includes('Unknown action type'));
  const badFill = await performAct(sErr, { type: 'fill', elementId: 1 });
  check('fill without value explicit 400', badFill.status === 400);
  const badNav = await performAct(sErr, { type: 'navigate' });
  check('navigate without url explicit 400', badNav.status === 400);

  console.log('pop-ups: target=_blank and window.open');
  const popHtml = `<html><body>
    <a href="https://fixture.example/oauth" target="_blank">Sign in with Provider</a>
    <button id="open">Open checkout</button>
    <script>document.getElementById('open').addEventListener('click', function(){
      window.open('https://fixture.example/checkout', '_blank');
    });</script></body></html>`;
  const profile = await b.createProfile({});
  const tab = await b.createTab(profile.profileId, { url: 'https://fixture.example/home' });
  await saveSession({ ...newSession(tab.tabId, 'https://fixture.example/home', popHtml), version: 0 });
  const pop1 = await tabAct(profile, tab, { type: 'click', elementId: 1 });
  const opened1 = pop1.payload.openedTabs as { tabId: string; openerTabId: string; currentUrl: string }[] | undefined;
  check('target=_blank spawns tab, opener stays', pop1.status === 200 &&
    opened1?.length === 1 && opened1[0].openerTabId === tab.tabId &&
    opened1[0].currentUrl === 'https://fixture.example/oauth');
  check('opener tab did not navigate', tab.currentUrl === 'https://fixture.example/home');
  const popTab = await b.getTab(opened1![0].tabId);
  check('pop-up tab recorded tab-opened event',
    !!popTab?.events.some(e => e.type === 'tab-opened'));
  // Act inside the pop-up tab (OAuth approve), session seeded as perceive would.
  await saveSession({
    ...newSession(popTab!.tabId, 'https://fixture.example/oauth',
      `<html><body><button id="approve">Approve</button><p id="s">waiting</p>
       <script>document.getElementById('approve').addEventListener('click', function(){
         document.getElementById('s').textContent = 'Approved access';
       });</script></body></html>`),
    version: 0,
  });
  const approve = await tabAct(profile, popTab!, { type: 'click', elementId: 1 });
  check('agent acts inside pop-up tab', approve.status === 200 &&
    String(approve.payload.gdgMap).includes('Approved access'));
  const pop2 = await tabAct(profile, tab, { type: 'click', elementId: 2 });
  const opened2 = pop2.payload.openedTabs as { currentUrl: string }[] | undefined;
  check('window.open spawns tab', opened2?.length === 1 &&
    opened2[0].currentUrl === 'https://fixture.example/checkout');

  console.log('native form GET');
  const getForm = `<html><body><form action="${base}/search" method="get">
    <input name="q" value="hollow browser"><input type="hidden" name="src" value="tab">
    <button type="submit" name="go" value="1">Search</button></form></body></html>`;
  const sGet = await seedSession(getForm, `${base}/form`);
  // Hidden input carries no map ID, so the submit button is element 2.
  const getRes = await performAct(sGet, { type: 'click', elementId: 2 });
  const searchHit = hits.find(h => h.url.startsWith('/search'));
  check('GET form submits query with successful controls', getRes.status === 200 &&
    !!searchHit && searchHit.url.includes('q=hollow+browser') && searchHit.url.includes('src=tab'));
  check('GET form lands on results', String(getRes.payload.gdgMap).includes('Results for hollow browser'));

  console.log('native form POST urlencoded, redirect, cookies');
  const postForm = `<html><body><form action="${base}/login" method="post">
    <input name="user" value="gb"><input name="pass" type="password" value="secret">
    <input type="checkbox" name="remember" checked>
    <input type="checkbox" name="newsletter">
    <button type="submit">Log in</button></form></body></html>`;
  const sPost = await seedSession(postForm, `${base}/login-form`);
  const postRes = await performAct(sPost, { type: 'click', elementId: 5 });
  const loginHit = hits.find(h => h.url === '/login' && h.method === 'POST');
  check('POST body carries successful controls only', !!loginHit &&
    loginHit.body.includes('user=gb') && loginHit.body.includes('remember=on') &&
    !loginHit.body.includes('newsletter'));
  check('303 redirect followed to welcome', postRes.status === 200 &&
    (postRes.payload.formSubmission as { finalUrl: string })?.finalUrl === `${base}/welcome` &&
    String(postRes.payload.gdgMap).includes('Welcome back'));
  const postSession = await loadSession(sPost);
  check('redirect hop cookie captured in jar',
    !!postSession?.cookies?.some(c => c.name === 'session'));

  console.log('client validation blocks submission');
  const hitsBefore = hits.length;
  const badForm = `<html><body><form action="${base}/login" method="post">
    <input name="email" type="email" required value="not-an-email">
    <input name="name" required>
    <button type="submit">Join</button></form></body></html>`;
  const sBad = await seedSession(badForm, `${base}/join`);
  const badRes = await performAct(sBad, { type: 'click', elementId: 3 });
  const vErrs = badRes.payload.validationErrors as { name?: string }[] | undefined;
  check('validation errors surfaced, no request sent', badRes.status === 200 &&
    !!vErrs && vErrs.length >= 2 && hits.length === hitsBefore,
    JSON.stringify(vErrs));

  console.log('server validation errors surfaced');
  const serverBad = `<html><body><form action="${base}/bad" method="post">
    <input name="email" type="email" value="gb@example.com">
    <button type="submit">Join</button></form></body></html>`;
  const sServerBad = await seedSession(serverBad, `${base}/join2`);
  const serverBadRes = await performAct(sServerBad, { type: 'click', elementId: 2 });
  const sErrs = serverBadRes.payload.validationErrors as { name?: string; message: string }[] | undefined;
  check('422 page validation extracted', serverBadRes.status === 200 &&
    !!sErrs?.some(e => e.name === 'email' && e.message.includes('already registered')),
    JSON.stringify(sErrs));

  console.log('uploads from vault, multipart submission');
  const resumeBytes = Buffer.from('%PDF-1.7 Gb resume fixture');
  const vaultRecord = {
    id: 'vault-file-1', filename: 'resume.pdf', contentType: 'application/pdf',
    bytes: resumeBytes.length,
    sha256: createHash('sha256').update(resumeBytes).digest('hex'),
    at: Date.now(),
  };
  await b.recordVaultFile(profile, vaultRecord, resumeBytes);
  const applyHtml = `<html><body><form action="${base}/apply" method="post" enctype="multipart/form-data">
    <input name="name" value="Gb">
    <input type="file" name="resume" id="resume">
    <p id="picked">no file</p>
    <button type="submit">Apply</button></form>
    <script>document.getElementById('resume').addEventListener('change', function(e){
      document.getElementById('picked').textContent = 'picked ' + e.target.files[0].name;
    });</script></body></html>`;
  const upTab = await b.createTab(profile.profileId, {
    url: `${base}/apply-form`, capabilities: { upload: true },
  });
  await saveSession({ ...newSession(upTab.tabId, `${base}/apply-form`, applyHtml), version: 0 });
  const setFile = await tabAct(profile, upTab, { type: 'set-file', elementId: 2, fileId: 'vault-file-1' });
  check('set-file fires change, page sees filename', setFile.status === 200 &&
    String(setFile.payload.gdgMap).includes('picked resume.pdf'));
  const applyRes = await tabAct(profile, upTab, { type: 'click', elementId: 3 });
  const applyHit = hits.find(h => h.url === '/apply');
  check('multipart carries vault file bytes in separate act', applyRes.status === 200 &&
    !!applyHit && applyHit.contentType.includes('multipart/form-data') &&
    applyHit.body.includes('filename="resume.pdf"') &&
    applyHit.body.includes('Gb resume fixture') &&
    applyHit.body.includes('name="name"'));
  const noUpTab = await b.createTab(profile.profileId, { url: `${base}/apply-form` });
  let uploadDenied = false;
  try {
    await tabAct(profile, noUpTab, { type: 'set-file', elementId: 2, fileId: 'vault-file-1' });
  } catch (e) { uploadDenied = e instanceof b.CapabilityDeniedError; }
  check('upload denied without grant', uploadDenied);

  console.log('download retrieval route, ownership');
  const dlBytes = Buffer.from('%PDF-1.7 report fixture');
  await b.recordDownload(profile, {
    id: 'dl-1', tabId: upTab.tabId, url: 'https://files.example/report.pdf',
    filename: 'report.pdf', contentType: 'application/pdf', bytes: dlBytes.length,
    sha256: createHash('sha256').update(dlBytes).digest('hex'),
    status: 'ready', at: Date.now(),
  }, dlBytes);
  const { GET: downloadGET } = await import('../app/api/v2/profiles/[profileId]/downloads/[downloadId]/route');
  const { NextRequest } = await import('next/server');
  const dlRes = await downloadGET(
    new NextRequest(`http://localhost/api/v2/profiles/${profile.profileId}/downloads/dl-1`),
    { params: { profileId: profile.profileId, downloadId: 'dl-1' } },
  );
  const dlBody = Buffer.from(await dlRes.arrayBuffer()).toString();
  check('retrieval serves bytes with safe headers', dlRes.status === 200 &&
    dlBody.includes('report fixture') &&
    (dlRes.headers.get('content-disposition') ?? '').includes('attachment') &&
    dlRes.headers.get('x-content-type-options') === 'nosniff');
  const otherProfile = await b.createProfile({});
  const crossRes = await downloadGET(
    new NextRequest(`http://localhost/api/v2/profiles/${otherProfile.profileId}/downloads/dl-1`),
    { params: { profileId: otherProfile.profileId, downloadId: 'dl-1' } },
  );
  check('cross-profile retrieval is 404', crossRes.status === 404);

  console.log('vault upload route');
  const { POST: filesPOST } = await import('../app/api/v2/profiles/[profileId]/files/route');
  const upRes = await filesPOST(
    new NextRequest(`http://localhost/api/v2/profiles/${profile.profileId}/files`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        filename: 'notes.txt', contentType: 'text/plain',
        dataBase64: Buffer.from('hello vault').toString('base64'),
      }),
    }),
    { params: { profileId: profile.profileId } },
  );
  const upJson = await upRes.json() as { file?: { id: string; filename: string } };
  check('vault upload stores metadata record', upRes.status === 201 &&
    upJson.file?.filename === 'notes.txt' && !!upJson.file?.id);
  const exeRes = await filesPOST(
    new NextRequest(`http://localhost/api/v2/profiles/${profile.profileId}/files`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        filename: 'evil.pdf', contentType: 'application/pdf',
        dataBase64: Buffer.from([0x4d, 0x5a, 0x90, 0x00]).toString('base64'),
      }),
    }),
    { params: { profileId: profile.profileId } },
  );
  check('vault rejects exe mislabeled pdf', exeRes.status === 400);

  console.log('keeper blip and reconnect');
  // ws ships without types in this tree; test-only fixture server.
  const { WebSocketServer } = await import('ws' as never) as { WebSocketServer: new (opts: object) => import('events').EventEmitter & { address: () => { port: number }; close: () => void; on: (ev: string, fn: (socket: { on: (ev: string, fn: (data: Buffer) => void) => void; send: (s: string) => void; terminate: () => void }) => void) => void } };
  let serverSockets: { terminate: () => void }[] = [];
  const resumeSeen: string[] = [];
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>(r => wss.on('listening', r));
  const wsPort = (wss.address() as { port: number }).port;
  wss.on('connection', (socket) => {
    serverSockets.push(socket);
    socket.on('message', (data: Buffer) => {
      const text = data.toString();
      if (text.includes('"resume"')) {
        resumeSeen.push(text);
        socket.send(JSON.stringify({ id: 'evt-2', text: 'after resume' }));
      }
    });
    socket.send(JSON.stringify({ id: 'evt-1', text: 'hello' }));
  });
  check('keeper validates ws scheme',
    (await ConnectionKeeper.validateUrl('https://example.com')) !== null);
  const keeperTab = await b.createTab(profile.profileId, { url: 'https://fixture.example/live' });
  const record: import('../lib/hollow/types').LiveConnectionRecord = {
    id: 'conn-1', kind: 'websocket',
    url: `ws://127.0.0.1:${wsPort}/live`,
    subscriptions: ['prices'], status: 'observed',
    createdAt: Date.now(), updatedAt: Date.now(),
  };
  keeperTab.liveConnections.push(record);
  await b.saveTab(keeperTab);
  const statuses: string[] = [];
  const keeper = getKeeper();
  keeper.connect(record, {
    onStatus: async (rec, detail) => {
      statuses.push(rec.status);
      const t = await b.getTab(keeperTab.tabId);
      if (!t) return;
      const idx = t.liveConnections.findIndex(c => c.id === rec.id);
      if (idx >= 0) t.liveConnections[idx] = { ...rec };
      if (rec.status === 'blipping') b.transitionStatus(t, 'blipping');
      else if (rec.status === 'reconciling' && t.status === 'blipping') b.transitionStatus(t, 'reconciling');
      else if (rec.status === 'live' && t.status !== 'live') {
        if (t.status === 'blipping') b.transitionStatus(t, 'reconciling');
        b.transitionStatus(t, 'live');
      }
      t.events.push({ type: 'connection', detail, at: Date.now() });
      await b.saveTab(t);
    },
  });
  await sleep(600);
  check('keeper connects live, tracks event id',
    record.status === 'live' && (record.messageCount ?? 0) >= 1,
    `status=${record.status} msgs=${record.messageCount}`);
  // Kill server side socket: blip, reconnect with resume.
  for (const s of serverSockets) s.terminate();
  serverSockets = [];
  await sleep(1500);
  check('blip detected and reconnected', statuses.includes('blipping') &&
    record.status === 'live', `statuses=${statuses.join(',')}`);
  check('resume payload carried lastEventId and subscriptions',
    resumeSeen.some(t => t.includes('evt-') && t.includes('prices')),
    resumeSeen.join(' | '));
  const keeperTabAfter = await b.getTab(keeperTab.tabId);
  check('tab status recovered to live with connection events',
    keeperTabAfter?.status === 'live' &&
    !!keeperTabAfter?.events.some(e => e.type === 'connection'));
  keeper.disconnect('conn-1');
  check('disconnect closes record', record.status === 'closed');
  wss.close();
  server.close();

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch(err => { console.error(err); process.exit(1); });

export {};

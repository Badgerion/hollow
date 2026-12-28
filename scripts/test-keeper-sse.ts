/**
 * Keeper EventSource holding tests: SSE parsing, lastEventId
 * tracking, blip/reconnect with Last-Event-ID, cookie jar header,
 * registry persistence through the tab, disconnect abort.
 * Local fixture server only. Run: npm run test:keeper-sse
 */

delete process.env.KV_REST_API_URL;
delete process.env.KV_REST_API_TOKEN;
delete process.env.UPSTASH_REDIS_REST_URL;
delete process.env.UPSTASH_REDIS_REST_TOKEN;
delete process.env.REDIS_URL;
process.env.HOLLOW_ALLOW_PRIVATE_HOSTS = '1';
process.env.VERCEL = '1';

import { createServer } from 'http';

let passed = 0;
let failed = 0;
function check(label: string, cond: boolean, detail = '') {
  if (cond) { passed++; console.log(`  ok ${label}`); }
  else { failed++; console.log(`  FAIL ${label}${detail ? `, ${detail}` : ''}`); }
}
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

async function main() {
  const b = await import('../lib/hollow/browser');
  const { getKeeper, ConnectionKeeper, SseParser } = await import('../lib/hollow/keeper');

  console.log('sse parser');
  const p = new SseParser();
  let evs = p.push(': heartbeat\n\nid: 1\ndata: hello\n\nevent: price\ndata: {"px":2}\ndata: second line\nid: 2\n\n');
  check('comment ignored, two events dispatched', evs.length === 2, JSON.stringify(evs));
  check('default type message with id', evs[0].type === 'message' && evs[0].data === 'hello' && evs[0].lastEventId === '1');
  check('named event, multiline data joined', evs[1].type === 'price' && evs[1].data === '{"px":2}\nsecond line' && evs[1].lastEventId === '2');
  evs = p.push('retry: 1500\nid: 3\n\n');
  check('retry and id-only block dispatch nothing but update state',
    evs.length === 0 && p.retryMs === 1500 && p.lastEventId === '3');
  evs = p.push('data: split acr');
  check('partial line held', evs.length === 0);
  evs = p.push('oss chunks\r\nid: 4\r\n\r\n');
  check('chunk split and CRLF handled', evs.length === 1 && evs[0].data === 'split across chunks' && evs[0].lastEventId === '4');
  evs = p.push('id: bad\0id\ndata: x\n\n');
  check('id containing NUL ignored', evs.length === 1 && p.lastEventId === '4');
  evs = p.push('unknownfield: y\ndata:no-space\n\n');
  check('unknown field ignored, no-space value kept', evs.length === 1 && evs[0].data === 'no-space');

  console.log('url validation by kind');
  check('eventsource rejects ws scheme',
    (await ConnectionKeeper.validateUrl('ws://127.0.0.1:9/x', 'eventsource')) !== null);
  check('websocket rejects https scheme',
    (await ConnectionKeeper.validateUrl('https://127.0.0.1:9/x', 'websocket')) !== null);
  check('eventsource accepts http fixture host',
    (await ConnectionKeeper.validateUrl('http://127.0.0.1:9/x', 'eventsource')) === null);

  console.log('keeper holds event stream, blips, resumes');
  const seen: { lastEventId: string | undefined; cookie: string | undefined; accept: string | undefined }[] = [];
  let openResponses: import('http').ServerResponse[] = [];
  const server = createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (u.pathname === '/events') {
      seen.push({
        lastEventId: req.headers['last-event-id'] as string | undefined,
        cookie: req.headers.cookie,
        accept: req.headers.accept,
      });
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        'set-cookie': 'stream=on; Path=/; HttpOnly',
      });
      if (seen.length === 1) {
        res.write('retry: 100\n\nid: evt-1\ndata: first\n\nevent: price\nid: evt-2\ndata: {"px":42}\n\n');
        // Drop the wire: keeper must blip and reconnect with resume.
        setTimeout(() => res.end(), 50);
      } else {
        res.write('id: evt-3\ndata: after resume\n\n');
        openResponses.push(res);
      }
    } else if (u.pathname === '/not-a-stream') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<html></html>');
    } else {
      res.writeHead(404); res.end();
    }
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;

  const profile = await b.createProfile({});
  const tab = await b.createTab(profile.profileId, { url: 'https://fixture.example/live' });
  const record: import('../lib/hollow/types').LiveConnectionRecord = {
    id: 'sse-1', kind: 'eventsource',
    url: `http://127.0.0.1:${port}/events`,
    status: 'observed', createdAt: Date.now(), updatedAt: Date.now(),
  };
  tab.liveConnections.push(record);
  await b.saveTab(tab);

  const statuses: string[] = [];
  const setCookiesSeen: string[][] = [];
  const keeper = getKeeper();
  keeper.connect(record, {
    onStatus: async (rec, detail) => {
      statuses.push(rec.status);
      const t = await b.getTab(tab.tabId);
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
    onMessage: async (rec) => {
      const t = await b.getTab(tab.tabId);
      if (!t) return;
      const idx = t.liveConnections.findIndex(c => c.id === rec.id);
      if (idx >= 0) t.liveConnections[idx] = { ...rec };
      await b.saveTab(t);
    },
    onSetCookie: (_rec, headers) => { setCookiesSeen.push(headers); },
  }, 10, { cookieHeader: 'session=abc123' });

  await sleep(1200);
  check('stream held live after blip reconnect', record.status === 'live',
    `status=${record.status} statuses=${statuses.join(',')}`);
  check('blip and reconciling both driven',
    statuses.includes('blipping') && statuses.includes('reconciling'), statuses.join(','));
  check('lastEventId tracked to evt-3', record.lastEventId === 'evt-3', String(record.lastEventId));
  check('message count and previews recorded',
    (record.messageCount ?? 0) >= 3 &&
    (record.lastMessages ?? []).some(m => m.includes('price: {"px":42}')),
    JSON.stringify(record.lastMessages));
  check('retry field recorded', record.retryMs === 100, String(record.retryMs));
  check('reconnect carried Last-Event-ID evt-2',
    seen.length >= 2 && seen[1].lastEventId === 'evt-2', JSON.stringify(seen));
  check('cookie jar header and accept sent',
    seen[0].cookie === 'session=abc123' && (seen[0].accept ?? '').includes('text/event-stream'));
  check('set-cookie surfaced to hook', setCookiesSeen.flat().some(h => h.includes('stream=on')));
  check('keeper reports held, send refused (read-only wire)',
    keeper.isHeld('sse-1') && keeper.send('sse-1', 'x') === false);

  const tabAfter = await b.getTab(tab.tabId);
  const reg = tabAfter?.liveConnections.find(c => c.id === 'sse-1');
  check('registry persisted on tab with resume data',
    reg?.status === 'live' && reg?.lastEventId === 'evt-3' && tabAfter?.status === 'live',
    JSON.stringify(reg));

  let settled = false;
  void keeper.whenSettled('sse-1').then(() => { settled = true; });
  keeper.disconnect('sse-1');
  await sleep(50);
  check('whenSettled resolves on disconnect (waitUntil hold)', settled);
  await sleep(200);
  check('disconnect aborts stream and closes record',
    record.status === 'closed' && !keeper.isHeld('sse-1'));
  const seenAtDisconnect = seen.length;
  await sleep(600);
  check('no reconnect after agent disconnect', seen.length === seenAtDisconnect);

  console.log('non-stream response fails as blip, then gives up');
  const bad: import('../lib/hollow/types').LiveConnectionRecord = {
    id: 'sse-bad', kind: 'eventsource',
    url: `http://127.0.0.1:${port}/not-a-stream`,
    status: 'observed', createdAt: Date.now(), updatedAt: Date.now(),
  };
  const badStatuses: string[] = [];
  keeper.connect(bad, { onStatus: (rec) => { badStatuses.push(rec.status); } }, 1);
  await sleep(1500);
  check('wrong content type never goes live, ends failed',
    !badStatuses.includes('live') && bad.status === 'failed',
    `status=${bad.status} statuses=${badStatuses.join(',')}`);

  for (const r of openResponses) r.end();
  openResponses = [];
  server.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch(err => { console.error(err); process.exit(1); });

export {};

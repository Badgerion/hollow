/**
 * Audit-fix regression tests (Dec 30 review): stale target identity,
 * atomic idempotency, unified capability enforcement, page-visible
 * geometry, multi-tab profile merge + tab sessionStorage, Stasis
 * runtime interface. Run: HOLLOW_ALLOW_PRIVATE_HOSTS=1 npx tsx scripts/test-audit-fixes.ts
 */
delete process.env.KV_REST_API_URL; delete process.env.KV_REST_API_TOKEN;
delete process.env.UPSTASH_REDIS_REST_URL; delete process.env.UPSTASH_REDIS_REST_TOKEN;
delete process.env.REDIS_URL;
process.env.HOLLOW_ALLOW_PRIVATE_HOSTS = '1';

import { createServer } from 'http';
let passed = 0, failed = 0;
function check(label: string, cond: boolean, detail = '') {
  if (cond) { passed++; console.log(`  ok ${label}`); }
  else { failed++; console.log(`  FAIL ${label}${detail ? `, ${detail}` : ''}`); }
}

async function main() {
  const { perceive } = await import('../lib/hollow/pipeline');
  const { performAct } = await import('../lib/hollow/act');
  const b = await import('../lib/hollow/browser');
  const { tabPerceive, tabAct, tabActSequence } = await import('../lib/hollow/tab-runtime');

  let hits = 0;
  const server = createServer((req, res) => {
    if (req.url === '/hit') { hits++; res.end('ok'); return; }
    if (req.url === '/counter') {
      res.setHeader('content-type', 'text/html');
      res.end(`<html><body><button onclick="fetch('/hit')">increment</button></body></html>`); return;
    }
    if (req.url?.startsWith('/sess')) {
      res.setHeader('content-type', 'text/html');
      res.end(`<html><body><script>
        if(!sessionStorage.getItem('who')) sessionStorage.setItem('who', new URLSearchParams(location.search).get('who')||'');
        document.title = sessionStorage.getItem('who');
        document.body.innerHTML = '<h1>'+sessionStorage.getItem('who')+'</h1><button>ok</button>';
      </script></body></html>`); return;
    }
    res.statusCode = 404; res.end();
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  console.log('geometry: page JS measures what the map shows');
  const geo = await perceive({ html: `<html><body>
    <button id="b" style="width:100px;height:40px">resize</button>
    <script>const el=document.getElementById('b'); el.style.width='240px';
    el.textContent='w='+el.getBoundingClientRect().width+' ow='+el.offsetWidth;</script>
    </body></html>`, url: 'https://example.com/' } as never);
  check('JS measures 240px after resize', JSON.stringify(geo).includes('w=240'), JSON.stringify(geo).slice(0, 400));

  console.log('stale target: removed button is rejected, not positionally clicked');
  const stale = await perceive({ html: `<html><body>
    <button id="a" onclick="document.title='A'">alpha</button>
    <button id="b" onclick="document.title='B'">beta</button>
    <script>if(document.cookie.includes('seen=1')){document.getElementById('a')?.remove();}
    else document.cookie='seen=1';</script></body></html>`, url: 'https://example.com/' } as never);
  const sid = (stale as { sessionId: string }).sessionId.replace(/^sess:/, '');
  const act = await performAct(sid, { type: 'click', elementId: 1 } as never);
  check('stale ID rejected', act.status !== 200 || JSON.stringify(act.payload).includes('stale'),
    `status=${act.status} ${JSON.stringify(act.payload).slice(0, 300)}`);
  check('beta not clicked', !JSON.stringify(act.payload).includes('"B"'));

  console.log('capability: v1 dispatcher enforces tab grants');
  const profile = await b.createProfile();
  const tab = await b.createTab(profile.profileId, { capabilities: { submit: false } });
  let denied = false;
  try { await b.assertSessionCapabilities(tab.sessionId, ['click']); }
  catch (e) { denied = e instanceof b.CapabilityDeniedError; }
  check('v1 click denied when submit off', denied);
  const deniedAct = await tabAct(profile, tab, { type: 'click', elementId: 1 }).catch(e => e);
  check('v2 click denied', deniedAct instanceof b.CapabilityDeniedError);

  console.log('idempotency: concurrent duplicates execute once');
  const tab2 = await b.createTab(profile.profileId, {});
  await tabPerceive(profile, tab2, { url: `${base}/counter` });
  const [r1, r2] = await Promise.all([
    tabActSequence(profile, tab2, [{ type: 'click', elementId: 1 }], undefined, 'key-1'),
    tabActSequence(profile, { ...tab2 }, [{ type: 'click', elementId: 1 }], undefined, 'key-1'),
  ]);
  check('both 200', r1.status === 200 && r2.status === 200, `${r1.status}/${r2.status}`);
  check('counter incremented once', hits === 1, `hits=${hits}`);
  check('one is replay', !!(r1.payload.idempotentReplay || r2.payload.idempotentReplay));

  console.log('multi-tab: profile merge + tab sessionStorage');
  const copyA = await b.getProfile(profile.profileId);
  const copyB = await b.getProfile(profile.profileId);
  copyA!.history.push({ tabId: 'a', url: 'https://a.example/', transition: 'navigate', at: 1 });
  copyB!.history.push({ tabId: 'b', url: 'https://b.example/', transition: 'navigate', at: 2 });
  await Promise.all([b.saveProfile(copyA!), b.saveProfile(copyB!)]);
  const merged = await b.getProfile(profile.profileId);
  check('both history updates survive',
    merged!.history.some(h => h.url.includes('a.example')) && merged!.history.some(h => h.url.includes('b.example')));

  const tabA = await b.createTab(profile.profileId, {});
  const tabB = await b.createTab(profile.profileId, {});
  await tabPerceive(profile, tabA, { url: `${base}/sess?who=alice` });
  const prof2 = await b.getProfile(profile.profileId);
  const resB = await tabPerceive(prof2!, tabB, { url: `${base}/sess?who=bob` });
  check('tab B sessionStorage is its own', JSON.stringify(resB).includes('bob') && !JSON.stringify(resB.gdgMap).includes('alice'),
    String(resB.gdgMap).slice(0, 200));

  console.log('stasis runtime interface');
  const { selectRuntime, stasisRuntime } = await import('../lib/hollow/runtime');
  check('default runtime happy-dom', selectRuntime().name === 'happy-dom');
  const bin = process.env.HOLLOW_STASIS_BIN;
  if (bin) {
    const rt = stasisRuntime(bin);
    const out = await rt.snapshotRoundTrip(
      'globalThis.__counter = 41; __counter++', '__counter');
    check('stasis snapshot/restore preserves JS state', out.value.includes('42'), out.value);
    check('snapshot bytes reported', out.snapshotBytes > 0);
  } else console.log('  skip stasis round-trip (HOLLOW_STASIS_BIN unset)');

  server.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
void main();

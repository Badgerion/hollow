/**
 * Iframe loading: blank side channels, srcdoc, sandbox, same-origin
 * content and act identity, cross-origin isolation, postMessage
 * bridge, SSRF-blocked frame sources, cookie isolation, caps, and
 * teardown. Local servers stand in for frame documents; private
 * hosts are allowed for the local fixtures and toggled off for the
 * SSRF case.
 *
 * Run: npm run test:iframes
 */

delete process.env.UPSTASH_REDIS_REST_URL;
delete process.env.UPSTASH_REDIS_REST_TOKEN;
delete process.env.REDIS_URL;
process.env.HOLLOW_ALLOW_PRIVATE_HOSTS = '1';
process.env.VERCEL = '1';
for (const k of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy',
  'ALL_PROXY', 'all_proxy', 'NODE_USE_ENV_PROXY']) delete process.env[k];

import { createServer, type Server } from 'node:http';
import { buildDOM } from '../lib/hollow/dom';
import { listActionable } from '../lib/hollow/actionable';
import { inertifyIframes, isSameSite } from '../lib/hollow/iframes';
import type { StoredCookie } from '../lib/hollow/types';

let passed = 0;
let failed = 0;
function check(label: string, cond: boolean, detail = '') {
  if (cond) { passed++; console.log(`  ok ${label}`); }
  else { failed++; console.log(`  FAIL ${label}${detail ? `, ${detail}` : ''}`); }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

function cookie(name: string, value: string, domain: string): StoredCookie {
  return {
    name, value, domain, hostOnly: true, path: '/', expiresAt: null,
    secure: false, httpOnly: false, createdAt: 1, updatedAt: 1,
  };
}

async function main() {
  // ── Unit: inertify + same-site ──────────────────────────────────
  const inert = inertifyIframes(
    '<iframe src="https://a.example/x"></iframe><iframe data-src="keep" srcdoc="<p>hi</p>"></iframe>');
  check('inertify moves src', inert.includes('data-hollow-frame-src="https://a.example/x"'));
  check('inertify moves srcdoc, keeps data-src',
    inert.includes('data-hollow-frame-srcdoc=') && inert.includes('data-src="keep"'));
  check('same-site subdomains', isSameSite('https://app.example.com/', 'https://pay.example.com/'));
  check('cross-site different domain', !isSameSite('https://app.example.com/', 'https://pay.other.com/'));
  check('schemeful same-site http frame', !isSameSite('https://app.example.com/', 'http://pay.example.com/'));

  // ── Local frame servers ─────────────────────────────────────────
  const seenCookies: Record<string, string | undefined> = {};
  const server: Server = createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0];
    seenCookies[path] = req.headers.cookie;
    res.setHeader('content-type', 'text/html');
    if (path === '/frame') {
      res.end(`<html><body><button id="fb">FrameButton</button>
        <script>
          var frameGlobal = 'yes';
          document.getElementById('fb').addEventListener('click', () => {
            document.title = 'clicked-' + frameGlobal;
            parent.postMessage({ from: 'frame-click' }, '*');
          });
          parent.postMessage({ from: 'frame-ready' }, '*');
          window.addEventListener('message', e => {
            parent.postMessage({ from: 'frame-echo', data: e.data, origin: e.origin }, '*');
          });
        </script></body></html>`);
    } else if (path === '/nested') {
      const depth = Number(new URL(req.url ?? '', 'http://x').searchParams.get('d') ?? 0);
      res.end(`<html><body><p>depth ${depth}</p>
        <iframe src="/nested?d=${depth + 1}"></iframe></body></html>`);
    } else if (path === '/deny') {
      res.setHeader('x-frame-options', 'DENY');
      res.end('<html><body>denied</body></html>');
    } else {
      res.end('<html><body>other</body></html>');
    }
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;

  // ── Blank side channel + srcdoc + sandbox ───────────────────────
  {
    const html = `<html><body><h1>parent</h1>
      <iframe id="sd" srcdoc="<button>SrcdocBtn</button>&lt;script&gt;parent.postMessage({from:'srcdoc'},'*')&lt;/script&gt;"></iframe>
      <iframe id="sb" sandbox="allow-scripts" srcdoc="&lt;script&gt;parent.postMessage({from:'sandbox'},'*')&lt;/script&gt;<p>sandboxed</p>"></iframe>
      <iframe id="ns" sandbox srcdoc="&lt;script&gt;parent.postMessage({from:'noscript'},'*')&lt;/script&gt;"></iframe>
      <script>
        window.msgs = [];
        window.addEventListener('message', e => msgs.push({ data: e.data, origin: e.origin }));
        const f = document.createElement('iframe');
        f.id = 'blank';
        document.body.appendChild(f);
        window.blankCw = !!f.contentWindow;
        f.contentWindow.document.open();
        f.contentWindow.document.write('<body><button>BlankBtn</button><script>parent.postMessage({from:"blank"},"*")<\\/script></body>');
        f.contentWindow.document.close();
      </script></body></html>`;
    const dom = await buildDOM(html, 'https://example.com/page', { externalResources: 'full' });
    await sleep(400);
    const w = dom.window as Any;
    const froms = (w.msgs as Any[]).map(m => m.data.from);
    check('blank frame contentWindow exists synchronously', w.blankCw === true);
    check('blank side-channel write + postMessage', froms.includes('blank'), JSON.stringify(w.msgs));
    check('srcdoc script postMessage', froms.includes('srcdoc'));
    check('sandbox allow-scripts postMessage', froms.includes('sandbox'));
    check('sandbox without allow-scripts does not run', !froms.includes('noscript'));
    const srcdocMsg = (w.msgs as Any[]).find(m => m.data.from === 'srcdoc');
    check('srcdoc message origin is parent origin',
      srcdocMsg?.origin === 'https://example.com', JSON.stringify(srcdocMsg));
    const sandboxMsg = (w.msgs as Any[]).find(m => m.data.from === 'sandbox');
    check('opaque sandbox message origin is null string',
      sandboxMsg?.origin === 'null', JSON.stringify(sandboxMsg));
    check('srcdoc content accessible',
      (w.document.getElementById('sd').contentDocument?.body?.textContent ?? '').includes('SrcdocBtn'));
    check('sandbox opaque contentDocument null',
      w.document.getElementById('sb').contentDocument === null);
    check('sandbox opaque contentWindow.document undefined',
      w.document.getElementById('sb').contentWindow.document === undefined);
    const labels = listActionable(dom.document as never)
      .map((e: Any) => e.textContent.trim().slice(0, 20));
    check('same-origin frame buttons join actionable enumeration',
      labels.includes('SrcdocBtn') && labels.includes('BlankBtn'), labels.join(','));
    check('frames reported', dom.frames.length >= 4, JSON.stringify(dom.frames));
    const blankEl = w.document.getElementById('blank');
    w.happyDOM.close();
    check('teardown closes frame windows', blankEl.contentWindow === null);
  }

  // ── Same-origin http frame ──────────────────────────────────────
  {
    const html = `<html><body>
      <iframe id="f" src="${base}/frame"></iframe>
      <script>
        window.msgs = [];
        window.addEventListener('message', e => msgs.push({ data: e.data, origin: e.origin }));
      </script></body></html>`;
    const dom = await buildDOM(html, `${base}/page`, {
      externalResources: 'full',
      cookies: [cookie('session', 'abc', '127.0.0.1')],
    });
    await sleep(300);
    const w = dom.window as Any;
    const frame = w.document.getElementById('f');
    check('same-origin frame loaded',
      dom.frames[0]?.status === 'loaded' && dom.frames[0]?.sameOrigin === true,
      JSON.stringify(dom.frames));
    check('same-origin frame content accessible',
      (frame.contentDocument?.body?.textContent ?? '').includes('FrameButton'));
    check('same-site cookie sent to frame', (seenCookies['/frame'] ?? '').includes('session=abc'),
      String(seenCookies['/frame']));
    const froms = (w.msgs as Any[]).map(m => m.data.from);
    check('frame ready postMessage', froms.includes('frame-ready'), JSON.stringify(w.msgs));
    // Act identity: frame button is in canonical enumeration and clickable.
    const actionable = listActionable(dom.document as never) as Any[];
    const btn = actionable.find(e => e.textContent.includes('FrameButton'));
    check('frame button actionable', !!btn);
    btn?.click();
    await sleep(200);
    check('frame button click handler ran with classic globals',
      frame.contentDocument?.title === 'clicked-yes', frame.contentDocument?.title);
    // Parent to frame postMessage with origin.
    frame.contentWindow.postMessage({ ping: 1 }, '*');
    await sleep(200);
    const echo = (w.msgs as Any[]).find(m => m.data.from === 'frame-echo');
    check('parent to frame postMessage origin',
      echo?.data?.origin === base, JSON.stringify(echo));
    w.happyDOM.close();
  }

  // ── Cross-origin http frame (localhost vs 127.0.0.1) ────────────
  {
    seenCookies['/frame'] = undefined;
    const html = `<html><body>
      <iframe id="f" src="http://localhost:${port}/frame"></iframe>
      <script>
        window.msgs = [];
        window.addEventListener('message', e => msgs.push({ data: e.data, origin: e.origin }));
      </script></body></html>`;
    const dom = await buildDOM(html, `${base}/page`, {
      externalResources: 'full',
      cookies: [cookie('session', 'abc', 'localhost')],
    });
    await sleep(300);
    const w = dom.window as Any;
    const frame = w.document.getElementById('f');
    check('cross-origin frame loaded but not accessible',
      dom.frames[0]?.status === 'loaded' && dom.frames[0]?.sameOrigin === false,
      JSON.stringify(dom.frames));
    check('cross-origin contentDocument null', frame.contentDocument === null);
    check('cross-origin contentWindow.document undefined',
      frame.contentWindow.document === undefined);
    check('cross-site cookie withheld', !seenCookies['/frame'],
      String(seenCookies['/frame']));
    const labels = listActionable(dom.document as never)
      .map((e: Any) => e.textContent.trim());
    check('cross-origin frame content not in actionable map',
      !labels.some(l => l.includes('FrameButton')), labels.join(','));
    const froms = (w.msgs as Any[]).map(m => m.data.from);
    check('cross-origin frame still runs and posts', froms.includes('frame-ready'),
      JSON.stringify(w.msgs));
    const ready = (w.msgs as Any[]).find(m => m.data.from === 'frame-ready');
    check('cross-origin message origin correct',
      ready?.origin === `http://localhost:${port}`, JSON.stringify(ready));
    w.happyDOM.close();
  }

  // ── X-Frame-Options + SSRF + caps ───────────────────────────────
  {
    const dom = await buildDOM(
      `<html><body><iframe src="${base}/deny"></iframe></body></html>`,
      `${base}/page`, { externalResources: 'full' });
    await sleep(200);
    check('X-Frame-Options deny blocked',
      dom.frames[0]?.status === 'blocked', JSON.stringify(dom.frames));
    (dom.window as Any).happyDOM.close();
  }
  {
    delete process.env.HOLLOW_ALLOW_PRIVATE_HOSTS;
    try {
      const dom = await buildDOM(
        '<html><body><iframe src="http://169.254.169.254/latest/meta-data/"></iframe></body></html>',
        'https://example.com/page', { externalResources: 'full' });
      await sleep(200);
      check('SSRF frame source blocked',
        dom.frames[0]?.status === 'blocked', JSON.stringify(dom.frames));
      (dom.window as Any).happyDOM.close();
    } finally {
      process.env.HOLLOW_ALLOW_PRIVATE_HOSTS = '1';
    }
  }
  {
    const many = Array.from({ length: 20 }, () =>
      `<iframe src="${base}/frame"></iframe>`).join('');
    const dom = await buildDOM(`<html><body>${many}</body></html>`,
      `${base}/page`, { externalResources: 'full' });
    await sleep(300);
    const skipped = dom.frames.filter(f => f.status === 'skipped-cap').length;
    check('frame count cap skips excess', skipped > 0, JSON.stringify(dom.frames.map(f => f.status)));
    (dom.window as Any).happyDOM.close();
  }
  {
    const dom = await buildDOM(
      `<html><body><iframe src="${base}/nested?d=1"></iframe></body></html>`,
      `${base}/page`, { externalResources: 'full' });
    await sleep(600);
    // Depth cap is enforced inside nested builds; top frame loads,
    // and the recursion terminates instead of nesting forever.
    check('nested frames terminate at depth cap',
      dom.frames[0]?.status === 'loaded', JSON.stringify(dom.frames));
    (dom.window as Any).happyDOM.close();
  }

  {
    // SSR-rich perceive skips external subresources, but a
    // same-origin frame document is page content and still loads.
    const buttons = Array.from({ length: 20 }, (_, i) =>
      `<button>Main ${i}</button>`).join('');
    const dom = await buildDOM(
      `<html><body>${buttons}<iframe src="${base}/frame"></iframe></body></html>`,
      `${base}/page`, { externalResources: 'auto' });
    await sleep(300);
    check('same-origin frame loads on SSR-rich perceive',
      dom.frames[0]?.status === 'loaded', JSON.stringify(dom.frames));
    (dom.window as Any).happyDOM.close();
  }

  server.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch(err => { console.error(err); process.exit(1); });

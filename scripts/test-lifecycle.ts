/**
 * Document lifecycle and script ordering semantics: readyState
 * transitions, DOMContentLoaded before load, defer and module
 * scripts before DOMContentLoaded, html/body attribute merging
 * across segmented writes, window.onerror classic arguments,
 * dynamically inserted async=false scripts executing in
 * insertion order, and dynamic iframe navigation commit
 * (contentWindow.location at load, no spurious error).
 *
 * Run: npm run test:lifecycle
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

let passed = 0;
let failed = 0;
function check(label: string, cond: boolean, detail = '') {
  if (cond) { passed++; console.log(`  ok ${label}`); }
  else { failed++; console.log(`  FAIL ${label}${detail ? `, ${detail}` : ''}`); }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

async function main() {
  // ── Lifecycle order ─────────────────────────────────────────────
  {
    const html = `<html lang="en"><head><script>
      window.__e = ['head:' + document.readyState];
      document.addEventListener('readystatechange', () =>
        window.__e.push('rsc:' + document.readyState));
      document.addEventListener('DOMContentLoaded', () =>
        window.__e.push('dcl:' + document.readyState));
      window.addEventListener('DOMContentLoaded', () =>
        window.__e.push('win-dcl'));
      window.addEventListener('load', () =>
        window.__e.push('load:' + document.readyState));
    </script>
    <script defer>window.__e.push('defer-inline')</script>
    <script type="module">window.__e.push('module')</script>
    </head><body id="the-body" class="abc">
    <p>hi</p><script>window.__e.push('body:' + document.readyState)</script>
    </body></html>`;
    const r: Any = await buildDOM(html, 'https://example.com/',
      { externalResources: 'none' } as Any);
    const e: string[] = r.window.__e;
    check('head script sees loading', e[0] === 'head:loading', e.join(','));
    check('body script sees loading', e.includes('body:loading'), e.join(','));
    check('defer before DOMContentLoaded',
      e.indexOf('defer-inline') > -1 &&
      e.indexOf('defer-inline') < e.findIndex(x => x.startsWith('dcl:')),
      e.join(','));
    check('module before DOMContentLoaded',
      e.indexOf('module') > -1 &&
      e.indexOf('module') < e.findIndex(x => x.startsWith('dcl:')),
      e.join(','));
    check('DOMContentLoaded at interactive',
      e.includes('dcl:interactive') && e.includes('win-dcl'), e.join(','));
    check('load at complete after DOMContentLoaded',
      e.indexOf('load:complete') > e.indexOf('dcl:interactive'), e.join(','));
    check('readystatechange interactive then complete',
      e.indexOf('rsc:interactive') > -1 &&
      e.indexOf('rsc:interactive') < e.indexOf('rsc:complete'), e.join(','));
    check('final readyState complete',
      r.window.document.readyState === 'complete');
    check('body attributes survive segmented writes',
      r.window.document.body.id === 'the-body' &&
      r.window.document.body.className === 'abc');
    check('html attributes survive segmented writes',
      r.window.document.documentElement.getAttribute('lang') === 'en');
    try { r.window.close(); } catch { /* ignore */ }
  }

  // ── window.onerror classic arguments ────────────────────────────
  {
    const html = `<html><head><script>
      window.__e = [];
      window.onerror = function (m, s, l, c, err) {
        window.__e.push([typeof m, m, !!err]);
      };
      setTimeout(() => { throw new Error('boom'); }, 10);
    </script></head><body><p>hi</p></body></html>`;
    const r: Any = await buildDOM(html, 'https://example.com/',
      { externalResources: 'none' } as Any);
    await sleep(300);
    check('onerror receives message string once',
      r.window.__e.length === 1 &&
      r.window.__e[0][0] === 'string' &&
      r.window.__e[0][1] === 'boom' &&
      r.window.__e[0][2] === true,
      JSON.stringify(r.window.__e));
    try { r.window.close(); } catch { /* ignore */ }
  }

  // ── Dynamic script order + dynamic iframe commit ────────────────
  const server: Server = createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0];
    if (path === '/slow.js') {
      setTimeout(() => {
        res.setHeader('content-type', 'text/javascript');
        res.end('window.__order.push("slow")');
      }, 300);
      return;
    }
    if (path === '/fast.js') {
      res.setHeader('content-type', 'text/javascript');
      res.end('window.__order.push("fast")');
      return;
    }
    if (path === '/frame') {
      res.setHeader('content-type', 'text/html');
      res.end('<html><body><p>frame doc</p></body></html>');
      return;
    }
    res.statusCode = 404;
    res.end('nope');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const origin = `http://127.0.0.1:${port}`;
  try {
    const html = `<html><head><script>
      window.__order = [];
      window.__frame = [];
      window.addEventListener('load', () => {
        for (const name of ['slow', 'fast']) {
          const s = document.createElement('script');
          s.async = false;
          s.src = '/' + name + '.js';
          document.head.appendChild(s);
        }
        const f = document.createElement('iframe');
        f.addEventListener('error', () => window.__frame.push('error'));
        f.addEventListener('load', () =>
          window.__frame.push('load:' + f.contentWindow.location.href));
        f.src = '/frame';
        document.body.appendChild(f);
        window.__frame.push('appended:' + f.contentWindow.location.href);
      });
    </script></head><body><p>hi</p></body></html>`;
    const r: Any = await buildDOM(html, `${origin}/page`,
      { externalResources: 'full', settleProfile: 'act' } as Any);
    await sleep(1500);
    check('async=false dynamic scripts execute in insertion order',
      JSON.stringify(r.window.__order) === JSON.stringify(['slow', 'fast']),
      JSON.stringify(r.window.__order));
    check('dynamic iframe load sees committed location, no error',
      r.window.__frame.includes(`load:${origin}/frame`) &&
      !r.window.__frame.includes('error'),
      JSON.stringify(r.window.__frame));
    try { r.window.close(); } catch { /* ignore */ }
  } finally {
    server.close();
  }

  console.log(`\nlifecycle: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch(err => { console.error(err); process.exit(1); });

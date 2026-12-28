/**
 * Lane C: Ashby application-path diagnosis fixtures.
 *
 * Root cause class: SPA shells whose inline data payload contains
 * tag-shaped text (links inside a JSON job description) were counted
 * as SSR-rich, which disabled external bundle loading and stopped
 * the settle wait early, so detail/application pages came back as a
 * blank spinner while boards (no embedded payload) rendered.
 *
 * Fixtures, all general mechanisms:
 * A. SSR actionable counting ignores script/style/noscript/template/
 *    head payload text, counts real body markup.
 * B. Loader pattern: shell + fake payload links, inline script
 *    fetches a manifest, inserts a module bundle (via append()),
 *    bundle fetches job JSON, renders application form fields.
 * C. Delayed dynamic import() rendering.
 * D. Fetch-then-render, including a slow response body.
 * E. Loader inserting a classic bundle script.
 * F. Timer-delayed render on a sparse shell; MessageChannel render.
 * G. SSR-rich page settles fast and is not held by a slow
 *    cross-origin beacon.
 *
 * Run: npm run test:blackbox-c
 */

delete process.env.UPSTASH_REDIS_REST_URL;
delete process.env.UPSTASH_REDIS_REST_TOKEN;
delete process.env.REDIS_URL;
process.env.HOLLOW_ALLOW_PRIVATE_HOSTS = '1';
process.env.VERCEL = '1';
for (const k of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy',
  'ALL_PROXY', 'all_proxy', 'NODE_USE_ENV_PROXY']) delete process.env[k];

import { createServer, type Server } from 'http';
// Dynamic import inside main: the subresource guard installs at
// dom.ts import time and must see HOLLOW_ALLOW_PRIVATE_HOSTS first.

let passed = 0;
let failed = 0;
function check(label: string, cond: boolean, detail = '') {
  if (cond) { passed++; console.log(`  ok ${label}`); }
  else { failed++; console.log(`  FAIL ${label}${detail ? `, ${detail}` : ''}`); }
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

// Tag-shaped payload text, the Ashby __appData shape: a job
// description full of links embedded as JSON in an inline script.
const fakePayloadLinks = Array.from({ length: 30 },
  (_, i) => `<a href=\\"https://example.com/${i}\\">link ${i}</a>`).join(' ');

async function main() {
  const { buildDOM, countSsrActionable } = await import('../lib/hollow/dom');

  // ── A. SSR counting ────────────────────────────────────────────
  const shell = `<!DOCTYPE html><html><head><title>Job</title>` +
    `<meta name="description" content="${'<a href=x>y</a> '.repeat(20)}">` +
    `</head><body><noscript>${'<a href="/n">n</a>'.repeat(20)}</noscript>` +
    `<div id="root"><div class="spinner"></div></div>` +
    `<template>${'<button>t</button>'.repeat(20)}</template>` +
    `<script>window.__appData = {"description":"${fakePayloadLinks}"};</script>` +
    `</body></html>`;
  check('shell with payload links counts 0 SSR actionable',
    countSsrActionable(shell) === 0, `got ${countSsrActionable(shell)}`);
  const rich = `<html><body>${'<a href="/x">x</a>'.repeat(20)}` +
    `<script>var s = "${'<a href=y>y</a>'.repeat(20)}";</script></body></html>`;
  check('real body links still count', countSsrActionable(rich) === 20,
    `got ${countSsrActionable(rich)}`);

  // ── Fixture servers ────────────────────────────────────────────
  let beaconBase = '';
  const beacon: Server = createServer((_req, res) => {
    setTimeout(() => {
      res.setHeader('access-control-allow-origin', '*');
      res.setHeader('content-type', 'application/json');
      res.end('{"beacon":true}');
    }, 3_000);
  });
  await new Promise<void>(r => beacon.listen(0, '127.0.0.1', r));
  beaconBase = `http://127.0.0.1:${(beacon.address() as { port: number }).port}`;

  const server: Server = createServer((req, res) => {
    const route = req.url ?? '';
    const send = (type: string, body: string, delay = 0) => {
      setTimeout(() => {
        res.setHeader('content-type', type);
        res.end(body);
      }, delay);
    };
    switch (route) {
      case '/manifest.json':
        send('application/json', JSON.stringify({ entry: '/bundle.js' }), 400);
        break;
      case '/bundle.js':
        send('text/javascript', `
          const data = await (await fetch('/api/job')).json();
          document.getElementById('root').innerHTML =
            '<h1>' + data.title + '</h1><form>' +
            '<label>Full name <input name="name" type="text"></label>' +
            '<label>Email <input name="email" type="email"></label>' +
            '<label>Resume <input name="resume" type="file"></label>' +
            '<button type="submit">Submit application</button></form>';
        `, 200);
        break;
      case '/api/job':
        send('application/json', JSON.stringify({ title: 'Platform Engineer' }), 500);
        break;
      case '/entry.js':
        send('text/javascript', `
          await new Promise(r => setTimeout(r, 600));
          const lazy = await import('./lazy.js');
          document.getElementById('root').innerHTML = lazy.html;
        `);
        break;
      case '/lazy.js':
        send('text/javascript',
          `export const html = '<label>Cover letter ' +
           '<textarea name="cover"></textarea></label>' +
           '<button>Apply now</button>';`, 600);
        break;
      case '/api/slow-body':
        res.setHeader('content-type', 'application/json');
        res.write('{"title":"Slow');
        setTimeout(() => res.end(' Body Role"}'), 800);
        break;
      case '/classic-bundle.js':
        send('text/javascript', `
          document.getElementById('root').innerHTML =
            '<form><label>Phone <input name="phone" type="tel"></label>' +
            '<button type="submit">Send</button></form>';
        `, 600);
        break;
      default:
        res.statusCode = 404;
        res.end('nope');
    }
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  const fieldsOf = (doc: unknown) =>
    Array.from((doc as { querySelectorAll: (s: string) => ArrayLike<{ getAttribute: (n: string) => string | null }> })
      .querySelectorAll('input, textarea, button, select'))
      .map(el => el.getAttribute('name') ?? el.getAttribute('type') ?? 'button');

  // ── B. Loader pattern with payload links (Ashby shape) ─────────
  {
    const html = `<!DOCTYPE html><html><head><title>Job</title></head><body>` +
      `<div id="root"><div class="spinner"></div></div>` +
      `<script>window.__appData = {"description":"${fakePayloadLinks}"};` +
      `fetch('/manifest.json').then(r => r.json()).then(m => {` +
      `  const s = document.createElement('script');` +
      `  s.type = 'module'; s.src = m.entry;` +
      `  document.body.append(s);` +
      `});</script></body></html>`;
    const dom = await buildDOM(html, `${base}/job/123/application`);
    const fields = fieldsOf(dom.document);
    check('loader shell renders application fields',
      fields.includes('name') && fields.includes('email') &&
      fields.includes('resume'),
      `fields=${JSON.stringify(fields)} jsWait=${dom.timings.jsWaitMs}ms ` +
      `errors=${JSON.stringify(dom.vitality.getErrors())}`);
    check('loader shell external resources loaded',
      dom.externalResourcesLoaded === true);
    check('loader shell settles within long cap',
      dom.timings.jsWaitMs < 8_000, `jsWait=${dom.timings.jsWaitMs}ms`);
    try { (dom.window as unknown as { happyDOM: { close: () => void } }).happyDOM.close(); } catch { /* done */ }
  }

  // ── C. Delayed dynamic import ──────────────────────────────────
  {
    const html = `<!DOCTYPE html><html><body><div id="root"></div>` +
      `<script type="module" src="/entry.js"></script></body></html>`;
    const dom = await buildDOM(html, `${base}/job/456`);
    const fields = fieldsOf(dom.document);
    const text = (dom.document.body as unknown as { textContent: string }).textContent;
    check('delayed dynamic import renders fields',
      fields.includes('cover') && text.includes('Apply now'),
      `fields=${JSON.stringify(fields)} jsWait=${dom.timings.jsWaitMs}ms`);
    try { (dom.window as unknown as { happyDOM: { close: () => void } }).happyDOM.close(); } catch { /* done */ }
  }

  // ── D. Fetch-then-render, slow body ────────────────────────────
  {
    const html = `<!DOCTYPE html><html><body><div id="root"></div><script>` +
      `fetch('/api/slow-body').then(r => r.json()).then(d => {` +
      `  document.getElementById('root').innerHTML =` +
      `    '<h1>' + d.title + '</h1><input name="slowfield" type="text">';` +
      `});</script></body></html>`;
    const dom = await buildDOM(html, `${base}/slow`);
    const fields = fieldsOf(dom.document);
    check('slow-body fetch renders before settle',
      fields.includes('slowfield'),
      `fields=${JSON.stringify(fields)} jsWait=${dom.timings.jsWaitMs}ms`);
    try { (dom.window as unknown as { happyDOM: { close: () => void } }).happyDOM.close(); } catch { /* done */ }
  }

  // ── E. Loader inserting a classic bundle ───────────────────────
  // The bundle is served from a child process: the DOM runtime loads
  // classic scripts synchronously, so a same-process fixture server
  // can never answer while the load blocks this event loop.
  {
    const { spawn } = await import('child_process');
    const child = spawn(process.execPath, ['-e', `
      const { createServer } = require('http');
      const server = createServer((req, res) => {
        setTimeout(() => {
          res.setHeader('content-type', 'text/javascript');
          res.end("document.getElementById('root').innerHTML =" +
            " '<form><label>Phone <input name=\\"phone\\" type=\\"tel\\"></label>' +" +
            " '<button type=\\"submit\\">Send</button></form>';");
        }, 600);
      });
      server.listen(0, '127.0.0.1', () => console.log(server.address().port));
    `], { stdio: ['ignore', 'pipe', 'inherit'] });
    const childPort = await new Promise<string>((resolve, reject) => {
      child.stdout.once('data', d => resolve(String(d).trim()));
      child.once('error', reject);
    });
    const html = `<!DOCTYPE html><html><body>` +
      `<div id="root"><div class="spinner"></div></div><script>` +
      `fetch('/manifest.json').then(r => r.json()).then(() => {` +
      `  const s = document.createElement('script');` +
      `  s.src = 'http://127.0.0.1:${childPort}/classic-bundle.js';` +
      `  document.body.appendChild(s);` +
      `});</script></body></html>`;
    const dom = await buildDOM(html, `${base}/classic`);
    child.kill();
    const fields = fieldsOf(dom.document);
    check('classic bundle loader renders fields',
      fields.includes('phone'),
      `fields=${JSON.stringify(fields)} jsWait=${dom.timings.jsWaitMs}ms`);
    try { (dom.window as unknown as { happyDOM: { close: () => void } }).happyDOM.close(); } catch { /* done */ }
  }

  // ── F. Timer-delayed render + MessageChannel on sparse shell ───
  {
    const html = `<!DOCTYPE html><html><body><div id="root"></div><script>` +
      `setTimeout(() => {` +
      `  const ch = new MessageChannel();` +
      `  ch.port1.onmessage = () => {` +
      `    document.getElementById('root').innerHTML =` +
      `      '<button>Delayed render</button>';` +
      `  };` +
      `  ch.port2.postMessage(null);` +
      `}, 900);</script></body></html>`;
    const dom = await buildDOM(html, `${base}/timer`);
    const text = (dom.document.body as unknown as { textContent: string }).textContent;
    check('timer + MessageChannel delayed render lands',
      text.includes('Delayed render'),
      `jsWait=${dom.timings.jsWaitMs}ms errors=${JSON.stringify(dom.vitality.getErrors())}`);
    try { (dom.window as unknown as { happyDOM: { close: () => void } }).happyDOM.close(); } catch { /* done */ }
  }

  // ── G. SSR-rich page: fast settle, beacon does not hold it ─────
  {
    const links = Array.from({ length: 30 },
      (_, i) => `<a href="/story/${i}">Story ${i} headline text</a>`).join('');
    const html = `<!DOCTYPE html><html><body><main>${links}` +
      `<p>${'News body text. '.repeat(40)}</p></main><script>` +
      `fetch('${beaconBase}/beacon').catch(() => {});</script></body></html>`;
    const dom = await buildDOM(html, `${base}/news`);
    const count = (dom.document as unknown as {
      querySelectorAll: (s: string) => ArrayLike<unknown>;
    }).querySelectorAll('a').length;
    check('SSR-rich page keeps its links', count === 30, `count=${count}`);
    check('SSR-rich page settles fast despite slow beacon',
      dom.timings.jsWaitMs < 2_000, `jsWait=${dom.timings.jsWaitMs}ms`);
    try { (dom.window as unknown as { happyDOM: { close: () => void } }).happyDOM.close(); } catch { /* done */ }
  }

  server.close();
  beacon.close();
  await sleep(50);
  console.log(`\ntest-blackbox-c: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});

/**
 * General fixes from the live ATS test:
 * A. ES module execution (static/dynamic/importmap/json/circular/
 *    top-level await/import.meta/dynamic insertion/nomodule).
 * B. ID alignment contract across map tiers and act enumeration.
 * C. Text tier never drops form fields; generic form pages escalate.
 * D. Label extraction for custom-question shapes.
 *
 * Run: npm run test:modules-ids
 */

delete process.env.UPSTASH_REDIS_REST_URL;
delete process.env.UPSTASH_REDIS_REST_TOKEN;
delete process.env.REDIS_URL;
process.env.HOLLOW_ALLOW_PRIVATE_HOSTS = '1';
process.env.VERCEL = '1';
for (const k of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy',
  'ALL_PROXY', 'all_proxy', 'NODE_USE_ENV_PROXY']) delete process.env[k];

import { createServer } from 'http';
import { createHash } from 'crypto';
import { buildDOM } from '../lib/hollow/dom';
import { generateGDGSpatial } from '../lib/hollow/gdg-spatial';
import { calculateLayout } from '../lib/hollow/yoga-layout';
import { listActionable, fieldLabel } from '../lib/hollow/actionable';
import { transformModule } from '../lib/hollow/modules';
import { perceiveCore } from '../lib/hollow/pipeline';
import { performActSequence } from '../lib/hollow/act';

let passed = 0;
let failed = 0;
function check(label: string, cond: boolean, detail = '') {
  if (cond) { passed++; console.log(`  ok ${label}`); }
  else { failed++; console.log(`  FAIL ${label}${detail ? `, ${detail}` : ''}`); }
}

async function main() {
  // ── Transform unit checks ──────────────────────────────────────
  const tricky = transformModule(
    'const s = "import.meta in a string"; const r = /import\\.meta/;' +
    'export const x = import.meta.url; export default 42;',
    'https://example.com/mod.js',
  );
  check('transform leaves strings/regex import.meta alone',
    tricky.code.includes('"import.meta in a string"') &&
    tricky.code.includes('/import\\.meta/'));
  check('transform rewrites real import.meta',
    tricky.code.includes('__hollowImportMeta.url'));

  // ── Module fixture server ──────────────────────────────────────
  const entryCode = `
    import { greeting } from './dep.js';
    import data from './data.json' with { type: 'json' };
    import { aValue } from './circ-a.js';
    const lazy = await import('./lazy.js');
    const bare = await import('bare-lib');
    document.body.innerHTML =
      '<button id="go">' + greeting + ' ' + data.answer + ' ' +
      lazy.name + ' ' + bare.name + ' ' + aValue + '</button>' +
      '<a href="/apply">Apply</a>';
    document.body.dataset.meta = import.meta.url;
  `;
  const integrity = 'sha384-' + createHash('sha384').update(entryCode).digest('base64');
  const server = createServer((req, res) => {
    const routes: Record<string, [string, string]> = {
      '/entry.js': ['text/javascript', entryCode],
      '/dep.js': ['text/javascript', `export const greeting = 'hello';`],
      '/data.json': ['application/json', JSON.stringify({ answer: 42 })],
      '/lazy.js': ['text/javascript', `export const name = 'lazy';`],
      '/bare.js': ['text/javascript', `export const name = 'bare';`],
      '/circ-a.js': ['text/javascript',
        `import { bValue } from './circ-b.js'; export const aValue = 'A' + bValue;`],
      '/circ-b.js': ['text/javascript',
        `import { aValue } from './circ-a.js'; export const bValue = 'B';`],
      '/dynamic.js': ['text/javascript',
        `document.body.dataset.dynamicModule = String(Number(document.body.dataset.dynamicModule || 0) + 1);`],
    };
    const route = routes[req.url ?? ''];
    if (!route) { res.statusCode = 404; res.end('nope'); return; }
    res.setHeader('content-type', route[0]);
    res.end(route[1]);
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const address = server.address() as { port: number };
  const base = `http://127.0.0.1:${address.port}`;

  try {
    const html = `<!DOCTYPE html><html><head>
      <script type="importmap">{"imports":{"bare-lib":"${base}/bare.js"}}</script>
      </head><body><div id="root">shell</div>
      <script type="module" src="${base}/entry.js" integrity="${integrity}"></script>
      <script nomodule>document.body.innerHTML = 'nomodule ran';</script>
      <script>
        const el = document.createElement('script');
        el.setAttribute('type', 'module');
        el.setAttribute('src', '${base}/dynamic.js');
        document.head.appendChild(el);
      </script>
      </body></html>`;
    const dom = await buildDOM(html, `${base}/`, { externalResources: 'full' });
    const bodyText = dom.document.body.textContent ?? '';
    check('module entry boots with imports/json/dynamic/bare/circular',
      bodyText.includes('hello 42 lazy bare AB'), bodyText.slice(0, 200));
    check('import.meta.url is the module URL',
      (dom.document.body as unknown as { dataset: Record<string, string> })
        .dataset.meta === `${base}/entry.js`);
    check('dynamically inserted module script executes',
      (dom.document.body as unknown as { dataset: Record<string, string> })
        .dataset.dynamicModule === '1');
    check('nomodule script does not run', bodyText.includes('hello 42'));
    check('no module js errors', dom.vitality.getErrors().length === 0,
      JSON.stringify(dom.vitality.getErrors()));
    dom.window.happyDOM.close();

    // Inline module with top-level await and relative import.
    const inline = await buildDOM(
      `<html><body><div>shell</div><script type="module">
        const dep = await import('./dep.js');
        document.body.innerHTML = '<button>' + dep.greeting + ' inline</button>';
      </script></body></html>`,
      `${base}/page`, { externalResources: 'full' },
    );
    check('inline module with top-level await executes',
      (inline.document.body.textContent ?? '').includes('hello inline'));
    inline.window.happyDOM.close();

    // Integrity mismatch refuses execution.
    const bad = await buildDOM(
      `<html><body><div>shell</div>
       <script type="module" src="${base}/entry.js" integrity="sha384-invalid"></script>
       </body></html>`,
      `${base}/`, { externalResources: 'full' },
    );
    check('integrity mismatch blocks module',
      !(bad.document.body.textContent ?? '').includes('hello 42') &&
      bad.vitality.getErrors().some(e => e.message.includes('Integrity')));
    bad.window.happyDOM.close();
  } finally {
    server.close();
  }

  // ── ID alignment + labels fixture ──────────────────────────────
  const formHtml = `<!DOCTYPE html><html><body>
    <a href="/one">One</a>
    <a>No href anchor</a>
    <input type="hidden" name="csrf" value="x">
    <div role="presentation" tabindex="-1">not actionable</div>
    <form>
      <label for="email">Email address</label>
      <input id="email" name="email" type="email">
      <label>Full name <input name="fullname" type="text"></label>
      <div class="question"><div>Are you legally eligible to work in Canada?</div>
        <div><label><input type="radio" name="eligible" value="yes" checked> Yes</label>
        <label><input type="radio" name="eligible" value="no"> No</label></div></div>
      <fieldset><legend>Pronouns</legend>
        <label><input type="checkbox" name="pronouns" value="he"> He/him</label>
      </fieldset>
      <input type="text" aria-label="Desired salary" name="salary">
      <span id="loc-label">Current location</span>
      <input type="text" aria-labelledby="loc-label" name="location">
      <div style="display:none"><button>Hidden action</button>
        <input type="file" name="resume"></div>
      <div contenteditable="true">Notes</div>
      <button type="submit">Submit application</button>
    </form>
    <a href="/two">Two</a>
  </body></html>`;
  const dom = await buildDOM(formHtml, 'https://example.com/apply', {
    externalResources: 'none',
  });
  const canonical = listActionable(dom.document as never);
  const canonicalNames = canonical.map(el =>
    el.getAttribute('name') ?? (el.textContent ?? '').trim().slice(0, 30));
  check('hidden input excluded, hidden button/file included',
    !canonicalNames.includes('csrf') &&
    canonicalNames.includes('Hidden action') &&
    canonicalNames.includes('resume'),
    canonicalNames.join(','));
  check('no-href anchor, presentation role, tabindex -1 excluded',
    !canonicalNames.includes('No href anchor') &&
    !canonicalNames.includes('not actionable'));

  const { layoutMap } = await calculateLayout(
    dom.document.body as unknown as Element, dom.window);
  const gdg = generateGDGSpatial(
    dom.document.body as unknown as Element, dom.window,
    layoutMap, new Map(), new Map(), new Map());
  const mapIds = [...gdg.map.matchAll(/\[(\d+)\] (?:input:\w+|a|button|select|textarea|div)/g)]
    .map(m => Number(m[1]));
  check('spatial map IDs are canonical 1..N in order',
    JSON.stringify(mapIds) === JSON.stringify(canonical.map((_, i) => i + 1)),
    `map=${mapIds.join(',')} canonical=${canonical.length}\n${gdg.map}`);
  check('map labels: label[for]', gdg.map.includes('label:"Email address"'), gdg.map);
  check('map labels: wrapping label', gdg.map.includes('label:"Full name"'), gdg.map);
  check('map labels: custom question preceding text',
    gdg.map.includes('label:"Are you legally eligible to work in Canada?: Yes"'), gdg.map);
  check('map labels: aria-label', gdg.map.includes('label:"Desired salary"'), gdg.map);
  check('map labels: aria-labelledby', gdg.map.includes('label:"Current location"'), gdg.map);
  check('map shows checked radio', /input:radio[^\n]*checked/.test(gdg.map), gdg.map);
  check('map marks hidden actionable', /Hidden action[^\n]*hidden/.test(gdg.map), gdg.map);
  const emailEl = canonical.find(el => el.getAttribute('name') === 'email')!;
  check('fieldLabel direct', fieldLabel(emailEl) === 'Email address');
  dom.window.happyDOM.close();

  // ── Text tier: form fields preserved, generic form escalates ──
  const filler = '<p>' + 'word '.repeat(60) + '</p>';
  const largeForm = `<html><head><title>Job</title></head><body>
    <h1>Role</h1>${filler.repeat(300)}
    <form><label for="e">Email</label><input id="e" name="email" type="email">
    <button type="submit">Apply</button></form>
    <a href="/apply">Apply link</a></body></html>`;
  check('large form fixture is >80KB', largeForm.length > 80_000,
    String(largeForm.length));
  const escalated = await perceiveCore({
    html: largeForm, url: 'https://example.com/jobs/1', includeDomDelta: false,
  });
  check('generic large form page escalates out of text tier',
    escalated.tier !== 'text', escalated.tier);
  check('escalated map contains the email field with label',
    escalated.gdgMap.includes('input:email') &&
    escalated.gdgMap.includes('label:"Email"'), escalated.gdgMap.slice(0, 600));

  const textSite = await perceiveCore({
    html: largeForm, url: 'https://news.ycombinator.com/item?id=1',
    includeDomDelta: false,
  });
  check('known text site stays text tier', textSite.tier === 'text', textSite.tier);
  check('text map includes form field with canonical ID and label',
    /\[\d+\] input:email label:"Email"/.test(textSite.gdgMap),
    textSite.gdgMap.slice(0, 800));
  check('text map IDs match canonical enumeration',
    textSite.actionableCount === 3, String(textSite.actionableCount));

  // ── Controlled-input fill: framework value tracking ───────────
  const controlled = await perceiveCore({
    url: 'https://example.com/controlled',
    html: `<html><body><input id="name" name="name"><button id="rerender">Rerender</button>
      <script>
        const el = document.getElementById('name');
        let state = '';
        const proto = Object.getPrototypeOf(el);
        const desc = Object.getOwnPropertyDescriptor(proto, 'value');
        let tracked = desc.get.call(el);
        Object.defineProperty(el, 'value', {
          get() { return desc.get.call(this); },
          set(v) { tracked = v; desc.set.call(this, v); },
        });
        el.addEventListener('input', () => {
          if (el.value !== tracked) { tracked = el.value; state = el.value; }
        });
        document.getElementById('rerender').addEventListener('click', () => {
          desc.set.call(el, state);
          document.title = 'state:' + state;
        });
      </script></body></html>`,
    includeDomDelta: false,
  });
  const rerendered = await performActSequence(controlled.sessionId, [
    { type: 'fill', elementId: 1, value: 'Ada' },
    { type: 'click', elementId: 2 },
  ]);
  const rerenderMap = String(rerendered.payload.gdgMap ?? '');
  check('fill updates controlled-input state, survives re-render',
    rerenderMap.includes('value:"Ada"'), rerenderMap.slice(0, 400));

  console.log(`\n${passed} passed, ${failed} failed`);
  // Fetch keepalive sockets to the fixture server hold the loop.
  process.exit(failed > 0 ? 1 : 0);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});

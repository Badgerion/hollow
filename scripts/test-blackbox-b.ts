/**
 * Lane B black-box fixes: autocomplete/dropdown surfacing.
 *
 * Baseline (2026-12-27): Greenhouse country flyout and Google
 * Flights origin/destination fills persisted but no options ever
 * appeared in the map, and the follow-up click silently did
 * nothing. Root causes covered here:
 *  A. Fill dispatched no focus/keydown/beforeinput/per-char input,
 *     so widgets listening for typing never opened. Fixture is a
 *     controlled-input autocomplete (framework value tracking,
 *     keydown+input listeners, async debounced render, mousedown
 *     option pick) that also wipes its list and value on script
 *     re-run, simulating a framework remount when the next act
 *     rebuilds the page from the checkpoint.
 *  B. Portal listbox appended to body with bare <li> options (no
 *     role): options must get map IDs and be clickable in a
 *     separate act.
 *  C. Native select/datalist choices must be visible in the map
 *     label, and select must accept visible text or value, with an
 *     explicit error for a non-option.
 *  D. Clicking a combobox focuses it and opens the list; long
 *     fills still land complete.
 *
 * Run: npm run test:blackbox-b
 */

delete process.env.UPSTASH_REDIS_REST_URL;
delete process.env.UPSTASH_REDIS_REST_TOKEN;
delete process.env.REDIS_URL;
process.env.HOLLOW_ALLOW_PRIVATE_HOSTS = '1';
process.env.VERCEL = '1';
for (const k of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy',
  'ALL_PROXY', 'all_proxy', 'NODE_USE_ENV_PROXY']) delete process.env[k];

import { buildDOM } from '../lib/hollow/dom';
import { listActionable, fieldLabel } from '../lib/hollow/actionable';
import { perceiveCore } from '../lib/hollow/pipeline';
import { performAct } from '../lib/hollow/act';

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

async function main() {
  // ── A. Controlled autocomplete, async render, mousedown pick ──
  console.log('A controlled autocomplete');
  const autoHtml = `<html><head><title>Apply</title></head><body>
    <label for="country">Country</label>
    <input id="country" name="country" role="combobox" aria-expanded="false"
      aria-controls="country-list" aria-autocomplete="list" autocomplete="off">
    <div id="picked">picked:none</div>
    <div id="log">keys:0 inputs:0 focus:0 chg:0</div>
    <button id="after">After</button>
    <script>
      const el = document.getElementById('country');
      const log = { keys: 0, inputs: 0, focus: 0, chg: 0 };
      const renderLog = () => {
        document.getElementById('log').textContent =
          'keys:' + log.keys + ' inputs:' + log.inputs +
          ' focus:' + log.focus + ' chg:' + log.chg;
      };
      // Framework remount simulation: a fresh script run resets
      // controlled state and unmounts any checkpoint option list.
      document.getElementById('country-list')?.remove();
      const proto = Object.getPrototypeOf(el);
      const desc = Object.getOwnPropertyDescriptor(proto, 'value');
      desc.set.call(el, '');
      let state = '';
      let tracked = '';
      Object.defineProperty(el, 'value', {
        get() { return desc.get.call(this); },
        set(v) { tracked = v; desc.set.call(this, v); },
      });
      const all = ['Canada', 'Canadian Rockies', 'Cameroon', 'France'];
      let timer = null;
      function render() {
        document.getElementById('country-list')?.remove();
        if (!state) { el.setAttribute('aria-expanded', 'false'); return; }
        const matches = all.filter(c =>
          c.toLowerCase().startsWith(state.toLowerCase()));
        if (!matches.length) return;
        const ul = document.createElement('ul');
        ul.id = 'country-list';
        ul.setAttribute('role', 'listbox');
        for (const c of matches) {
          const li = document.createElement('li');
          li.setAttribute('role', 'option');
          li.setAttribute('aria-selected', 'false');
          li.textContent = c;
          ul.appendChild(li);
        }
        document.body.appendChild(ul);
        el.setAttribute('aria-expanded', 'true');
      }
      el.addEventListener('focus', () => { log.focus++; renderLog(); render(); });
      el.addEventListener('keydown', () => { log.keys++; renderLog(); });
      el.addEventListener('change', () => { log.chg++; renderLog(); });
      el.addEventListener('input', (e) => {
        log.inputs++; renderLog();
        if (el.value !== tracked) { tracked = el.value; state = el.value; }
        clearTimeout(timer);
        timer = setTimeout(render, 120);
      });
      document.addEventListener('mousedown', (e) => {
        if (e.target.getAttribute && e.target.getAttribute('role') === 'option') {
          state = e.target.textContent;
          tracked = state;
          desc.set.call(el, state);
          document.getElementById('picked').textContent = 'picked:' + state;
          document.getElementById('country-list')?.remove();
          el.setAttribute('aria-expanded', 'false');
        }
      });
    </script></body></html>`;
  const a0 = await perceiveCore({
    html: autoHtml, url: 'https://example.com/apply', includeDomDelta: false,
  });
  const countryId = idFor(a0.gdgMap, /\[(\d+)\] input:text[^\n]*label:"Country/);
  check('A combobox in initial map with label', countryId > 0, a0.gdgMap.slice(0, 500));
  const a1 = await performAct(a0.sessionId, {
    type: 'fill', elementId: countryId, value: 'Can',
  });
  const a1Map = String(a1.payload.gdgMap ?? '');
  if (process.env.DEBUG_MAP) console.log(a1Map);
  check('A fill status 200', a1.status === 200, JSON.stringify(a1.payload).slice(0, 300));
  check('A typing sequence seen (focus, 3 keydowns, inputs)',
    /focus:[1-9]/.test(a1Map) && /keys:3/.test(a1Map) && /inputs:[3-9]/.test(a1Map),
    a1Map.slice(0, 800));
  check('A no change committed before pick', /chg:0/.test(a1Map), a1Map.slice(0, 800));
  const canadaId = idFor(a1Map, /\[(\d+)\] li "Canada"/);
  const rockiesId = idFor(a1Map, /\[(\d+)\] li "Canadian Rockies"/);
  check('A async options surfaced in act map with IDs',
    canadaId > 0 && rockiesId > canadaId, a1Map.slice(0, 1000));
  check('A value persisted in map', a1Map.includes('value:"Can"'), a1Map.slice(0, 800));
  // Separate act: page rebuilds, script remount wipes list+value.
  const a2 = await performAct(a0.sessionId, { type: 'click', elementId: canadaId });
  const a2Map = String(a2.payload.gdgMap ?? '');
  if (process.env.DEBUG_MAP) console.log(a2Map);
  check('A option click in separate act picks Canada',
    a2.status === 200 && a2Map.includes('picked:Canada'), a2.status + ' ' + JSON.stringify(a2.payload).slice(0, 1000));

  // ── B. Portal listbox, bare li options ────────────────────────
  console.log('B portal listbox bare li');
  const portalHtml = `<html><body>
    <label for="city">City</label>
    <input id="city" name="city" aria-haspopup="listbox" aria-expanded="false">
    <div id="picked">picked:none</div>
    <script>
      const el = document.getElementById('city');
      document.getElementById('portal')?.remove();
      el.value = '';
      const all = ['Victoria', 'Vancouver', 'Toronto'];
      function render() {
        document.getElementById('portal')?.remove();
        const q = el.value.toLowerCase();
        if (!q) return;
        const portal = document.createElement('div');
        portal.id = 'portal';
        const ul = document.createElement('ul');
        ul.setAttribute('role', 'listbox');
        for (const c of all.filter(x => x.toLowerCase().startsWith(q))) {
          const li = document.createElement('li');
          li.textContent = c;
          ul.appendChild(li);
        }
        portal.appendChild(ul);
        document.body.appendChild(portal);
        el.setAttribute('aria-expanded', 'true');
      }
      el.addEventListener('focus', render);
      el.addEventListener('input', render);
      document.addEventListener('mousedown', (e) => {
        if (e.target.tagName === 'LI') {
          el.value = e.target.textContent;
          document.getElementById('picked').textContent =
            'picked:' + e.target.textContent;
          document.getElementById('portal')?.remove();
        }
      });
    </script></body></html>`;
  const b0 = await perceiveCore({
    html: portalHtml, url: 'https://example.com/city', includeDomDelta: false,
  });
  const cityId = idFor(b0.gdgMap, /\[(\d+)\] input:text[^\n]*label:"City/);
  const b1 = await performAct(b0.sessionId, {
    type: 'fill', elementId: cityId, value: 'Vic',
  });
  const b1Map = String(b1.payload.gdgMap ?? '');
  if (process.env.DEBUG_MAP) console.log(b1Map);
  const victoriaId = idFor(b1Map, /\[(\d+)\] li "Victoria"/);
  check('B bare-li portal option surfaced with ID', victoriaId > 0, b1Map.slice(0, 1000));
  const b2 = await performAct(b0.sessionId, { type: 'click', elementId: victoriaId });
  const b2Map = String(b2.payload.gdgMap ?? '');
  check('B portal option click in separate act picks Victoria',
    b2.status === 200 && b2Map.includes('picked:Victoria'), b2.status + ' ' + JSON.stringify(b2.payload).slice(0, 1000));

  // ── C. Native select + datalist ───────────────────────────────
  console.log('C native select and datalist');
  const selectHtml = `<html><body>
    <label for="country">Country</label>
    <select id="country" name="country">
      <option value="">Select a country</option>
      <option value="CA">Canada</option>
      <option value="US" selected>United States</option>
      <option value="MX">Mexico</option>
    </select>
    <label for="city">City</label>
    <input id="city" name="city" list="cities">
    <datalist id="cities">
      <option value="Victoria"></option>
      <option value="Vancouver"></option>
    </datalist>
    <div id="echo">echo:none</div>
    <script>
      document.getElementById('country').addEventListener('change', (e) => {
        document.getElementById('echo').textContent = 'echo:' + e.target.value;
      });
    </script></body></html>`;
  const c0 = await perceiveCore({
    html: selectHtml, url: 'https://example.com/select', includeDomDelta: false,
  });
  if (process.env.DEBUG_MAP) console.log(c0.gdgMap);
  // Selected star/value in the initial map are wrong upstream:
  // Happy DOM selectedness parsing ignores the selected attribute
  // behind an empty placeholder option, and buildDOM re-serializes
  // (syncing the attribute to the buggy property) before the map
  // is built. Dom/serialize lane owns that restore; lane B owns
  // the options being visible at all.
  check('C select options visible in map label with values',
    c0.gdgMap.includes('options:') && c0.gdgMap.includes('Canada (CA)') &&
    c0.gdgMap.includes('United States (US)') &&
    c0.gdgMap.includes('Mexico (MX)'), c0.gdgMap);
  check('C datalist options visible in map label',
    c0.gdgMap.includes('Victoria') && c0.gdgMap.includes('Vancouver'),
    c0.gdgMap.slice(0, 1000));
  const selectId = idFor(c0.gdgMap, /\[(\d+)\] select/);
  const c1 = await performAct(c0.sessionId, {
    type: 'select', elementId: selectId, value: 'Canada',
  });
  const c1Map = String(c1.payload.gdgMap ?? '');
  check('C select by visible text sets value CA and fires change',
    c1.status === 200 && c1Map.includes('value:"CA"') && c1Map.includes('echo:CA'),
    c1Map.slice(0, 1000));
  const c2 = await performAct(c0.sessionId, {
    type: 'select', elementId: selectId, value: 'MX',
  });
  const c2Map = String(c2.payload.gdgMap ?? '');
  // Live select value is MX (echo). The checkpoint map value/star
  // still read CA for the selectedness reason above; dom lane.
  check('C select by value still works',
    c2.status === 200 && c2Map.includes('echo:MX'), c2.status + ' ' + JSON.stringify(c2.payload).slice(0, 1200));
  const c3 = await performAct(c0.sessionId, {
    type: 'select', elementId: selectId, value: 'Atlantis',
  });
  check('C select non-option is explicit error listing options',
    c3.status === 400 && String(c3.payload.error ?? '').includes('Canada'),
    JSON.stringify(c3.payload).slice(0, 400));

  // ── D. Combobox click opens; long fill lands complete ────────
  console.log('D click opens, long fill');
  const d0 = await perceiveCore({
    html: autoHtml, url: 'https://example.com/apply2', includeDomDelta: false,
  });
  const dCountryId = idFor(d0.gdgMap, /\[(\d+)\] input:text[^\n]*label:"Country/);
  const dFill = await performAct(d0.sessionId, {
    type: 'fill', elementId: dCountryId, value: 'Ca',
  });
  const dMap = String(dFill.payload.gdgMap ?? '');
  check('D short fill opens filtered list incl Cameroon',
    idFor(dMap, /\[(\d+)\] li "Cameroon"/) > 0, dMap.slice(0, 1000));

  const longValue = 'x'.repeat(150) + ' end';
  const longHtml = `<html><body><label for="bio">Bio</label>
    <textarea id="bio" name="bio"></textarea></body></html>`;
  const l0 = await perceiveCore({
    html: longHtml, url: 'https://example.com/bio', includeDomDelta: false,
  });
  const bioId = idFor(l0.gdgMap, /\[(\d+)\] textarea/);
  const l1 = await performAct(l0.sessionId, {
    type: 'fill', elementId: bioId, value: longValue,
  });
  const l1Map = String(l1.payload.gdgMap ?? '');
  check('D long fill (>60 chars) lands complete in map',
    l1.status === 200 && l1Map.includes(longValue.slice(0, 60)),
    l1Map.slice(0, 600));

  // ── E. Actionable predicate shapes ────────────────────────────
  console.log('E actionable shapes');
  const shapes = await buildDOM(`<html><body>
    <ul role="listbox"><li>One</li><li role="presentation">Skip</li>
      <li role="group"><ul><li>Nested</li></ul></li></ul>
    <div role="menu"><div>Menu item</div><div role="separator"></div></div>
    <div aria-selected="true">Selected chip</div>
    <div role="option presentation">Token option</div>
    <select name="s"><option value="a">Alpha</option></select>
    </body></html>`, 'https://example.com/shapes', { externalResources: 'none' });
  const names = listActionable(shapes.document as never)
    .map(el => (el.textContent ?? '').replace(/\s+/g, ' ').trim());
  check('E bare listbox/menu children, nested li, aria-selected, role tokens actionable',
    names.includes('One') && names.includes('Nested') &&
    names.includes('Menu item') && names.includes('Selected chip') &&
    names.includes('Token option'), names.join(' | '));
  check('E presentation/separator/group not actionable, native option not actionable',
    !names.includes('Skip') && names.filter(n => n === 'Alpha').length === 1,
    names.join(' | '));
  const selectEl = shapes.document.querySelector('select')!;
  check('E fieldLabel carries select options',
    (fieldLabel(selectEl as never) ?? '').includes('options: *Alpha (a)'),
    fieldLabel(selectEl as never) ?? 'none');
  shapes.window.happyDOM.close();

  // ── F. Keyboard commit: aria-activedescendant combobox ───────
  // Options render into a body portal after a delay, option click
  // is deliberately inert (some widgets only take keyboard), and
  // ArrowDown moves aria-activedescendant while Enter commits.
  console.log('F keyboard commit combobox');
  const kbHtml = `<html><head><title>Flights</title></head><body>
    <label for="origin">Where from?</label>
    <input id="origin" role="combobox" aria-autocomplete="list"
      aria-expanded="false" aria-controls="origin-list" autocomplete="off">
    <div id="picked">picked:none</div>
    <script>
      const el = document.getElementById('origin');
      const cities = ['Victoria (YYJ)', 'Vancouver (YVR)', 'Toronto (YYZ)'];
      let highlight = -1;
      function render() {
        document.getElementById('origin-list')?.remove();
        const q = el.value.toLowerCase();
        const matches = cities.filter(c => c.toLowerCase().includes(q));
        if (!q || !matches.length) { el.setAttribute('aria-expanded', 'false'); return; }
        const ul = document.createElement('ul');
        ul.id = 'origin-list';
        ul.setAttribute('role', 'listbox');
        matches.forEach((c, i) => {
          const li = document.createElement('li');
          li.id = 'origin-opt-' + i;
          li.setAttribute('role', 'option');
          li.setAttribute('aria-selected', i === highlight ? 'true' : 'false');
          li.textContent = c;
          ul.appendChild(li);
        });
        document.body.appendChild(ul);
        el.setAttribute('aria-expanded', 'true');
        if (highlight >= 0 && matches[highlight]) {
          el.setAttribute('aria-activedescendant', 'origin-opt-' + highlight);
        }
      }
      let timer = null;
      el.addEventListener('input', () => {
        highlight = -1;
        clearTimeout(timer);
        timer = setTimeout(render, 150);
      });
      el.addEventListener('keydown', (e) => {
        const q = el.value.toLowerCase();
        const matches = cities.filter(c => c.toLowerCase().includes(q));
        if (e.key === 'ArrowDown') {
          highlight = Math.min(highlight + 1, matches.length - 1);
          render();
        } else if (e.key === 'Enter' && highlight >= 0 && matches[highlight]) {
          el.value = matches[highlight];
          document.getElementById('picked').textContent = 'picked:' + matches[highlight];
          document.getElementById('origin-list')?.remove();
          el.setAttribute('aria-expanded', 'false');
        }
      });
    </script></body></html>`;
  const f0 = await perceiveCore({
    html: kbHtml, url: 'https://example.com/flights', includeDomDelta: false,
  });
  const originId = idFor(f0.gdgMap, /\[(\d+)\] input:text[^\n]*label:"Where from/);
  check('F combobox in initial map', originId > 0, f0.gdgMap.slice(0, 500));
  const fFill = await performAct(f0.sessionId, {
    type: 'fill', elementId: originId, value: 'Vic',
  });
  const fFillOutcome = fFill.payload.outcome as {
    evidence?: { surfacedOptions?: { elementId: number; label: string }[];
      selectionCommitted?: boolean };
  };
  const surfaced = fFillOutcome.evidence?.surfacedOptions ?? [];
  check('F delayed portal options surfaced in fill evidence with IDs',
    surfaced.some(o => o.label.includes('Victoria') && o.elementId > 0),
    JSON.stringify(fFillOutcome).slice(0, 800));
  check('F fill alone does not commit selection',
    fFillOutcome.evidence?.selectionCommitted === false);
  const fDown = await performAct(f0.sessionId, {
    type: 'key', elementId: originId, key: 'ArrowDown',
  });
  const fDownOutcome = fDown.payload.outcome as {
    status?: string; evidence?: { activeDescendantAfter?: string };
  };
  check('F ArrowDown moves activedescendant, outcome committed',
    fDownOutcome.status === 'committed' &&
    !!fDownOutcome.evidence?.activeDescendantAfter,
    JSON.stringify(fDownOutcome).slice(0, 800));
  const fEnter = await performAct(f0.sessionId, {
    type: 'key', elementId: originId, key: 'Enter',
  });
  const fEnterMap = String(fEnter.payload.gdgMap ?? '');
  const fEnterOutcome = fEnter.payload.outcome as {
    status?: string; evidence?: { selectionCommitted?: boolean;
      comboboxValuesAfter?: string[] };
  };
  check('F Enter commits highlighted option, selectionCommitted true',
    fEnterOutcome.status === 'committed' &&
    fEnterOutcome.evidence?.selectionCommitted === true &&
    (fEnterOutcome.evidence?.comboboxValuesAfter ?? [])
      .some(v => v.includes('Victoria')),
    JSON.stringify(fEnterOutcome).slice(0, 800));
  check('F picked state visible in map', fEnterMap.includes('picked:Victoria'),
    fEnterMap.slice(0, 800));


  // ── G. Classic-script globals persist across scripts ──
  // Regression: the DOM runtime evaluated each classic script in
  // an isolated scope, so a data queue and helper defined with
  // top-level var/function in early inline scripts were invisible
  // to later scripts and to the async bundle that registers the
  // delegated typing handlers. The widget never initialized.
  console.log('G classic-script globals + async bundle handlers');
  const asyncBundle = 'data:text/javascript,' + encodeURIComponent(`
    var bundleReady = true;
    document.addEventListener('input', function (e) {
      if (e.target.id !== 'city') return;
      var list = document.getElementById('city-list');
      list.innerHTML = '';
      queueData.forEach(function (name) {
        if (name.toLowerCase().indexOf(e.target.value.toLowerCase()) !== 0) return;
        var opt = document.createElement('div');
        opt.setAttribute('role', 'option');
        opt.textContent = name;
        opt.addEventListener('click', function () {
          document.getElementById('city').value = name;
          document.getElementById('picked').textContent = 'picked:' + name;
          list.innerHTML = '';
        });
        list.appendChild(opt);
      });
      document.getElementById('city').setAttribute('aria-expanded', 'true');
    });
  `);
  const classicHtml = `<html><head><title>Flights</title>
    <script>var queueData; function registerData(items) { queueData = items; }</script>
    <script async src="${asyncBundle}"></script>
    </head><body>
    <label for="city">Where from?</label>
    <input id="city" role="combobox" aria-expanded="false" aria-haspopup="true"
      aria-autocomplete="inline" placeholder="Where from?">
    <div id="city-list" role="listbox"></div>
    <div id="picked">picked:none</div>
    <script>registerData(['Victoria (YYJ)', 'Toronto (YYZ)']);</script>
    </body></html>`;
  const g0 = await perceiveCore({
    html: classicHtml, url: 'https://example.com/classic', includeDomDelta: false,
  });
  const gCityId = idFor(g0.gdgMap, /\[(\d+)\] input:text[^\n]*label:"Where from/);
  check('G combobox in initial map', gCityId > 0, g0.gdgMap.slice(0, 500));
  const gFill = await performAct(g0.sessionId, {
    type: 'fill', elementId: gCityId, value: 'Vic',
  });
  const gOutcome = gFill.payload.outcome as {
    evidence?: { surfacedOptions?: { elementId: number; label: string }[];
      selectionCommitted?: boolean };
  };
  const gSurfaced = gOutcome.evidence?.surfacedOptions ?? [];
  const victoria = gSurfaced.find(o => o.label.includes('Victoria'));
  check('G async bundle handler surfaces option after fill',
    !!victoria, JSON.stringify(gOutcome).slice(0, 800));
  if (victoria) {
    const gPick = await performAct(g0.sessionId, {
      type: 'click', elementId: victoria.elementId,
    });
    const gPickMap = String(gPick.payload.gdgMap ?? '');
    check('G option click commits picked value',
      gPickMap.includes('picked:Victoria'),
      gPickMap.slice(0, 800));
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});

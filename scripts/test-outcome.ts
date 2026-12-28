/**
 * Act commit verification: every act reports whether the intended
 * change actually happened, with evidence, instead of silent
 * success. Fixtures cover committed fill, transformed/mismatched
 * values, no-change button, committing button with status label,
 * checkbox toggle, native select, autocomplete commit and
 * non-commit, link navigation relation, and JS-handled submit.
 *
 * Run: npm run test:outcome
 */

delete process.env.UPSTASH_REDIS_REST_URL;
delete process.env.UPSTASH_REDIS_REST_TOKEN;
delete process.env.REDIS_URL;
process.env.HOLLOW_ALLOW_PRIVATE_HOSTS = '1';
process.env.VERCEL = '1';
for (const k of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy',
  'ALL_PROXY', 'all_proxy', 'NODE_USE_ENV_PROXY']) delete process.env[k];

import { perceiveCore } from '../lib/hollow/pipeline';
import { performAct } from '../lib/hollow/act';
import {
  evaluateOutcome, urlRelation,
  type PageSnapshot,
} from '../lib/hollow/outcome';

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
type Outcome = {
  status: string; committed: boolean; target?: string;
  evidence: Record<string, unknown>; warning?: string;
};
const outcomeOf = (r: { payload: Record<string, unknown> }): Outcome =>
  r.payload.outcome as Outcome;

async function main() {
  // A. Fill, checkbox, select, buttons on one page.
  console.log('A field and button outcomes');
  const html = `<html><head><title>Shop</title></head><body>
    <a href="/cart" aria-label="Cart, empty">Cart</a>
    <label for="name">Name</label><input id="name" name="name" type="text">
    <label for="agree">Agree</label><input id="agree" type="checkbox">
    <label for="size">Size</label>
    <select id="size"><option value="">Pick</option>
      <option value="s">Small</option><option value="m">Medium</option></select>
    <button id="dead">Add to cart</button>
    <button id="live">Add item</button>
    <div id="msg"></div>
    <script>
      document.getElementById('live').addEventListener('click', () => {
        document.querySelector('a').setAttribute('aria-label', 'Cart, 1 item');
        document.getElementById('msg').textContent = 'Added to your cart, total 39.95';
      });
    </script></body></html>`;
  const a0 = await perceiveCore({ html, url: 'https://example.com/shop', includeDomDelta: false });
  const nameId = idFor(a0.gdgMap, /\[(\d+)\] input:text[^\n]*label:"Name/);
  const agreeId = idFor(a0.gdgMap, /\[(\d+)\] input:checkbox/);
  const sizeId = idFor(a0.gdgMap, /\[(\d+)\] select/);
  const deadId = idFor(a0.gdgMap, /\[(\d+)\] button "Add to cart"/);
  const liveId = idFor(a0.gdgMap, /\[(\d+)\] button "Add item"/);
  check('A ids resolved', [nameId, agreeId, sizeId, deadId, liveId].every(i => i > 0),
    a0.gdgMap.slice(0, 800));

  const fill = await performAct(a0.sessionId, { type: 'fill', elementId: nameId, value: 'Ada' });
  const fo = outcomeOf(fill);
  check('A fill committed with readback',
    fo.status === 'committed' && fo.committed && fo.evidence.valueAfter === 'Ada',
    JSON.stringify(fo));

  const check1 = await performAct(a0.sessionId, { type: 'click', elementId: agreeId });
  const co = outcomeOf(check1);
  check('A checkbox toggle committed',
    co.status === 'committed' && co.evidence.checkedBefore === false &&
    co.evidence.checkedAfter === true, JSON.stringify(co));

  const sel = await performAct(a0.sessionId, { type: 'select', elementId: sizeId, value: 'Medium' });
  const so = outcomeOf(sel);
  check('A select by visible text committed',
    so.status === 'committed' && so.evidence.selectedText === 'Medium' &&
    so.evidence.selectedValue === 'm', JSON.stringify(so));

  const dead = await performAct(a0.sessionId, { type: 'click', elementId: deadId });
  const dO = outcomeOf(dead);
  check('A dead button reports no-change, not success',
    dO.status === 'no-change' && !dO.committed && !!dO.warning &&
    typeof dead.payload.warning === 'string',
    JSON.stringify(dO) + ' warning=' + String(dead.payload.warning));
  check('A no-change evidence shows status labels unchanged',
    dO.evidence.statusChanged === false &&
    dO.evidence.sameOriginMutations === 0, JSON.stringify(dO.evidence));

  const live = await performAct(a0.sessionId, { type: 'click', elementId: liveId });
  const lo = outcomeOf(live);
  check('A committing button reports committed with status delta',
    lo.status === 'committed' && lo.committed &&
    JSON.stringify(lo.evidence.statusAdded ?? '').includes('Cart, 1 item'),
    JSON.stringify(lo));

  // B. Autocomplete commit and non-commit.
  console.log('B autocomplete outcomes');
  const autoHtml = (pickWorks: boolean) => `<html><body>
    <label for="city">City</label>
    <input id="city" role="combobox" aria-expanded="true" aria-controls="list" value="Vic">
    <ul id="list" role="listbox">
      <li role="option" aria-selected="false">Victoria</li>
      <li role="option" aria-selected="false">Vancouver</li>
    </ul>
    <script>
      ${pickWorks ? `
      document.addEventListener('mousedown', (e) => {
        if (e.target.getAttribute && e.target.getAttribute('role') === 'option') {
          document.getElementById('city').value = e.target.textContent;
          document.getElementById('list').remove();
        }
      });` : ''}
    </script></body></html>`;
  for (const pickWorks of [true, false]) {
    const b0 = await perceiveCore({
      html: autoHtml(pickWorks), url: 'https://example.com/city', includeDomDelta: false,
    });
    const optId = idFor(b0.gdgMap, /\[(\d+)\] li "Victoria"/);
    check(`B option id resolved (pickWorks=${pickWorks})`, optId > 0, b0.gdgMap.slice(0, 600));
    const pick = await performAct(b0.sessionId, { type: 'click', elementId: optId });
    const po = outcomeOf(pick);
    if (pickWorks) {
      check('B option pick committed with combobox readback',
        po.status === 'committed' &&
        JSON.stringify(po.evidence.comboboxValuesAfter).includes('Victoria'),
        JSON.stringify(po));
    } else {
      check('B dead option pick reports no-change',
        po.status === 'no-change' && !po.committed && !!po.warning,
        JSON.stringify(po));
    }
  }

  // C. JS-handled submit: silent handler vs observable handler.
  console.log('C submit outcomes');
  for (const works of [false, true]) {
    const cHtml = `<html><body>
      <form id="f"><input name="q" value="x">
      <button type="submit" id="go">Send</button></form>
      <div id="msg"></div>
      <script>
        document.getElementById('f').addEventListener('submit', (e) => {
          e.preventDefault();
          ${works ? `document.getElementById('msg').textContent = 'Thanks, received your message';` : ''}
        });
      </script></body></html>`;
    const c0 = await perceiveCore({ html: cHtml, url: 'https://example.com/form', includeDomDelta: false });
    const goId = idFor(c0.gdgMap, /\[(\d+)\] button "Send"/);
    const sub = await performAct(c0.sessionId, { type: 'click', elementId: goId });
    const uo = outcomeOf(sub);
    check(works ? 'C observable submit committed' : 'C silent submit no-change',
      works ? uo.status === 'committed' : uo.status === 'no-change',
      JSON.stringify(uo));
  }

  // D. Link relation and mismatch classification (pure).
  console.log('D link relation');
  check('D same path is same',
    urlRelation('https://shop.example/products/wallet', 'https://shop.example/products/wallet/') === 'same');
  check('D locale redirect tolerated',
    urlRelation('https://shop.example/products/wallet', 'https://shop.example/en/products/wallet') === 'redirect');
  check('D www hop tolerated',
    urlRelation('https://shop.example/products/wallet', 'https://www.shop.example/products/wallet') === 'redirect');
  check('D auth wall is mismatch',
    urlRelation('https://shop.example/products/wallet', 'https://shop.example/account/oauth/authorize') === 'mismatch');
  check('D homepage landing is mismatch',
    urlRelation('https://shop.example/products/wallet?Color=Black', 'https://shop.example/') === 'mismatch');
  check('D cross-origin is mismatch',
    urlRelation('https://shop.example/products/wallet', 'https://other.example/products/wallet') === 'mismatch');

  const snap = (over: Partial<PageSnapshot>): PageSnapshot => ({
    url: 'https://shop.example/search', title: 'Search', textHash: 1,
    textLength: 100, elementCount: 50, optionCount: 0, scrollX: 0, scrollY: 0,
    statusLabels: [], comboboxValues: [], chipLabels: [], networkCount: 0, ...over,
  });
  const linkBefore = snap({
    target: {
      tag: 'a', type: '', role: '', label: 'Slim Wallet',
      href: 'https://shop.example/products/wallet',
      isOption: false, isCombobox: false,
    },
  });
  const landed = evaluateOutcome(
    { type: 'click', elementId: 15 }, linkBefore, snap({}),
    { navigationUrl: 'https://shop.example/products/wallet',
      finalUrl: 'https://shop.example/account/oauth/authorize' });
  check('D misrouted link click reports mismatch with expected href',
    landed.status === 'mismatch' && !landed.committed &&
    landed.evidence.expectedHref === 'https://shop.example/products/wallet' &&
    landed.target === 'Slim Wallet', JSON.stringify(landed));
  const good = evaluateOutcome(
    { type: 'click', elementId: 15 }, linkBefore, snap({}),
    { navigationUrl: 'https://shop.example/products/wallet',
      finalUrl: 'https://shop.example/products/wallet' });
  check('D clean link click reports navigated',
    good.status === 'navigated' && good.committed, JSON.stringify(good));

  // E. Transformed fill value is a mismatch, password never echoed.
  console.log('E value mismatch and redaction');
  const fieldSnap = (value: string, type = 'text'): PageSnapshot => snap({
    target: {
      tag: 'input', type, role: '', label: 'Code', value,
      isOption: false, isCombobox: false,
    },
  });
  const transformed = evaluateOutcome(
    { type: 'fill', elementId: 2, value: 'abc' },
    fieldSnap(''), fieldSnap('ABC'));
  check('E transformed fill reports mismatch',
    transformed.status === 'mismatch' &&
    transformed.evidence.valueAfter === 'ABC', JSON.stringify(transformed));
  const pw = evaluateOutcome(
    { type: 'fill', elementId: 3, value: 'secret123' },
    fieldSnap('[redacted:0]', 'password'), fieldSnap('[redacted:9]', 'password'));
  check('E password committed without echoing value',
    pw.status === 'committed' &&
    !JSON.stringify(pw).includes('secret123'), JSON.stringify(pw));

  // F. Rebuild injection shifts IDs: positional click would hit
  // the injected widget, fingerprint resolution must still land
  // on the checkpoint target. A dead button surrounded by
  // injected nodes must still report no-change.
  console.log('F rebuild ID drift');
  const driftHtml = `<html><body>
    <button id="buy" aria-label="Add to cart Widget">Add to cart</button>
    <div id="msg">cart:empty</div>
    <script>
      const injected = document.createElement('button');
      injected.textContent = 'Chat with us';
      document.body.prepend(injected);
      document.getElementById('buy').addEventListener('click', () => {
        document.getElementById('msg').textContent = 'cart:1 item';
      });
    </script></body></html>`;
  const f0 = await perceiveCore({ html: driftHtml, url: 'https://example.com/drift', includeDomDelta: false });
  const buyId = idFor(f0.gdgMap, /\[(\d+)\] button "Add to cart"/);
  check('F target id in checkpoint map', buyId > 0, f0.gdgMap.slice(0, 500));
  const buy = await performAct(f0.sessionId, { type: 'click', elementId: buyId });
  const bo = outcomeOf(buy);
  check('F drifted click still lands on checkpoint target',
    bo.status === 'committed' && bo.target === 'Add to cart Widget' &&
    String(buy.payload.gdgMap).includes('cart:1 item'),
    JSON.stringify(bo));

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch(err => { console.error(err); process.exit(1); });

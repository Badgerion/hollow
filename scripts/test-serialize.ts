/**
 * DOM serialization fidelity tests, no server, no network.
 * Run: npm run test:serialize
 *
 * Gb report Dec 26, 2026: outerHTML serializes attributes, not live
 * properties, so clicked checkboxes, chosen radios, selected
 * options, and JS-set values vanished on reconstruction. Each click
 * succeeded, the overall task failed.
 */

import { Window } from 'happy-dom';
import { serializeDocument, restoreSerializedState } from '../lib/hollow/serialize';
import { buildDOM } from '../lib/hollow/dom';

let passed = 0;
let failed = 0;
function check(label: string, cond: boolean, detail = '') {
  if (cond) { passed++; console.log(`  ok ${label}`); }
  else { failed++; console.log(`  FAIL ${label}${detail ? `, ${detail}` : ''}`); }
}

const FIXTURE = `<html><body><form>
<input type="checkbox" id="cb">
<input type="checkbox" id="cbpre" checked>
<input type="radio" name="r" id="r1" value="a">
<input type="radio" name="r" id="r2" value="b">
<input type="text" id="txt" value="orig">
<input type="password" id="pw">
<select id="sel"><option value="x">X</option><option value="y">Y</option></select>
<select id="multi" multiple><option value="1">1</option><option value="2">2</option><option value="3">3</option></select>
<textarea id="ta">orig ta</textarea>
<details id="det"><summary>s</summary>body</details>
<input type="range" id="rng" min="0" max="100" value="10">
</form></body></html>`;

function build(h: string) {
  const w = new Window({ url: 'https://example.com/' });
  w.document.write(h);
  w.document.close();
  restoreSerializedState(w.document);
  return w;
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const q = (w: Window, sel: string) => (w.document as any).querySelector(sel);

console.log('round-trip all control types');
{
  const w = build(FIXTURE);
  q(w, '#cb').click();
  q(w, '#cbpre').click(); // uncheck pre-checked
  q(w, '#r2').click();
  q(w, '#txt').value = 'typed';
  q(w, '#pw').value = 'hunter2secret';
  q(w, '#sel').value = 'y';
  const multi = q(w, '#multi');
  multi.options[0].selected = true;
  multi.options[2].selected = true;
  q(w, '#ta').value = 'typed ta';
  q(w, '#det').open = true;
  q(w, '#rng').value = '77';
  q(w, '#cb').indeterminate = false;
  q(w, '#r1').indeterminate = true;

  const serialized = serializeDocument(w.document, '');
  check('password value never serialized', !serialized.includes('hunter2secret'));

  const w2 = build(serialized);
  check('checkbox checked survives', q(w2, '#cb').checked === true);
  check('uncheck of pre-checked survives', q(w2, '#cbpre').checked === false);
  check('radio choice survives', q(w2, '#r2').checked === true && q(w2, '#r1').checked === false);
  check('text value survives', q(w2, '#txt').value === 'typed');
  check('password empty after reconstruction', q(w2, '#pw').value === '');
  check('select value survives', q(w2, '#sel').value === 'y');
  check('multi-select survives',
    Array.from(q(w2, '#multi').options).map((o: unknown) => (o as { selected: boolean }).selected).join() === 'true,false,true');
  check('textarea value survives', q(w2, '#ta').value === 'typed ta');
  check('details open attribute survives', q(w2, '#det').hasAttribute('open'));
  check('range value survives', q(w2, '#rng').value === '77');
  check('indeterminate overlay survives', q(w2, '#r1').indeterminate === true);
  check('overlay attrs cleaned after restore', !serialized.includes('data-hollow-focus'));
}

console.log('multi-step selections across separate acts');
{
  // The exact failure mode: act, checkpoint, reconstruct, act again.
  // Earlier selections must still be there at submit time.
  let html = FIXTURE;
  for (const sel of ['#cb', '#r2']) {
    const w = build(html);
    q(w, sel).click();
    html = serializeDocument(w.document, html);
  }
  const w = build(html);
  q(w, '#sel').value = 'y';
  html = serializeDocument(w.document, html);
  const final = build(html);
  check('first click still checked after later acts', q(final, '#cb').checked === true);
  check('radio still chosen after later acts', q(final, '#r2').checked === true);
  check('select still chosen', q(final, '#sel').value === 'y');
}

console.log('buildDOM reconstruction restores overlay');
async function main() {
  const w = build(FIXTURE);
  q(w, '#cb').click();
  q(w, '#txt').focus();
  const serialized = serializeDocument(w.document, '');
  const { document } = await buildDOM(serialized, 'https://example.com/', { externalResources: 'none' });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const doc = document as any;
  check('checkbox survives buildDOM', doc.querySelector('#cb').checked === true);
  check('focus restored by buildDOM', doc.activeElement?.id === 'txt',
    `active=${doc.activeElement?.id ?? doc.activeElement?.tagName}`);

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
}
void main();

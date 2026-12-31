import { capGdgMap, MAX_MAP_CHARS } from '../lib/hollow/map-cap';
import { readFileSync } from 'fs';
let fail = 0;
const check = (name: string, ok: boolean, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${extra}`); if (!ok) fail++; };
// Synthetic huge structure-only map
const lines = ['[Viewport: 1280x800]', '[Structure-only: page too large for layout]'];
for (let i = 0; i < 60000; i++) lines.push(' '.repeat(400) + (i % 100 === 0 ? `[${i / 100 + 1}] button "Act ${i}"` : `div`));
const big = lines.join('\n');
const capped = capGdgMap(big);
check('synthetic capped', capped.length <= MAX_MAP_CHARS, `${big.length} -> ${capped.length}`);
check('truncation note', capped.includes('[Map truncated:'));
check('all actionable kept', (capped.match(/button "Act/g) ?? []).length === 600);
check('small untouched', capGdgMap('a\nb') === 'a\nb');
// Real Pinterest map if present
try {
  const pin = JSON.parse(readFileSync('/tmp/pin.json', 'utf8'));
  const c = capGdgMap(pin.gdgMap);
  check('pinterest capped', c.length <= MAX_MAP_CHARS, `${pin.gdgMap.length} -> ${c.length}`);
  console.log('pinterest actionable kept:', (c.match(/\[\d+\]/g) ?? []).length, 'of', pin.actionableCount);
} catch { console.log('skip pinterest fixture'); }
process.exit(fail ? 1 : 0);

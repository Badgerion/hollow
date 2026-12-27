/**
 * Pruned layout tests: heavy pages get coordinates for actionable
 * elements without changing element ID assignment, truly huge pages
 * keep the structure-only fallback, small pages are untouched.
 *
 * Run: npm run test:prune
 */

import assert from 'node:assert/strict';
import { buildDOM } from '../lib/hollow/dom';
import { calculateLayout } from '../lib/hollow/yoga-layout';
import { generateGDGSpatial } from '../lib/hollow/gdg-spatial';
import { planPruning } from '../lib/hollow/prune';

let passed = 0;
function ok(name: string, cond: boolean, detail = '') {
  assert.ok(cond, `${name} ${detail}`);
  passed++;
  console.log(`ok - ${name}`);
}

function heavyPage(): string {
  const cards: string[] = [];
  for (let i = 0; i < 120; i++) {
    cards.push(
      `<div class="wrap"><div class="inner"><article>` +
      `<h2>Story ${i}</h2><p>Summary text for story ${i} here.</p>` +
      `<a href="/story/${i}">Read story ${i}</a>` +
      `<span class="deco"></span><span class="deco"></span>` +
      `</article></div></div>`
    );
  }
  return `<!DOCTYPE html><html><head><style>
    nav { display: flex; flex-direction: row; height: 44px; }
    nav a { width: 90px; height: 44px; }
    article { padding: 10px; }
    .gone { display: none; }
  </style></head><body>
    <nav><a href="/">Home</a><a href="/news">News</a><button>Menu</button></nav>
    <main><h1>Top stories</h1>${cards.join('')}
    <form><input name="q" placeholder="Search"><button type="submit">Go</button></form>
    <a class="gone" href="/hidden">Hidden link</a>
    </main>
    <footer><a href="/privacy">Privacy</a></footer>
  </body></html>`;
}

async function main() {
  // ── Heavy page: pruned layout with coordinates ──────────────────────
  const dom = await buildDOM(heavyPage(), 'https://example.com/', { externalResources: 'none' });
  const body = dom.document.body as unknown as Element;
  const total = body.querySelectorAll('*').length;
  ok('fixture is over the full-layout cap', total > 400, `total=${total}`);

  const plan = planPruning(body);
  ok('prune plan exists', !!plan);
  ok('kept set is within budget', !!plan && plan.keep.size <= 700, `kept=${plan?.keep.size}`);
  ok('decorative elements pruned', !!plan && plan.prunedCount > 0);

  // Structure-only baseline: IDs as they were before pruning existed.
  const baseline = generateGDGSpatial(body, dom.window, new Map(), new Map(), new Map(), new Map());
  ok('baseline is structure-only', baseline.structureOnly);

  const layout = await calculateLayout(body, dom.window);
  ok('pruned layout produced boxes', layout.layoutMap.size > 0, `mapped=${layout.layoutMap.size}`);
  ok('pruned info present', !!layout.pruned);
  ok(
    'deduction is smaller than structure-only 0.15',
    layout.deductions.length === 1 && layout.deductions[0].amount < 0.15,
    JSON.stringify(layout.deductions)
  );

  const gdg = generateGDGSpatial(
    body, dom.window, layout.layoutMap, new Map(), new Map(), new Map(), layout.pruned
  );
  ok('map is pruned, not structure-only', gdg.pruned && !gdg.structureOnly);
  ok('map labels pruned layout', gdg.map.includes('[Pruned layout:'));
  ok(
    'actionable count matches structure-only baseline',
    gdg.actionableCount === baseline.actionableCount,
    `${gdg.actionableCount} vs ${baseline.actionableCount}`
  );

  // ID stability: same ID, same tag and text as the baseline map.
  let idsStable = true;
  for (const [id, el] of baseline.elements) {
    const now = gdg.elements.get(id);
    if (!now || now.tag !== el.tag || now.text !== el.text) { idsStable = false; break; }
  }
  ok('element IDs stable vs structure-only', idsStable);

  const withCoords = [...gdg.elements.values()].filter((e) => e.hasLayout);
  ok(
    'most actionable elements have coordinates',
    withCoords.length >= gdg.actionableCount - 2,
    `${withCoords.length}/${gdg.actionableCount}`
  );
  ok('map renders coordinate lines', / y:\d+ {2}w:\d+/.test(gdg.map));

  // Hidden link: keeps its ID, renders without fake geometry.
  const hiddenLine = gdg.map.split('\n').find((l) => l.includes('Hidden link'));
  ok('hidden link still in map', !!hiddenLine);
  ok('hidden link has no fake coordinates', !!hiddenLine && !/y:\d+/.test(hiddenLine), hiddenLine);

  // Headings and leaf text survive.
  ok('heading text in map', gdg.map.includes('Top stories'));
  await dom.window.happyDOM.close();

  // ── Wrapper collapse: deep single-child chains ──────────────────────
  const chain = '<div>'.repeat(30) + '<a href="/deep">Deep link</a>' + '</div>'.repeat(30);
  const filler = Array.from({ length: 500 }, (_, i) => `<span class="deco">${i}</span>`).join('');
  const dom2 = await buildDOM(
    `<!DOCTYPE html><html><body><main>${chain}${filler}</main></body></html>`,
    'https://example.com/', { externalResources: 'none' }
  );
  const body2 = dom2.document.body as unknown as Element;
  const layout2 = await calculateLayout(body2, dom2.window);
  const gdg2 = generateGDGSpatial(
    body2, dom2.window, layout2.layoutMap, new Map(), new Map(), new Map(), layout2.pruned
  );
  const deep = [...gdg2.elements.values()].find((e) => e.text === 'Deep link');
  ok('deep link kept through wrapper collapse', !!deep && deep.hasLayout === true);
  await dom2.window.happyDOM.close();

  // ── Truly huge page: structure-only fallback remains ────────────────
  const manyLinks = Array.from(
    { length: 900 }, (_, i) => `<a href="/x/${i}">Link ${i}</a>`
  ).join('');
  const dom3 = await buildDOM(
    `<!DOCTYPE html><html><body><main>${manyLinks}</main></body></html>`,
    'https://example.com/', { externalResources: 'none' }
  );
  const body3 = dom3.document.body as unknown as Element;
  ok('truly huge page gets no prune plan', planPruning(body3) === null);
  const layout3 = await calculateLayout(body3, dom3.window);
  ok('truly huge page falls back to structure-only', layout3.layoutMap.size === 0 && !layout3.pruned);
  ok(
    'structure-only deduction stays 0.15',
    layout3.deductions.some((d) => d.amount === 0.15)
  );
  await dom3.window.happyDOM.close();

  // ── Small page: unchanged full layout ───────────────────────────────
  const dom4 = await buildDOM(
    `<!DOCTYPE html><html><head><style>nav{display:flex;height:44px}nav a{width:80px}</style></head>
     <body><nav><a href="/">Home</a><a href="/a">About</a></nav><main><h1>Hi</h1></main></body></html>`,
    'https://example.com/', { externalResources: 'none' }
  );
  const body4 = dom4.document.body as unknown as Element;
  ok('small page gets no prune plan', planPruning(body4) === null);
  const layout4 = await calculateLayout(body4, dom4.window);
  ok('small page full layout, no prune info', layout4.layoutMap.size > 0 && !layout4.pruned);
  const gdg4 = generateGDGSpatial(
    body4, dom4.window, layout4.layoutMap, new Map(), new Map(), new Map(), layout4.pruned
  );
  ok('small page map not pruned', !gdg4.pruned && !gdg4.structureOnly);
  ok('small page coordinates present', / y:\d+ {2}w:\d+/.test(gdg4.map));
  await dom4.window.happyDOM.close();

  console.log(`\n${passed} prune tests passed`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

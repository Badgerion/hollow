// Local synthetic page only. No HTTP or Redis. Run with npm run test:reclaim.
// Guards against page-retention leaks (Happy DOM 14.12.3 ownerDocuments
// retention failed this at cycle 110; resolved by upgrading to 21.0.4).
import assert from 'node:assert/strict';
import { getHeapStatistics } from 'node:v8';
import { setTimeout as sleep } from 'node:timers/promises';
import { createRequire } from 'node:module';
const { buildDOM } = createRequire(import.meta.url)('../lib/hollow/dom.ts');

const url = 'https://catalog.example/';
const html = '<html><head><title>Catalog</title><style>article{display:flex}</style></head>' +
  '<body><main><h1>Products</h1><form><input name="query"><input name="location">' +
  '<input name="brand"><button>Search</button></form>' +
  Array.from({length: 50}, (_, i) =>
    `<article data-sku="${i}"><h2>Item ${i}</h2><p>Available for $${i}</p>` +
    `<a href="/item/${i}">Details</a><button>Add to cart</button></article>`
  ).join('') + '</main></body></html>';
const open = () => buildDOM(html, url, { externalResources: 'full' });
async function cycle() {
  const page = await open();
  try {
    assert.equal(page.document.querySelectorAll('article').length, 50);
    assert.equal(page.document.querySelector('h2').ownerDocument, page.document);
    assert.equal(page.document.querySelector('h2').firstChild.ownerDocument, page.document);
  } finally {
    await page.window.happyDOM.close();
  }
}
async function chooserIsolation() {
  const a = await open();
  try {
    const b = await open();
    try {
      const input = a.document.createElement('input');
      input.type = 'file';
      input.click();
      assert.equal(a.fileChoosers.length, 1);
      assert.equal(b.fileChoosers.length, 0);
    } finally {
      await b.window.happyDOM.close();
    }
  } finally {
    await a.window.happyDOM.close();
  }
}
async function sample(cycles) {
  await sleep(950);
  global.gc();
  await sleep(100);
  global.gc();
  const { used_heap_size: bytes, number_of_native_contexts: contexts } = getHeapStatistics();
  console.info({ cycles, bytes, contexts });
  return { bytes, contexts };
}
const log = console.log;
try {
  console.log = () => {};
  let warm;
  for (let i = 1; i <= 1000; i++) {
    await cycle();
    if (![10, 60, 110, 500, 1000].includes(i)) continue;
    const stats = await sample(i);
    if (i === 10) warm = stats;
    if (i >= 110) {
      // Tolerate a small runtime fluctuation. This checks for sustained
      // growth, not exact equality of allocations across Node releases.
      assert.ok(stats.contexts <= warm.contexts + 2, 'closed page contexts accumulate');
      assert.ok(stats.bytes < warm.bytes + 12 * 1024 * 1024, 'heap grew by 12 MiB or more');
    }
  }
  await chooserIsolation();
} finally {
  console.log = log;
}
console.info('Reclamation and two-page chooser isolation passed');

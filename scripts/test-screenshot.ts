/**
 * Representation render tests: PNG shape, ID badges matching the
 * GDG map, coordinates, cache by stateVersion, pruned and
 * structure-only pages, modal overlay, opaque canvas, JS-off
 * checkpoint re-read.
 *
 * Run: npm run test:screenshot
 */

import assert from 'node:assert/strict';
import { inflateSync } from 'zlib';
import { createProfile, createTab } from '../lib/hollow/browser';
import { newSession, bumpSession, saveSession, loadSession } from '../lib/hollow/session';
import { tabScreenshot, parseColor } from '../lib/hollow/screenshot';
import { buildDOM } from '../lib/hollow/dom';
import { calculateLayout, applyGridLayout } from '../lib/hollow/yoga-layout';
import { generateGDGSpatial } from '../lib/hollow/gdg-spatial';

let passed = 0;
function ok(name: string, cond: boolean, detail = '') {
  assert.ok(cond, `${name} ${detail}`);
  passed++;
  console.log(`ok - ${name}`);
}

const HEADER_H = 46;

function pngInfo(png: Buffer) {
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  let off = 8;
  let width = 0;
  let height = 0;
  const texts: Record<string, string> = {};
  const idat: Buffer[] = [];
  while (off < png.length) {
    const len = png.readUInt32BE(off);
    const type = png.subarray(off + 4, off + 8).toString('ascii');
    const data = png.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
    } else if (type === 'tEXt') {
      const nul = data.indexOf(0);
      texts[data.subarray(0, nul).toString('latin1')] =
        data.subarray(nul + 1).toString('latin1');
    } else if (type === 'IDAT') {
      idat.push(Buffer.from(data));
    }
    off += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * 4;
  const pixels = Buffer.alloc(stride * height);
  const paeth = (a: number, b: number, c: number) => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    assert.equal(filter, 4, 'encoder uses Paeth');
    for (let x = 0; x < stride; x++) {
      const left = x >= 4 ? pixels[y * stride + x - 4] : 0;
      const up = y > 0 ? pixels[(y - 1) * stride + x] : 0;
      const upLeft = y > 0 && x >= 4 ? pixels[(y - 1) * stride + x - 4] : 0;
      pixels[y * stride + x] =
        (raw[y * (stride + 1) + 1 + x] + paeth(left, up, upLeft)) & 0xff;
    }
  }
  const pixel = (x: number, y: number) => {
    const i = (Math.floor(y) * width + Math.floor(x)) * 4;
    return [pixels[i], pixels[i + 1], pixels[i + 2]];
  };
  return { width, height, texts, pixel };
}

const FIXTURE = `<!DOCTYPE html><html><head><title>Fixture</title><style>
  body { background: #ffffff; color: #111111; font-size: 16px; }
  nav { display: flex; flex-direction: row; height: 44px; background: #123456; }
  nav a { width: 120px; height: 44px; color: #ffffff; }
  h1 { font-size: 32px; }
  .card { background: #ffeecc; padding: 12px; width: 500px; }
  button { background: #1866d6; color: #ffffff; width: 160px; height: 40px; }
  input { width: 240px; height: 36px; }
  .modal { position: fixed; top: 200px; left: 300px; width: 320px; height: 160px;
           background: #ffffff; border: 2px solid #000000; }
</style></head><body>
  <nav><a href="/">Home</a><a href="/news">News</a></nav>
  <main>
    <h1>Representation fixture</h1>
    <p>Some body text for the render to draw.</p>
    <div class="card">
      <form>
        <input name="q" placeholder="Search here">
        <input type="password" name="pw" value="secret-value-123">
        <input type="checkbox" name="agree" checked>
        <button type="submit">Go now</button>
      </form>
      <img alt="A labeled picture" width="200" height="100">
      <canvas width="200" height="80"></canvas>
    </div>
  </main>
  <div class="modal" role="dialog"><p>Modal covering content</p><button>Close</button></div>
  <script>document.body.innerHTML = '<p>script ran</p>';</script>
</body></html>`;

async function makeTab(html: string, url = 'https://example.com/', tier?: string) {
  const profile = await createProfile();
  const tab = await createTab(profile.profileId, { url });
  const session = { ...newSession(tab.sessionId, url, html), ...(tier ? { tier: tier as never } : {}) };
  const saved = await saveSession(session);
  tab.stateVersion = saved.version;
  tab.currentUrl = url;
  return { profile, tab };
}

async function main() {
  // Color parsing
  ok('parseColor hex', parseColor('#1866d6')?.b === 214);
  ok('parseColor rgb', parseColor('rgb(18, 52, 86)')?.g === 52);
  ok('parseColor rgba alpha', parseColor('rgba(0,0,0,0.5)')?.a === 128);
  ok('parseColor transparent is null', parseColor('transparent') === null);
  ok('parseColor named', parseColor('navy')?.b === 128);

  // Fixture render
  const { profile, tab } = await makeTab(FIXTURE, 'https://example.com/', 'hollow');
  const t0 = Date.now();
  const shot = await tabScreenshot(profile, tab);
  const renderMs = Date.now() - t0;
  ok('render is PNG', shot.png.length > 1000, `bytes=${shot.png.length}`);
  ok('render kind spatial', shot.renderKind === 'spatial', shot.renderKind);
  ok('default width is viewport', shot.width === 1280, String(shot.width));
  ok('height is header + viewport', shot.height === HEADER_H + 800, String(shot.height));
  ok('badges drawn for actionable in viewport', shot.badgesDrawn >= 6,
    `badges=${shot.badgesDrawn} actionable=${shot.actionableCount}`);
  ok('collapsed text height estimated', shot.estimatedBoxes > 0,
    `estimated=${shot.estimatedBoxes}`);
  ok('checkpoint script did not re-run', shot.actionableCount >= 7,
    `actionable=${shot.actionableCount}`);
  ok('password value not in PNG bytes', !shot.png.includes(Buffer.from('secret-value-123')));
  const info = pngInfo(shot.png);
  ok('IHDR matches result', info.width === shot.width && info.height === shot.height);
  ok('tEXt honesty label', (info.texts['hollow-render'] ?? '').includes('not browser pixels'));
  ok('tEXt state version', info.texts['hollow-state-version'] === String(shot.stateVersion));
  ok('header strip is dark', info.pixel(4, 4).every(v => v < 40), info.pixel(4, 4).join(','));

  // IDs and coordinates match an independently computed GDG map.
  const dom = await buildDOM(FIXTURE, 'https://example.com/', {
    externalResources: 'none', disableJavaScriptEvaluation: true,
  });
  const body = dom.document.body as unknown as Element;
  const layout = await calculateLayout(body, dom.window);
  const grid = await applyGridLayout(body, dom.window, layout.layoutMap, layout.deductions);
  const gdg = generateGDGSpatial(
    body, dom.window, layout.layoutMap, grid.gridLayouts, grid.gridMeta, grid.gridColCounts,
    layout.pruned,
  );
  ok('actionable count matches GDG map', shot.actionableCount === gdg.actionableCount,
    `${shot.actionableCount} vs ${gdg.actionableCount}`);
  ok('badge IDs are GDG map IDs',
    shot.elementIdsDrawn.every(id => gdg.elements.has(id)));
  const first = gdg.elements.get(shot.elementIdsDrawn[0]);
  ok('first badge has layout box', !!first && first.hasLayout === true);
  if (first) {
    const px = info.pixel(first.x + 2, HEADER_H + first.y + 2);
    ok('badge pixel at map coordinates is badge blue',
      px[0] === 24 && px[1] === 102 && px[2] === 214, px.join(','));
  }
  await dom.window.happyDOM.close();

  // Cache: same version hits, bytes identical.
  const again = await tabScreenshot(profile, tab);
  ok('second render is cache hit', again.cacheHit);
  ok('cache bytes identical', again.png.equals(shot.png));

  // Version change re-renders.
  const session = await loadSession(tab.sessionId);
  assert.ok(session);
  const bumped = await saveSession(bumpSession(
    session, FIXTURE.replace('Representation fixture', 'Changed heading')));
  tab.stateVersion = bumped.version;
  const changed = await tabScreenshot(profile, tab);
  ok('version change misses cache', !changed.cacheHit);
  ok('version change changes bytes', !changed.png.equals(shot.png));
  ok('stateVersion advanced', changed.stateVersion > shot.stateVersion);

  // expectedVersion guard.
  await assert.rejects(
    () => tabScreenshot(profile, tab, { expectedVersion: shot.stateVersion }),
    /version/i,
  );
  ok('stale expectedVersion refused', true);

  // Options: width, labels off, full page.
  const small = await tabScreenshot(profile, tab, { width: 640 });
  ok('width option scales output', small.width === 640 && small.height === HEADER_H + 400);
  const noLabels = await tabScreenshot(profile, tab, { labels: false });
  ok('labels off draws no badges', noLabels.badgesDrawn === 0);
  const full = await tabScreenshot(profile, tab, { fullPage: true });
  ok('full page renders', full.png.length > 0 && full.height >= HEADER_H + 100);

  // No checkpoint: structured refusal, no fetch.
  const emptyProfile = await createProfile();
  const emptyTab = await createTab(emptyProfile.profileId, { url: 'https://example.com/' });
  await assert.rejects(
    () => tabScreenshot(emptyProfile, emptyTab),
    (err: unknown) => (err as { code?: string }).code === 'no_checkpoint',
  );
  ok('no checkpoint is structured 409', true);

  // Heavy page: pruned render with badges.
  const cards: string[] = [];
  for (let i = 0; i < 120; i++) {
    cards.push(
      `<div class="wrap"><div class="inner"><article><h2>Story ${i}</h2>` +
      `<p>Summary text for story ${i} here.</p><a href="/story/${i}">Read story ${i}</a>` +
      `<span></span><span></span></article></div></div>`);
  }
  const heavy = `<!DOCTYPE html><html><head><style>
    nav { display: flex; height: 44px; } nav a { width: 90px; height: 44px; }
    article { padding: 10px; }</style></head><body>
    <nav><a href="/">Home</a></nav><main><h1>Top stories</h1>${cards.join('')}</main>
    </body></html>`;
  const heavyTab = await makeTab(heavy, 'https://example.com/', 'hollow');
  const heavyShot = await tabScreenshot(heavyTab.profile, heavyTab.tab);
  ok('heavy page render is pruned', heavyShot.renderKind === 'pruned', heavyShot.renderKind);
  ok('heavy page badges drawn', heavyShot.badgesDrawn > 0, String(heavyShot.badgesDrawn));

  // Truly huge page: structure-only list render, no fake geometry.
  const links = Array.from({ length: 900 }, (_, i) =>
    `<a href="/x/${i}">Link ${i}</a>`).join('');
  const hugeTab = await makeTab(
    `<!DOCTYPE html><html><body><main>${links}</main></body></html>`,
    'https://example.com/', 'partial');
  const hugeShot = await tabScreenshot(hugeTab.profile, hugeTab.tab);
  ok('huge page render is structure-only', hugeShot.renderKind === 'structure-only',
    hugeShot.renderKind);
  ok('structure-only badges are list rows',
    hugeShot.badgesDrawn > 0 && hugeShot.elementIdsDrawn[0] === 1);

  // Text tier ID warning.
  const textTab = await makeTab(FIXTURE, 'https://example.com/', 'text');
  const textShot = await tabScreenshot(textTab.profile, textTab.tab);
  ok('text tier carries ID warning', !!textShot.idWarning);

  console.log(`\n${passed} screenshot tests passed (fixture render ${renderMs}ms, ${shot.png.length} bytes)`);
  // Session expiry timers would otherwise hold the process open.
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

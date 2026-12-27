/**
 * Cookie jar unit tests — no server, no network.
 * Run: npm run test:cookies
 */

import {
  parseSetCookie,
  mergeCookies,
  captureSetCookies,
  cookieHeaderForUrl,
  cookiesForUrl,
  documentCookieStrings,
  harvestDocumentCookies,
  sanitizeJar,
  MAX_COOKIES_TOTAL,
} from '../lib/hollow/cookies';
import { buildDOM } from '../lib/hollow/dom';
import type { StoredCookie } from '../lib/hollow/types';

let passed = 0;
let failed = 0;
function check(label: string, cond: boolean, detail = '') {
  if (cond) {
    passed++;
    console.log(`  ok ${label}`);
  } else {
    failed++;
    console.log(`  FAIL ${label}${detail ? ` — ${detail}` : ''}`);
  }
}

const NOW = 1_700_000_000_000;

console.log('parseSetCookie');
{
  const c = parseSetCookie('sid=abc123; Path=/; HttpOnly; Secure; Max-Age=3600', 'https://example.com/login', NOW);
  check('basic parse', !!c && c.name === 'sid' && c.value === 'abc123');
  check('host-only by default', !!c && c.hostOnly && c.domain === 'example.com');
  check('flags', !!c && c.httpOnly && c.secure);
  check('max-age expiry', !!c && c.expiresAt === NOW + 3600_000);

  const d = parseSetCookie('a=1; Domain=.example.com; Path=/app', 'https://sub.example.com/app/page', NOW);
  check('parent domain accepted', !!d && !d.hostOnly && d.domain === 'example.com' && d.path === '/app');

  check('foreign domain rejected',
    parseSetCookie('a=1; Domain=other.com', 'https://example.com/', NOW) === null);
  check('child domain rejected',
    parseSetCookie('a=1; Domain=sub.example.com', 'https://example.com/', NOW) === null);
  check('public suffix rejected',
    parseSetCookie('a=1; Domain=co.uk', 'https://example.co.uk/', NOW) === null);
  check('bare TLD rejected',
    parseSetCookie('a=1; Domain=com', 'https://example.com/', NOW) === null);
  check('secure over http rejected',
    parseSetCookie('a=1; Secure', 'http://example.com/', NOW) === null);
  check('__Host- without secure rejected',
    parseSetCookie('__Host-a=1; Path=/', 'https://example.com/', NOW) === null);
  check('__Host- with domain rejected',
    parseSetCookie('__Host-a=1; Path=/; Secure; Domain=example.com', 'https://example.com/', NOW) === null);
  check('__Host- valid accepted',
    parseSetCookie('__Host-a=1; Path=/; Secure', 'https://example.com/', NOW) !== null);

  const def = parseSetCookie('a=1', 'https://example.com/foo/bar/baz', NOW);
  check('default path is directory', !!def && def.path === '/foo/bar');
  const defRoot = parseSetCookie('a=1', 'https://example.com/foo', NOW);
  check('default path root', !!defRoot && defRoot.path === '/');
  const badPath = parseSetCookie('a=1; Path=relative', 'https://example.com/foo/bar', NOW);
  check('relative path ignored', !!badPath && badPath.path === '/foo');

  const quoted = parseSetCookie('a="hello world"; Path=/', 'https://example.com/', NOW);
  check('quoted value unquoted', !!quoted && quoted.value === 'hello world');
  const withEq = parseSetCookie('a=b=c=d; Path=/', 'https://example.com/', NOW);
  check('value may contain =', !!withEq && withEq.value === 'b=c=d');
  check('oversized rejected',
    parseSetCookie(`a=${'x'.repeat(5000)}`, 'https://example.com/', NOW) === null);
  check('empty name rejected', parseSetCookie('=1; Path=/', 'https://example.com/', NOW) === null);

  const exp = parseSetCookie('a=1; Expires=Wed, 21 Oct 2015 07:28:00 GMT', 'https://example.com/', NOW);
  check('expires parsed (past, for deletion)', !!exp && exp.expiresAt !== null && exp.expiresAt < NOW);
  const capped = parseSetCookie('a=1; Max-Age=999999999', 'https://example.com/', NOW);
  check('lifetime capped at 400d', !!capped && capped.expiresAt === NOW + 400 * 86400_000);
}

console.log('merge + send scoping');
{
  let jar: StoredCookie[] = [];
  jar = captureSetCookies(jar, ['sid=one; Path=/; HttpOnly'], 'https://example.com/login', NOW);
  jar = captureSetCookies(jar, ['pref=dark; Domain=example.com; Path=/'], 'https://example.com/', NOW);
  jar = captureSetCookies(jar, ['scoped=x; Path=/app'], 'https://example.com/app/page', NOW);
  jar = captureSetCookies(jar, ['sec=y; Path=/; Secure'], 'https://example.com/', NOW);
  jar = captureSetCookies(jar, ['other=z; Path=/'], 'https://other.com/', NOW);

  check('jar size', jar.length === 5, `got ${jar.length}`);
  check('sent to origin',
    cookieHeaderForUrl(jar, 'https://example.com/', NOW) === 'sid=one; pref=dark; sec=y',
    cookieHeaderForUrl(jar, 'https://example.com/', NOW));
  check('path-scoped sent under /app, longest path first',
    cookieHeaderForUrl(jar, 'https://example.com/app/page', NOW) === 'scoped=x; sid=one; pref=dark; sec=y',
    cookieHeaderForUrl(jar, 'https://example.com/app/page', NOW));
  check('path boundary /apple does not match /app',
    !(cookieHeaderForUrl(jar, 'https://example.com/apple', NOW) ?? '').includes('scoped'));
  check('subdomain gets domain cookie only',
    cookieHeaderForUrl(jar, 'https://sub.example.com/', NOW) === 'pref=dark',
    cookieHeaderForUrl(jar, 'https://sub.example.com/', NOW));
  check('secure withheld over http',
    !(cookieHeaderForUrl(jar, 'http://example.com/', NOW) ?? '').includes('sec='));
  check('no cross-domain leakage',
    cookieHeaderForUrl(jar, 'https://evil-example.com/', NOW) === undefined);
  check('other domain isolated',
    cookieHeaderForUrl(jar, 'https://other.com/', NOW) === 'other=z');

  // Replacement and deletion
  jar = captureSetCookies(jar, ['sid=two; Path=/; HttpOnly'], 'https://example.com/', NOW + 1000);
  check('replace same name/domain/path',
    (cookieHeaderForUrl(jar, 'https://example.com/', NOW + 1000) ?? '').includes('sid=two') && jar.length === 5);
  jar = captureSetCookies(jar, ['sid=; Path=/; Max-Age=0'], 'https://example.com/', NOW + 2000);
  check('max-age=0 deletes',
    !(cookieHeaderForUrl(jar, 'https://example.com/', NOW + 2000) ?? '').includes('sid=') && jar.length === 4);

  // Expired cookies are dropped on read
  const short = captureSetCookies([], ['t=1; Path=/; Max-Age=10'], 'https://example.com/', NOW);
  check('not yet expired sent', cookieHeaderForUrl(short, 'https://example.com/', NOW + 5000) === 't=1');
  check('expired withheld', cookieHeaderForUrl(short, 'https://example.com/', NOW + 11000) === undefined);

  // Plain http cannot overwrite a Secure cookie
  let jar2 = captureSetCookies([], ['s=orig; Path=/; Secure'], 'https://example.com/', NOW);
  jar2 = captureSetCookies(jar2, ['s=evil; Path=/'], 'http://example.com/', NOW + 1);
  check('http cannot overwrite secure cookie',
    cookieHeaderForUrl(jar2, 'https://example.com/', NOW + 2) === 's=orig');
}

console.log('caps');
{
  let jar: StoredCookie[] = [];
  for (let i = 0; i < MAX_COOKIES_TOTAL + 50; i++) {
    jar = captureSetCookies(jar, [`c${i}=v${i}; Path=/`], `https://host${i % 20}.example.com/`, NOW + i);
  }
  check('total cap enforced', jar.length <= MAX_COOKIES_TOTAL, `got ${jar.length}`);
  let jar3: StoredCookie[] = [];
  for (let i = 0; i < 80; i++) {
    jar3 = captureSetCookies(jar3, [`d${i}=v; Path=/`], 'https://example.com/', NOW + i);
  }
  check('per-domain cap enforced', jar3.length === 50, `got ${jar3.length}`);
  check('newest survive eviction',
    (cookieHeaderForUrl(jar3, 'https://example.com/', NOW + 100) ?? '').includes('d79=v'));
}

console.log('document.cookie bridge');
{
  const jar = captureSetCookies([], [
    'vis=1; Path=/',
    'hidden=2; Path=/; HttpOnly',
    'scoped=3; Path=/app',
  ], 'https://example.com/app/page', NOW);
  const strings = documentCookieStrings(jar, 'https://example.com/app/page', NOW);
  check('httpOnly never injected', !strings.some(s => s.startsWith('hidden=')));
  check('visible injected', strings.some(s => s.startsWith('vis=1')));
  check('path-scoped injected at matching path', strings.some(s => s.startsWith('scoped=3')));

  // Harvest: script-set cookie joins jar, changed value updates, httpOnly untouched
  let jar2 = harvestDocumentCookies(jar, 'vis=changed; fresh=new', 'https://example.com/app/page', NOW + 10);
  check('harvest updates changed value',
    cookiesForUrl(jar2, 'https://example.com/', NOW + 11).some(c => c.name === 'vis' && c.value === 'changed'));
  check('harvest adds script cookie host-only',
    jar2.some(c => c.name === 'fresh' && c.hostOnly && c.domain === 'example.com'));
  check('harvest keeps httpOnly',
    jar2.some(c => c.name === 'hidden' && c.value === '2'));
  jar2 = harvestDocumentCookies(jar2, '', 'https://example.com/', NOW + 20);
  check('empty document.cookie is a no-op', jar2.length === 4);
}

console.log('sanitizeJar');
{
  check('non-array -> empty', sanitizeJar('nope', NOW).length === 0);
  check('garbage entries dropped', sanitizeJar([{ name: 'a' }, null, 42], NOW).length === 0);
  const good = parseSetCookie('a=1; Path=/', 'https://example.com/', NOW)!;
  const roundTrip = sanitizeJar(JSON.parse(JSON.stringify([good])), NOW);
  check('round trip survives', roundTrip.length === 1 && roundTrip[0].value === '1');
  const injected = sanitizeJar([{ ...good, value: 'x; Path=/evil' }], NOW);
  check('header-injection value dropped', injected.length === 0);
}

console.log('mergeCookies identity');
{
  const a = parseSetCookie('n=1; Path=/x', 'https://example.com/x/y', NOW)!;
  const b = parseSetCookie('n=2; Path=/', 'https://example.com/', NOW)!;
  const jar = mergeCookies(mergeCookies([], [a], 'https://example.com/x/y', NOW), [b], 'https://example.com/', NOW);
  check('same name different path coexists', jar.length === 2);
  check('longest path wins header order',
    cookieHeaderForUrl(jar, 'https://example.com/x/y', NOW) === 'n=1; n=2');
}

async function domInjection() {
  console.log('buildDOM injection');
  const jar = captureSetCookies([], [
    'vis=hello; Path=/',
    'hidden=secret; Path=/; HttpOnly',
  ], 'https://example.com/', NOW);
  const html = `<!DOCTYPE html><html><body>
    <script>document.body.textContent = 'cookie:' + document.cookie;</script>
    <a href="/next">next</a>
  </body></html>`;
  const { window, document } = await buildDOM(html, 'https://example.com/', { cookies: jar });
  const text = document.body.textContent ?? '';
  check('script sees injected cookie', text.includes('vis=hello'), text);
  check('script cannot see httpOnly cookie', !text.includes('hidden'), text);
  window.happyDOM.close();

  const bare = await buildDOM(html, 'https://example.com/');
  // Happy DOM 21 runs the script during parsing, so the trailing link
  // text survives after it; assert no cookie values leaked instead.
  const bareText = bare.document.body.textContent ?? '';
  check('no jar, no cookies', bareText.startsWith('cookie:') && !bareText.includes('vis=') && !bareText.includes('hidden'), bareText);
  bare.window.happyDOM.close();
}

domInjection().then(() => {
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
});

/**
 * Lane A black-box regression tests (2026-12-27 baseline):
 * search extraction without map hrefs, confidence honesty on
 * near-empty pages, captcha markers, degenerate coordinates,
 * network error categories.
 *
 * Run: npm run test:blackbox-a
 */

import assert from 'node:assert/strict';
import {
  parseResults, parseHtmlResults, breadcrumbUrl, decodeRedirectParam,
  normalizeCloakedRedirect, isRedirectUrl,
} from '../lib/hollow/search-parse';
import { applyContentCap, contentConfidenceCap } from '../lib/hollow/confidence';
import { detectChallenge } from '../lib/hollow/challenge';
import { detectErrorState, applyErrorStateCap } from '../lib/hollow/error-state';
import { isDegenerateBox } from '../lib/hollow/gdg-spatial';
import { classifyTransportError } from '../lib/hollow/network';

let passed = 0;
function ok(name: string, cond: boolean, detail = '') {
  assert.ok(cond, `${name} ${detail}`);
  passed++;
  console.log(`ok - ${name}`);
}

// ─── Search: spatial map has no hrefs, HTML anchors carry the results ──────

const braveHtml = `
<html><body>
<nav><a href="https://search.brave.com/images?q=coffee">Images</a></nav>
<div class="snippet">
  <a href="/go/v1/abc123" class="result-header">
    <div class="title search-snippet-title" title="Best Coffee Shops in Victoria BC - Yelp">Best Coffee Shops in Victoria BC</div>
  </a>
  <div class="generic-snippet"><div class="content">Top rated coffee shops near downtown Victoria with reviews.</div></div>
</div>
<div class="snippet">
  <a href="https://example-cafe.ca/menu" class="result-header">
    <div class="title search-snippet-title" title="Example Cafe Menu and Hours Victoria">Example Cafe Menu</div>
  </a>
  <div class="generic-snippet"><div class="content">Espresso, pour over and baked goods on Government Street.</div></div>
</div>
<div class="snippet">
  <a href="https://example-cafe.ca/menu">Example Cafe Menu and Hours Victoria duplicate direct anchor text here</a>
</div>
</body></html>`;

// Spatial-tier map: link lines with truncated labels, no href, fake coords.
const spatialMap = `[Viewport: 1280x800]

[body]
  [3] a "Images" x:0 y:0 w:1280 h:0
  [21] a "Yelp https:// yelp.ca › Best Coffee Shops in Victoria BC - Yelp" x:0 y:0 w:1280 h:0
  [22] a "Example Cafe Menu and Hours Victoria" x:0 y:0 w:1280 h:0`;

const results = parseResults(spatialMap, braveHtml);
ok('search extracts results from HTML when map has no hrefs', results.length === 2, JSON.stringify(results));
ok('redirect result kept with snippet', results[0].url.includes('/go/v1/') && !!results[0].snippet?.includes('Top rated'));
const hashHtml = '<a href="/go/v1#abc123"><div class="title search-snippet-title" title="Hash Redirect Result Title">x</div></a><div class="generic-snippet"><div class="content">hash snippet text here</div></div>';
const hashResults = parseResults('', hashHtml);
ok('hash redirect result kept', hashResults.length === 1 && hashResults[0].url.includes('/go/v1#'));
ok('direct result deduped', results.filter(r => r.url === 'https://example-cafe.ca/menu').length === 1);
ok('elementId joined by title (redirect result)', results[0].elementId === 21, JSON.stringify(results[0]));
ok('elementId joined by title (direct result)', results[1].elementId === 22, JSON.stringify(results[1]));

// Direct URL preferred over redirect for the same title.
const bothHtml = `
<a href="/go/v1/xyz"><div class="title search-snippet-title" title="Same Result Title Here For Testing">x</div></a>
<div class="generic-snippet"><div class="content">A snippet for the same result title here.</div></div>
<a href="https://direct.example/page" class="result-header">Same Result Title Here For Testing</a>`;
const both = parseResults('', bothHtml);
ok('direct URL preferred over redirect', both.length === 1 && both[0].url === 'https://direct.example/page', JSON.stringify(both));
ok('snippet survives direct-URL preference', !!both[0].snippet);

// Map-href fallback still works with no HTML.
const textMap = `  [8] a "A Real Result Title From Text Tier"  href:https://site.example/article
  [9] a "Images"  href:https://search.brave.com/images`;
const fromMap = parseResults(textMap, '');
ok('map href fallback parses, brave chrome skipped',
  fromMap.length === 1 && fromMap[0].elementId === 8 && fromMap[0].url === 'https://site.example/article');

// Direct URL recovery: cite breadcrumb inside a cloaked anchor.
const crumbHtml = `<a href="/go/v1#${'A'.repeat(48)}">
  <cite class="snippet-url">https:// www150.example.gc.ca <span>› n1 › daily › dq261214a-eng.htm</span></cite>
  <div class="title search-snippet-title" title="Breadcrumb Result Title Here">x</div></a>
  <div class="generic-snippet"><div class="content">breadcrumb snippet text here</div></div>`;
const crumb = parseResults('', crumbHtml);
ok('breadcrumb reconstructs direct url, redirect kept',
  crumb.length === 1 &&
  crumb[0].url === 'https://www150.example.gc.ca/n1/daily/dq261214a-eng.htm' &&
  !!crumb[0].redirectUrl?.includes('/go/v1#'),
  JSON.stringify(crumb));
ok('breadcrumb with home placeholder refused',
  breadcrumbUrl('<cite>https:// example.com <span>› home › some page title</span></cite>') === null);
ok('breadcrumb humanized segment slugified',
  breadcrumbUrl('<cite>https:// example.com <span>› canada › inflation rate</span></cite>') ===
  'https://example.com/canada/inflation-rate');
ok('breadcrumb truncated segment refused',
  breadcrumbUrl('<cite>https:// example.com <span>› news › long story tit…</span></cite>') === null);

// Redirect parameter decoding, plain and base64url.
ok('redirect param plain target decoded',
  decodeRedirectParam('https://engine.example/go?u=https%3A%2F%2Fdest.example%2Fpage') ===
  'https://dest.example/page');
const b64 = Buffer.from('https://dest.example/deep/page').toString('base64url');
ok('redirect param base64url target decoded',
  decodeRedirectParam(`https://engine.example/go?u=${b64}`) ===
  'https://dest.example/deep/page');
ok('redirect param absent gives null',
  decodeRedirectParam('https://engine.example/go?q=coffee') === null);

// Cloaked fragment normalization for server-side resolution.
const token = 'A'.repeat(48);
ok('cloaked fragment normalized to path form',
  normalizeCloakedRedirect(`https://search.example/go/v1#${token}`) ===
  `https://search.example/go/v1/${token}?r=1`);
ok('cloaked path form gains r param',
  normalizeCloakedRedirect(`https://search.example/go/v1/${token}`) ===
  `https://search.example/go/v1/${token}?r=1`);
ok('ordinary url untouched by normalization',
  normalizeCloakedRedirect('https://example.com/page#section') ===
  'https://example.com/page#section');
ok('redirect url detection',
  isRedirectUrl(`https://search.example/go/v1#${token}`) &&
  !isRedirectUrl('https://example.com/go/v1/page'));

// Zero results from empty inputs (route caps confidence + warns on this).
ok('empty inputs give zero results', parseResults('', '').length === 0);
ok('html parser skips brave chrome and short anchors',
  parseHtmlResults('<a href="https://search.brave.com/news">News</a>').length === 0);

// ─── Confidence caps ─────────────────────────────────────────────────────────

ok('near-empty page capped at 0.45',
  applyContentCap(0.95, [], { actionableCount: 0, mapChars: 109 }).score === 0.45);
const capped = applyContentCap(0.95, [], { actionableCount: 0, mapChars: 109 });
ok('cap adds a named deduction', capped.deductions.length === 1 && /capped at 0.45/.test(capped.deductions[0].reason));
ok('zero actionable, small map capped at 0.65',
  applyContentCap(0.91, [], { actionableCount: 0, mapChars: 1500 }).score === 0.65);
ok('sparse page capped at 0.75',
  applyContentCap(0.9, [], { actionableCount: 3, mapChars: 900 }).score === 0.75);
ok('login form with real text not capped',
  contentConfidenceCap({ actionableCount: 4, mapChars: 1800 }) === null);
ok('rich page not capped',
  applyContentCap(0.92, [], { actionableCount: 187, mapChars: 18000 }).score === 0.92);
ok('article with text but no actionable not capped',
  contentConfidenceCap({ actionableCount: 0, mapChars: 9000 }) === null);
ok('cap never raises a low score',
  applyContentCap(0.2, [{ reason: 'challenge', amount: 0.8 }], { actionableCount: 0, mapChars: 20 }).score === 0.2);

// ─── Challenge markers ───────────────────────────────────────────────────────

ok('captcha URL detected (Skyscanner shape)',
  detectChallenge('<html><body>hi</body></html>', 'https://www.skyscanner.ca/captcha/verify').challenge);
ok('captcha URL detected with empty body',
  detectChallenge('', 'https://example.com/captcha/?next=/flights').challenge);
ok('verify-you-are-human title detected',
  detectChallenge('<html><head><title>Verify you are human</title></head><body>x</body></html>', 'https://example.com/').challenge);
ok('verify-you-are-human text on small page detected',
  detectChallenge('<html><body><p>Please verify you are human to continue.</p></body></html>', 'https://example.com/').challenge);
ok('hcaptcha iframe detected',
  detectChallenge('<html><body><iframe src="https://newassets.hcaptcha.com/captcha/v1"></iframe></body></html>', 'https://example.com/').challenge);
const article = '<html><head><title>History of the captcha</title></head><body>' +
  '<a href="/a">a</a>'.repeat(30) + '<p>' + 'captcha '.repeat(9000) + '</p></body></html>';
ok('article about captchas not flagged',
  !detectChallenge(article, 'https://news.example/captcha-history').challenge);

// ─── Error-state pages ───────────────────────────────────────────────────────

const unavailable = detectErrorState({
  title: 'Apply', actionableCount: 9,
  text: 'Error Application submission is unavailable at this time. Back to jobs.',
});
ok('submission unavailable detected as error state',
  unavailable.errorState && unavailable.kind === 'unavailable',
  JSON.stringify(unavailable));
const cappedError = applyErrorStateCap(0.85, [], unavailable);
ok('error state caps confidence at 0.4 with named deduction',
  cappedError.score === 0.4 && /error state page/.test(cappedError.deductions[0].reason));
ok('closed posting detected',
  detectErrorState({ text: 'This job is no longer available. Browse other roles.', actionableCount: 5 }).kind === 'closed');
ok('page not found detected',
  detectErrorState({ title: '404 Not Found', text: 'The page you requested could not be found.', actionableCount: 3 }).kind === 'not-found');
ok('access denied detected',
  detectErrorState({ text: 'Access denied. You do not have permission to view this page.', actionableCount: 2 }).kind === 'denied');
ok('service unavailable detected',
  detectErrorState({ text: 'Service unavailable. Please try again later.', actionableCount: 1 }).errorState);
// False-positive guards: long link-rich content mentioning errors.
const newsText = 'The service was unavailable for three hours on Tuesday, officials said. ' +
  'Commuters described long delays across the city while engineers worked. '.repeat(60);
ok('news article about an outage not flagged',
  !detectErrorState({ title: 'Outage disrupts commute', text: newsText, actionableCount: 140 }).errorState);
const docsText = 'Handling errors: when a page not found response returns, check the route table. ' +
  'Access denied usually means the token lacks the required scope. '.repeat(50);
ok('docs about error handling not flagged',
  !detectErrorState({ title: 'Error handling guide', text: docsText, actionableCount: 60 }).errorState);
ok('working form with an error banner not flagged',
  !detectErrorState({
    text: 'Application submission is unavailable for this draft. Name Email Phone Resume Submit',
    actionableCount: 9, formFieldCount: 5,
  }).errorState);
ok('normal product page not flagged',
  !detectErrorState({
    title: 'Everyday Wallet', actionableCount: 82,
    text: 'Everyday Wallet Black 69.95 Add to cart Free shipping over 100. '.repeat(20),
  }).errorState);
ok('error cap never raises a low score',
  applyErrorStateCap(0.2, [], unavailable).score === 0.2);

// ─── Degenerate coordinates ──────────────────────────────────────────────────

ok('viewport-wide zero-height box is degenerate', isDegenerateBox({ x: 0, y: 0, width: 1280, height: 0 }));
ok('all-zero box is degenerate', isDegenerateBox({ x: 0, y: 0, width: 0, height: 0 }));
ok('real box kept', !isDegenerateBox({ x: 10, y: 20, width: 200, height: 44 }));
ok('narrow zero-height box kept', !isDegenerateBox({ x: 0, y: 5, width: 100, height: 0 }));

// ─── Network error categories ────────────────────────────────────────────────

ok('dns classified', classifyTransportError(Object.assign(new Error('getaddrinfo ENOTFOUND x'), { code: 'ENOTFOUND' })) === 'dns');
ok('timeout classified', classifyTransportError(Object.assign(new Error('aborted'), { name: 'AbortError' })) === 'timeout');
ok('tls classified', classifyTransportError(Object.assign(new Error('certificate expired'), { code: 'CERT_HAS_EXPIRED' })) === 'tls');
ok('connection classified', classifyTransportError(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })) === 'connection');
ok('unknown stays network', classifyTransportError(new Error('???')) === 'network');

console.log(`\n${passed} passed`);

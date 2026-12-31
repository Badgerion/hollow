/**
 * Mirror interactivity: act returns domDelta only when asked, and an
 * atomic fill+fill+submit sequence (the Mirror login path) runs in
 * one execution with the password never echoed in the payload.
 * Run: npx tsx scripts/test-mirror-interactive.ts
 */
delete process.env.UPSTASH_REDIS_REST_URL;
delete process.env.UPSTASH_REDIS_REST_TOKEN;
delete process.env.REDIS_URL;
process.env.HOLLOW_ALLOW_PRIVATE_HOSTS = '1';
process.env.VERCEL = '1';
for (const k of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy',
  'ALL_PROXY', 'all_proxy', 'NODE_USE_ENV_PROXY']) delete process.env[k];

import assert from 'node:assert/strict';
import { perceiveCore } from '../lib/hollow/pipeline';
import { performAct, performActSequence } from '../lib/hollow/act';
import { injectHollowScript } from '../app/mirror/MatrixMirror';

const idFor = (map: string, re: RegExp) => Number(map.match(re)?.[1] ?? -1);

async function main() {
  const html = `<html><head><title>Sign in</title></head><body>
    <form method="post" action="/session">
      <input type="hidden" name="authenticity_token" value="tok123">
      <label>Username <input name="login" type="text"></label>
      <label>Password <input name="password" type="password"></label>
      <label>Remember <input name="remember" type="checkbox"></label>
      <input type="submit" name="commit" value="Sign in">
    </form>
    <button id="ping">Ping</button><div id="msg"></div>
    <script>document.getElementById('ping').addEventListener('click',
      () => { document.getElementById('msg').textContent = 'pong'; });</script>
  </body></html>`;
  const p = await perceiveCore({ url: 'https://example.com/login', html, includeDomDelta: true });
  const loginId = idFor(p.gdgMap, /\[(\d+)\] input:text[^\n]*name:login/);
  const passId = idFor(p.gdgMap, /\[(\d+)\] input:password[^\n]*name:password/);
  const submitId = idFor(p.gdgMap, /\[(\d+)\] input:submit[^\n]*name:commit/);
  const pingId = idFor(p.gdgMap, /\[(\d+)\] button "Ping"/);
  assert.ok(loginId > 0 && passId > 0 && submitId > 0 && pingId > 0, p.gdgMap);

  // Default act: no HTML payload (agents do not pay for it).
  const click = await performAct(p.sessionId, { type: 'click', elementId: pingId });
  assert.equal(click.status, 200);
  assert.ok(!('domDelta' in click.payload) || !click.payload.domDelta,
    'domDelta must be absent unless requested');

  // Mirror click: domDelta present and shows the mutation.
  const click2 = await performAct(p.sessionId,
    { type: 'click', elementId: pingId }, undefined, undefined,
    { includeDomDelta: true });
  assert.ok(String(click2.payload.domDelta ?? '').includes('pong'),
    'mirror click domDelta should repaint with pong');

  // Atomic login sequence with fake credentials.
  const secret = 'fake-password-never-log';
  const seq = await performActSequence(p.sessionId, [
    { type: 'fill', elementId: loginId, value: 'hollow-test-user' },
    { type: 'fill', elementId: passId, value: secret },
    { type: 'submit', elementId: submitId },
  ], undefined, undefined, { includeDomDelta: true });
  assert.equal(seq.status, 200, JSON.stringify(seq.payload).slice(0, 400));
  assert.ok(String(seq.payload.domDelta ?? '').length > 0,
    'sequence must return domDelta for Mirror repaint');
  assert.ok(!JSON.stringify(seq.payload).includes(secret),
    'password must never appear in act payload');

  // Ghost rendering: page scripts stripped, splash overlay stripper
  // and form scroll-into-view present in the injected hollow script.
  const ghost = injectHollowScript(
    '<html><body><div class="splash-screen">logo</div>' +
    '<script>window.evil=1</script><form><input name="u"></form></body></html>',
    'https://example.com/login');
  assert.ok(!ghost.includes('window.evil'), 'page scripts must be stripped');
  assert.ok(ghost.includes('stripSplashOverlays'), 'splash stripper missing');
  assert.ok(ghost.includes('unhideInlineContentVisibility'),
    'inline content-visibility unhide missing (blank Instagram mount)');
  assert.ok(ghost.includes('hollow-submit'), 'form interception missing');
  assert.ok(ghost.includes('hollow-change'), 'change interception missing');

  console.log('mirror-interactive tests passed');
  process.exit(0);
}
main().catch(e => { console.error(e); process.exit(1); });

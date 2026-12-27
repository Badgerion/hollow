/**
 * V2 browser layer tests (rebuild phase 1). No server, no network:
 * in-memory store, same code paths as Redis minus transport.
 * Run: npm run test:browser
 */

delete process.env.KV_REST_API_URL;
delete process.env.KV_REST_API_TOKEN;
delete process.env.UPSTASH_REDIS_REST_URL;
delete process.env.UPSTASH_REDIS_REST_TOKEN;
delete process.env.REDIS_URL;

let passed = 0;
let failed = 0;
function check(label: string, cond: boolean, detail = '') {
  if (cond) { passed++; console.log(`  ok ${label}`); }
  else { failed++; console.log(`  FAIL ${label}${detail ? `, ${detail}` : ''}`); }
}

async function main() {
  const b = await import('../lib/hollow/browser');
  const { parseSetCookie } = await import('../lib/hollow/cookies');

  console.log('profile CRUD and settings');
  const p1 = await b.createProfile({ locale: 'en-CA', viewport: { width: 1440, height: 900 }, userAgent: 'TestAgent/1.0' });
  check('profile created with settings', p1.settings.locale === 'en-CA' && p1.settings.viewport?.width === 1440);
  const p1Loaded = await b.getProfile(p1.profileId);
  check('profile round-trips', p1Loaded?.profileId === p1.profileId);
  check('invalid viewport dropped', b.validateSettings({ viewport: { width: 10, height: 10 } }).viewport === undefined);
  check('missing profile is null', (await b.getProfile('nope')) === null);

  console.log('cookie isolation between profiles');
  const p2 = await b.createProfile();
  const cookie = parseSetCookie('session=secret-value; Path=/; HttpOnly', 'https://example.com/login');
  check('cookie parsed', !!cookie);
  await b.syncJarIntoProfile(p1, cookie ? [cookie] : [], 'https://example.com/login');
  const p1After = await b.getProfile(p1.profileId);
  const p2After = await b.getProfile(p2.profileId);
  check('profile 1 jar holds cookie', p1After?.cookies.length === 1);
  check('profile 2 jar is empty (identity wall)', p2After?.cookies.length === 0);
  const pub = JSON.stringify(b.publicProfile(p1After!));
  check('public view hides cookie values', !pub.includes('secret-value') && pub.includes('example.com'));

  console.log('tab CRUD');
  const tab = await b.createTab(p1.profileId, { url: 'https://example.com/' });
  check('tab defaults: script and download denied',
    tab.capabilities.script === false && tab.capabilities.download === false &&
    tab.capabilities.navigate === true && tab.capabilities.fill === true);
  check('tab session id equals tab id', tab.sessionId === tab.tabId);
  const tabs = await b.listTabs(p1.profileId);
  check('listTabs finds tab', tabs.length === 1 && tabs[0].tabId === tab.tabId);
  check('listTabs other profile empty', (await b.listTabs(p2.profileId)).length === 0);

  console.log('capability wall');
  let denied = false;
  try { b.assertCapability(tab, 'script'); } catch (e) { denied = e instanceof b.CapabilityDeniedError; }
  check('script denied by default', denied);
  check('action mapping', b.capabilityForAction('fill') === 'fill' &&
    b.capabilityForAction('evaluate') === 'script' &&
    b.capabilityForAction('back') === 'navigate' &&
    b.capabilityForAction('bogus') === null);
  const noNav = await b.createTab(p1.profileId, { capabilities: { navigate: false } });
  denied = false;
  try { b.assertCapability(noNav, 'navigate'); } catch { denied = true; }
  check('navigate grant can be withheld', denied);

  console.log('navigation stack and history');
  const t2 = await b.createTab(p1.profileId);
  check('first nav pushes', b.recordNavigation(t2, 'https://a.example/') === 'navigate' && t2.stackIndex === 0);
  b.recordNavigation(t2, 'https://b.example/');
  check('back detected', b.recordNavigation(t2, 'https://a.example/') === 'back' && t2.stackIndex === 0);
  check('forward detected', b.recordNavigation(t2, 'https://b.example/') === 'forward' && t2.stackIndex === 1);
  check('reload detected', b.recordNavigation(t2, 'https://b.example/') === 'reload');
  b.recordNavigation(t2, 'https://a.example/');
  b.recordNavigation(t2, 'https://c.example/');
  check('new nav truncates forward stack', t2.stack.join(',') === 'https://a.example/,https://c.example/');
  const prof = (await b.getProfile(p1.profileId))!;
  b.appendHistory(prof, { tabId: t2.tabId, url: 'https://a.example/', transition: 'navigate', at: Date.now() });
  b.appendHistory(prof, { tabId: t2.tabId, url: 'https://c.example/', transition: 'navigate', at: Date.now() });
  await b.saveProfile(prof);
  const profAfter = await b.getProfile(p1.profileId);
  check('history recorded on profile', profAfter?.history.length === 2);

  console.log('blip status machine');
  check('live to blipping', b.transitionStatus(t2, 'blipping') && t2.status === 'blipping');
  check('blipping to reconciling', b.transitionStatus(t2, 'reconciling'));
  check('reconciling to live', b.transitionStatus(t2, 'live'));
  check('live to reconciling rejected', !b.transitionStatus(t2, 'reconciling') && t2.status === 'live');
  check('status events logged', t2.events.some(e => e.type === 'status'));

  console.log('storage partitions (origin wall)');
  const profS = (await b.getProfile(p1.profileId))!;
  const part = await b.setStoragePartition(profS, 'https://example.com/app', { draft: 'seat-14A' }, { tmp: '1' });
  check('partition stored under origin', part?.local.draft === 'seat-14A');
  const profS2 = (await b.getProfile(p1.profileId))!;
  check('partition reads back by origin', b.getStoragePartition(profS2, 'https://example.com/other')?.local.draft === 'seat-14A');
  check('other origin sees nothing', b.getStoragePartition(profS2, 'https://other.example/') === null);
  check('oversized value rejected',
    (await b.setStoragePartition(profS2, 'https://example.com/', { big: 'x'.repeat(9000) }, {})) === null);
  check('non-http origin rejected', b.normalizeOrigin('file:///etc/passwd') === null);

  console.log('downloads shelf and permissions model');
  check('shelf starts empty', profS2.downloads.length === 0);
  profS2.permissions['https://example.com'] = { download: true };
  await b.saveProfile(profS2);
  check('permissions persist', (await b.getProfile(p1.profileId))?.permissions['https://example.com']?.download === true);

  console.log('tab delete');
  await b.deleteTab(tab.tabId);
  check('deleted tab gone', (await b.getTab(tab.tabId)) === null);

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch(err => { console.error(err); process.exit(1); });

export {};

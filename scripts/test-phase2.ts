/**
 * Rebuild phase 2 tests: storage injection/harvest, downloads quarantine,
 * profile settings in execution, atomic sequences, idempotency.
 * No server; download fetch is stubbed. Run: npm run test:phase2
 */

delete process.env.KV_REST_API_URL;
delete process.env.KV_REST_API_TOKEN;
delete process.env.UPSTASH_REDIS_REST_URL;
delete process.env.UPSTASH_REDIS_REST_TOKEN;
delete process.env.REDIS_URL;
process.env.HOLLOW_ALLOW_PRIVATE_HOSTS = '1';
// Run pipeline inline like production; local worker spawn has a known
// module resolution issue unrelated to phase 2.
process.env.VERCEL = '1';

let passed = 0;
let failed = 0;
function check(label: string, cond: boolean, detail = '') {
  if (cond) { passed++; console.log(`  ok ${label}`); }
  else { failed++; console.log(`  FAIL ${label}${detail ? `, ${detail}` : ''}`); }
}

const SEAT_HTML = `<!doctype html><html><head><title>Mock Air</title></head><body>
<h1>Choose your seat</h1>
<button id="s12b">12B</button>
<button id="s14a">14A</button>
<button id="continue">Continue</button>
<p id="status">No seat selected</p>
<script>
  var chosen = null;
  document.getElementById('s12b').addEventListener('click', function(){ chosen = '12B'; });
  document.getElementById('s14a').addEventListener('click', function(){ chosen = '14A'; });
  document.getElementById('continue').addEventListener('click', function(){
    var n = parseInt(localStorage.getItem('submits') || '0', 10) + 1;
    localStorage.setItem('submits', String(n));
    localStorage.setItem('submittedSeat', chosen || 'none');
    document.getElementById('status').textContent =
      chosen ? ('Booked ' + chosen) : 'Please choose a seat again';
  });
  var draft = localStorage.getItem('draft');
  if (draft) document.getElementById('status').textContent = 'Draft ' + draft;
  sessionStorage.setItem('seen', 'yes');
</script>
</body></html>`;

async function main() {
  const b = await import('../lib/hollow/browser');
  const { buildDOM } = await import('../lib/hollow/dom');
  const { harvestStorage, sanitizeStorageSnapshot } = await import('../lib/hollow/storage');
  const { quarantineVerdict, sanitizeFilename } = await import('../lib/hollow/downloads');
  const { saveSession, newSession } = await import('../lib/hollow/session');
  const { tabAct, tabActSequence } = await import('../lib/hollow/tab-runtime');

  console.log('storage injection and harvest');
  const dom = await buildDOM(SEAT_HTML, 'https://fixture.example/seats', {
    externalResources: 'none',
    storage: { local: { draft: 'seat-14A' }, session: {} },
  });
  check('page script saw injected localStorage',
    (dom.document.body.textContent ?? '').includes('Draft seat-14A'));
  const harvest = harvestStorage(dom.window, 'https://fixture.example/seats');
  check('harvest carries local and session writes',
    harvest?.local.draft === 'seat-14A' && harvest?.session.seen === 'yes');
  check('harvest origin keyed', harvest?.origin === 'https://fixture.example');
  dom.window.happyDOM.close();
  const capped = sanitizeStorageSnapshot({
    local: { big: 'x'.repeat(9000), ok: 'v' },
    session: 'nope',
  });
  check('oversized values dropped by caps', capped.local.big === undefined && capped.local.ok === 'v');
  check('non-record session sanitized empty', Object.keys(capped.session).length === 0);

  console.log('profile settings in page execution');
  const settingsDom = await buildDOM(
    `<html><body><p id="x"></p><script>
      document.getElementById('x').textContent =
        navigator.userAgent + '|' + navigator.language + '|' + innerWidth + 'x' + innerHeight +
        '|' + Intl.DateTimeFormat().resolvedOptions().timeZone;
    </script></body></html>`,
    'https://fixture.example/',
    {
      externalResources: 'none',
      settings: {
        userAgent: 'HollowTest/2.0',
        locale: 'fr-CA',
        timezone: 'America/Vancouver',
        viewport: { width: 1440, height: 900 },
      },
    },
  );
  const settingsText = settingsDom.document.body.textContent ?? '';
  check('UA, locale, viewport, timezone applied',
    settingsText.includes('HollowTest/2.0|fr-CA|1440x900|America/Vancouver'), settingsText);
  settingsDom.window.happyDOM.close();

  console.log('downloads quarantine');
  check('pdf accepted', quarantineVerdict('application/pdf', Buffer.from('%PDF-1.7 body')).accepted);
  check('text accepted', quarantineVerdict('text/plain', Buffer.from('hello')).accepted);
  check('exe rejected even labeled pdf',
    !quarantineVerdict('application/pdf', Buffer.from([0x4d, 0x5a, 0x90, 0x00])).accepted);
  check('html rejected', !quarantineVerdict('text/html', Buffer.from('<html>x</html>')).accepted);
  check('unknown binary rejected',
    !quarantineVerdict('application/octet-stream', Buffer.from([1, 2, 3, 4])).accepted);
  check('oversized rejected',
    !quarantineVerdict('text/plain', Buffer.from('x'.repeat(100)), 10).accepted);
  check('filename sanitized', sanitizeFilename('../../etc/passwd', 'https://x.example/') === '.._.._etc_passwd');

  console.log('atomic sequence, chosen reselect, idempotency, storage round-trip');
  const profile = await b.createProfile({ locale: 'en-CA' });
  await b.setStoragePartition(profile, 'https://fixture.example', { draft: 'seat-14A' }, {});
  await b.setStoragePartition(profile, 'https://other.example', { draft: 'wrong-origin' }, {});
  const tab = await b.createTab(profile.profileId, {
    url: 'https://fixture.example/seats',
    capabilities: { download: true },
  });
  // Element IDs by interactive order: 12B=1, 14A=2, Continue=3.
  tab.chosenIds.push({ elementId: 2, action: 'click', url: tab.currentUrl, at: Date.now() });
  await b.saveTab(tab);
  await saveSession({ ...newSession(tab.tabId, 'https://fixture.example/seats', SEAT_HTML), version: 0 });

  const seq = await tabActSequence(
    profile, tab,
    [{ type: 'reselect' }, { type: 'click', elementId: 3 }],
    undefined,
    'booking-attempt-1',
  );
  check('sequence executed both actions', seq.status === 200 &&
    (seq.payload.sequence as { executed: number }).executed === 2);
  // Re-perception reruns the page script, so status text resets; the
  // proof JS state survived is submittedSeat in harvested storage below
  // (separate acts reset `chosen` and submit 'none').
  check('sequence returned a checkpoint version',
    typeof seq.payload.stateVersion === 'number');
  const profileAfter = (await b.getProfile(profile.profileId))!;
  const partition = b.getStoragePartition(profileAfter, 'https://fixture.example');
  check('storage harvested to origin partition after sequence',
    partition?.local.submittedSeat === '14A' && partition?.local.submits === '1');
  check('other origin partition untouched (origin wall)',
    b.getStoragePartition(profileAfter, 'https://other.example')?.local.draft === 'wrong-origin');

  const replay = await tabActSequence(
    profileAfter, tab,
    [{ type: 'reselect' }, { type: 'click', elementId: 3 }],
    undefined,
    'booking-attempt-1',
  );
  check('idempotency key replays without executing',
    replay.status === 200 && replay.payload.idempotentReplay === true);
  const profileReplay = (await b.getProfile(profile.profileId))!;
  check('no duplicate submission after replay',
    b.getStoragePartition(profileReplay, 'https://fixture.example')?.local.submits === '1');

  console.log('download capture through tab act (stubbed fetch)');
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(Buffer.from('%PDF-1.7 fake report'), {
    status: 200,
    headers: {
      'content-type': 'application/pdf',
      'content-disposition': 'attachment; filename="report.pdf"',
    },
  })) as typeof fetch;
  try {
    const dl = await tabAct(profileReplay, tab, { type: 'download', url: 'https://files.example/report.pdf' });
    const record = dl.payload.download as { status: string; filename: string; sha256: string } | undefined;
    check('download captured ready with metadata',
      dl.status === 200 && record?.status === 'ready' && record?.filename === 'report.pdf' && !!record?.sha256);
    const bytes = await b.getDownloadBytes(profile.profileId, (record as unknown as { id: string }).id);
    check('quarantined bytes stored by reference', bytes?.toString().includes('fake report') === true);
    const shelf = (await b.getProfile(profile.profileId))!.downloads;
    check('shelf lists record without bytes',
      shelf.length === 1 && !JSON.stringify(shelf).includes('fake report'));
  } finally {
    globalThis.fetch = realFetch;
  }

  console.log('download capability wall');
  const noDlTab = await b.createTab(profile.profileId, { url: 'https://fixture.example/seats' });
  let denied = false;
  try {
    await tabAct(profileReplay, noDlTab, { type: 'download', url: 'https://files.example/report.pdf' });
  } catch (e) {
    denied = e instanceof b.CapabilityDeniedError;
  }
  check('download denied without grant', denied);

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch(err => { console.error(err); process.exit(1); });

export {};

/**
 * Session versioning / read-after-write tests. No server, no network:
 * runs against the in-memory store (no Redis env), which shares the
 * conditional-write and version logic with the Redis Lua path.
 * Run: npm run test:session
 *
 * Regression target (Dec 26): persistence raced an 800ms timer and
 * deferred to waitUntil, and kvGet preferred a stale Redis value over
 * the newer in-memory copy. A 1.8s write changing a seat 12B to 14A
 * read back 12B immediately, 14A only after persistence landed.
 */

import {
  saveSession,
  loadSession,
  newSession,
  bumpSession,
  assertExpectedVersion,
  storedVersion,
  SessionVersionConflictError,
} from '../lib/hollow/session';

let passed = 0;
let failed = 0;
function check(label: string, cond: boolean, detail = '') {
  if (cond) {
    passed++;
    console.log(`  ok ${label}`);
  } else {
    failed++;
    console.log(`  FAIL ${label}${detail ? `, ${detail}` : ''}`);
  }
}

const seat = (s: string) => `<html><body>seat ${s}</body></html>`;

async function main() {
  console.log('storedVersion');
  check('envelope version parsed', storedVersion('hv1:7:brotli:abc') === 7);
  check('legacy value is version 0', storedVersion('brotli:abc') === 0);
  check('missing value is -1', storedVersion(null) === -1);

  console.log('read-after-write consistency');
  const id = `test-${Date.now()}`;
  const s0 = newSession(id, 'https://example.com/seats', seat('12B'));
  const t1 = await saveSession(s0);
  check('first save is version 1', t1.version === 1, `got ${t1.version}`);

  const loaded1 = await loadSession(id);
  check('immediate read sees 12B at v1',
    !!loaded1 && loaded1.html.includes('12B') && loaded1.version === 1);

  // The reported race: change the seat, then read immediately. Save is
  // awaited, so the response point is after the checkpoint lands, and
  // the read must never return the previous checkpoint.
  const t2 = await saveSession(bumpSession(loaded1!, seat('14A')));
  check('second save is version 2', t2.version === 2, `got ${t2.version}`);
  for (let i = 0; i < 3; i++) {
    const read = await loadSession(id);
    check(`immediate read ${i + 1} sees 14A at v2`,
      !!read && read.html.includes('14A') && read.version === 2,
      `got ${read?.html} v${read?.version}`);
  }

  console.log('stale writer cannot overwrite a newer checkpoint');
  const baseA = await loadSession(id);
  const baseB = await loadSession(id);
  const tA = await saveSession(bumpSession(baseA!, seat('15C')));
  check('writer A lands v3', tA.version === 3);
  let conflict: unknown = null;
  try {
    // Writer B built on v2, attempts v3 against the stored v3.
    await saveSession(bumpSession(baseB!, seat('16D')));
  } catch (err) {
    conflict = err;
  }
  check('writer B conflicts instead of overwriting',
    conflict instanceof SessionVersionConflictError &&
    (conflict as SessionVersionConflictError).currentVersion === 3);
  const after = await loadSession(id);
  check('stored checkpoint is still writer A v3',
    !!after && after.html.includes('15C') && after.version === 3);

  console.log('expectedVersion guard');
  const current = await loadSession(id);
  let okPass = true;
  try { assertExpectedVersion(current, 3); } catch { okPass = false; }
  check('matching expectedVersion passes', okPass);
  let okOmit = true;
  try { assertExpectedVersion(current, undefined); } catch { okOmit = false; }
  check('omitted expectedVersion passes (backward compatible)', okOmit);
  let mismatch: unknown = null;
  try { assertExpectedVersion(current, 2); } catch (err) { mismatch = err; }
  check('stale expectedVersion rejected with currentVersion',
    mismatch instanceof SessionVersionConflictError &&
    (mismatch as SessionVersionConflictError).currentVersion === 3 &&
    (mismatch as SessionVersionConflictError).expectedVersion === 2);
  let missing: unknown = null;
  try { assertExpectedVersion(null, 1); } catch (err) { missing = err; }
  check('expectedVersion against missing session rejected',
    missing instanceof SessionVersionConflictError);

  console.log('monotonic across sequential saves');
  let state = await loadSession(id);
  for (let v = 4; v <= 6; v++) {
    const t = await saveSession(bumpSession(state!, seat(`1${v}A`)));
    check(`save lands v${v}`, t.version === v, `got ${t.version}`);
    state = await loadSession(id);
    check(`read back v${v}`, state?.version === v);
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});

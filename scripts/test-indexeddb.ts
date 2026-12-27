/**
 * IndexedDB snapshot tests: shim semantics, origin-partitioned
 * persistence across separate acts with reconstruction, caps,
 * live-only skip reporting, upgrade, delete. No server.
 * Run: npm run test:indexeddb
 */

delete process.env.KV_REST_API_URL;
delete process.env.KV_REST_API_TOKEN;
delete process.env.UPSTASH_REDIS_REST_URL;
delete process.env.UPSTASH_REDIS_REST_TOKEN;
delete process.env.REDIS_URL;
process.env.HOLLOW_ALLOW_PRIVATE_HOSTS = '1';
process.env.VERCEL = '1';

let passed = 0;
let failed = 0;
function check(label: string, cond: boolean, detail = '') {
  if (cond) { passed++; console.log(`  ok ${label}`); }
  else { failed++; console.log(`  FAIL ${label}${detail ? `, ${detail}` : ''}`); }
}

const APP_HTML = `<!doctype html><html><head><title>IDB App</title></head><body>
<h1>Notes</h1>
<button id="write">Write</button>
<button id="read">Read</button>
<p id="status">idle</p>
<script>
  function openDb(cb) {
    var req = indexedDB.open('notes', 1);
    req.onupgradeneeded = function () {
      var store = req.result.createObjectStore('items', { keyPath: 'id' });
      store.createIndex('byTag', 'tag', { unique: false });
    };
    req.onsuccess = function () { cb(req.result); };
  }
  document.getElementById('write').addEventListener('click', function () {
    openDb(function (db) {
      var tx = db.transaction('items', 'readwrite');
      tx.objectStore('items').put({ id: 'seat', tag: 'draft', value: '14A-secret' });
      tx.oncomplete = function () {
        document.getElementById('status').textContent = 'written';
      };
    });
  });
  document.getElementById('read').addEventListener('click', function () {
    openDb(function (db) {
      var get = db.transaction('items').objectStore('items').index('byTag').get('draft');
      get.onsuccess = function () {
        document.getElementById('status').textContent =
          get.result ? 'read ' + get.result.value : 'read none';
      };
    });
  });
  localStorage.setItem('alongside', 'yes');
</script>
</body></html>`;

async function main() {
  const b = await import('../lib/hollow/browser');
  const { buildDOM } = await import('../lib/hollow/dom');
  const idb = await import('../lib/hollow/indexeddb');
  const { saveSession, newSession } = await import('../lib/hollow/session');
  const { tabAct, tabPerceive } = await import('../lib/hollow/tab-runtime');

  console.log('round-trip across separate acts with reconstruction');
  const profile = await b.createProfile({});
  const tab = await b.createTab(profile.profileId, { url: 'https://notes.example/app' });
  await saveSession({ ...newSession(tab.tabId, 'https://notes.example/app', APP_HTML), version: 0 });
  // Element IDs by interactive order: Write=1, Read=2.
  const write = await tabAct(profile, tab, { type: 'click', elementId: 1 });
  check('write act succeeded', write.status === 200, JSON.stringify(write.payload).slice(0, 200));
  const report = (write.payload.storageReport as { indexedDB?: { records: number } } | undefined)?.indexedDB;
  check('act payload carries metadata counts only', report?.records === 1);
  // domDelta legitimately carries page HTML (the fixture script
  // names the value); the storage surface must not.
  check('act payload storage surface does not leak record values',
    write.payload.storage === undefined &&
    !JSON.stringify(write.payload.storageReport).includes('14A-secret'));
  const afterWrite = (await b.getProfile(profile.profileId))!;
  const partition = b.getStoragePartition(afterWrite, 'https://notes.example');
  check('database persisted to origin partition',
    partition?.indexedDB?.databases[0]?.name === 'notes' &&
    partition.indexedDB.databases[0].stores[0].records.length === 1);
  check('localStorage still harvested alongside', partition?.local.alongside === 'yes');
  const pub = b.publicProfile(afterWrite);
  check('public profile shows counts, never values',
    pub.indexedDB.records === 1 && !JSON.stringify(pub).includes('14A-secret'));

  const read = await tabAct(afterWrite, tab, { type: 'click', elementId: 2 });
  check('second act reads record written in first (reconstruction)',
    read.status === 200 && String(read.payload.gdgMap ?? '').includes('read 14A-secret'),
    String(read.payload.gdgMap ?? '').slice(0, 300));

  console.log('origin isolation');
  const otherProfile = (await b.getProfile(profile.profileId))!;
  const otherTab = await b.createTab(profile.profileId, { url: 'https://other.example/app' });
  await saveSession({ ...newSession(otherTab.tabId, 'https://other.example/app', APP_HTML), version: 0 });
  const otherRead = await tabAct(otherProfile, otherTab, { type: 'click', elementId: 2 });
  check('other origin sees empty database',
    String(otherRead.payload.gdgMap ?? '').includes('read none'),
    JSON.stringify(otherRead.payload).slice(0, 1500));
  const afterOther = (await b.getProfile(profile.profileId))!;
  check('notes partition untouched by other origin harvest',
    b.getStoragePartition(afterOther, 'https://notes.example')
      ?.indexedDB?.databases[0]?.stores[0]?.records.length === 1);

  console.log('key types, indexes, cursor, autoIncrement, abort');
  const semantics = `<!doctype html><body><p id="s">start</p><script>
    var out = [];
    var req = indexedDB.open('sem', 1);
    req.onupgradeneeded = function () {
      var db = req.result;
      var kv = db.createObjectStore('kv');
      kv.createIndex('byN', 'n', { unique: true });
      db.createObjectStore('auto', { keyPath: 'id', autoIncrement: true });
    };
    req.onsuccess = function () {
      var db = req.result;
      var tx = db.transaction(['kv', 'auto'], 'readwrite');
      var kv = tx.objectStore('kv');
      kv.put({ n: 2 }, 'str');
      kv.put({ n: 1 }, 42);
      kv.put({ n: 3 }, new Date(1700000000000));
      kv.put({ n: 4 }, ['a', 1]);
      var auto = tx.objectStore('auto');
      auto.add({ v: 'first' });
      auto.add({ v: 'second' });
      tx.oncomplete = function () {
        var readTx = db.transaction(['kv', 'auto']);
        var all = readTx.objectStore('kv').getAll();
        all.onsuccess = function () { out.push('all=' + all.result.map(function (r) { return r.n; }).join(',')); };
        var keys = readTx.objectStore('auto').getAllKeys();
        keys.onsuccess = function () { out.push('auto=' + keys.result.join(',')); };
        var cursorReq = readTx.objectStore('kv').index('byN').openCursor(IDBKeyRange.bound(2, 3));
        var seen = [];
        cursorReq.onsuccess = function () {
          var cursor = cursorReq.result;
          if (cursor) { seen.push(cursor.key + ':' + cursor.value.n); cursor.continue(); }
          else {
            out.push('cursor=' + seen.join(','));
            var abortTx = db.transaction('kv', 'readwrite');
            abortTx.objectStore('kv').put({ n: 99 }, 'str');
            abortTx.onabort = function () {
              var checkGet = db.transaction('kv').objectStore('kv').get('str');
              checkGet.onsuccess = function () {
                out.push('afterAbort=' + checkGet.result.n);
                document.getElementById('s').textContent = out.join(' ');
              };
            };
            abortTx.abort();
          }
        };
      };
    };
  </script></body>`;
  const dom = await buildDOM(semantics, 'https://sem.example/', {
    externalResources: 'none', storage: { local: {}, session: {} },
  });
  const status = dom.document.getElementById('s')?.textContent ?? '';
  check('key ordering number<date<string<array in getAll', status.includes('all=1,3,2,4'), status);
  check('autoIncrement keys generated', status.includes('auto=1,2'), status);
  check('index cursor with key range', status.includes('cursor=2:2,3:3'), status);
  check('abort rolls back writes', status.includes('afterAbort=2'), status);
  const harvested = dom.indexedDB.harvest();
  check('semantics snapshot harvested', harvested.report.records === 6);
  dom.window.happyDOM.close();

  console.log('unique index and add constraint errors');
  const constraint = `<!doctype html><body><p id="s">start</p><script>
    var req = indexedDB.open('c', 1);
    req.onupgradeneeded = function () {
      var store = req.result.createObjectStore('s', { keyPath: 'id' });
      store.createIndex('byEmail', 'email', { unique: true });
    };
    req.onsuccess = function () {
      var db = req.result;
      var tx = db.transaction('s', 'readwrite');
      tx.objectStore('s').add({ id: 1, email: 'a@example.com' });
      tx.oncomplete = function () {
        var tx2 = db.transaction('s', 'readwrite');
        var dup = tx2.objectStore('s').add({ id: 2, email: 'a@example.com' });
        dup.onerror = function (e) {
          e.preventDefault();
          document.getElementById('s').textContent = 'error=' + dup.error.name;
        };
      };
    };
  </script></body>`;
  const domC = await buildDOM(constraint, 'https://c.example/', {
    externalResources: 'none', storage: { local: {}, session: {} },
  });
  check('unique index violation is ConstraintError',
    (domC.document.getElementById('s')?.textContent ?? '').includes('error=ConstraintError'),
    domC.document.getElementById('s')?.textContent ?? '');
  domC.window.happyDOM.close();

  console.log('upgrade version and delete database');
  const v1 = `<!doctype html><body><p id="s">start</p><script>
    var req = indexedDB.open('up', 1);
    req.onupgradeneeded = function () { req.result.createObjectStore('a', { keyPath: 'id' }); };
    req.onsuccess = function () {
      var tx = req.result.transaction('a', 'readwrite');
      tx.objectStore('a').put({ id: 1, v: 'kept' });
      tx.oncomplete = function () { document.getElementById('s').textContent = 'v1 done'; };
    };
  </script></body>`;
  const domV1 = await buildDOM(v1, 'https://up.example/', {
    externalResources: 'none', storage: { local: {}, session: {} },
  });
  const snapV1 = domV1.indexedDB.harvest().snapshot;
  domV1.window.happyDOM.close();
  const v2 = `<!doctype html><body><p id="s">start</p><script>
    var req = indexedDB.open('up', 2);
    req.onupgradeneeded = function (e) {
      req.result.createObjectStore('b', { keyPath: 'id' });
      document.getElementById('s').textContent = 'upgrade ' + e.oldVersion + '->' + e.newVersion;
    };
    req.onsuccess = function () {
      var db = req.result;
      var get = db.transaction('a').objectStore('a').get(1);
      get.onsuccess = function () {
        document.getElementById('s').textContent += ' kept=' + get.result.v +
          ' stores=' + Array.from(db.objectStoreNames).join(',');
        var lower = indexedDB.open('up', 1);
        lower.onerror = function () {
          document.getElementById('s').textContent += ' lower=' + lower.error.name;
          var del = indexedDB.deleteDatabase('up');
          del.onsuccess = function () {
            document.getElementById('s').textContent += ' deleted';
          };
        };
      };
    };
  </script></body>`;
  const domV2 = await buildDOM(v2, 'https://up.example/', {
    externalResources: 'none',
    storage: { local: {}, session: {}, indexedDB: snapV1 },
  });
  const v2Status = domV2.document.getElementById('s')?.textContent ?? '';
  check('upgrade fires with old/new version', v2Status.includes('upgrade 1->2'), v2Status);
  check('data preserved across upgrade', v2Status.includes('kept=kept'), v2Status);
  check('new store created in upgrade', v2Status.includes('stores=a,b'), v2Status);
  check('lower version open is VersionError', v2Status.includes('lower=VersionError'), v2Status);
  check('deleteDatabase succeeds', v2Status.includes('deleted'), v2Status);
  check('deleted database absent from harvest',
    domV2.indexedDB.harvest().snapshot.databases.length === 0);
  domV2.window.happyDOM.close();

  console.log('live-only values skipped with reporting, functions rejected');
  const liveOnly = `<!doctype html><body><p id="s">start</p><script>
    var req = indexedDB.open('live', 1);
    req.onupgradeneeded = function () { req.result.createObjectStore('s', { keyPath: 'id' }); };
    req.onsuccess = function () {
      var db = req.result;
      var tx = db.transaction('s', 'readwrite');
      tx.objectStore('s').put({ id: 1, file: new File(['hello'], 'a.txt') });
      tx.objectStore('s').put({ id: 2, blob: new Blob(['world']) });
      tx.objectStore('s').put({ id: 3, plain: 'kept' });
      try {
        tx.objectStore('s').put({ id: 4, fn: function () {} });
        document.getElementById('s').textContent = 'fn accepted';
      } catch (e) {
        document.getElementById('s').textContent = 'fn=' + e.name;
      }
      tx.oncomplete = function () {
        var get = db.transaction('s').objectStore('s').get(1);
        get.onsuccess = function () {
          document.getElementById('s').textContent += ' liveFile=' + get.result.file.name;
        };
      };
    };
  </script></body>`;
  const domLive = await buildDOM(liveOnly, 'https://live.example/', {
    externalResources: 'none', storage: { local: {}, session: {} },
  });
  const liveStatus = domLive.document.getElementById('s')?.textContent ?? '';
  check('function put throws DataCloneError synchronously', liveStatus.includes('fn=DataCloneError'), liveStatus);
  check('File value readable during same execution', liveStatus.includes('liveFile=a.txt'), liveStatus);
  const liveHarvest = domLive.indexedDB.harvest();
  check('live-only records skipped at harvest with reasons',
    liveHarvest.report.records === 1 &&
    liveHarvest.report.skipped.total === 2 &&
    liveHarvest.report.skipped.reasons.file === 1 &&
    liveHarvest.report.skipped.reasons.blob === 1,
    JSON.stringify(liveHarvest.report));
  domLive.window.happyDOM.close();

  console.log('caps enforced');
  const bigSnapshot = {
    databases: Array.from({ length: 12 }, (_, d) => ({
      name: `db${d}`, version: 1,
      stores: [{
        name: 's', keyPath: 'id', autoIncrement: false, indexes: [],
        records: [
          { key: { t: 'n', v: 1 }, value: { t: 'object', v: { id: 1, pad: 'x'.repeat(70 * 1024) } } },
          { key: { t: 'n', v: 2 }, value: { t: 'object', v: { id: 2 } } },
        ],
      }],
    })),
  };
  const clean = idb.sanitizeIndexedDBSnapshot(bigSnapshot);
  check('database cap enforced in sanitize', clean.databases.length === idb.MAX_IDB_DATABASES);
  check('oversized record dropped in sanitize',
    clean.databases.every(db => db.stores[0].records.length === 1));
  const garbage = idb.sanitizeIndexedDBSnapshot({
    databases: [{ name: 'x', version: 'nope', stores: [{ name: 's', keyPath: 42, records: 'no' }] }, null, 42],
  });
  check('garbage snapshot sanitizes without throwing', garbage.databases.length === 1);

  const oversized = `<!doctype html><body><p id="s">start</p><script>
    var req = indexedDB.open('big', 1);
    req.onupgradeneeded = function () { req.result.createObjectStore('s', { keyPath: 'id' }); };
    req.onsuccess = function () {
      var tx = req.result.transaction('s', 'readwrite');
      tx.objectStore('s').put({ id: 1, pad: 'x'.repeat(70 * 1024) });
      tx.objectStore('s').put({ id: 2, pad: 'small' });
      tx.oncomplete = function () { document.getElementById('s').textContent = 'done'; };
    };
  </script></body>`;
  const domBig = await buildDOM(oversized, 'https://big.example/', {
    externalResources: 'none', storage: { local: {}, session: {} },
  });
  const bigHarvest = domBig.indexedDB.harvest();
  check('oversized record skipped at harvest, capped flagged',
    bigHarvest.report.records === 1 &&
    bigHarvest.report.skipped.reasons['record-too-large'] === 1 &&
    bigHarvest.report.capped === true,
    JSON.stringify(bigHarvest.report));
  domBig.window.happyDOM.close();

  console.log('tab perceive surfaces report, values stay server-side');
  const perceiveProfile = (await b.getProfile(profile.profileId))!;
  const perceived = await tabPerceive(perceiveProfile, tab, { url: 'https://notes.example/app' });
  check('perceive storageReport counts present',
    perceived.storageReport?.indexedDB.records === 1);
  check('perceive result carries no record values in report',
    !JSON.stringify(perceived.storageReport).includes('14A-secret'));

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});

export {};

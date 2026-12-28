/**
 * Real React bundle upload tests (mechanism 4, proven for real).
 *
 * scripts/fixtures/react-upload-app.jsx is bundled here with esbuild
 * from the installed react + react-dom + react-dropzone packages
 * (production mode, minified): React's synthetic event system, root
 * delegation, controlled value tracking and react-dropzone's
 * file-selector drag/drop handling, not a hand-written imitation.
 * The bundle is served over HTTP like a real SPA and driven through
 * hollow's upload paths: set-file on a plain React input, click ->
 * pending chooser -> resolve on the dropzone, and drop-file onto
 * the dropzone. Assertions read what React state rendered (name,
 * size, type) plus the bytes the fixture server received.
 *
 * Local fixture server only. Run: npm run test:react-upload
 */

delete process.env.KV_REST_API_URL;
delete process.env.KV_REST_API_TOKEN;
delete process.env.UPSTASH_REDIS_REST_URL;
delete process.env.UPSTASH_REDIS_REST_TOKEN;
delete process.env.REDIS_URL;
process.env.HOLLOW_ALLOW_PRIVATE_HOSTS = '1';
process.env.VERCEL = '1';
// dom.ts disables external JS/CSS file loading when a proxy is
// configured (Happy DOM subresource sockets ignore proxies). The
// fixture is on 127.0.0.1 and production runs unproxied, so clear
// the dev VM's proxy vars for this process to load /app.js for real.
for (const k of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy',
  'ALL_PROXY', 'all_proxy', 'NODE_USE_ENV_PROXY']) delete process.env[k];

import { createServer } from 'http';
import { createHash } from 'crypto';
import { buildSync } from 'esbuild';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

let passed = 0;
let failed = 0;
function check(label: string, cond: boolean, detail = '') {
  if (cond) { passed++; console.log(`  ok ${label}`); }
  else { failed++; console.log(`  FAIL ${label}${detail ? `, ${detail}` : ''}`); }
}

async function main() {
  const b = await import('../lib/hollow/browser');
  const { tabAct, tabActSequence, tabPerceive, resolveTabChooser } =
    await import('../lib/hollow/tab-runtime');

  // Bundle the real app. Versions asserted so the test cannot
  // silently degrade into testing nothing.
  const here = dirname(fileURLToPath(import.meta.url));
  const bundle = buildSync({
    entryPoints: [join(here, 'fixtures/react-upload-app.jsx')],
    bundle: true,
    minify: true,
    format: 'iife',
    platform: 'browser',
    target: 'es2020',
    define: { 'process.env.NODE_ENV': '"production"' },
    write: false,
    logLevel: 'silent',
  });
  const bundleJs = bundle.outputFiles[0].text;
  const reactVersion = JSON.parse(
    readFileSync(join(here, '../node_modules/react/package.json'), 'utf8')).version;
  const dropzoneVersion = JSON.parse(
    readFileSync(join(here, '../node_modules/react-dropzone/package.json'), 'utf8')).version;
  console.log(`bundle: react ${reactVersion}, react-dropzone ${dropzoneVersion}, ` +
    `${bundleJs.length} bytes minified`);
  check('real production bundle built (>100KB, react+dropzone inside)',
    bundleJs.length > 100_000);

  const hits: { method: string; url: string; body: string }[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', c => chunks.push(c as Buffer));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('latin1');
      const u = new URL(req.url ?? '/', 'http://127.0.0.1');
      res.setHeader('access-control-allow-origin', '*');
      res.setHeader('access-control-allow-headers', '*');
      res.setHeader('access-control-allow-methods', '*');
      if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
      if (u.pathname === '/app.js') {
        res.writeHead(200, { 'content-type': 'text/javascript' });
        res.end(bundleJs);
        return;
      }
      if (u.pathname === '/') {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end(`<!doctype html><html><head><title>React upload fixture</title></head>
          <body><div id="root"></div>
          <script>window.__UPLOAD_BASE__ = '${base}';</script>
          <script defer src="/app.js"></script></body></html>`);
        return;
      }
      hits.push({ method: req.method ?? '', url: u.pathname, body });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, id: 'srv-react-1' }));
    });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;

  const profile = await b.createProfile({});
  const fileBytes = Buffer.from('real react bundle upload bytes 0123456789');
  await b.recordVaultFile(profile, {
    id: 'file-1', filename: 'report.txt', contentType: 'text/plain',
    bytes: fileBytes.length,
    sha256: createHash('sha256').update(fileBytes).digest('hex'),
    at: Date.now(),
  }, fileBytes);
  const file2Bytes = Buffer.from('second file for multi drop');
  await b.recordVaultFile(profile, {
    id: 'file-2', filename: 'notes.md', contentType: 'text/markdown',
    bytes: file2Bytes.length,
    sha256: createHash('sha256').update(file2Bytes).digest('hex'),
    at: Date.now(),
  }, file2Bytes);

  async function makeTab() {
    const tab = await b.createTab(profile.profileId, {
      url: `${base}/`, capabilities: { upload: true, download: true },
    });
    const seen = await tabPerceive(profile, tab, { url: `${base}/` });
    return { tab, seen };
  }
  type Outcome = { status?: string; mechanism?: string;
    failure?: { code: string; node: string } };
  const outcomeOf = (payload: Record<string, unknown>) =>
    payload.uploadOutcome as Outcome | undefined;
  const mapOf = (payload: Record<string, unknown>) => String(payload.gdgMap ?? '');

  console.log('0 real bundle mounts under hollow perceive');
  const probe = await makeTab();
  const probeMap = String(probe.seen.gdgMap ?? '');
  if (process.env.DEBUG_MAP) console.log(probeMap);
  check('React mounted and rendered ready marker',
    probeMap.includes(`react-ready:${reactVersion}`), probeMap.slice(0, 400));
  check('dropzone and plain input both rendered',
    probeMap.includes('Drop files here') && probeMap.includes('accepted:none') &&
    probeMap.includes('picked:none'));
  // Element IDs from the map: 1 dropzone root, 2 dropzone hidden
  // input, 3 plain React input. Asserted, not assumed.
  check('element IDs: 1 zone, 2 dz input, 3 plain input',
    /\[1\] div "Drop files here/.test(probeMap) &&
    /\[2\] input:file/.test(probeMap) && /\[3\] input:file/.test(probeMap),
    probeMap.slice(0, 600));

  console.log('1 set-file on plain React input (synthetic onChange)');
  const plain = await makeTab();
  const setFile = await tabAct(profile, plain.tab,
    { type: 'set-file', elementId: 3, fileId: 'file-1' });
  const setMap = mapOf(setFile.payload);
  if (process.env.DEBUG_MAP) console.log(setMap);
  check('React state saw name:size:type through synthetic change',
    setMap.includes(`picked:report.txt:${fileBytes.length}:text/plain`),
    setMap.slice(0, 800));
  check('change fired once, immediate upload verified',
    setMap.includes('changes:1') && setMap.includes('plain-status:uploaded 200') &&
    outcomeOf(setFile.payload)?.status === 'verified',
    JSON.stringify(outcomeOf(setFile.payload)));
  check('server received exact bytes and filename',
    hits.some(h => h.url === '/upload-react-input' &&
      h.body.includes('real react bundle upload bytes') &&
      h.body.includes('filename="report.txt"')));

  console.log('2 re-pick same file in one execution (controlled reset)');
  const repick = await makeTab();
  const seq = await tabActSequence(profile, repick.tab, [
    { type: 'set-file', elementId: 3, fileId: 'file-1' },
    { type: 'set-file', elementId: 3, fileId: 'file-1' },
  ]);
  const seqMap = mapOf(seq.payload);
  check('second identical pick still fires React onChange',
    seq.status === 200 && seqMap.includes('changes:2') &&
    seqMap.includes(`picked:report.txt:${fileBytes.length}:text/plain`),
    seqMap.slice(0, 800));

  console.log('3 dropzone click -> pending chooser -> resolve');
  const dzClick = await makeTab();
  const click = await tabAct(profile, dzClick.tab, { type: 'click', elementId: 1 });
  const chooser = click.payload.fileChooser as
    { pending?: boolean; elementId?: number; multiple?: boolean } | undefined;
  check('clicking dropzone opens pending chooser on its input',
    click.status === 200 && chooser?.pending === true &&
    chooser?.elementId === 2 && chooser?.multiple === true,
    JSON.stringify(chooser));
  const resolved = await resolveTabChooser(profile, dzClick.tab, { fileIds: ['file-1'] });
  const resolvedMap = mapOf(resolved.payload);
  if (process.env.DEBUG_MAP) console.log(resolvedMap);
  check('dropzone onDrop acceptedFiles has name:size:type',
    resolvedMap.includes(`accepted:report.txt:${fileBytes.length}:text/plain`),
    resolvedMap.slice(0, 800));
  check('chooser resolve upload verified, bytes at server',
    outcomeOf(resolved.payload)?.status === 'verified' &&
    hits.some(h => h.url === '/upload-dropzone' &&
      h.body.includes('real react bundle upload bytes')),
    JSON.stringify(outcomeOf(resolved.payload)));

  console.log('4 drop-file onto dropzone (DataTransfer through file-selector)');
  const dzDrop = await makeTab();
  const drop = await tabAct(profile, dzDrop.tab,
    { type: 'drop-file', elementId: 1, fileIds: ['file-1', 'file-2'] });
  const dropMap = mapOf(drop.payload);
  if (process.env.DEBUG_MAP) console.log(dropMap);
  check('acceptedFiles carries both files with name:size:type',
    dropMap.includes(`accepted:report.txt:${fileBytes.length}:text/plain,` +
      `notes.md:${file2Bytes.length}:text/markdown`),
    dropMap.slice(0, 800));
  check('nothing rejected, drag state settled, upload verified',
    dropMap.includes('rejected:none') && dropMap.includes('drag:idle') &&
    dropMap.includes('dz-status:uploaded 200') &&
    outcomeOf(drop.payload)?.status === 'verified' &&
    outcomeOf(drop.payload)?.mechanism === 'drag-drop',
    JSON.stringify(outcomeOf(drop.payload)));
  check('server received both dropped files',
    hits.some(h => h.url === '/upload-dropzone' &&
      h.body.includes('filename="report.txt"') &&
      h.body.includes('filename="notes.md"') &&
      h.body.includes('second file for multi drop')));

  console.log('5 upload action on dropzone root (mechanism branch)');
  const dzUpload = await makeTab();
  const up = await tabAct(profile, dzUpload.tab,
    { type: 'upload', elementId: 1, fileId: 'file-2' });
  const upMap = mapOf(up.payload);
  check('upload clicks through to dropzone input and verifies',
    up.status === 200 && outcomeOf(up.payload)?.status === 'verified' &&
    upMap.includes(`accepted:notes.md:${file2Bytes.length}:text/markdown`),
    `${JSON.stringify(outcomeOf(up.payload))} ${upMap.slice(0, 500)}`);

  server.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch(err => { console.error(err); process.exit(1); });

export {};

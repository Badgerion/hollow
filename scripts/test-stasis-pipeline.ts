// Stasis pipeline: perceive executes in guest, snapshot checkpoint,
// act cold-restores JS state/handlers. Twin identity + single-act
// idempotency. Run: npx tsx scripts/test-stasis-pipeline.ts
import { perceive } from '../lib/hollow/pipeline';
import { performAct } from '../lib/hollow/act';

const html = `<!DOCTYPE html><html><head><title>Counter</title></head><body>
<h1>Counter</h1><button id="inc">Increment</button><p id="out">0</p>
<script>
  var count = 41;
  document.getElementById('inc').addEventListener('click', function(){
    count++;
    document.getElementById('out').textContent = String(count);
  });
</script></body></html>`;

async function main() {
  const p = await perceive({ html, url: 'https://example.com/counter', runtime: 'stasis', includeDomDelta: true });
  if (p.runtime !== 'stasis') throw new Error('runtime not stasis');
  if (!p.gdgMap.includes('Increment')) throw new Error('map missing button: ' + p.gdgMap.slice(0, 400));
  const idMatch = /\[(\d+)\] button "Increment"/.exec(p.gdgMap);
  if (!idMatch) throw new Error('button id not in map: ' + p.gdgMap.slice(0, 400));
  const elementId = parseInt(idMatch[1], 10);
  // Cold act: snapshot restore, handler closure count 41 -> 42.
  const a = await performAct(p.sessionId, { type: 'click', elementId }, p.stateVersion, undefined, { includeDomDelta: true });
  if (a.status !== 200) throw new Error('act failed ' + JSON.stringify(a.payload).slice(0, 400));
  const map1 = String(a.payload.gdgMap ?? '');
  if (!map1.includes('42')) throw new Error('closure state not preserved, map: ' + map1.slice(0, 400));
  // Second cold act with idempotency key, duplicated concurrently: once.
  const v = a.payload.stateVersion as number;
  const [r1, r2] = await Promise.all([
    performAct(p.sessionId, { type: 'click', elementId }, v, undefined, { idempotencyKey: 'inc-once' }),
    performAct(p.sessionId, { type: 'click', elementId }, v, undefined, { idempotencyKey: 'inc-once' }),
  ]);
  const maps = [String(r1.payload.gdgMap ?? ''), String(r2.payload.gdgMap ?? '')];
  if (!maps.every(m => m.includes('43'))) throw new Error('idempotent act wrong: ' + maps.join(' | ').slice(0, 400));
  if (maps.some(m => m.includes('44'))) throw new Error('duplicate executed');
  console.log('stasis pipeline ok: perceive+cold act closure 41->42, idempotent single act ->43 once');

  // Twin identity: two identical buttons, first removed on rebuild.
  const twinHtml = `<!DOCTYPE html><html><body>
    <div><button>Same</button></div><div><button>Same</button></div>
    <script>document.querySelector('div').remove();</script></body></html>`;
  const { perceive: perceive2 } = await import('../lib/hollow/pipeline');
  const tp = await perceive2({ html: twinHtml.replace(/<script>[\s\S]*?<\/script>/, ''), url: 'https://example.com/twins' });
  const twinId = /\[(\d+)\] button "Same"/.exec(tp.gdgMap);
  if (!twinId) throw new Error('twin map missing');
  // Simulate rebuild removing first twin by checkpoint html swap:
  const { loadSession, saveSession } = await import('../lib/hollow/session');
  const sess = await loadSession(tp.sessionId.replace(/^sess:/, ''));
  if (!sess) throw new Error('twin session missing');
  sess.html = twinHtml;
  await saveSession(sess);
  const ta = await performAct(tp.sessionId, { type: 'click', elementId: parseInt(twinId[1], 10) });
  if (ta.status === 200 && (ta.payload.outcome as { committed?: boolean })?.committed) {
    throw new Error('twin stale click committed onto surviving twin');
  }
  console.log(`twin identity ok: stale twin act status=${ta.status} not committed`);
}
void main().then(() => process.exit(0));


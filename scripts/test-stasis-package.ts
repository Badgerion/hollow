// Stasis WASM package through the Hollow runtime seam, Node/Vercel-like:
// no binary, no env setup, snapshot cold-restore preserves JS state.
import { selectRuntime, stasisRuntime } from '../lib/hollow/runtime';

async function main() {
  if (selectRuntime().name !== 'happy-dom') throw new Error('default runtime must stay happy-dom');
  const out = await stasisRuntime().snapshotRoundTrip(
    'globalThis.__counter = 41; __counter++; document.body.innerHTML = "<button id=b>Go</button>"',
    '__counter + ":" + document.getElementById("b").textContent',
  );
  if (out.value !== '42:Go') throw new Error(`round-trip value ${out.value}`);
  if (!(out.snapshotBytes > 0)) throw new Error('snapshot bytes not reported');
  console.log(`stasis package ok: value=${out.value} snapshotBytes=${out.snapshotBytes}`);
}
void main();

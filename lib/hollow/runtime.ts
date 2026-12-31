/**
 * Runtime engine interface: the seam where Stasis X5 replaces
 * HTML-checkpoint reconstruction. Happy DOM is the default engine;
 * Stasis runs behind HOLLOW_RUNTIME=stasis (prototype: CLI bridge to
 * a stasis-x5 binary via HOLLOW_STASIS_BIN, snapshot/restore of JS
 * state proven; page pipeline integration is the next phase).
 */
import { execFile } from 'child_process';
import { mkdtemp, writeFile, readFile, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';

export interface RuntimeCapabilities {
  snapshotJsState: boolean;
  nativeLayout: boolean;
  suspendable: boolean;
}
export interface RuntimeEngine {
  name: 'happy-dom' | 'stasis';
  capabilities: RuntimeCapabilities;
  /** Evaluate code in a fresh runtime, snapshot, restore cold, evaluate again. */
  snapshotRoundTrip(setupCode: string, probeCode: string): Promise<{ value: string; snapshotBytes: number }>;
}

export const happyDomRuntime: RuntimeEngine = {
  name: 'happy-dom',
  capabilities: { snapshotJsState: false, nativeLayout: true, suspendable: false },
  async snapshotRoundTrip() {
    throw new Error('happy-dom runtime cannot snapshot JS state; checkpoint is HTML reconstruction');
  },
};

function run(bin: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout: 30_000 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`stasis ${args[0]} failed: ${stderr || err.message}`));
      else resolve(stdout.trim());
    });
  });
}

export function stasisRuntime(bin = process.env.HOLLOW_STASIS_BIN): RuntimeEngine {
  return {
    name: 'stasis',
    capabilities: { snapshotJsState: true, nativeLayout: true, suspendable: true },
    async snapshotRoundTrip(setupCode, probeCode) {
      if (!bin) throw new Error('HOLLOW_STASIS_BIN not set: point it at a stasis-x5 binary');
      const dir = await mkdtemp(join(tmpdir(), 'hollow-stasis-'));
      const snap = join(dir, 'snap.bin');
      try {
        await run(bin, ['snapshot', snap, setupCode]);
        const bytes = await readFile(snap);
        const value = await run(bin, ['restore', snap, probeCode]);
        return { value, snapshotBytes: bytes.length };
      } finally { await rm(dir, { recursive: true, force: true }); }
    },
  };
}

export function selectRuntime(): RuntimeEngine {
  return process.env.HOLLOW_RUNTIME === 'stasis' ? stasisRuntime() : happyDomRuntime;
}

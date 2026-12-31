/**
 * Runtime engine interface: the seam where Stasis X5 replaces
 * HTML-checkpoint reconstruction. Happy DOM is the default engine;
 * Stasis runs behind HOLLOW_RUNTIME=stasis via the stasis-x5-engine
 * WASM npm package (git-pinned until npm publish): JS host driving
 * the guest QuickJS WASM directly, no native binary, works in Vercel
 * serverless functions. Page pipeline integration is the next phase;
 * snapshot/restore of JS state is proven through this seam.
 *
 * Updating Stasis: bump the pinned commit in package.json
 * ("stasis-x5-engine": "github:Badgerion/stasis-x5-engine#<commit>"),
 * run npm install, then npm run test:stasis. After npm publish the
 * pin becomes a normal semver range. Nothing updates silently.
 */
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

export function stasisRuntime(): RuntimeEngine {
  return {
    name: 'stasis',
    capabilities: { snapshotJsState: true, nativeLayout: true, suspendable: true },
    async snapshotRoundTrip(setupCode, probeCode) {
      const { createEngine, restoreEngine } = await import('stasis-x5-engine');
      const engine = await createEngine();
      try {
        engine.eval(setupCode);
        const snapshot = engine.snapshot();
        const revived = await restoreEngine(snapshot);
        try {
          return { value: String(revived.eval(probeCode)), snapshotBytes: snapshot.length };
        } finally { revived.dispose(); }
      } finally { engine.dispose(); }
    },
  };
}

export function selectRuntime(): RuntimeEngine {
  return process.env.HOLLOW_RUNTIME === 'stasis' ? stasisRuntime() : happyDomRuntime;
}

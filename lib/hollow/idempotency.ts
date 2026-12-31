import { randomUUID } from 'crypto';
import { storeClaim, storeClaimGet, storeClaimSet, storeClaimRelease } from './browser';

/** Atomic idempotency for single acts and sequences alike. */
export async function withIdempotency<T extends { status: number; payload: Record<string, unknown> }>(
  claimKey: string, run: () => Promise<T>,
): Promise<T> {
  const token = randomUUID();
  const claimed = await storeClaim(claimKey, JSON.stringify({ status: 'pending', token, at: Date.now() }), 3600);
  if (!claimed) {
    const deadline = Date.now() + 55_000;
    while (Date.now() < deadline) {
      const raw = await storeClaimGet(claimKey);
      if (raw) {
        try {
          const rec = JSON.parse(raw) as { status: string; payload?: Record<string, unknown>; stateVersion?: number };
          if (rec.status === 'done' && rec.payload) {
            return { status: 200, payload: { ...rec.payload, idempotentReplay: true, stateVersion: rec.stateVersion } } as unknown as T;
          }
          if (rec.status === 'unknown') break;
        } catch { break; }
      }
      await new Promise(r => setTimeout(r, 100));
    }
    return { status: 409, payload: { error: 'Idempotency key already in flight or outcome unknown; not re-executing', code: 'idempotency_in_flight' } } as unknown as T;
  }
  try {
    const outcome = await run();
    if (outcome.status === 200) {
      await storeClaimSet(claimKey, JSON.stringify({
        status: 'done', token, payload: outcome.payload,
        stateVersion: outcome.payload.stateVersion, at: Date.now(),
      }), 3600);
    } else {
      await storeClaimRelease(claimKey, token);
    }
    return outcome;
  } catch (err) {
    await storeClaimSet(claimKey, JSON.stringify({ status: 'unknown', token, at: Date.now() }), 3600);
    throw err;
  }
}

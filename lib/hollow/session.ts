/**
 * Session store — persists DOM state (serialized HTML) between pipeline steps.
 *
 * Production: Upstash Redis via @upstash/redis (KV_REST_API_URL + KV_REST_API_TOKEN).
 * Local development: in-memory Map (no Redis credentials needed).
 *
 * The session model: each step loads state → processes → serializes → terminates.
 * Zero idle cost between steps.
 */

import { promisify } from 'util';
import { brotliCompress, brotliDecompress, constants as zlibConstants } from 'zlib';
import type { SessionState } from './types';
import { getRedis, hasRedis, redisUsable } from './redis';
import { waitUntil } from '@vercel/functions';

const brotliCompressAsync  = promisify(brotliCompress);
const brotliDecompressAsync = promisify(brotliDecompress);

const BROTLI_PREFIX = 'brotli:';

async function compress(json: string): Promise<string> {
  const input = Buffer.from(json, 'utf8');
  // Quality 4, not the default 11: q11 took about 6s on a 2.4MB page locally
  // (more on Vercel) for a modest size win. q4 is about 200x faster.
  const compressed = await brotliCompressAsync(input, {
    params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 },
  });
  const encoded = BROTLI_PREFIX + compressed.toString('base64');
  const pct = Math.round((1 - encoded.length / json.length) * 100);
  console.log(
    `[hollow/session] compressed ${(json.length / 1024).toFixed(1)}kb → ${(encoded.length / 1024).toFixed(1)}kb (${pct}%)`
  );
  return encoded;
}

async function decompress(stored: string): Promise<string> {
  if (!stored.startsWith(BROTLI_PREFIX)) return stored; // uncompressed legacy value
  const buf = Buffer.from(stored.slice(BROTLI_PREFIX.length), 'base64');
  const decompressed = await brotliDecompressAsync(buf);
  return decompressed.toString('utf8');
}

const SESSION_TTL = parseInt(process.env.SESSION_TTL_SECONDS ?? '3600', 10);

// ─── Startup log — which store is active ─────────────────────────────────────

if (hasRedis()) {
  console.log('[hollow/session] Using Upstash Redis store');
} else {
  console.log('[hollow/session] WARNING: Redis not configured, using in-memory store — sessions will not persist across lambda instances');
}

// ─── In-memory fallback (local dev / CI) ─────────────────────────────────────

// Stored on globalThis so all Next.js per-route webpack chunks share one Map.
const g = global as typeof globalThis & { __hollowMemStore?: Map<string, string> };
if (!g.__hollowMemStore) g.__hollowMemStore = new Map<string, string>();
const memStore = g.__hollowMemStore;

async function kvGet(key: string): Promise<string | null> {
  if (!redisUsable()) return memStore.get(key) ?? null;
  try {
    const fromRedis = await getRedis().get<string>(key);
    // A just-saved session may still be in flight to Redis (deferred write);
    // the synchronous in-memory copy covers act calls that land immediately.
    return fromRedis ?? memStore.get(key) ?? null;
  } catch {
    return memStore.get(key) ?? null;
  }
}

async function kvSet(key: string, value: string, ttl: number): Promise<void> {
  if (!redisUsable()) {
    console.log(`[hollow/session] kvSet key=${key} → memStore (no Redis)`);
    memStore.set(key, value);
    setTimeout(() => memStore.delete(key), ttl * 1000);
    return;
  }
  console.log(`[hollow/session] kvSet key=${key} → Redis SET ex=${ttl}`);
  try {
    await getRedis().set(key, value, { ex: ttl });
    console.log(`[hollow/session] kvSet key=${key} → Redis OK`);
  } catch (err) {
    console.error(`[hollow/session] kvSet key=${key} → Redis FAILED, falling back to memStore`, err);
    memStore.set(key, value);
    setTimeout(() => memStore.delete(key), ttl * 1000);
  }
}

async function kvDelete(key: string): Promise<void> {
  if (!redisUsable()) { memStore.delete(key); return; }
  try {
    await getRedis().del(key);
  } catch {
    memStore.delete(key);
  }
}

// ─── Session CRUD ─────────────────────────────────────────────────────────────

export async function loadSession(sessionId: string): Promise<SessionState | null> {
  const stored = await kvGet(`hollow:session:${sessionId}`);
  if (!stored) return null;
  try {
    const json = await decompress(stored);
    return JSON.parse(json) as SessionState;
  } catch {
    return null;
  }
}

// Lightweight metadata stored in the session index (no html/gdgMap blobs)
interface SessionIndexEntry {
  sessionId: string;
  url: string;
  tier?: string;
  confidence?: number;
  updatedAt: number;
}

const SESSIONS_INDEX_PREFIX = 'hollow:session-index:';
const MAX_INDEX_ENTRIES = 50;

/** Write this session's index entry. One SET, no read-modify-write of a
 * shared index key on every save (that GET+SET pair was half the Redis
 * commands in the save path). listSessions scans the entry keys. */
async function updateSessionsIndex(state: SessionState): Promise<void> {
  if (!redisUsable()) return;
  try {
    const entry: SessionIndexEntry = {
      sessionId: state.sessionId, url: state.url, tier: state.tier,
      confidence: state.confidence, updatedAt: state.updatedAt,
    };
    await getRedis().set(`${SESSIONS_INDEX_PREFIX}${state.sessionId}`, JSON.stringify(entry), { ex: SESSION_TTL });
  } catch (err) {
    console.error('[hollow/session] sessions index update failed (non-fatal):', err instanceof Error ? err.message : err);
  }
}

export interface SaveSessionTimings { compressMs: number; kvMs: number; indexMs: number; deferred?: boolean }

export async function saveSession(state: SessionState): Promise<SaveSessionTimings> {
  const t0 = Date.now();
  const json = JSON.stringify(state);
  const stored = await compress(json);
  const compressMs = Date.now() - t0;
  // Awaited, fire-and-forget is not safe in Vercel serverless (lambda exits
  // on response, killing unawaited promises before they complete). The index
  // update is independent of the session write, so run both concurrently
  // instead of paying two sequential Redis round trips.
  // updateSessionsIndex has its own try/catch so it never throws.
  // Synchronous in-memory copy first, so an act call landing on this
  // instance immediately after perceive finds the session even while the
  // Redis write is still in flight.
  memStore.set(`hollow:session:${state.sessionId}`, stored);
  setTimeout(() => memStore.delete(`hollow:session:${state.sessionId}`), SESSION_TTL * 1000);

  let kvMs = 0;
  let indexMs = 0;
  const persist = Promise.all([
    (async () => { const t = Date.now(); await kvSet(`hollow:session:${state.sessionId}`, stored, SESSION_TTL); kvMs = Date.now() - t; })(),
    (async () => { const t = Date.now(); await updateSessionsIndex(state); indexMs = Date.now() - t; })(),
  ]).then(() => {
    console.log(`[hollow/session] save compress=${compressMs}ms kv=${kvMs}ms index=${indexMs}ms bytes=${stored.length}`);
  }).catch(err => {
    console.error('[hollow/session] persist failed:', err instanceof Error ? err.message : err);
  });

  // Redis latency on the deployed instance grows per request (measured
  // 160ms to 3.9s over 12 sequential perceives, event loop idle, heap
  // stable), so persistence must not sit on the response path. On Vercel,
  // waitUntil keeps the function alive until the write settles; locally
  // there is no freeze, so await it directly.
  if (process.env.VERCEL && redisUsable()) {
    // Give Redis a bounded chance to land before responding (it usually
    // does in a few hundred ms on a fresh instance); if it is in its slow
    // regime, hand the remainder to waitUntil instead of blocking.
    // Pure deferral was measured losing writes, so never defer blindly.
    const landed = await Promise.race([
      persist.then(() => true),
      new Promise<boolean>(resolve => setTimeout(() => resolve(false), 800)),
    ]);
    if (!landed) {
      waitUntil(persist);
      return { compressMs, kvMs: 0, indexMs: 0, deferred: true };
    }
    return { compressMs, kvMs, indexMs };
  }
  await persist;
  return { compressMs, kvMs, indexMs };
}

export async function deleteSession(sessionId: string): Promise<void> {
  await kvDelete(`hollow:session:${sessionId}`);
}

export function newSession(
  sessionId: string,
  url: string,
  html: string,
  cookies?: SessionState['cookies'],
): SessionState {
  const now = Date.now();
  return {
    sessionId,
    url,
    html,
    createdAt: now,
    updatedAt: now,
    stepCount: 0,
    ...(cookies && cookies.length > 0 ? { cookies } : {}),
  };
}

export function bumpSession(state: SessionState, html: string, url?: string): SessionState {
  return {
    ...state,
    ...(url ? { url } : {}),
    html,
    updatedAt: Date.now(),
    stepCount: state.stepCount + 1,
  };
}

/**
 * List all active sessions — used by GET /api/sessions for the Mirror tab bar.
 * Returns lightweight metadata only (url, tier, confidence, updatedAt).
 *
 * Redis path: reads hollow:sessions-index (a JSON array written by saveSession).
 * Only get/set are used — both confirmed working in serverless ioredis context.
 */
export async function listSessions(): Promise<Pick<SessionState, 'sessionId' | 'url' | 'tier' | 'confidence' | 'updatedAt'>[]> {
  // Local dev: enumerate in-memory store directly
  if (!redisUsable()) {
    const SESSION_PREFIX = 'hollow:session:';
    const results: Pick<SessionState, 'sessionId' | 'url' | 'tier' | 'confidence' | 'updatedAt'>[] = [];
    for (const [key, value] of memStore.entries()) {
      if (!key.startsWith(SESSION_PREFIX)) continue;
      try {
        const json = await decompress(value);
        const state = JSON.parse(json) as SessionState;
        results.push({ sessionId: state.sessionId, url: state.url, tier: state.tier, confidence: state.confidence, updatedAt: state.updatedAt });
      } catch { /* skip corrupt entries */ }
    }
    return results;
  }

  try {
    const redis = getRedis();
    const keys = await redis.keys(`${SESSIONS_INDEX_PREFIX}*`);
    const entries = await Promise.all(
      keys.slice(0, 200).map(k => redis.get<SessionIndexEntry>(k).catch(() => null))
    );
    return entries
      .filter((e): e is SessionIndexEntry => !!e && typeof e === 'object')
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, MAX_INDEX_ENTRIES)
      .map(e => ({
        sessionId: e.sessionId,
        url: e.url,
        tier: e.tier as SessionState['tier'],
        confidence: e.confidence,
        updatedAt: e.updatedAt,
      }));
  } catch {
    return [];
  }
}

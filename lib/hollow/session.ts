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

const brotliCompressAsync  = promisify(brotliCompress);
const brotliDecompressAsync = promisify(brotliDecompress);

const BROTLI_PREFIX = 'brotli:';

// Stored values are wrapped as hv1:<version>:<payload> so the checkpoint
// version is readable without decompressing, and a conditional Lua write
// can refuse to overwrite a newer checkpoint with an older one. Legacy
// values (no prefix) are version 0.
const ENVELOPE_RE = /^hv1:(\d+):/;
export function storedVersion(raw: string | null | undefined): number {
  if (!raw) return -1;
  const m = ENVELOPE_RE.exec(raw);
  return m ? parseInt(m[1], 10) : 0;
}
function wrapStored(version: number, payload: string): string {
  return `hv1:${version}:${payload}`;
}
function unwrapStored(raw: string): string {
  return raw.replace(ENVELOPE_RE, '');
}

/** Thrown when a caller acts on a checkpoint that is no longer current,
 * or a save loses the race against a newer checkpoint. Routes map this
 * to 409 with currentVersion so the agent can re-perceive and retry. */
export class SessionVersionConflictError extends Error {
  readonly code = 'session_version_conflict';
  constructor(
    readonly currentVersion: number,
    readonly expectedVersion?: number,
  ) {
    super(
      `Session state version conflict: expected ${expectedVersion ?? 'a newer checkpoint'}, current is ${currentVersion}. Re-perceive to get the current stateVersion, then retry.`
    );
    this.name = 'SessionVersionConflictError';
  }
}

export function assertExpectedVersion(
  session: SessionState | null,
  expectedVersion: number | undefined,
): void {
  if (expectedVersion === undefined) return;
  const current = session?.version ?? 0;
  if (!session || current !== expectedVersion) {
    throw new SessionVersionConflictError(current, expectedVersion);
  }
}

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
const g = global as typeof globalThis & { __hollowMemStore?: Map<string, string>; __hollowExpiry?: Map<string, ReturnType<typeof setTimeout>> };
if (!g.__hollowMemStore) g.__hollowMemStore = new Map<string, string>();
const memStore = g.__hollowMemStore;
const expiry = g.__hollowExpiry ??= new Map<string, ReturnType<typeof setTimeout>>();
function cancelExpiry(key: string): void {
  const timer = expiry.get(key);
  if (timer !== undefined) clearTimeout(timer);
  expiry.delete(key);
}
function scheduleExpiry(key: string, ttl: number): void {
  cancelExpiry(key);
  const timer = setTimeout(() => {
    if (expiry.get(key) !== timer) return;
    expiry.delete(key);
    memStore.delete(key);
  }, ttl * 1000);
  expiry.set(key, timer);
}
function setMemIfNewer(key: string, value: string, ttl: number): boolean {
  const existing = memStore.get(key);
  if (existing === value) return true; // this exact checkpoint already landed
  if (existing && storedVersion(existing) >= storedVersion(value)) return false;
  memStore.set(key, value);
  scheduleExpiry(key, ttl);
  return true;
}

async function kvGet(key: string): Promise<string | null> {
  const mem = memStore.get(key) ?? null;
  if (!redisUsable()) return mem;
  try {
    const fromRedis = await getRedis().get<string>(key);
    if (!fromRedis) return mem;
    // Return whichever copy is newer. The previous implementation
    // preferred any Redis value over the in-memory copy, so a deferred
    // write still in flight meant reads returned the stale checkpoint
    // even in the same process (seat 12B after saving 14A).
    if (mem && storedVersion(mem) > storedVersion(fromRedis)) return mem;
    return fromRedis;
  } catch {
    return mem;
  }
}

// Conditional write: only land if no newer checkpoint is already stored.
// Returns the version that won (the new one on success, the existing
// newer one on rejection). Prevents a slow older write overwriting a
// newer checkpoint, the cross-instance form of the stale-read race.
const CONDITIONAL_SET_LUA = `
local cur = redis.call('GET', KEYS[1])
if cur then
  local v = string.match(cur, '^hv1:(%d+):')
  if v and tonumber(v) >= tonumber(ARGV[3]) then
    return {0, tonumber(v)}
  end
end
redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2])
return {1, tonumber(ARGV[3])}
`;

async function kvSet(key: string, value: string, ttl: number): Promise<{ written: boolean; currentVersion: number }> {
  const version = storedVersion(value);
  if (!redisUsable()) {
    const written = setMemIfNewer(key, value, ttl);
    return { written, currentVersion: written ? version : storedVersion(memStore.get(key)) };
  }
  try {
    const res = await getRedis().eval(CONDITIONAL_SET_LUA, [key], [value, ttl, version]) as [number, number];
    const written = Number(res?.[0]) === 1;
    if (written) setMemIfNewer(key, value, ttl);
    return { written, currentVersion: Number(res?.[1] ?? version) };
  } catch (err) {
    console.error(`[hollow/session] kvSet key=${key} Redis FAILED, falling back to memStore`, err instanceof Error ? err.message : err);
    const written = setMemIfNewer(key, value, ttl);
    return { written, currentVersion: written ? version : storedVersion(memStore.get(key)) };
  }
}

async function kvDelete(key: string): Promise<void> {
  cancelExpiry(key);
  memStore.delete(key);
  if (!redisUsable()) return;
  try {
    await getRedis().del(key);
  } catch { /* mem copy already gone */ }
}

// ─── Session CRUD ─────────────────────────────────────────────────────────────

export async function loadSession(sessionId: string): Promise<SessionState | null> {
  const stored = await kvGet(`hollow:session:${sessionId}`);
  if (!stored) return null;
  try {
    const json = await decompress(unwrapStored(stored));
    const state = JSON.parse(json) as SessionState;
    // Envelope version is authoritative (it is what conditional writes
    // compare); fall back to the in-state field for legacy records.
    const v = storedVersion(stored);
    state.version = v > 0 ? v : (state.version ?? 0);
    return state;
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

export interface SaveSessionTimings { compressMs: number; kvMs: number; indexMs: number; version: number }

export async function saveSession(state: SessionState): Promise<SaveSessionTimings> {
  const t0 = Date.now();
  // Version is exactly one past the loaded base. Two writers built on
  // the same base therefore attempt the same version, and the
  // conditional write lets only the first land; the second conflicts
  // instead of silently overwriting. (No process-local floor: that
  // would disguise a stale-base writer as a fresh one.)
  const version = (state.version ?? 0) + 1;
  state.version = version;
  state.updatedAt = Date.now();

  const json = JSON.stringify(state);
  const stored = wrapStored(version, await compress(json));
  const compressMs = Date.now() - t0;
  const key = `hollow:session:${state.sessionId}`;

  // Synchronous in-memory copy first (only if newer), so a read landing
  // on this instance immediately finds the checkpoint.
  setMemIfNewer(key, stored, SESSION_TTL);

  // Persistence is awaited before the response, always. The previous
  // implementation raced the Redis write against an 800ms timer and
  // handed the remainder to waitUntil; a slower write meant the agent
  // resumed from the previous checkpoint (reproduced Dec 26: 1.8s write,
  // immediate read returned the stale seat, 3 of 3). Read-after-write
  // consistency is a correctness property, not a latency optimization:
  // the response is the agent's signal that state is authoritative, so
  // it must not be sent until the checkpoint has landed. The index
  // update is independent and runs concurrently.
  let kvMs = 0;
  let indexMs = 0;
  const [kv] = await Promise.all([
    (async () => { const t = Date.now(); const r = await kvSet(key, stored, SESSION_TTL); kvMs = Date.now() - t; return r; })(),
    (async () => { const t = Date.now(); await updateSessionsIndex(state); indexMs = Date.now() - t; })(),
  ]);
  console.log(`[hollow/session] save v=${version} compress=${compressMs}ms kv=${kvMs}ms index=${indexMs}ms bytes=${stored.length}`);
  if (!kv.written) {
    // A newer checkpoint already exists: this save was built on stale
    // state. Surface it instead of silently losing the update.
    throw new SessionVersionConflictError(kv.currentVersion, version - 1);
  }
  return { compressMs, kvMs, indexMs, version };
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
    version: 0,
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
        const json = await decompress(unwrapStored(value));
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

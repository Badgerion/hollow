/**
 * Keeper-held live pages.
 *
 * Hollow's continuity model is a browser on unstable Wi-Fi: every
 * act rebuilds the page from its checkpoint and re-executes its
 * scripts so real handlers exist. On script-heavy pages that
 * rebuild is the latency floor (bundle execution measured in
 * seconds, handler registration late, module chain never settling).
 *
 * The keeper is the special case Gb named: when an act executes a
 * page, the live Happy DOM window, document, and JS state may be
 * retained in-process for a bounded TTL, keyed by profile and tab,
 * so a repeat act on the same tab dispatches on the live page
 * instead of rebuilding. JS-held state (a widget selection, a
 * cart drawer, a half-finished flow) survives repeat acts, which
 * checkpoint serialization cannot promise.
 *
 * The checkpoint remains the source of truth and is written after
 * every act exactly as before. The keeper is acceleration plus
 * JS-state continuity, never the sole copy: on a miss, expiry,
 * instance freeze, or version mismatch the act falls back to the
 * rebuild path transparently, and actTimings.execution says which
 * path served the act.
 *
 * Deployment honesty: this is an in-process cache. On Vercel it
 * only helps while the same warm instance serves the repeat act;
 * instances freeze after the response and routing is not sticky,
 * so a keeper hit is never guaranteed hosted. Self-hosted, the
 * hold lasts the full TTL. No waitUntil is burned holding pages:
 * extending an invocation to keep a page warm would spend the
 * budget the next act needs, and routing would still not promise
 * the same instance.
 *
 * Safety bounds: strict key isolation (profile plus tab, or the
 * v1 session), a cap on held pages with LRU eviction, a cap on
 * retained page size, a heap guard, TTL expiry with Happy DOM
 * teardown, and per-key act serialization so two acts on one tab
 * never dispatch on the same live document concurrently.
 */

import { createHash } from 'crypto';
import type { DOMResult } from './dom';

export type ExecutionPath = 'keeper-live' | 'rebuilt';

export interface HeldLivePage {
  key: string;
  sessionId: string;
  url: string;
  /** Checkpoint version this live page produced. */
  version: number;
  /** Hash of the checkpoint HTML this live page serialized to. */
  htmlHash: string;
  /** Hash of storage/settings the page was built with, when known. */
  storageHash: string | null;
  settingsHash: string | null;
  dom: DOMResult;
  /** Checkpoint fingerprints cached for htmlHash, lazy. */
  prints?: unknown;
  printsHtmlHash?: string;
  /** Vitality errors already reported to the agent. */
  jsErrorsReported: number;
  bytes: number;
  retainedAt: number;
  lastUsedAt: number;
  expiresAt: number;
  timer?: ReturnType<typeof setTimeout>;
}

export interface KeeperExpectation {
  sessionId: string;
  url: string;
  version: number;
  htmlHash: string;
  storageHash: string | null;
  settingsHash: string | null;
}

function envInt(name: string, fallback: number): number {
  const v = parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(v) && v > 0 ? v : fallback;
}

export function keeperConfig() {
  return {
    ttlMs: envInt('HOLLOW_KEEPER_TTL_SECONDS', 180) * 1000,
    maxPages: envInt('HOLLOW_KEEPER_MAX_PAGES', 4),
    maxHtmlBytes: envInt('HOLLOW_KEEPER_MAX_HTML_BYTES', 8_000_000),
    maxHeapMb: envInt('HOLLOW_KEEPER_MAX_HEAP_MB', 1024),
  };
}

export function hashString(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function hashJson(value: unknown): string {
  // Canonical key order: storage harvested from a page and the
  // same partition read back from the profile must hash equal
  // regardless of insertion order, or every keeper hit misses.
  const canonical = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(canonical);
    if (v && typeof v === 'object') {
      return Object.fromEntries(
        Object.entries(v as Record<string, unknown>)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([k, val]) => [k, canonical(val)]),
      );
    }
    return v;
  };
  return hashString(JSON.stringify(canonical(value ?? null)));
}

const g = global as typeof globalThis & {
  __hollowLiveKeeper?: Map<string, HeldLivePage>;
  __hollowLiveLocks?: Map<string, Promise<unknown>>;
};
const held: Map<string, HeldLivePage> = g.__hollowLiveKeeper ??= new Map();
const locks: Map<string, Promise<unknown>> = g.__hollowLiveLocks ??= new Map();

function teardown(entry: HeldLivePage): void {
  if (entry.timer) clearTimeout(entry.timer);
  try { entry.dom.window.happyDOM.close(); } catch { /* already gone */ }
}

function drop(key: string): void {
  const entry = held.get(key);
  if (!entry) return;
  held.delete(key);
  teardown(entry);
}

/** Serialize acts per keeper key: one live document, one driver. */
export function withLivePageLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prior = locks.get(key) ?? Promise.resolve();
  const run = prior.then(fn, fn);
  // Keep the chain alive without retaining results or rejections.
  locks.set(key, run.then(() => undefined, () => undefined));
  return run;
}

/**
 * Take the held page for this key when it still matches the
 * checkpoint the act is about to run against. Version match is
 * the normal case; checkpoint-hash match covers a re-perceive
 * that bumped the version without changing the page. Anything
 * else (expiry, navigation, another profile or tab, changed
 * storage or settings, a newer checkpoint written elsewhere)
 * discards the entry and the caller rebuilds.
 */
export interface AcquireResult {
  entry: HeldLivePage | null;
  /** Why no live page served this act, when entry is null. */
  missReason?: 'no-held-page' | 'expired' | 'session-mismatch' |
    'url-mismatch' | 'version-mismatch' | 'storage-mismatch' |
    'settings-mismatch';
}

export function acquireLivePage(
  key: string, expect: KeeperExpectation,
): AcquireResult {
  const entry = held.get(key);
  if (!entry) return { entry: null, missReason: 'no-held-page' };
  const now = Date.now();
  const missReason: AcquireResult['missReason'] =
    now >= entry.expiresAt ? 'expired'
    : entry.sessionId !== expect.sessionId ? 'session-mismatch'
    : entry.url !== expect.url ? 'url-mismatch'
    : entry.version !== expect.version && entry.htmlHash !== expect.htmlHash
      ? 'version-mismatch'
    : entry.storageHash !== null && expect.storageHash !== null &&
        entry.storageHash !== expect.storageHash ? 'storage-mismatch'
    : entry.settingsHash !== null && expect.settingsHash !== null &&
        entry.settingsHash !== expect.settingsHash ? 'settings-mismatch'
    : undefined;
  if (missReason) {
    drop(key);
    return { entry: null, missReason };
  }
  // LRU touch.
  held.delete(key);
  entry.lastUsedAt = now;
  entry.expiresAt = now + keeperConfig().ttlMs;
  armExpiry(entry);
  held.set(key, entry);
  return { entry };
}

function armExpiry(entry: HeldLivePage): void {
  if (entry.timer) clearTimeout(entry.timer);
  const delay = Math.max(0, entry.expiresAt - Date.now());
  entry.timer = setTimeout(() => {
    if (held.get(entry.key) === entry && Date.now() >= entry.expiresAt) {
      drop(entry.key);
    }
  }, delay);
  entry.timer.unref?.();
}

/**
 * Retain a live page after an act checkpointed it. Returns false
 * when caps refuse retention; the caller then closes the window
 * and the next act rebuilds, which is always correct.
 */
export interface RetainResult {
  kept: boolean;
  reason?: 'page-too-large' | 'heap-guard' | 'evicted';
}

export function retainLivePage(
  entry: Omit<HeldLivePage, 'retainedAt' | 'lastUsedAt' | 'expiresAt' | 'timer'>,
): RetainResult {
  const config = keeperConfig();
  if (entry.bytes > config.maxHtmlBytes) {
    return { kept: false, reason: 'page-too-large' };
  }
  // Heap guard: evict oldest held pages while over budget, and
  // refuse retention rather than push a warm instance into OOM.
  const heapMb = () => process.memoryUsage().heapUsed / 1048576;
  while (held.size > 0 && heapMb() > config.maxHeapMb) {
    const oldest = held.keys().next().value as string;
    if (oldest === entry.key) break;
    drop(oldest);
  }
  if (heapMb() > config.maxHeapMb) return { kept: false, reason: 'heap-guard' };

  const prior = held.get(entry.key);
  if (prior && prior.dom !== entry.dom) drop(entry.key);
  else if (prior) held.delete(entry.key);

  const now = Date.now();
  const full: HeldLivePage = {
    ...entry,
    retainedAt: prior?.retainedAt ?? now,
    lastUsedAt: now,
    expiresAt: now + config.ttlMs,
  };
  held.set(entry.key, full);
  armExpiry(full);
  // LRU eviction under pressure, never evicting the page just kept.
  while (held.size > config.maxPages) {
    const oldest = held.keys().next().value as string;
    if (oldest === entry.key) break;
    drop(oldest);
  }
  return held.get(entry.key) === full
    ? { kept: true } : { kept: false, reason: 'evicted' };
}

/** Discard any held page for this key, with teardown. */
export function invalidateLivePage(key: string): void {
  drop(key);
}

export function liveKeeperStats(): { held: number; keys: string[] } {
  return { held: held.size, keys: [...held.keys()] };
}

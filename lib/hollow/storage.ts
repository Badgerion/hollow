/**
 * Browser storage snapshots (continuity level C): inject a profile's
 * origin partition into Happy DOM before page scripts run, harvest it
 * back after execution. Values can carry auth tokens: never log them.
 * Caps match the phase 1 partition store (200 keys, 8KB per value),
 * plus a total cap so a hostile page cannot bloat the profile record.
 */

import type { StorageSnapshot, StorageHarvest } from './types';
import {
  sanitizeIndexedDBSnapshot, type IndexedDBController,
} from './indexeddb';

export const MAX_STORAGE_KEYS = 200;
export const MAX_STORAGE_VALUE_BYTES = 8192;
export const MAX_STORAGE_TOTAL_BYTES = 256 * 1024;

export function sanitizeStorageRecord(input: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) return out;
  let total = 0;
  for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
    if (Object.keys(out).length >= MAX_STORAGE_KEYS) break;
    if (typeof v !== 'string' || k.length > 512) continue;
    const bytes = Buffer.byteLength(v, 'utf8');
    if (bytes > MAX_STORAGE_VALUE_BYTES) continue;
    if (total + bytes > MAX_STORAGE_TOTAL_BYTES) continue;
    total += bytes;
    out[k] = v;
  }
  return out;
}

export function sanitizeStorageSnapshot(input: unknown): StorageSnapshot {
  const s = (input ?? {}) as { local?: unknown; session?: unknown; indexedDB?: unknown };
  return {
    local: sanitizeStorageRecord(s.local),
    session: sanitizeStorageRecord(s.session),
    indexedDB: sanitizeIndexedDBSnapshot(s.indexedDB),
  };
}

interface StorageLike {
  length: number;
  key(index: number): string | null;
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  clear(): void;
}

interface WindowLike {
  localStorage?: StorageLike;
  sessionStorage?: StorageLike;
}

/**
 * Seed window storage from a snapshot. Must run before document.write
 * so inline scripts reading storage during parsing see it, as in a
 * browser restoring a profile. The snapshot is for the page origin
 * only; callers enforce the origin wall by choosing the partition.
 */
export function injectStorage(window: unknown, snapshot: StorageSnapshot): void {
  const win = window as WindowLike;
  const seed = (store: StorageLike | undefined, record: Record<string, string>) => {
    if (!store) return;
    try { store.clear(); } catch { /* fresh window storage is empty anyway */ }
    for (const [k, v] of Object.entries(record)) {
      try { store.setItem(k, v); } catch { /* quota or rejection: skip key */ }
    }
  };
  seed(win.localStorage, snapshot.local);
  seed(win.sessionStorage, snapshot.session);
}

function readStore(store: StorageLike | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!store) return out;
  try {
    const n = Math.min(store.length, MAX_STORAGE_KEYS * 2);
    for (let i = 0; i < n; i++) {
      const k = store.key(i);
      if (k === null) continue;
      const v = store.getItem(k);
      if (v !== null) out[k] = v;
    }
  } catch { /* harvesting must never break perception */ }
  return sanitizeStorageRecord(out);
}

/** Read both stores back out, capped. Origin is the page origin. */
export function harvestStorage(
  window: unknown,
  url: string,
  indexedDB?: IndexedDBController,
): StorageHarvest | null {
  let origin: string;
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    origin = u.origin;
  } catch {
    return null;
  }
  const win = window as WindowLike;
  const harvest: StorageHarvest = {
    origin,
    local: readStore(win.localStorage),
    session: readStore(win.sessionStorage),
  };
  if (indexedDB) {
    try {
      const { snapshot, report } = indexedDB.harvest();
      harvest.indexedDB = snapshot;
      harvest.indexedDBReport = report;
    } catch { /* harvesting must never break perception */ }
  }
  return harvest;
}

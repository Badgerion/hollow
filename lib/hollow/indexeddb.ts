/**
 * IndexedDB snapshots (storage continuity, roadmap item 3).
 *
 * Happy DOM 21 ships no IndexedDB (only an IDBVersionChangeEvent
 * stub), so hollow installs a shim over an origin-partitioned
 * snapshot store, the same partition that already carries
 * localStorage/sessionStorage for a profile. The snapshot is
 * injected before page scripts run and harvested back after
 * perceive/act, so databases survive across ephemeral page
 * executions exactly like the cookie jar and web storage do.
 *
 * Values are stored structured-clone encoded as JSON-safe data.
 * Values that are cloneable in a real browser but cannot ride a
 * JSON snapshot (Blob, File, CryptoKey, ImageBitmap) stay live for
 * the current execution only and are skipped at harvest, counted
 * in the harvest report by reason. Functions and symbols are not
 * cloneable anywhere: put/add throw DataCloneError, as browsers do.
 * Record values are credentials-adjacent: never logged, never
 * returned in API responses, metadata counts only.
 *
 * Documented limits: no blocked/versionchange coordination between
 * connections (one execution owns the snapshot), deleteDatabase
 * does not wait for open connections, key ranges and cursors cover
 * common patterns (direction, continue, advance, update, delete),
 * and durability is checkpoint durability: a crash mid-execution
 * loses writes since the last harvest, same as web storage.
 */

import type {
  EncodedIDBKey, EncodedIDBValue, IndexedDBDatabaseSnapshot,
  IndexedDBIndexSnapshot, IndexedDBReport, IndexedDBSnapshot,
  IndexedDBStoreSnapshot,
} from './types';

export const MAX_IDB_DATABASES = 8;
export const MAX_IDB_STORES_PER_DB = 20;
export const MAX_IDB_INDEXES_PER_STORE = 20;
export const MAX_IDB_RECORDS = 2000;
export const MAX_IDB_RECORD_BYTES = 64 * 1024;
export const MAX_IDB_TOTAL_BYTES = 1024 * 1024;
/** Live-execution guard rails, looser than snapshot caps. */
const MAX_LIVE_RECORDS = 10000;
const MAX_LIVE_RECORD_BYTES = 5 * 1024 * 1024;
const MAX_ENCODE_DEPTH = 64;

// ─── Errors ───────────────────────────────────────────────────────────────

function idbError(name: string, message: string): Error {
  const err = new Error(message);
  err.name = name;
  return err;
}

// ─── Key encoding ─────────────────────────────────────────────────────────

type LiveKey = string | number | Date | LiveKey[];

/** Page-realm constructors: decoded values must pass page instanceof. */
export interface IDBRealm {
  Date: DateConstructor;
  Map: MapConstructor;
  Set: SetConstructor;
  RegExp: RegExpConstructor;
  Error: ErrorConstructor;
}
const HOST_REALM: IDBRealm = { Date, Map, Set, RegExp, Error };
const tagOf = (v: object): string => Object.prototype.toString.call(v);
const isDateLike = (v: unknown): v is Date =>
  !!v && typeof v === 'object' && tagOf(v as object) === '[object Date]';

function isValidKey(key: unknown, depth = 0): key is LiveKey {
  if (typeof key === 'string') return true;
  if (typeof key === 'number') return !Number.isNaN(key);
  if (isDateLike(key)) return !Number.isNaN(key.getTime());
  if (Array.isArray(key) && depth < 32) return key.every(k => isValidKey(k, depth + 1));
  return false;
}

function encodeKey(key: LiveKey): EncodedIDBKey {
  if (typeof key === 'string') return { t: 's', v: key };
  if (typeof key === 'number') return { t: 'n', v: key === 0 ? 0 : key };
  if (isDateLike(key)) return { t: 'd', v: key.getTime() };
  return { t: 'a', v: key.map(encodeKey) };
}

function decodeKey(enc: EncodedIDBKey, realm: IDBRealm = HOST_REALM): LiveKey {
  switch (enc.t) {
    case 's': case 'n': return enc.v;
    case 'd': return new realm.Date(enc.v);
    case 'a': return enc.v.map(k => decodeKey(k, realm));
  }
}

const KEY_RANK = { n: 0, d: 1, s: 2, a: 3 } as const;

/** IndexedDB key ordering: number < date < string < array. */
export function compareEncodedKeys(a: EncodedIDBKey, b: EncodedIDBKey): number {
  if (a.t !== b.t) return KEY_RANK[a.t] - KEY_RANK[b.t];
  if (a.t === 'a' && b.t === 'a') {
    const n = Math.min(a.v.length, b.v.length);
    for (let i = 0; i < n; i++) {
      const c = compareEncodedKeys(a.v[i], b.v[i]);
      if (c !== 0) return c;
    }
    return a.v.length - b.v.length;
  }
  const av = (a as { v: string | number }).v;
  const bv = (b as { v: string | number }).v;
  return av < bv ? -1 : av > bv ? 1 : 0;
}

const keyId = (enc: EncodedIDBKey): string => JSON.stringify(enc);

// ─── Value encoding (structured clone to JSON-safe) ──────────────────────

class LiveOnlyValue {
  constructor(readonly reason: string) {}
}

const TYPED_ARRAYS: Record<string, (buf: ArrayBuffer) => unknown> = {
  Int8Array: b => new Int8Array(b), Uint8Array: b => new Uint8Array(b),
  Uint8ClampedArray: b => new Uint8ClampedArray(b),
  Int16Array: b => new Int16Array(b), Uint16Array: b => new Uint16Array(b),
  Int32Array: b => new Int32Array(b), Uint32Array: b => new Uint32Array(b),
  Float32Array: b => new Float32Array(b), Float64Array: b => new Float64Array(b),
  BigInt64Array: b => new BigInt64Array(b), BigUint64Array: b => new BigUint64Array(b),
};

function liveOnlyReason(value: object): string | null {
  const name = (value as { constructor?: { name?: string } }).constructor?.name ?? '';
  if (name === 'Blob' || name === 'File') return name.toLowerCase();
  if (name === 'CryptoKey') return 'crypto-key';
  if (name === 'ImageBitmap' || name === 'ImageData' || name === 'OffscreenCanvas') return name.toLowerCase();
  const v = value as { arrayBuffer?: unknown; size?: unknown; type?: unknown };
  if (typeof v.arrayBuffer === 'function' && typeof v.size === 'number' && typeof v.type === 'string') {
    return 'blob';
  }
  return null;
}

function encodeValue(value: unknown, seen: Set<object>, depth: number): EncodedIDBValue {
  if (value === null) return null;
  switch (typeof value) {
    case 'boolean': case 'string': return value;
    case 'number':
      if (Number.isNaN(value)) return { t: 'nan' };
      if (value === Infinity) return { t: 'inf' };
      if (value === -Infinity) return { t: '-inf' };
      return value;
    case 'undefined': return { t: 'undef' };
    case 'bigint': return { t: 'bigint', v: value.toString() };
    case 'function': case 'symbol':
      throw idbError('DataCloneError', `Value of type ${typeof value} could not be cloned.`);
  }
  const obj = value as object;
  if (depth > MAX_ENCODE_DEPTH) throw idbError('DataCloneError', 'Value nested too deeply to clone.');
  if (seen.has(obj)) throw idbError('DataCloneError', 'Circular values cannot be snapshotted.');
  const live = liveOnlyReason(obj);
  if (live) throw new LiveOnlyValue(live);
  if ((obj as { nodeType?: unknown }).nodeType !== undefined) {
    throw idbError('DataCloneError', 'DOM nodes could not be cloned.');
  }
  seen.add(obj);
  try {
    // Tag checks, not instanceof: page values come from the Happy
    // DOM realm, where host instanceof fails.
    if (isDateLike(obj)) return { t: 'date', v: obj.getTime() };
    if (tagOf(obj) === '[object RegExp]') {
      const re = obj as RegExp;
      return { t: 'regexp', source: re.source, flags: re.flags };
    }
    if (tagOf(obj) === '[object Error]' || obj instanceof Error) {
      const e = obj as Error;
      return { t: 'error', name: e.name, message: e.message };
    }
    if (tagOf(obj) === '[object ArrayBuffer]') {
      return { t: 'bytes', kind: 'ArrayBuffer', v: Buffer.from(obj as ArrayBuffer).toString('base64') };
    }
    if (ArrayBuffer.isView(obj)) {
      const kind = obj.constructor.name;
      const bytes = Buffer.from(obj.buffer, obj.byteOffset, obj.byteLength);
      return { t: 'bytes', kind, v: bytes.toString('base64') };
    }
    if (Array.isArray(obj)) {
      return { t: 'array', v: obj.map(v => encodeValue(v, seen, depth + 1)) };
    }
    if (tagOf(obj) === '[object Map]') {
      return {
        t: 'map',
        v: [...(obj as Map<unknown, unknown>).entries()].map(([k, v]) => [
          encodeValue(k, seen, depth + 1), encodeValue(v, seen, depth + 1),
        ] as [EncodedIDBValue, EncodedIDBValue]),
      };
    }
    if (tagOf(obj) === '[object Set]') {
      return { t: 'set', v: [...(obj as Set<unknown>).values()].map(v => encodeValue(v, seen, depth + 1)) };
    }
    if (['[object WeakMap]', '[object WeakSet]', '[object Promise]'].includes(tagOf(obj))) {
      throw idbError('DataCloneError', 'Value could not be cloned.');
    }
    const out: Record<string, EncodedIDBValue> = {};
    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
      out[k] = encodeValue(v, seen, depth + 1);
    }
    return { t: 'object', v: out };
  } finally {
    seen.delete(obj);
  }
}

function decodeValue(enc: EncodedIDBValue, realm: IDBRealm = HOST_REALM): unknown {
  if (enc === null || typeof enc !== 'object') return enc;
  switch (enc.t) {
    case 'undef': return undefined;
    case 'nan': return NaN;
    case 'inf': return Infinity;
    case '-inf': return -Infinity;
    case 'bigint': return BigInt(enc.v);
    case 'date': return new realm.Date(enc.v);
    case 'regexp': return new realm.RegExp(enc.source, enc.flags);
    case 'error': { const e = new realm.Error(enc.message); e.name = enc.name; return e; }
    case 'bytes': {
      const buf = Buffer.from(enc.v, 'base64');
      const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
      if (enc.kind === 'ArrayBuffer') return ab;
      if (enc.kind === 'DataView') return new DataView(ab);
      const make = TYPED_ARRAYS[enc.kind];
      return make ? make(ab) : new Uint8Array(ab);
    }
    case 'array': return enc.v.map(v => decodeValue(v, realm));
    case 'map': return new realm.Map(enc.v.map(([k, v]) => [decodeValue(k, realm), decodeValue(v, realm)]));
    case 'set': return new realm.Set(enc.v.map(v => decodeValue(v, realm)));
    case 'object': {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(enc.v)) out[k] = decodeValue(v, realm);
      return out;
    }
  }
}

const encodedBytes = (enc: unknown): number => Buffer.byteLength(JSON.stringify(enc) ?? '', 'utf8');

// ─── Snapshot sanitization (untrusted profile JSON) ──────────────────────

function sanitizeEncodedKey(input: unknown, depth = 0): EncodedIDBKey | null {
  if (!input || typeof input !== 'object' || depth > 32) return null;
  const k = input as { t?: unknown; v?: unknown };
  if (k.t === 's' && typeof k.v === 'string' && k.v.length <= 4096) return { t: 's', v: k.v };
  if (k.t === 'n' && typeof k.v === 'number' && Number.isFinite(k.v)) return { t: 'n', v: k.v };
  if (k.t === 'd' && typeof k.v === 'number' && Number.isFinite(k.v)) return { t: 'd', v: k.v };
  if (k.t === 'a' && Array.isArray(k.v) && k.v.length <= 64) {
    const parts = k.v.map(p => sanitizeEncodedKey(p, depth + 1));
    return parts.every(Boolean) ? { t: 'a', v: parts as EncodedIDBKey[] } : null;
  }
  return null;
}

function sanitizeEncodedValue(input: unknown, depth = 0): EncodedIDBValue | null {
  if (input === null || typeof input === 'boolean' || typeof input === 'string') {
    return typeof input === 'string' && input.length > MAX_IDB_RECORD_BYTES ? null : input as EncodedIDBValue;
  }
  if (typeof input === 'number') return Number.isFinite(input) ? input : null;
  if (!input || typeof input !== 'object' || depth > MAX_ENCODE_DEPTH) return null;
  const e = input as Record<string, unknown>;
  switch (e.t) {
    case 'undef': case 'nan': case 'inf': case '-inf': return { t: e.t } as EncodedIDBValue;
    case 'bigint': return typeof e.v === 'string' && /^-?\d+$/.test(e.v) ? { t: 'bigint', v: e.v } : null;
    case 'date': return typeof e.v === 'number' && Number.isFinite(e.v) ? { t: 'date', v: e.v } : null;
    case 'regexp':
      return typeof e.source === 'string' && typeof e.flags === 'string'
        ? { t: 'regexp', source: e.source.slice(0, 4096), flags: e.flags.slice(0, 16) } : null;
    case 'error':
      return typeof e.name === 'string' && typeof e.message === 'string'
        ? { t: 'error', name: e.name.slice(0, 128), message: e.message.slice(0, 4096) } : null;
    case 'bytes':
      return typeof e.kind === 'string' && typeof e.v === 'string' &&
        (e.kind === 'ArrayBuffer' || e.kind === 'DataView' || e.kind in TYPED_ARRAYS)
        ? { t: 'bytes', kind: e.kind, v: e.v } : null;
    case 'array': {
      if (!Array.isArray(e.v) || e.v.length > 10000) return null;
      const items: EncodedIDBValue[] = [];
      for (const item of e.v) {
        const clean = sanitizeEncodedValue(item, depth + 1);
        if (clean === null && item !== null) return null;
        items.push(clean as EncodedIDBValue);
      }
      return { t: 'array', v: items };
    }
    case 'map': {
      if (!Array.isArray(e.v) || e.v.length > 10000) return null;
      const pairs: [EncodedIDBValue, EncodedIDBValue][] = [];
      for (const pair of e.v) {
        if (!Array.isArray(pair) || pair.length !== 2) return null;
        const k = sanitizeEncodedValue(pair[0], depth + 1);
        const v = sanitizeEncodedValue(pair[1], depth + 1);
        if (k === null && pair[0] !== null) return null;
        if (v === null && pair[1] !== null) return null;
        pairs.push([k as EncodedIDBValue, v as EncodedIDBValue]);
      }
      return { t: 'map', v: pairs };
    }
    case 'set': {
      if (!Array.isArray(e.v) || e.v.length > 10000) return null;
      const items: EncodedIDBValue[] = [];
      for (const item of e.v) {
        const clean = sanitizeEncodedValue(item, depth + 1);
        if (clean === null && item !== null) return null;
        items.push(clean as EncodedIDBValue);
      }
      return { t: 'set', v: items };
    }
    case 'object': {
      if (!e.v || typeof e.v !== 'object' || Array.isArray(e.v)) return null;
      const entries = Object.entries(e.v as Record<string, unknown>);
      if (entries.length > 1000) return null;
      const out: Record<string, EncodedIDBValue> = {};
      for (const [k, v] of entries) {
        if (k.length > 512) return null;
        const clean = sanitizeEncodedValue(v, depth + 1);
        if (clean === null && v !== null) return null;
        out[k] = clean as EncodedIDBValue;
      }
      return { t: 'object', v: out };
    }
    default: return null;
  }
}

const sanitizeKeyPath = (input: unknown): string | string[] | null | undefined => {
  if (input === null || input === undefined) return null;
  if (typeof input === 'string' && input.length <= 512) return input;
  if (Array.isArray(input) && input.length <= 16 &&
    input.every(p => typeof p === 'string' && p.length <= 512)) return input as string[];
  return undefined;
};

/** Validate and cap a snapshot read from profile storage. */
export function sanitizeIndexedDBSnapshot(input: unknown): IndexedDBSnapshot {
  const out: IndexedDBSnapshot = { databases: [] };
  if (!input || typeof input !== 'object') return out;
  const dbs = (input as { databases?: unknown }).databases;
  if (!Array.isArray(dbs)) return out;
  let totalRecords = 0;
  let totalBytes = 0;
  for (const rawDb of dbs.slice(0, MAX_IDB_DATABASES)) {
    if (!rawDb || typeof rawDb !== 'object') continue;
    const db = rawDb as Record<string, unknown>;
    if (typeof db.name !== 'string' || !db.name || db.name.length > 256) continue;
    if (out.databases.some(d => d.name === db.name)) continue;
    const version = typeof db.version === 'number' && Number.isInteger(db.version) && db.version >= 1
      ? db.version : 1;
    const cleanDb: IndexedDBDatabaseSnapshot = { name: db.name, version, stores: [] };
    const stores = Array.isArray(db.stores) ? db.stores : [];
    for (const rawStore of stores.slice(0, MAX_IDB_STORES_PER_DB)) {
      if (!rawStore || typeof rawStore !== 'object') continue;
      const store = rawStore as Record<string, unknown>;
      if (typeof store.name !== 'string' || !store.name || store.name.length > 256) continue;
      if (cleanDb.stores.some(s => s.name === store.name)) continue;
      const keyPath = sanitizeKeyPath(store.keyPath);
      if (keyPath === undefined) continue;
      const cleanStore: IndexedDBStoreSnapshot = {
        name: store.name,
        keyPath,
        autoIncrement: store.autoIncrement === true,
        indexes: [],
        records: [],
        nextKey: typeof store.nextKey === 'number' && Number.isFinite(store.nextKey) && store.nextKey >= 1
          ? Math.floor(store.nextKey) : 1,
      };
      const indexes = Array.isArray(store.indexes) ? store.indexes : [];
      for (const rawIndex of indexes.slice(0, MAX_IDB_INDEXES_PER_STORE)) {
        if (!rawIndex || typeof rawIndex !== 'object') continue;
        const index = rawIndex as Record<string, unknown>;
        const indexKeyPath = sanitizeKeyPath(index.keyPath);
        if (typeof index.name !== 'string' || !index.name || index.name.length > 256) continue;
        if (indexKeyPath === undefined || indexKeyPath === null) continue;
        if (cleanStore.indexes.some(i => i.name === index.name)) continue;
        cleanStore.indexes.push({
          name: index.name, keyPath: indexKeyPath,
          unique: index.unique === true, multiEntry: index.multiEntry === true,
        });
      }
      const records = Array.isArray(store.records) ? store.records : [];
      const seenKeys = new Set<string>();
      for (const rawRecord of records) {
        if (totalRecords >= MAX_IDB_RECORDS) break;
        if (!rawRecord || typeof rawRecord !== 'object') continue;
        const record = rawRecord as { key?: unknown; value?: unknown };
        const key = sanitizeEncodedKey(record.key);
        if (!key || seenKeys.has(keyId(key))) continue;
        const value = sanitizeEncodedValue(record.value);
        if (value === null && record.value !== null) continue;
        const bytes = encodedBytes({ key, value });
        if (bytes > MAX_IDB_RECORD_BYTES || totalBytes + bytes > MAX_IDB_TOTAL_BYTES) continue;
        seenKeys.add(keyId(key));
        cleanStore.records.push({ key, value: value as EncodedIDBValue });
        totalRecords++;
        totalBytes += bytes;
      }
      cleanDb.stores.push(cleanStore);
    }
    out.databases.push(cleanDb);
  }
  return out;
}

export function indexedDBReportOf(snapshot: IndexedDBSnapshot): IndexedDBReport {
  let stores = 0;
  let records = 0;
  let bytes = 0;
  for (const db of snapshot.databases) {
    stores += db.stores.length;
    for (const store of db.stores) {
      records += store.records.length;
      for (const record of store.records) bytes += encodedBytes(record);
    }
  }
  return {
    databases: snapshot.databases.length, stores, records, bytes,
    skipped: { total: 0, reasons: {} }, capped: false,
  };
}

// ─── Live state ───────────────────────────────────────────────────────────

interface LiveRecord {
  key: EncodedIDBKey;
  value?: EncodedIDBValue;
  /** Value kept for this execution only; skipped at harvest. */
  live?: unknown;
  liveReason?: string;
  bytes: number;
}

interface StoreState {
  name: string;
  keyPath: string | string[] | null;
  autoIncrement: boolean;
  indexes: Map<string, IndexedDBIndexSnapshot>;
  records: Map<string, LiveRecord>;
  nextKey: number;
}

interface DatabaseState {
  name: string;
  version: number;
  stores: Map<string, StoreState>;
}

function stateFromSnapshot(snapshot: IndexedDBSnapshot): Map<string, DatabaseState> {
  const dbs = new Map<string, DatabaseState>();
  for (const db of snapshot.databases) {
    const stores = new Map<string, StoreState>();
    for (const store of db.stores) {
      const records = new Map<string, LiveRecord>();
      for (const record of store.records) {
        records.set(keyId(record.key), {
          key: record.key, value: record.value, bytes: encodedBytes(record),
        });
      }
      stores.set(store.name, {
        name: store.name, keyPath: store.keyPath, autoIncrement: store.autoIncrement,
        indexes: new Map(store.indexes.map(i => [i.name, { ...i }])),
        records, nextKey: store.nextKey ?? 1,
      });
    }
    dbs.set(db.name, { name: db.name, version: db.version, stores });
  }
  return dbs;
}

// ─── Events and requests ──────────────────────────────────────────────────

type Listener = (event: IDBEvent) => void;

interface IDBEvent {
  type: string;
  target: unknown;
  currentTarget: unknown;
  oldVersion?: number;
  newVersion?: number | null;
  preventDefault(): void;
  stopPropagation(): void;
  stopImmediatePropagation(): void;
  defaultPrevented: boolean;
}

class EventTargetShim {
  private listeners = new Map<string, Set<Listener>>();
  addEventListener(type: string, listener: Listener): void {
    if (typeof listener !== 'function') return;
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(listener);
  }
  removeEventListener(type: string, listener: Listener): void {
    this.listeners.get(type)?.delete(listener);
  }
  protected fire(type: string, extra: Partial<IDBEvent> = {}): IDBEvent {
    return this.dispatch(type, extra, false);
  }
  /** Upgrade handlers: a throw aborts the version change, per spec. */
  fireOrThrow(type: string, extra: Partial<IDBEvent> = {}): IDBEvent {
    return this.dispatch(type, extra, true);
  }
  private dispatch(type: string, extra: Partial<IDBEvent>, rethrow: boolean): IDBEvent {
    const event: IDBEvent = {
      type, target: this, currentTarget: this, defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() { /* single-target shim */ },
      stopImmediatePropagation() { /* single-target shim */ },
      ...extra,
    };
    const handler = (this as unknown as Record<string, unknown>)[`on${type}`];
    if (typeof handler === 'function') {
      try { (handler as Listener).call(this, event); }
      catch (err) { if (rethrow) throw err; /* page handler errors stay page-side */ }
    }
    for (const listener of [...(this.listeners.get(type) ?? [])]) {
      try { listener.call(this, event); }
      catch (err) { if (rethrow) throw err; }
    }
    return event;
  }
}

class IDBRequestShim extends EventTargetShim {
  result: unknown = undefined;
  error: Error | null = null;
  readyState: 'pending' | 'done' = 'pending';
  source: unknown = null;
  transaction: IDBTransactionShim | null = null;
  onsuccess: Listener | null = null;
  onerror: Listener | null = null;
}

class IDBOpenDBRequestShim extends IDBRequestShim {
  onupgradeneeded: Listener | null = null;
  onblocked: Listener | null = null;
}

function stringList(names: string[]): string[] & { contains(n: string): boolean; item(i: number): string | null } {
  const list = [...names] as string[] & { contains(n: string): boolean; item(i: number): string | null };
  list.contains = (n: string) => list.includes(n);
  list.item = (i: number) => list[i] ?? null;
  return list;
}

// ─── Key ranges ───────────────────────────────────────────────────────────

class IDBKeyRangeShim {
  constructor(
    readonly lower: EncodedIDBKey | undefined,
    readonly upper: EncodedIDBKey | undefined,
    readonly lowerOpen = false,
    readonly upperOpen = false,
  ) {}
  static only(value: LiveKey): IDBKeyRangeShim {
    assertValidKey(value);
    const enc = encodeKey(value);
    return new IDBKeyRangeShim(enc, enc);
  }
  static lowerBound(value: LiveKey, open = false): IDBKeyRangeShim {
    assertValidKey(value);
    return new IDBKeyRangeShim(encodeKey(value), undefined, open);
  }
  static upperBound(value: LiveKey, open = false): IDBKeyRangeShim {
    assertValidKey(value);
    return new IDBKeyRangeShim(undefined, encodeKey(value), false, open);
  }
  static bound(lower: LiveKey, upper: LiveKey, lowerOpen = false, upperOpen = false): IDBKeyRangeShim {
    assertValidKey(lower);
    assertValidKey(upper);
    return new IDBKeyRangeShim(encodeKey(lower), encodeKey(upper), lowerOpen, upperOpen);
  }
  includes(key: LiveKey): boolean {
    assertValidKey(key);
    return this.includesEncoded(encodeKey(key));
  }
  includesEncoded(enc: EncodedIDBKey): boolean {
    if (this.lower) {
      const c = compareEncodedKeys(enc, this.lower);
      if (c < 0 || (c === 0 && this.lowerOpen)) return false;
    }
    if (this.upper) {
      const c = compareEncodedKeys(enc, this.upper);
      if (c > 0 || (c === 0 && this.upperOpen)) return false;
    }
    return true;
  }
  get lowerValue(): LiveKey | undefined { return this.lower ? decodeKey(this.lower) : undefined; }
  get upperValue(): LiveKey | undefined { return this.upper ? decodeKey(this.upper) : undefined; }
}

function assertValidKey(key: unknown): asserts key is LiveKey {
  if (!isValidKey(key)) throw idbError('DataError', 'The parameter is not a valid key.');
}

function queryRange(query: unknown): IDBKeyRangeShim | null {
  if (query === undefined || query === null) return null;
  if (query instanceof IDBKeyRangeShim) return query;
  assertValidKey(query);
  return IDBKeyRangeShim.only(query);
}

// ─── Transactions ─────────────────────────────────────────────────────────

interface QueuedRequest {
  request: IDBRequestShim;
  execute: () => unknown;
}

class IDBTransactionShim extends EventTargetShim {
  oncomplete: Listener | null = null;
  onerror: Listener | null = null;
  onabort: Listener | null = null;
  error: Error | null = null;
  private queue: QueuedRequest[] = [];
  private processing = false;
  private completeTimer: ReturnType<typeof setTimeout> | null = null;
  private undo = new Map<string, { records: Map<string, LiveRecord>; nextKey: number }>();
  finished = false;
  /** Resolves when the transaction completes or aborts. */
  readonly done: Promise<void>;
  private resolveDone!: () => void;

  constructor(
    private controller: IndexedDBController,
    readonly dbState: DatabaseState,
    readonly db: IDBDatabaseShim,
    readonly storeNames: string[],
    readonly mode: 'readonly' | 'readwrite' | 'versionchange',
  ) {
    super();
    this.done = new Promise(resolve => { this.resolveDone = resolve; });
    controller.trackTransaction(this);
    this.scheduleCompleteCheck();
  }

  get objectStoreNames() { return stringList(this.storeNames); }

  objectStore(name: string): IDBObjectStoreShim {
    if (!this.storeNames.includes(name)) {
      throw idbError('NotFoundError', `Object store ${name} is not in this transaction.`);
    }
    const store = this.dbState.stores.get(name);
    if (!store) throw idbError('NotFoundError', `Object store ${name} does not exist.`);
    return new IDBObjectStoreShim(this.controller, this, store);
  }

  /** Snapshot a store before first mutation so abort can roll back. */
  touch(store: StoreState): void {
    if (!this.undo.has(store.name)) {
      this.undo.set(store.name, { records: new Map(store.records), nextKey: store.nextKey });
    }
  }

  enqueue(request: IDBRequestShim, execute: () => unknown): IDBRequestShim {
    if (this.finished) {
      throw idbError('TransactionInactiveError', 'The transaction has finished.');
    }
    request.transaction = this;
    this.queue.push({ request, execute });
    if (this.completeTimer) { clearTimeout(this.completeTimer); this.completeTimer = null; }
    void this.process();
    return request;
  }

  private async process(): Promise<void> {
    if (this.processing) return;
    this.processing = true;
    while (this.queue.length && !this.finished) {
      const { request, execute } = this.queue.shift()!;
      // Yield so handlers assigned after the call are in place and
      // promise wrappers observe real async ordering.
      await Promise.resolve();
      if (this.finished) break;
      try {
        request.result = execute();
        request.readyState = 'done';
        (request as unknown as { fire(t: string): IDBEvent }).fire('success');
      } catch (err) {
        request.error = err instanceof Error ? err : idbError('UnknownError', String(err));
        request.readyState = 'done';
        const event = (request as unknown as { fire(t: string): IDBEvent }).fire('error');
        if (!event.defaultPrevented) {
          this.error = request.error;
          this.abortInternal();
          break;
        }
      }
    }
    this.processing = false;
    this.scheduleCompleteCheck();
  }

  private scheduleCompleteCheck(): void {
    if (this.finished || this.completeTimer) return;
    // A macrotask grace period: handlers and promise continuations
    // get to enqueue follow-up requests before auto-commit, matching
    // how browsers keep a transaction alive across microtasks.
    this.completeTimer = setTimeout(() => {
      this.completeTimer = null;
      if (!this.finished && !this.processing && this.queue.length === 0) {
        this.finished = true;
        this.fire('complete');
        this.resolveDone();
      } else {
        this.scheduleCompleteCheck();
      }
    }, 0);
    // Never keep a serverless process alive for auto-commit.
    (this.completeTimer as { unref?: () => void }).unref?.();
  }

  abort(): void {
    if (this.finished) throw idbError('InvalidStateError', 'The transaction has finished.');
    this.error = idbError('AbortError', 'The transaction was aborted.');
    this.abortInternal();
  }

  private abortInternal(): void {
    if (this.finished) return;
    this.finished = true;
    if (this.completeTimer) { clearTimeout(this.completeTimer); this.completeTimer = null; }
    for (const [storeName, snapshot] of this.undo) {
      const store = this.dbState.stores.get(storeName);
      if (store) {
        store.records = snapshot.records;
        store.nextKey = snapshot.nextKey;
      }
    }
    this.queue = [];
    this.fire('error');
    this.fire('abort');
    this.resolveDone();
  }
}

// ─── Object stores and indexes ────────────────────────────────────────────

function extractKeyPath(value: unknown, keyPath: string | string[]): LiveKey | undefined {
  const one = (path: string): unknown => {
    let cur: unknown = value;
    for (const part of path.split('.')) {
      if (cur === null || typeof cur !== 'object') return undefined;
      cur = (cur as Record<string, unknown>)[part];
    }
    return cur;
  };
  if (Array.isArray(keyPath)) {
    const parts = keyPath.map(one);
    return parts.every(p => isValidKey(p)) ? parts as LiveKey[] : undefined;
  }
  const found = one(keyPath);
  return isValidKey(found) ? found : undefined;
}

function injectKeyPath(value: unknown, keyPath: string, key: LiveKey): void {
  if (value === null || typeof value !== 'object') return;
  const parts = keyPath.split('.');
  let cur = value as Record<string, unknown>;
  for (const part of parts.slice(0, -1)) {
    if (cur[part] === null || typeof cur[part] !== 'object') cur[part] = {};
    cur = cur[part] as Record<string, unknown>;
  }
  cur[parts[parts.length - 1]] = key;
}

interface IndexEntry {
  indexKey: EncodedIDBKey;
  primaryKey: EncodedIDBKey;
  record: LiveRecord;
}

function indexEntries(store: StoreState, index: IndexedDBIndexSnapshot, realm: IDBRealm = HOST_REALM): IndexEntry[] {
  const entries: IndexEntry[] = [];
  for (const record of store.records.values()) {
    const value = record.live !== undefined ? record.live : decodeValue(record.value as EncodedIDBValue, realm);
    const found = extractKeyPath(value, index.keyPath);
    if (found === undefined) continue;
    if (index.multiEntry && Array.isArray(found) && !Array.isArray(index.keyPath)) {
      for (const item of found) {
        if (isValidKey(item)) entries.push({ indexKey: encodeKey(item), primaryKey: record.key, record });
      }
    } else {
      entries.push({ indexKey: encodeKey(found), primaryKey: record.key, record });
    }
  }
  entries.sort((a, b) =>
    compareEncodedKeys(a.indexKey, b.indexKey) || compareEncodedKeys(a.primaryKey, b.primaryKey));
  return entries;
}

function sortedRecords(store: StoreState): LiveRecord[] {
  return [...store.records.values()].sort((a, b) => compareEncodedKeys(a.key, b.key));
}

const recordValue = (record: LiveRecord, realm: IDBRealm = HOST_REALM): unknown =>
  record.live !== undefined ? record.live : decodeValue(record.value as EncodedIDBValue, realm);

class IDBCursorShim {
  readonly request: IDBRequestShim;
  private position = 0;
  constructor(
    private entries: { key: EncodedIDBKey; primaryKey: EncodedIDBKey; record: LiveRecord }[],
    private dir: string,
    private withValue: boolean,
    private onMutate: (kind: 'update' | 'delete', entry: { primaryKey: EncodedIDBKey }, value?: unknown) => IDBRequestShim,
    private realm: IDBRealm = HOST_REALM,
  ) {
    if (dir.startsWith('prev')) this.entries = [...entries].reverse();
    if (dir.endsWith('unique')) {
      const seen = new Set<string>();
      this.entries = this.entries.filter(e => {
        const id = keyId(e.key);
        if (seen.has(id)) return false;
        seen.add(id);
        return true;
      });
    }
    this.request = new IDBRequestShim();
  }
  get source(): unknown { return null; }
  get direction(): string { return this.dir; }
  private current() { return this.entries[this.position]; }
  get key(): LiveKey | undefined { const c = this.current(); return c ? decodeKey(c.key, this.realm) : undefined; }
  get primaryKey(): LiveKey | undefined { const c = this.current(); return c ? decodeKey(c.primaryKey, this.realm) : undefined; }
  get value(): unknown {
    const c = this.current();
    return c && this.withValue ? recordValue(c.record, this.realm) : undefined;
  }
  private fireCurrent(): void {
    const c = this.current();
    this.request.result = c ? this : null;
    this.request.readyState = 'done';
    (this.request as unknown as { fire(t: string): IDBEvent }).fire('success');
  }
  start(): IDBRequestShim {
    queueMicrotask(() => this.fireCurrent());
    return this.request;
  }
  continue(key?: LiveKey): void {
    this.position++;
    if (key !== undefined) {
      assertValidKey(key);
      const target = encodeKey(key);
      while (this.current()) {
        const cmp = compareEncodedKeys(this.current().key, target);
        if (this.dir.startsWith('prev') ? cmp <= 0 : cmp >= 0) break;
        this.position++;
      }
    }
    queueMicrotask(() => this.fireCurrent());
  }
  advance(count: number): void {
    if (!Number.isInteger(count) || count < 1) {
      throw idbError('TypeError', 'advance count must be a positive integer.');
    }
    this.position += count;
    queueMicrotask(() => this.fireCurrent());
  }
  update(value: unknown): IDBRequestShim {
    const c = this.current();
    if (!c) throw idbError('InvalidStateError', 'Cursor has no current record.');
    return this.onMutate('update', c, value);
  }
  delete(): IDBRequestShim {
    const c = this.current();
    if (!c) throw idbError('InvalidStateError', 'Cursor has no current record.');
    return this.onMutate('delete', c);
  }
}

class IDBObjectStoreShim {
  constructor(
    private controller: IndexedDBController,
    readonly transaction: IDBTransactionShim,
    private store: StoreState,
  ) {}
  get name(): string { return this.store.name; }
  get keyPath(): string | string[] | null { return this.store.keyPath; }
  get autoIncrement(): boolean { return this.store.autoIncrement; }
  get indexNames() { return stringList([...this.store.indexes.keys()].sort()); }

  private assertWritable(): void {
    if (this.transaction.mode === 'readonly') {
      throw idbError('ReadOnlyError', 'The transaction is read-only.');
    }
  }

  createIndex(name: string, keyPath: string | string[], options: { unique?: boolean; multiEntry?: boolean } = {}): IDBIndexShim {
    if (this.transaction.mode !== 'versionchange') {
      throw idbError('InvalidStateError', 'createIndex is only allowed during a version change.');
    }
    if (this.store.indexes.has(name)) {
      throw idbError('ConstraintError', `Index ${name} already exists.`);
    }
    if (this.store.indexes.size >= MAX_IDB_INDEXES_PER_STORE) {
      throw idbError('QuotaExceededError', 'Too many indexes on this store.');
    }
    const index: IndexedDBIndexSnapshot = {
      name, keyPath, unique: options.unique === true, multiEntry: options.multiEntry === true,
    };
    this.store.indexes.set(name, index);
    return new IDBIndexShim(this.controller, this.transaction, this.store, index);
  }

  deleteIndex(name: string): void {
    if (this.transaction.mode !== 'versionchange') {
      throw idbError('InvalidStateError', 'deleteIndex is only allowed during a version change.');
    }
    if (!this.store.indexes.delete(name)) {
      throw idbError('NotFoundError', `Index ${name} does not exist.`);
    }
  }

  index(name: string): IDBIndexShim {
    const index = this.store.indexes.get(name);
    if (!index) throw idbError('NotFoundError', `Index ${name} does not exist.`);
    return new IDBIndexShim(this.controller, this.transaction, this.store, index);
  }

  private write(value: unknown, key: LiveKey | undefined, addOnly: boolean): LiveKey {
    this.assertWritable();
    const store = this.store;
    let recordKey: LiveKey | undefined = key;
    let storedValue = value;
    if (store.keyPath !== null) {
      if (key !== undefined) {
        throw idbError('DataError', 'Explicit key not allowed with in-line keys.');
      }
      recordKey = extractKeyPath(value, store.keyPath);
      if (recordKey === undefined) {
        if (!store.autoIncrement || Array.isArray(store.keyPath)) {
          throw idbError('DataError', 'Value does not contain a valid key at the key path.');
        }
        recordKey = store.nextKey;
        storedValue = decodeValue(encodeValueSafe(value, this.controller));
        injectKeyPath(storedValue, store.keyPath, recordKey);
      }
    } else if (recordKey === undefined) {
      if (!store.autoIncrement) throw idbError('DataError', 'No key provided.');
      recordKey = store.nextKey;
    }
    assertValidKey(recordKey);
    const encKey = encodeKey(recordKey);
    const id = keyId(encKey);
    if (addOnly && store.records.has(id)) {
      throw idbError('ConstraintError', 'A record with this key already exists.');
    }
    // Encode first: DataCloneError throws synchronously from put/add,
    // live-only values (Blob/File/CryptoKey) are kept for execution.
    let record: LiveRecord;
    try {
      const encoded = encodeValue(storedValue, new Set(), 0);
      const bytes = encodedBytes({ key: encKey, value: encoded });
      if (bytes > MAX_LIVE_RECORD_BYTES) {
        throw idbError('QuotaExceededError', 'Record exceeds the live size limit.');
      }
      record = { key: encKey, value: encoded, bytes };
    } catch (err) {
      if (err instanceof LiveOnlyValue) {
        record = { key: encKey, live: storedValue, liveReason: err.reason, bytes: 0 };
      } else throw err;
    }
    // Unique indexes are checked against the post-write state.
    for (const index of store.indexes.values()) {
      if (!index.unique) continue;
      const mine = extractKeyPath(storedValue, index.keyPath);
      if (mine === undefined) continue;
      const mineId = keyId(encodeKey(mine));
      for (const entry of indexEntries(store, index, this.controller.realm)) {
        if (keyId(entry.indexKey) === mineId && keyId(entry.primaryKey) !== id) {
          throw idbError('ConstraintError', `Unique index ${index.name} violated.`);
        }
      }
    }
    const isNew = !store.records.has(id);
    if (isNew && this.controller.liveRecordCount() >= MAX_LIVE_RECORDS) {
      throw idbError('QuotaExceededError', 'Too many live records.');
    }
    this.transaction.touch(store);
    store.records.set(id, record);
    if (typeof recordKey === 'number' && recordKey >= store.nextKey) {
      store.nextKey = Math.floor(recordKey) + 1;
    }
    return recordKey;
  }

  private validateWriteSync(value: unknown, key?: LiveKey): void {
    this.assertWritable();
    if (key !== undefined) assertValidKey(key);
    try {
      encodeValue(value, new Set(), 0);
    } catch (err) {
      if (!(err instanceof LiveOnlyValue)) throw err;
    }
  }
  put(value: unknown, key?: LiveKey): IDBRequestShim {
    // Clone and key validation throw synchronously in browsers.
    this.validateWriteSync(value, key);
    const request = new IDBRequestShim();
    request.source = this;
    return this.transaction.enqueue(request, () => this.write(value, key, false));
  }
  add(value: unknown, key?: LiveKey): IDBRequestShim {
    this.validateWriteSync(value, key);
    const request = new IDBRequestShim();
    request.source = this;
    return this.transaction.enqueue(request, () => this.write(value, key, true));
  }
  get(query: unknown): IDBRequestShim {
    const range = queryRange(query);
    return this.transaction.enqueue(new IDBRequestShim(), () => {
      const found = sortedRecords(this.store).find(r => !range || range.includesEncoded(r.key));
      return found ? recordValue(found, this.controller.realm) : undefined;
    });
  }
  getKey(query: unknown): IDBRequestShim {
    const range = queryRange(query);
    return this.transaction.enqueue(new IDBRequestShim(), () => {
      const found = sortedRecords(this.store).find(r => !range || range.includesEncoded(r.key));
      return found ? decodeKey(found.key, this.controller.realm) : undefined;
    });
  }
  getAll(query?: unknown, count?: number): IDBRequestShim {
    const range = queryRange(query);
    return this.transaction.enqueue(new IDBRequestShim(), () => {
      const rows = sortedRecords(this.store).filter(r => !range || range.includesEncoded(r.key));
      return (count ? rows.slice(0, count) : rows).map(r => recordValue(r, this.controller.realm));
    });
  }
  getAllKeys(query?: unknown, count?: number): IDBRequestShim {
    const range = queryRange(query);
    return this.transaction.enqueue(new IDBRequestShim(), () => {
      const rows = sortedRecords(this.store).filter(r => !range || range.includesEncoded(r.key));
      return (count ? rows.slice(0, count) : rows).map(r => decodeKey(r.key));
    });
  }
  count(query?: unknown): IDBRequestShim {
    const range = queryRange(query);
    return this.transaction.enqueue(new IDBRequestShim(), () =>
      sortedRecords(this.store).filter(r => !range || range.includesEncoded(r.key)).length);
  }
  delete(query: unknown): IDBRequestShim {
    this.assertWritable();
    const range = queryRange(query);
    if (!range) throw idbError('DataError', 'delete requires a key or key range.');
    return this.transaction.enqueue(new IDBRequestShim(), () => {
      this.transaction.touch(this.store);
      for (const record of [...this.store.records.values()]) {
        if (range.includesEncoded(record.key)) this.store.records.delete(keyId(record.key));
      }
      return undefined;
    });
  }
  clear(): IDBRequestShim {
    this.assertWritable();
    return this.transaction.enqueue(new IDBRequestShim(), () => {
      this.transaction.touch(this.store);
      this.store.records.clear();
      return undefined;
    });
  }
  openCursor(query?: unknown, direction = 'next'): IDBRequestShim {
    const range = queryRange(query);
    const entries = sortedRecords(this.store)
      .filter(r => !range || range.includesEncoded(r.key))
      .map(r => ({ key: r.key, primaryKey: r.key, record: r }));
    const cursor = new IDBCursorShim(entries, direction, true, (kind, entry, value) =>
      kind === 'update'
        ? (this.store.keyPath === null ? this.put(value, decodeKey(entry.primaryKey, this.controller.realm)) : this.put(value))
        : this.delete(decodeKey(entry.primaryKey, this.controller.realm)), this.controller.realm);
    cursor.request.transaction = this.transaction;
    this.controller.trackCursorRequest(cursor.request);
    return cursor.start();
  }
  openKeyCursor(query?: unknown, direction = 'next'): IDBRequestShim {
    const range = queryRange(query);
    const entries = sortedRecords(this.store)
      .filter(r => !range || range.includesEncoded(r.key))
      .map(r => ({ key: r.key, primaryKey: r.key, record: r }));
    const cursor = new IDBCursorShim(entries, direction, false, (kind, entry, value) =>
      kind === 'update'
        ? (this.store.keyPath === null ? this.put(value, decodeKey(entry.primaryKey, this.controller.realm)) : this.put(value))
        : this.delete(decodeKey(entry.primaryKey, this.controller.realm)), this.controller.realm);
    cursor.request.transaction = this.transaction;
    this.controller.trackCursorRequest(cursor.request);
    return cursor.start();
  }
}

function encodeValueSafe(value: unknown, _controller: IndexedDBController): EncodedIDBValue {
  try {
    return encodeValue(value, new Set(), 0);
  } catch (err) {
    if (err instanceof LiveOnlyValue) {
      throw idbError('DataError', 'Auto-increment key injection needs a cloneable value.');
    }
    throw err;
  }
}

class IDBIndexShim {
  constructor(
    private controller: IndexedDBController,
    readonly transaction: IDBTransactionShim,
    private store: StoreState,
    private index: IndexedDBIndexSnapshot,
  ) {}
  get name(): string { return this.index.name; }
  get keyPath(): string | string[] { return this.index.keyPath; }
  get unique(): boolean { return this.index.unique; }
  get multiEntry(): boolean { return this.index.multiEntry; }
  get objectStore(): IDBObjectStoreShim {
    return new IDBObjectStoreShim(this.controller, this.transaction, this.store);
  }
  get(query: unknown): IDBRequestShim {
    const range = queryRange(query);
    return this.transaction.enqueue(new IDBRequestShim(), () => {
      const found = indexEntries(this.store, this.index, this.controller.realm)
        .find(e => !range || range.includesEncoded(e.indexKey));
      return found ? recordValue(found.record, this.controller.realm) : undefined;
    });
  }
  getKey(query: unknown): IDBRequestShim {
    const range = queryRange(query);
    return this.transaction.enqueue(new IDBRequestShim(), () => {
      const found = indexEntries(this.store, this.index, this.controller.realm)
        .find(e => !range || range.includesEncoded(e.indexKey));
      return found ? decodeKey(found.primaryKey, this.controller.realm) : undefined;
    });
  }
  getAll(query?: unknown, count?: number): IDBRequestShim {
    const range = queryRange(query);
    return this.transaction.enqueue(new IDBRequestShim(), () => {
      const rows = indexEntries(this.store, this.index, this.controller.realm)
        .filter(e => !range || range.includesEncoded(e.indexKey));
      return (count ? rows.slice(0, count) : rows).map(e => recordValue(e.record));
    });
  }
  getAllKeys(query?: unknown, count?: number): IDBRequestShim {
    const range = queryRange(query);
    return this.transaction.enqueue(new IDBRequestShim(), () => {
      const rows = indexEntries(this.store, this.index, this.controller.realm)
        .filter(e => !range || range.includesEncoded(e.indexKey));
      return (count ? rows.slice(0, count) : rows).map(e => decodeKey(e.primaryKey));
    });
  }
  count(query?: unknown): IDBRequestShim {
    const range = queryRange(query);
    return this.transaction.enqueue(new IDBRequestShim(), () =>
      indexEntries(this.store, this.index, this.controller.realm)
        .filter(e => !range || range.includesEncoded(e.indexKey)).length);
  }
  openCursor(query?: unknown, direction = 'next'): IDBRequestShim {
    const range = queryRange(query);
    const entries = indexEntries(this.store, this.index, this.controller.realm)
      .filter(e => !range || range.includesEncoded(e.indexKey))
      .map(e => ({ key: e.indexKey, primaryKey: e.primaryKey, record: e.record }));
    const storeShim = this.objectStore;
    const cursor = new IDBCursorShim(entries, direction, true, (kind, entry, value) =>
      kind === 'update'
        ? (this.store.keyPath === null ? storeShim.put(value, decodeKey(entry.primaryKey, this.controller.realm)) : storeShim.put(value))
        : storeShim.delete(decodeKey(entry.primaryKey, this.controller.realm)), this.controller.realm);
    cursor.request.transaction = this.transaction;
    this.controller.trackCursorRequest(cursor.request);
    return cursor.start();
  }
  openKeyCursor(query?: unknown, direction = 'next'): IDBRequestShim {
    const range = queryRange(query);
    const entries = indexEntries(this.store, this.index, this.controller.realm)
      .filter(e => !range || range.includesEncoded(e.indexKey))
      .map(e => ({ key: e.indexKey, primaryKey: e.primaryKey, record: e.record }));
    const storeShim = this.objectStore;
    const cursor = new IDBCursorShim(entries, direction, false, (kind, entry, value) =>
      kind === 'update'
        ? (this.store.keyPath === null ? storeShim.put(value, decodeKey(entry.primaryKey, this.controller.realm)) : storeShim.put(value))
        : storeShim.delete(decodeKey(entry.primaryKey, this.controller.realm)), this.controller.realm);
    cursor.request.transaction = this.transaction;
    this.controller.trackCursorRequest(cursor.request);
    return cursor.start();
  }
}

// ─── Database handle ──────────────────────────────────────────────────────

class IDBDatabaseShim extends EventTargetShim {
  onversionchange: Listener | null = null;
  onclose: Listener | null = null;
  onerror: Listener | null = null;
  onabort: Listener | null = null;
  /** Set only while an upgrade transaction is running. */
  upgradeTx: IDBTransactionShim | null = null;
  closed = false;

  constructor(
    private controller: IndexedDBController,
    readonly state: DatabaseState,
  ) { super(); }

  get name(): string { return this.state.name; }
  get version(): number { return this.state.version; }
  get objectStoreNames() { return stringList([...this.state.stores.keys()].sort()); }

  createObjectStore(
    name: string,
    options: { keyPath?: string | string[] | null; autoIncrement?: boolean } = {},
  ): IDBObjectStoreShim {
    if (!this.upgradeTx) {
      throw idbError('InvalidStateError', 'createObjectStore is only allowed during a version change.');
    }
    if (this.state.stores.has(name)) {
      throw idbError('ConstraintError', `Object store ${name} already exists.`);
    }
    if (this.state.stores.size >= MAX_IDB_STORES_PER_DB) {
      throw idbError('QuotaExceededError', 'Too many object stores in this database.');
    }
    const keyPath = options.keyPath ?? null;
    if (options.autoIncrement && Array.isArray(keyPath)) {
      throw idbError('InvalidAccessError', 'autoIncrement with an array keyPath is not allowed.');
    }
    const store: StoreState = {
      name, keyPath, autoIncrement: options.autoIncrement === true,
      indexes: new Map(), records: new Map(), nextKey: 1,
    };
    this.state.stores.set(name, store);
    if (!this.upgradeTx.storeNames.includes(name)) this.upgradeTx.storeNames.push(name);
    return new IDBObjectStoreShim(this.controller, this.upgradeTx, store);
  }

  deleteObjectStore(name: string): void {
    if (!this.upgradeTx) {
      throw idbError('InvalidStateError', 'deleteObjectStore is only allowed during a version change.');
    }
    if (!this.state.stores.delete(name)) {
      throw idbError('NotFoundError', `Object store ${name} does not exist.`);
    }
  }

  transaction(
    storeNames: string | string[],
    mode: 'readonly' | 'readwrite' = 'readonly',
  ): IDBTransactionShim {
    if (this.closed) throw idbError('InvalidStateError', 'The database connection is closed.');
    const names = Array.isArray(storeNames) ? storeNames : [storeNames];
    if (!names.length) throw idbError('InvalidAccessError', 'No object stores named.');
    for (const name of names) {
      if (!this.state.stores.has(name)) {
        throw idbError('NotFoundError', `Object store ${name} does not exist.`);
      }
    }
    return new IDBTransactionShim(this.controller, this.state, this, [...names], mode);
  }

  close(): void { this.closed = true; }
}

// ─── Controller: install, drain, harvest ──────────────────────────────────

export class IndexedDBController {
  realm: IDBRealm = HOST_REALM;
  private dbStates: Map<string, DatabaseState>;
  private transactions = new Set<IDBTransactionShim>();
  private pendingOpens = 0;
  private activity = 0;
  private drainedActivity = -1;

  constructor(snapshot: IndexedDBSnapshot) {
    this.dbStates = stateFromSnapshot(sanitizeIndexedDBSnapshot(snapshot));
  }

  trackTransaction(tx: IDBTransactionShim): void {
    this.activity++;
    this.transactions.add(tx);
    void tx.done.then(() => this.transactions.delete(tx));
  }
  trackCursorRequest(_request: IDBRequestShim): void { /* cursors ride their transaction */ }

  liveRecordCount(): number {
    let n = 0;
    for (const db of this.dbStates.values()) {
      for (const store of db.stores.values()) n += store.records.size;
    }
    return n;
  }

  /** Wait for open/upgrade and transactions to settle, bounded. */
  async drain(maxMs = 2000): Promise<void> {
    if (this.activity === 0 || this.drainedActivity === this.activity) return;
    const start = Date.now();
    let quietSince: number | null = null;
    for (;;) {
      const busy = this.pendingOpens > 0 || [...this.transactions].some(tx => !tx.finished);
      if (!busy) {
        quietSince ??= Date.now();
        // Promise wrappers may chain a new transaction from a
        // completion handler; require a short quiet window.
        if (Date.now() - quietSince >= 30) {
          this.drainedActivity = this.activity;
          return;
        }
      } else {
        quietSince = null;
      }
      if (Date.now() - start > maxMs) return;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  }

  harvest(): { snapshot: IndexedDBSnapshot; report: IndexedDBReport } {
    const snapshot: IndexedDBSnapshot = { databases: [] };
    const reasons: Record<string, number> = {};
    let skipped = 0;
    let capped = false;
    let totalRecords = 0;
    let totalBytes = 0;
    const skip = (reason: string) => {
      skipped++;
      reasons[reason] = (reasons[reason] ?? 0) + 1;
    };
    const dbStates = [...this.dbStates.values()].sort((a, b) => a.name.localeCompare(b.name));
    for (const db of dbStates) {
      if (snapshot.databases.length >= MAX_IDB_DATABASES) {
        capped = true;
        for (const store of db.stores.values()) {
          for (let i = 0; i < store.records.size; i++) skip('database-cap');
        }
        continue;
      }
      const cleanDb: IndexedDBDatabaseSnapshot = { name: db.name, version: db.version, stores: [] };
      const storeStates = [...db.stores.values()].sort((a, b) => a.name.localeCompare(b.name));
      for (const store of storeStates) {
        if (cleanDb.stores.length >= MAX_IDB_STORES_PER_DB) {
          capped = true;
          for (let i = 0; i < store.records.size; i++) skip('store-cap');
          continue;
        }
        const cleanStore: IndexedDBStoreSnapshot = {
          name: store.name, keyPath: store.keyPath, autoIncrement: store.autoIncrement,
          indexes: [...store.indexes.values()].slice(0, MAX_IDB_INDEXES_PER_STORE),
          records: [], nextKey: store.nextKey,
        };
        for (const record of sortedRecords(store)) {
          if (record.live !== undefined) { skip(record.liveReason ?? 'live-only'); continue; }
          if (record.bytes > MAX_IDB_RECORD_BYTES) { skip('record-too-large'); capped = true; continue; }
          if (totalRecords >= MAX_IDB_RECORDS) { skip('record-cap'); capped = true; continue; }
          if (totalBytes + record.bytes > MAX_IDB_TOTAL_BYTES) { skip('total-bytes-cap'); capped = true; continue; }
          cleanStore.records.push({ key: record.key, value: record.value as EncodedIDBValue });
          totalRecords++;
          totalBytes += record.bytes;
        }
        cleanDb.stores.push(cleanStore);
      }
      snapshot.databases.push(cleanDb);
    }
    const report = indexedDBReportOf(snapshot);
    report.skipped = { total: skipped, reasons };
    report.capped = capped;
    return { snapshot, report };
  }

  open(name: string, version?: number): IDBOpenDBRequestShim {
    const request = new IDBOpenDBRequestShim();
    if (typeof name !== 'string' || !name) {
      queueMicrotask(() => {
        request.error = idbError('TypeError', 'Database name is required.');
        request.readyState = 'done';
        (request as unknown as { fire(t: string): IDBEvent }).fire('error');
      });
      return request;
    }
    if (version !== undefined && (!Number.isInteger(version) || version < 1)) {
      throw idbError('TypeError', 'Version must be a positive integer.');
    }
    this.pendingOpens++;
    this.activity++;
    queueMicrotask(() => { void this.openInternal(request, name, version); });
    return request;
  }

  private async openInternal(
    request: IDBOpenDBRequestShim, name: string, version: number | undefined,
  ): Promise<void> {
    try {
      const existing = this.dbStates.get(name);
      const oldVersion = existing?.version ?? 0;
      const targetVersion = version ?? (existing ? existing.version : 1);
      if (existing && targetVersion < existing.version) {
        throw idbError('VersionError',
          `Requested version ${targetVersion} is less than existing version ${existing.version}.`);
      }
      if (!existing && this.dbStates.size >= MAX_IDB_DATABASES) {
        throw idbError('QuotaExceededError', 'Too many databases for this origin.');
      }
      const state: DatabaseState = existing ?? { name, version: 0, stores: new Map() };
      const db = new IDBDatabaseShim(this, state);
      request.result = db;
      if (!existing || targetVersion > oldVersion) {
        // Snapshot for rollback if the upgrade handler throws/aborts.
        const backup = existing
          ? { version: state.version, stores: new Map([...state.stores].map(([n, s]) => [n, {
              ...s, indexes: new Map(s.indexes), records: new Map(s.records),
            }])) }
          : null;
        state.version = targetVersion;
        if (!existing) this.dbStates.set(name, state);
        const tx = new IDBTransactionShim(
          this, state, db, [...state.stores.keys()], 'versionchange',
        );
        db.upgradeTx = tx;
        request.transaction = tx;
        let handlerThrew: Error | null = null;
        try {
          request.fireOrThrow('upgradeneeded', { oldVersion, newVersion: targetVersion });
        } catch (err) {
          handlerThrew = err instanceof Error ? err : idbError('AbortError', String(err));
        }
        await tx.done;
        db.upgradeTx = null;
        request.transaction = null;
        if (handlerThrew || tx.error) {
          if (backup) {
            state.version = backup.version;
            state.stores = backup.stores;
          } else {
            this.dbStates.delete(name);
          }
          throw handlerThrew ?? tx.error ?? idbError('AbortError', 'Upgrade aborted.');
        }
      }
      request.readyState = 'done';
      (request as unknown as { fire(t: string): IDBEvent }).fire('success');
    } catch (err) {
      request.error = err instanceof Error ? err : idbError('UnknownError', String(err));
      request.readyState = 'done';
      (request as unknown as { fire(t: string): IDBEvent }).fire('error');
    } finally {
      this.pendingOpens--;
    }
  }

  deleteDatabase(name: string): IDBOpenDBRequestShim {
    const request = new IDBOpenDBRequestShim();
    this.pendingOpens++;
    this.activity++;
    queueMicrotask(() => {
      const existing = this.dbStates.get(name);
      const oldVersion = existing?.version ?? 0;
      this.dbStates.delete(name);
      request.result = undefined;
      request.readyState = 'done';
      (request as unknown as { fire(t: string, extra?: Partial<IDBEvent>): IDBEvent })
        .fire('success', { oldVersion, newVersion: null });
      this.pendingOpens--;
    });
    return request;
  }

  async databases(): Promise<{ name: string; version: number }[]> {
    return [...this.dbStates.values()]
      .map(db => ({ name: db.name, version: db.version }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  cmp(a: LiveKey, b: LiveKey): number {
    assertValidKey(a);
    assertValidKey(b);
    return compareEncodedKeys(encodeKey(a), encodeKey(b));
  }
}

/**
 * Install the shim on a Happy DOM window before page scripts run.
 * Returns the controller for drain/harvest after execution.
 */
export function installIndexedDB(
  window: unknown,
  snapshot: IndexedDBSnapshot | undefined,
): IndexedDBController {
  const controller = new IndexedDBController(snapshot ?? { databases: [] });
  const win = window as Record<string, unknown>;
  controller.realm = {
    Date: (win.Date as DateConstructor) ?? Date,
    Map: (win.Map as MapConstructor) ?? Map,
    Set: (win.Set as SetConstructor) ?? Set,
    RegExp: (win.RegExp as RegExpConstructor) ?? RegExp,
    Error: (win.Error as ErrorConstructor) ?? Error,
  };
  const factory = {
    open: (name: string, version?: number) => controller.open(name, version),
    deleteDatabase: (name: string) => controller.deleteDatabase(name),
    databases: () => controller.databases(),
    cmp: (a: LiveKey, b: LiveKey) => controller.cmp(a, b),
  };
  try {
    Object.defineProperty(win, 'indexedDB', { value: factory, configurable: true, writable: true });
  } catch {
    win.indexedDB = factory;
  }
  const globals: Record<string, unknown> = {
    IDBKeyRange: IDBKeyRangeShim,
    IDBRequest: IDBRequestShim,
    IDBOpenDBRequest: IDBOpenDBRequestShim,
    IDBDatabase: IDBDatabaseShim,
    IDBTransaction: IDBTransactionShim,
    IDBObjectStore: IDBObjectStoreShim,
    IDBIndex: IDBIndexShim,
    IDBCursor: IDBCursorShim,
    IDBCursorWithValue: IDBCursorShim,
  };
  for (const [name, value] of Object.entries(globals)) {
    if (win[name] === undefined) {
      try { Object.defineProperty(win, name, { value, configurable: true, writable: true }); }
      catch { /* feature-detect globals are best effort */ }
    }
  }
  return controller;
}

/**
 * Hollow v2 browser layer, rebuild phases 1 and 2 (Dec 26, 2026).
 *
 * Profile over Tab over ephemeral page execution. The profile is the
 * durable browser identity (cookie jar, storage partitions, history,
 * downloads shelf, permissions, settings). A tab is the unit of
 * continuity (navigation stack, page state, capability scope, status).
 * Page execution stays the v1 perceive/act pipeline: each tab is backed
 * by a v1 session whose ID equals the tab ID, so v1 behavior, versioning
 * (stateVersion / expectedVersion) and the cookie jar are reused, not
 * forked. v1 endpoints are untouched and keep working.
 *
 * Walls enforced here:
 * - Identity: profiles never share jars, storage, history, or downloads.
 *   Profile and tab IDs are UUID bearer capabilities, like session IDs.
 * - Origin: storage partitions and permissions are keyed by origin.
 * - Capability: per-tab grants, script injection denied by default.
 * - Resource: caps on history, storage, events; SSRF and rate limits
 *   stay in the v1 pipeline and routes.
 *
 * Cookie values are credentials: stored in the profile record, never
 * logged, never returned by any public view.
 */

import { randomUUID } from 'crypto';
import type { StoredCookie, StorageHarvest, LiveConnectionRecord, IndexedDBSnapshot } from './types';
import { sanitizeStorageSnapshot } from './storage';
import { sanitizeJar, mergeCookies } from './cookies';
import { getRedis, redisUsable } from './redis';

// ─── Types ───────────────────────────────────────────────────────────────────

export interface ProfileSettings {
  userAgent?: string;
  locale?: string;
  timezone?: string;
  viewport?: { width: number; height: number };
}

export interface OriginPermissions {
  download?: boolean;
  submit?: boolean;
  clipboard?: boolean;
  notifications?: boolean;
}

export interface HistoryEntry {
  tabId: string;
  url: string;
  title?: string;
  transition: 'navigate' | 'act' | 'back' | 'forward' | 'reload';
  at: number;
}

export interface StoragePartition {
  local: Record<string, string>;
  session: Record<string, string>;
  /** IndexedDB databases for this origin. Values never leave. */
  indexedDB?: IndexedDBSnapshot;
  updatedAt: number;
}

export interface DownloadRecord {
  id: string;
  tabId: string;
  url: string;
  filename?: string;
  contentType?: string;
  bytes?: number;
  sha256?: string;
  /** Quarantine rejection reason, when status is rejected. */
  reason?: string;
  status: 'quarantined' | 'ready' | 'rejected';
  at: number;
}

export interface VaultFileRecord {
  id: string;
  filename: string;
  contentType: string;
  bytes: number;
  sha256: string;
  at: number;
  /** Preserved on constructed File objects; pages display and sort by it. */
  lastModified?: number;
}

/**
 * A file chooser awaiting agent resolution. Checkpointed on the tab
 * so it survives across acts (page execution is ephemeral, the tab
 * is not): click opens it, a later resolve or cancel act closes it.
 */
export interface PendingChooser {
  chooserId: string;
  elementId?: number;
  multiple: boolean;
  accept?: string | null;
  capture?: string | null;
  url: string | null;
  openedAt: number;
  triggerElementId?: number;
  dynamic?: boolean;
}

export interface Profile {
  profileId: string;
  settings: ProfileSettings;
  /** Profile-scoped cookie jar. Values never leave the server. */
  cookies: StoredCookie[];
  /** Origin-partitioned browser storage snapshots (level C store). */
  storage: Record<string, StoragePartition>;
  permissions: Record<string, OriginPermissions>;
  history: HistoryEntry[];
  /** Downloads shelf: metadata records; bytes live under download keys. */
  downloads: DownloadRecord[];
  /** Upload vault metadata; bytes live under vault keys, never returned in lists. */
  files: VaultFileRecord[];
  createdAt: number;
  updatedAt: number;
  version: number;
}

export type TabStatus = 'live' | 'blipping' | 'reconciling';

export interface TabCapabilities {
  navigate: boolean;
  fill: boolean;
  submit: boolean;
  download: boolean;
  /** Attach profile vault files to file inputs. Denied unless granted. */
  upload: boolean;
  /** Script injection into the page. Denied unless explicitly granted. */
  script: boolean;
}

export const DEFAULT_CAPABILITIES: TabCapabilities = {
  navigate: true,
  fill: true,
  submit: true,
  download: false,
  upload: false,
  script: false,
};

export interface TabEvent {
  type: 'status' | 'navigate' | 'capability-denied' | 'created' | 'download' | 'sequence' | 'tab-opened' | 'upload' | 'connection' | 'form-submit' | 'file-chooser-opened' | 'file-chooser-resolved' | 'file-chooser-cancelled';
  detail: string;
  at: number;
  /** Structured event payload, e.g. chooser descriptor on file-chooser-opened. */
  data?: Record<string, unknown>;
}

export interface Tab {
  tabId: string;
  profileId: string;
  /** Tab that opened this one via window.open / target=_blank (phase 3). */
  openerTabId?: string;
  /** Vault file selections by elementId, re-applied at submit time. */
  fileSelections: Record<string, string[]>;
  /** File chooser awaiting resolve or cancel, if one is open. */
  pendingChooser?: PendingChooser | null;
  /** Live connection registry (phase 3): observed and keeper-held wires. */
  liveConnections: LiveConnectionRecord[];
  /** sessionStorage partitions by origin: tab-specific, never profile-shared. */
  sessionStorageByOrigin?: Record<string, Record<string, string>>;
  /** Last known window scroll offsets. */
  scrollState?: { x: number; y: number };
  /** Upload session checkpoints for resumable uploads (phase 3). */
  uploadSessions: {
    id: string; fileId?: string; mechanism: string; route: string;
    status: string; bytesSent: number; requests: number; updatedAt: number;
  }[];
  /** Backing v1 session ID. Equal to tabId by construction. */
  sessionId: string;
  status: TabStatus;
  capabilities: TabCapabilities;
  /** Navigation stack; stackIndex points at the current entry. */
  stack: string[];
  stackIndex: number;
  currentUrl: string | null;
  title?: string;
  /** Form values by elementId. Password values are never stored. */
  formValues: Record<string, { value: string; at: number }>;
  /** Chosen element IDs (level E raw material), newest last, capped. */
  chosenIds: { elementId: number; action: string; url: string | null; at: number }[];
  /** Last stateVersion acknowledged by the backing session checkpoint. */
  stateVersion: number;
  /**
   * Idempotency records for atomic sequences, keyed by caller key.
   * A repeated key replays the recorded outcome instead of executing
   * again, so a blip retry never double-submits.
   */
  idempotency?: Record<string, {
    at: number;
    stateVersion: number;
    finalUrl: string | null;
    payload: Record<string, unknown>;
  }>;
  events: TabEvent[];
  createdAt: number;
  updatedAt: number;
}

export class CapabilityDeniedError extends Error {
  readonly code = 'capability_denied';
  constructor(readonly capability: keyof TabCapabilities) {
    super(`Tab capability denied: ${capability}. Grant it on the tab to allow this action.`);
    this.name = 'CapabilityDeniedError';
  }
}

// ─── Store ───────────────────────────────────────────────────────────────────

const PROFILE_TTL = parseInt(process.env.HOLLOW_PROFILE_TTL_SECONDS ?? `${30 * 24 * 3600}`, 10);
const TAB_TTL = parseInt(process.env.HOLLOW_TAB_TTL_SECONDS ?? `${7 * 24 * 3600}`, 10);
const MAX_HISTORY = 500;
const MAX_EVENTS = 50;
const MAX_CHOSEN = 100;
const MAX_STORAGE_KEYS = 200;
const MAX_STORAGE_VALUE_BYTES = 8192;

const g = global as typeof globalThis & { __hollowBrowserMem?: Map<string, string> };
if (!g.__hollowBrowserMem) g.__hollowBrowserMem = new Map<string, string>();
const mem = g.__hollowBrowserMem;

async function storeGet(key: string): Promise<string | null> {
  if (!redisUsable()) return mem.get(key) ?? null;
  try {
    const v = await getRedis().get<string>(key);
    if (v) return typeof v === 'string' ? v : JSON.stringify(v);
    return mem.get(key) ?? null;
  } catch {
    return mem.get(key) ?? null;
  }
}

async function storeSet(key: string, value: string, ttl: number): Promise<void> {
  mem.set(key, value);
  if (!redisUsable()) return;
  await getRedis().set(key, value, { ex: ttl });
}

async function storeDelete(key: string): Promise<void> {
  mem.delete(key);
  if (!redisUsable()) return;
  try { await getRedis().del(key); } catch { /* mem copy already gone */ }
}

async function storeKeys(pattern: string): Promise<string[]> {
  const prefix = pattern.replace(/\*$/, '');
  const fromMem = [...mem.keys()].filter(k => k.startsWith(prefix));
  if (!redisUsable()) return fromMem;
  try {
    const fromRedis = await getRedis().keys(pattern);
    return [...new Set([...fromRedis, ...fromMem])];
  } catch {
    return fromMem;
  }
}

// ─── Atomic claim / lock primitives ─────────────────────────────────────────
// SET NX semantics: Redis Lua in production, synchronous Map check in
// memory mode (single-threaded, so check-and-set cannot interleave).
const memClaims = new Map<string, { value: string; expires: number }>();
const CLAIM_LUA = `if redis.call('GET', KEYS[1]) then return 0 end
redis.call('SET', KEYS[1], ARGV[1], 'EX', tonumber(ARGV[2])) return 1`;
const RELEASE_LUA = `if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0`;

export async function storeClaim(key: string, value: string, ttlSec: number): Promise<boolean> {
  const now = Date.now();
  const existing = memClaims.get(key);
  if (existing && existing.expires > now) return false;
  if (!redisUsable()) { memClaims.set(key, { value, expires: now + ttlSec * 1000 }); return true; }
  try {
    const r = await getRedis().eval(CLAIM_LUA, [key], [value, ttlSec]);
    if (Number(r) === 1) { memClaims.set(key, { value, expires: now + ttlSec * 1000 }); return true; }
    return false;
  } catch { memClaims.set(key, { value, expires: now + ttlSec * 1000 }); return true; }
}
export async function storeClaimGet(key: string): Promise<string | null> {
  const c = memClaims.get(key);
  if (c && c.expires > Date.now()) return c.value;
  if (!redisUsable()) return null;
  try { const v = await getRedis().get<string>(key); return typeof v === 'string' ? v : v ? JSON.stringify(v) : null; }
  catch { return null; }
}
export async function storeClaimSet(key: string, value: string, ttlSec: number): Promise<void> {
  memClaims.set(key, { value, expires: Date.now() + ttlSec * 1000 });
  if (redisUsable()) { try { await getRedis().set(key, value, { ex: ttlSec }); } catch { /* mem holds */ } }
}
export async function storeClaimRelease(key: string, token: string): Promise<void> {
  const c = memClaims.get(key);
  if (c && c.value.includes(token)) memClaims.delete(key);
  if (redisUsable()) { try { await getRedis().eval(RELEASE_LUA, [key], [token]); } catch { /* ttl cleans */ } }
}

/** Per-key async mutex (cross-instance via claim, reentrant in-process). */
const heldLocks = new Map<string, number>();
export async function withStoreLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  if ((heldLocks.get(key) ?? 0) > 0) { heldLocks.set(key, heldLocks.get(key)! + 1);
    try { return await fn(); } finally { heldLocks.set(key, heldLocks.get(key)! - 1); } }
  const token = randomUUID();
  const deadline = Date.now() + 10_000;
  while (!(await storeClaim(`hollow:lock:${key}`, token, 15))) {
    if (Date.now() > deadline) break; // proceed rather than hang a request
    await new Promise(r => setTimeout(r, 25));
  }
  heldLocks.set(key, 1);
  try { return await fn(); }
  finally { heldLocks.delete(key); await storeClaimRelease(`hollow:lock:${key}`, token); }
}

const profileKey = (id: string) => `hollow:v2:profile:${id}`;
const tabKey = (id: string) => `hollow:v2:tab:${id}`;

// ─── Profiles ────────────────────────────────────────────────────────────────

export function validateSettings(input: unknown): ProfileSettings {
  if (!input || typeof input !== 'object') return {};
  const s = input as Record<string, unknown>;
  const out: ProfileSettings = {};
  if (typeof s.userAgent === 'string' && s.userAgent.length <= 512) out.userAgent = s.userAgent;
  if (typeof s.locale === 'string' && /^[a-zA-Z-]{2,35}$/.test(s.locale)) out.locale = s.locale;
  if (typeof s.timezone === 'string' && s.timezone.length <= 64) out.timezone = s.timezone;
  const vp = s.viewport as { width?: unknown; height?: unknown } | undefined;
  if (vp && Number.isFinite(vp.width) && Number.isFinite(vp.height)) {
    const width = Math.round(vp.width as number);
    const height = Math.round(vp.height as number);
    if (width >= 240 && width <= 7680 && height >= 240 && height <= 7680) {
      out.viewport = { width, height };
    }
  }
  return out;
}

export async function createProfile(settings?: unknown): Promise<Profile> {
  const now = Date.now();
  const profile: Profile = {
    profileId: randomUUID(),
    settings: validateSettings(settings),
    cookies: [],
    storage: {},
    permissions: {},
    history: [],
    downloads: [],
    files: [],
    createdAt: now,
    updatedAt: now,
    version: 1,
  };
  await saveProfile(profile);
  return profile;
}

export async function getProfile(profileId: string): Promise<Profile | null> {
  const raw = await storeGet(profileKey(profileId));
  if (!raw) return null;
  try {
    const p = JSON.parse(raw) as Profile;
    p.cookies = sanitizeJar(p.cookies);
    p.storage ??= {};
    p.permissions ??= {};
    p.history ??= [];
    p.downloads ??= [];
    p.files ??= [];
    return p;
  } catch {
    return null;
  }
}

export async function saveProfile(profile: Profile): Promise<void> {
  await withStoreLock(profileKey(profile.profileId), async () => {
    // Merge with the stored record so two tabs updating the same
    // profile concurrently do not overwrite each other whole-record.
    const raw = await storeGet(profileKey(profile.profileId));
    if (raw) {
      try {
        const stored = JSON.parse(raw) as Profile;
        if ((stored.version ?? 0) >= (profile.version ?? 0)) {
          profile.cookies = mergeCookies(sanitizeJar(stored.cookies ?? []), sanitizeJar(profile.cookies), 'https://merge.invalid/');
          for (const [origin, part] of Object.entries(stored.storage ?? {})) {
            const mine = profile.storage[origin];
            if (!mine || (part.updatedAt ?? 0) > (mine.updatedAt ?? 0)) profile.storage[origin] = part;
            else if (mine && !mine.indexedDB && part.indexedDB) mine.indexedDB = part.indexedDB;
          }
          const histKey = (h: HistoryEntry) => `${h.tabId}|${h.url}|${h.at}`;
          const seen = new Set(profile.history.map(histKey));
          for (const h of stored.history ?? []) if (!seen.has(histKey(h))) profile.history.push(h);
          profile.history.sort((a, b) => a.at - b.at);
          for (const d of stored.downloads ?? []) if (!profile.downloads.some(x => x.id === d.id)) profile.downloads.push(d);
          for (const f of stored.files ?? []) if (!profile.files.some(x => x.id === f.id)) profile.files.push(f);
          profile.permissions = { ...(stored.permissions ?? {}), ...profile.permissions };
          profile.version = Math.max(profile.version ?? 0, stored.version ?? 0);
        }
      } catch { /* corrupt stored record: overwrite */ }
    }
    profile.updatedAt = Date.now();
    profile.version = (profile.version ?? 0) + 1;
    profile.cookies = sanitizeJar(profile.cookies);
    if (profile.history.length > MAX_HISTORY) profile.history = profile.history.slice(-MAX_HISTORY);
    await storeSet(profileKey(profile.profileId), JSON.stringify(profile), PROFILE_TTL);
  });
}

/** Merge a session jar back into the profile jar after a tab action. */
export async function syncJarIntoProfile(
  profile: Profile,
  sessionCookies: StoredCookie[] | undefined,
  url: string,
): Promise<Profile> {
  if (sessionCookies && sessionCookies.length > 0) {
    profile.cookies = mergeCookies(sanitizeJar(profile.cookies), sanitizeJar(sessionCookies), url);
  }
  await saveProfile(profile);
  return profile;
}

export function appendHistory(profile: Profile, entry: HistoryEntry): void {
  const last = profile.history[profile.history.length - 1];
  if (last && last.tabId === entry.tabId && last.url === entry.url && entry.transition === 'reload') return;
  profile.history.push(entry);
  if (profile.history.length > MAX_HISTORY) {
    profile.history = profile.history.slice(-MAX_HISTORY);
  }
}

/** Public profile view. Cookie values and storage values never leave. */
export function publicProfile(p: Profile) {
  return {
    profileId: p.profileId,
    settings: p.settings,
    permissions: p.permissions,
    cookieCount: p.cookies.length,
    cookieDomains: [...new Set(p.cookies.map(c => c.domain))].sort(),
    storageOrigins: Object.keys(p.storage).sort(),
    indexedDB: {
      origins: Object.values(p.storage).filter(part => part.indexedDB?.databases.length).length,
      databases: Object.values(p.storage)
        .reduce((n, part) => n + (part.indexedDB?.databases.length ?? 0), 0),
      records: Object.values(p.storage).reduce((n, part) => n +
        (part.indexedDB?.databases.reduce((m, db) => m +
          db.stores.reduce((k, store) => k + store.records.length, 0), 0) ?? 0), 0),
    },
    historyCount: p.history.length,
    downloadCount: p.downloads.length,
    fileCount: p.files.length,
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
    version: p.version,
  };
}

// ─── Storage partitions (level C store) ──────────────────────────────────────

export function normalizeOrigin(input: string): string | null {
  try {
    const u = new URL(input);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.origin;
  } catch {
    return null;
  }
}

function sanitizeStorageRecord(input: unknown): Record<string, string> | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const entries = Object.entries(input as Record<string, unknown>);
  if (entries.length > MAX_STORAGE_KEYS) return null;
  const out: Record<string, string> = {};
  for (const [k, v] of entries) {
    if (typeof v !== 'string') return null;
    if (k.length > 512 || Buffer.byteLength(v, 'utf8') > MAX_STORAGE_VALUE_BYTES) return null;
    out[k] = v;
  }
  return out;
}

/**
 * Store a localStorage/sessionStorage snapshot under its origin partition.
 * Phase 2 injects the partition into the page before scripts run and
 * harvests it back after tab perceive/act (see tab-runtime).
 */
export async function setStoragePartition(
  profile: Profile,
  originInput: string,
  local: unknown,
  session: unknown,
): Promise<StoragePartition | null> {
  const origin = normalizeOrigin(originInput);
  if (!origin) return null;
  const localRec = sanitizeStorageRecord(local ?? {});
  const sessionRec = sanitizeStorageRecord(session ?? {});
  if (!localRec || !sessionRec) return null;
  const partition: StoragePartition = {
    local: localRec, session: sessionRec,
    // Setting web storage must not wipe the origin's databases.
    indexedDB: profile.storage[origin]?.indexedDB,
    updatedAt: Date.now(),
  };
  profile.storage[origin] = partition;
  await saveProfile(profile);
  return partition;
}

export function getStoragePartition(profile: Profile, originInput: string): StoragePartition | null {
  const origin = normalizeOrigin(originInput);
  if (!origin) return null;
  return profile.storage[origin] ?? null;
}

/** Apply a harvested storage snapshot to its origin partition. */
export function applyStorageHarvest(profile: Profile, harvest: StorageHarvest): void {
  const origin = normalizeOrigin(harvest.origin);
  if (!origin) return;
  const snap = sanitizeStorageSnapshot(harvest);
  profile.storage[origin] = {
    local: snap.local,
    // sessionStorage is tab-scoped (Tab.sessionStorageByOrigin);
    // never write it into the shared profile partition.
    session: profile.storage[origin]?.session ?? {},
    indexedDB: snap.indexedDB,
    updatedAt: Date.now(),
  };
}

// ─── Downloads shelf ─────────────────────────────────────────────────────────

const MAX_DOWNLOADS = 100;
const downloadKey = (profileId: string, downloadId: string) =>
  `hollow:v2:download:${profileId}:${downloadId}`;

/**
 * Record a download on the profile shelf. Accepted bytes are stored
 * under a reference key with the profile TTL; rejected downloads keep
 * metadata only. The agent gets the record, never a raw path.
 */
export async function recordDownload(
  profile: Profile,
  record: DownloadRecord,
  bytes?: Buffer,
): Promise<DownloadRecord> {
  if (record.status === 'ready' && bytes && bytes.length > 0) {
    await storeSet(downloadKey(profile.profileId, record.id), bytes.toString('base64'), PROFILE_TTL);
  }
  profile.downloads.push(record);
  if (profile.downloads.length > MAX_DOWNLOADS) {
    profile.downloads = profile.downloads.slice(-MAX_DOWNLOADS);
  }
  await saveProfile(profile);
  return record;
}

/** Internal: fetch quarantined bytes by reference. No public route. */
export async function getDownloadBytes(profileId: string, downloadId: string): Promise<Buffer | null> {
  const raw = await storeGet(downloadKey(profileId, downloadId));
  return raw ? Buffer.from(raw, 'base64') : null;
}

// ─── Upload vault (phase 3) ──────────────────────────────────────────────────

const MAX_VAULT_FILES = 50;
const vaultKey = (profileId: string, fileId: string) =>
  `hollow:v2:file:${profileId}:${fileId}`;

/** Store an uploaded vault file. Bytes by reference, metadata on profile. */
export async function recordVaultFile(
  profile: Profile,
  record: VaultFileRecord,
  bytes: Buffer,
): Promise<VaultFileRecord> {
  await storeSet(vaultKey(profile.profileId, record.id), bytes.toString('base64'), PROFILE_TTL);
  profile.files.push(record);
  if (profile.files.length > MAX_VAULT_FILES) {
    profile.files = profile.files.slice(-MAX_VAULT_FILES);
  }
  await saveProfile(profile);
  return record;
}

export async function getVaultFileBytes(profileId: string, fileId: string): Promise<Buffer | null> {
  const raw = await storeGet(vaultKey(profileId, fileId));
  return raw ? Buffer.from(raw, 'base64') : null;
}

// ─── Tabs ────────────────────────────────────────────────────────────────────

export function sanitizeCapabilities(input: unknown): TabCapabilities {
  const caps = { ...DEFAULT_CAPABILITIES };
  if (input && typeof input === 'object') {
    const c = input as Record<string, unknown>;
    for (const k of Object.keys(caps) as (keyof TabCapabilities)[]) {
      if (typeof c[k] === 'boolean') caps[k] = c[k] as boolean;
    }
  }
  return caps;
}

export async function createTab(
  profileId: string,
  opts?: { url?: string; capabilities?: unknown; openerTabId?: string },
): Promise<Tab> {
  const now = Date.now();
  const tabId = randomUUID();
  const tab: Tab = {
    tabId,
    profileId,
    ...(opts?.openerTabId ? { openerTabId: opts.openerTabId } : {}),
    fileSelections: {},
    liveConnections: [],
    uploadSessions: [],
    sessionId: tabId,
    status: 'live',
    capabilities: sanitizeCapabilities(opts?.capabilities),
    stack: opts?.url ? [opts.url] : [],
    stackIndex: opts?.url ? 0 : -1,
    currentUrl: opts?.url ?? null,
    formValues: {},
    chosenIds: [],
    stateVersion: 0,
    idempotency: {},
    events: [{ type: 'created', detail: opts?.url ?? 'about:blank', at: now }],
    createdAt: now,
    updatedAt: now,
  };
  await saveTab(tab);
  return tab;
}

export async function getTab(tabId: string): Promise<Tab | null> {
  const raw = await storeGet(tabKey(tabId));
  if (!raw) return null;
  try {
    const tab = JSON.parse(raw) as Tab;
    tab.idempotency ??= {};
    tab.formValues ??= {};
    tab.chosenIds ??= [];
    tab.events ??= [];
    // Migrate single-file selections (string) to arrays.
    tab.fileSelections = Object.fromEntries(
      Object.entries(tab.fileSelections ?? {}).map(([k, v]) =>
        [k, Array.isArray(v) ? v : [v as unknown as string]]),
    );
    tab.pendingChooser ??= null;
    tab.liveConnections ??= [];
    tab.uploadSessions ??= [];
    tab.sessionStorageByOrigin ??= {};
    tab.capabilities = { ...DEFAULT_CAPABILITIES, ...tab.capabilities };
    return tab;
  } catch {
    return null;
  }
}

export async function saveTab(tab: Tab): Promise<void> {
  await withStoreLock(tabKey(tab.tabId), async () => {
    const raw = await storeGet(tabKey(tab.tabId));
    if (raw) {
      try {
        const stored = JSON.parse(raw) as Tab;
        tab.idempotency = { ...(stored.idempotency ?? {}), ...(tab.idempotency ?? {}) };
        tab.formValues = { ...(stored.formValues ?? {}), ...(tab.formValues ?? {}) };
        tab.sessionStorageByOrigin = { ...(stored.sessionStorageByOrigin ?? {}), ...(tab.sessionStorageByOrigin ?? {}) };
        const evKey = (e: TabEvent) => `${e.type}|${e.detail}|${e.at}`;
        const seen = new Set(tab.events.map(evKey));
        for (const e of stored.events ?? []) if (!seen.has(evKey(e))) tab.events.push(e);
        tab.events.sort((a, b) => a.at - b.at);
      } catch { /* overwrite corrupt */ }
    }
    tab.updatedAt = Date.now();
    if (tab.events.length > MAX_EVENTS) tab.events = tab.events.slice(-MAX_EVENTS);
    if (tab.chosenIds.length > MAX_CHOSEN) tab.chosenIds = tab.chosenIds.slice(-MAX_CHOSEN);
    const idemKeys = Object.keys(tab.idempotency ?? {});
    if (idemKeys.length > 20) {
      for (const k of idemKeys.slice(0, idemKeys.length - 20)) delete tab.idempotency![k];
    }
    await storeSet(tabKey(tab.tabId), JSON.stringify(tab), TAB_TTL);
  });
}

export async function deleteTab(tabId: string): Promise<void> {
  await storeDelete(tabKey(tabId));
}

export async function listTabs(profileId: string): Promise<Tab[]> {
  const keys = await storeKeys('hollow:v2:tab:*');
  const tabs: Tab[] = [];
  for (const k of keys.slice(0, 500)) {
    const raw = await storeGet(k);
    if (!raw) continue;
    try {
      const t = JSON.parse(raw) as Tab;
      if (t.profileId === profileId) tabs.push(t);
    } catch { /* skip corrupt */ }
  }
  return tabs.sort((a, b) => b.updatedAt - a.updatedAt);
}

export function publicTab(t: Tab) {
  return {
    tabId: t.tabId,
    profileId: t.profileId,
    sessionId: `sess:${t.sessionId}`,
    status: t.status,
    capabilities: t.capabilities,
    currentUrl: t.currentUrl,
    title: t.title ?? null,
    stack: t.stack,
    stackIndex: t.stackIndex,
    canGoBack: t.stackIndex > 0,
    canGoForward: t.stackIndex >= 0 && t.stackIndex < t.stack.length - 1,
    formValues: t.formValues,
    openerTabId: t.openerTabId ?? null,
    fileSelections: t.fileSelections ?? {},
    pendingChooser: t.pendingChooser ?? null,
    liveConnections: t.liveConnections ?? [],
    scrollState: t.scrollState ?? null,
    uploadSessions: t.uploadSessions ?? [],
    chosenIds: t.chosenIds,
    stateVersion: t.stateVersion,
    events: t.events,
    createdAt: t.createdAt,
    updatedAt: t.updatedAt,
  };
}

// ─── Capability wall ─────────────────────────────────────────────────────────

export function assertCapability(tab: Tab, capability: keyof TabCapabilities): void {
  if (!tab.capabilities[capability]) throw new CapabilityDeniedError(capability);
}

/** Map an act action type to the capability it requires. */
export function capabilityForAction(actionType: string): keyof TabCapabilities | null {
  switch (actionType) {
    case 'navigate': case 'back': case 'forward': return 'navigate';
    case 'fill': return 'fill';
    case 'click': case 'select': case 'scroll': case 'hover': case 'key': return 'submit';
    case 'download': return 'download';
    case 'set-file': case 'upload': case 'drop-file': case 'chooser-resolve': return 'upload';
    // Cancelling an open chooser completes the click that opened it;
    // it attaches nothing, so the submit grant (default on) covers it.
    case 'chooser-cancel': return 'submit';
    case 'submit': return 'submit';
    case 'script': case 'evaluate': return 'script';
    default: return null;
  }
}

// ─── Navigation stack ────────────────────────────────────────────────────────

/** Record a navigation on the tab. Returns the history transition. */
export function recordNavigation(
  tab: Tab,
  url: string,
  title?: string,
): HistoryEntry['transition'] {
  let transition: HistoryEntry['transition'] = 'navigate';
  if (tab.currentUrl === url && tab.events.some(e => e.type === 'navigate')) {
    transition = 'reload';
  } else if (tab.stackIndex > 0 && tab.stack[tab.stackIndex - 1] === url) {
    tab.stackIndex -= 1;
    transition = 'back';
  } else if (tab.stackIndex < tab.stack.length - 1 && tab.stack[tab.stackIndex + 1] === url) {
    tab.stackIndex += 1;
    transition = 'forward';
  } else {
    tab.stack = tab.stack.slice(0, tab.stackIndex + 1);
    tab.stack.push(url);
    tab.stackIndex = tab.stack.length - 1;
  }
  tab.currentUrl = url;
  if (title) tab.title = title;
  tab.events.push({ type: 'navigate', detail: url, at: Date.now() });
  return transition;
}

// ─── Blip handler stub ───────────────────────────────────────────────────────

/**
 * Tab status lifecycle. Phases 1 and 2 ship the state machine and event log;
 * the keeper tier that holds live sockets and drives these transitions
 * from real disconnects is phase 3. Until then transitions are
 * driven explicitly (PATCH /api/v2/tabs/:id) so agents can build against
 * the contract: live -> blipping -> reconciling -> live. A blip that
 * recovers without state change may go blipping -> live directly.
 */
const STATUS_TRANSITIONS: Record<TabStatus, TabStatus[]> = {
  live: ['blipping'],
  blipping: ['reconciling', 'live'],
  reconciling: ['live', 'blipping'],
};

export function transitionStatus(tab: Tab, to: TabStatus): boolean {
  if (tab.status === to) return true;
  if (!STATUS_TRANSITIONS[tab.status].includes(to)) return false;
  tab.events.push({ type: 'status', detail: `${tab.status} -> ${to}`, at: Date.now() });
  tab.status = to;
  return true;
}

/**
 * Unified capability enforcement: a v2 tab's backing session ID equals
 * its tab ID, so v1 dispatchers must enforce the same grants. If the
 * session belongs to a tab, every action needs its capability; plain
 * v1 sessions (no tab) keep v1 behavior.
 */
export async function assertSessionCapabilities(
  sessionId: string, actionTypes: string[],
): Promise<void> {
  const id = sessionId.replace(/^sess:/, '');
  const tab = await getTab(id);
  if (!tab) return;
  for (const t of actionTypes) {
    const cap = capabilityForAction(t);
    if (cap) assertCapability(tab, cap);
  }
}

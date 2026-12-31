/**
 * V2 tab runtime: perceive and act for a tab, reusing the v1 pipeline.
 *
 * Before each action the profile cookie jar and the target origin
 * storage partition are merged in; after, session jar and harvested
 * storage merge back into the profile. That is what makes jar and
 * storage profile-scoped in v2 while v1 sessions keep isolated state.
 * Profile settings (UA, locale, timezone, viewport) flow into fetch
 * headers and page execution. Tab navigation stack, history, form
 * values, chosen IDs, downloads, and stateVersion update from outcomes.
 */

import { randomUUID } from 'crypto';
import { perceive } from './pipeline';
import { performAct, performActSequence, reconstructSession, actionFileIds, type ActMeta } from './act';
import { loadSession } from './session';
import { buildDOM } from './dom';
import { fetchDownload } from './downloads';
import { mergeCookies, sanitizeJar } from './cookies';
import {
  type Profile, type Tab, type DownloadRecord, assertCapability,
  capabilityForAction, recordNavigation, appendHistory, saveTab,
  syncJarIntoProfile, getStoragePartition, applyStorageHarvest,
  recordDownload, CapabilityDeniedError, createTab, publicTab,
  storeClaim, storeClaimGet, storeClaimSet, storeClaimRelease, normalizeOrigin,
  getVaultFileBytes, type PendingChooser,
} from './browser';
import type {
  ActAction, HollowPerceiveResult, LiveConnectionRecord, PopupRecord,
  StorageHarvest, StorageSnapshot,
} from './types';
import type { VaultFile } from './act';

function titleFromHtml(html: string | undefined): string | undefined {
  if (!html) return undefined;
  const m = /<title[^>]*>([^<]{1,300})<\/title>/i.exec(html);
  return m ? m[1].trim() : undefined;
}

function partitionFor(profile: Profile, url: string, tab?: Tab): StorageSnapshot {
  const part = getStoragePartition(profile, url);
  const origin = normalizeOrigin(url);
  const tabSession = tab && origin ? tab.sessionStorageByOrigin?.[origin] : undefined;
  return part || tabSession
    ? {
        local: { ...(part?.local ?? {}) },
        // sessionStorage is per-tab; profile partition session is legacy only.
        session: { ...(tabSession ?? {}) },
        indexedDB: part?.indexedDB
          ? JSON.parse(JSON.stringify(part?.indexedDB ?? { databases: [] })) as StorageSnapshot['indexedDB']
          : { databases: [] },
      }
    : { local: {}, session: {}, indexedDB: { databases: [] } };
}

async function afterAction(
  profile: Profile,
  tab: Tab,
  finalUrl: string,
  stateVersion: number,
  transitionHint: 'navigate' | 'act',
  harvests: StorageHarvest[] = [],
): Promise<void> {
  const session = await loadSession(tab.sessionId);
  const url = session?.url ?? finalUrl;
  const title = titleFromHtml(session?.html);
  const transition = recordNavigation(tab, url, title);
  tab.stateVersion = stateVersion;
  if (tab.status === 'reconciling') tab.status = 'live';
  appendHistory(profile, {
    tabId: tab.tabId,
    url,
    title,
    transition: transition === 'reload' && transitionHint === 'act' ? 'act' : transition,
    at: Date.now(),
  });
  for (const harvest of harvests) {
    applyStorageHarvest(profile, harvest);
    const origin = normalizeOrigin(harvest.origin);
    if (origin) {
      tab.sessionStorageByOrigin ??= {};
      tab.sessionStorageByOrigin[origin] = { ...harvest.session };
    }
  }
  await syncJarIntoProfile(profile, session?.cookies, url);
  await saveTab(tab);
}


/**
 * Pop-ups become tabs (phase 3): same profile, opener recorded,
 * capabilities inherited, tab-opened event on both tabs. The agent
 * perceives and acts in the pop-up tab like any other, which is how
 * OAuth and checkout windows become workable instead of silent.
 */
async function spawnPopupTabs(
  profile: Profile, opener: Tab, popups: PopupRecord[] | undefined,
): Promise<ReturnType<typeof publicTab>[]> {
  if (!popups?.length) return [];
  const opened: ReturnType<typeof publicTab>[] = [];
  const seen = new Set<string>();
  for (const popup of popups) {
    if (!popup.url || popup.url === 'about:blank' || seen.has(popup.url)) continue;
    seen.add(popup.url);
    const child = await createTab(profile.profileId, {
      url: popup.url,
      capabilities: opener.capabilities,
      openerTabId: opener.tabId,
    });
    child.events.push({
      type: 'tab-opened',
      detail: `opened by tab ${opener.tabId} via ${popup.via}: ${popup.url}`,
      at: Date.now(),
    });
    await saveTab(child);
    opener.events.push({
      type: 'tab-opened',
      detail: `opened tab ${child.tabId} via ${popup.via}: ${popup.url}`,
      at: Date.now(),
    });
    opened.push(publicTab(child));
  }
  if (opened.length) await saveTab(opener);
  return opened;
}

/** Register page-observed live connections on the tab (dedupe by URL). */
function registerObservedConnections(tab: Tab, observed: LiveConnectionRecord[] | undefined): void {
  if (!observed?.length) return;
  tab.liveConnections ??= [];
  for (const conn of observed) {
    if (tab.liveConnections.some(c => c.url === conn.url && c.kind === conn.kind)) continue;
    tab.liveConnections.push(conn);
    tab.events.push({
      type: 'connection',
      detail: `observed ${conn.kind} ${conn.url} (register via POST connections to hold the wire)`,
      at: Date.now(),
    });
  }
  if (tab.liveConnections.length > 50) {
    tab.liveConnections = tab.liveConnections.slice(-50);
  }
}

/** Resolve vault files for set-file actions and prior selections. */
async function resolveVaultFiles(
  profile: Profile, tab: Tab, actions: TabAction[],
  journalFileIds: string[] = [],
): Promise<Record<string, VaultFile>> {
  const wanted = new Set<string>(journalFileIds);
  for (const action of actions) {
    if (['set-file', 'upload', 'drop-file', 'chooser-resolve'].includes(action.type)) {
      for (const fileId of actionFileIds(action as ActAction)) wanted.add(fileId);
    }
  }
  for (const fileIds of Object.values(tab.fileSelections ?? {})) {
    for (const fileId of fileIds) wanted.add(fileId);
  }
  const files: Record<string, VaultFile> = {};
  for (const fileId of wanted) {
    const record = profile.files.find(f => f.id === fileId);
    if (!record) continue;
    const bytes = await getVaultFileBytes(profile.profileId, fileId);
    if (bytes) {
      files[fileId] = {
        filename: record.filename, contentType: record.contentType, bytes,
        lastModified: record.lastModified ?? record.at,
      };
    }
  }
  return files;
}

export async function tabPerceive(
  profile: Profile,
  tab: Tab,
  opts: { url?: string; expectedVersion?: number; includeDomDelta?: boolean; reconstruct?: boolean },
): Promise<HollowPerceiveResult & { openedTabs?: ReturnType<typeof publicTab>[] }> {
  if (opts.reconstruct === true && !opts.url) {
    const session = await loadSession(tab.sessionId);
    const outcome = await reconstructSession(tab.sessionId, opts.expectedVersion, {
      settings: profile.settings,
      storage: partitionFor(profile, session?.url ?? tab.currentUrl ?? '', tab),
      storageForUrl: (url) => partitionFor(profile, url, tab),
      files: await resolveVaultFiles(profile, tab, [],
        (session?.journal?.entries ?? []).flatMap(e => e.action.fileIds ?? [])),
      fileSelections: tab.fileSelections,
      keeperKey: `profile:${profile.profileId}:tab:${tab.tabId}`,
    });
    if (outcome.status !== 200) {
      throw Object.assign(
        new Error(String(outcome.payload.error ?? 'Reconstruction failed')),
        { status: outcome.status });
    }
    const stateVersion = typeof outcome.payload.stateVersion === 'number'
      ? outcome.payload.stateVersion : tab.stateVersion;
    await afterAction(profile, tab, tab.currentUrl ?? '', stateVersion, 'act',
      outcome.storageHarvests ?? []);
    return outcome.payload as unknown as HollowPerceiveResult;
  }
  const url = opts.url ?? tab.currentUrl ?? undefined;
  if (!url) {
    throw Object.assign(new Error('Tab has no current URL. Pass `url` to navigate.'), { status: 400 });
  }
  if (opts.url && opts.url !== tab.currentUrl) assertCapability(tab, 'navigate');
  const result = await perceive({
    url,
    sessionId: tab.sessionId,
    cookies: profile.cookies,
    expectedVersion: opts.expectedVersion,
    includeDomDelta: opts.includeDomDelta,
    settings: profile.settings,
    storage: partitionFor(profile, url, tab),
  });
  const { storage, domDelta, ...rest } = result;
  const publicRest = { ...rest, ...(domDelta ? { domDelta } : {}) };
  if (opts.url && opts.url !== tab.currentUrl && tab.pendingChooser) {
    tab.pendingChooser = null;
  }
  registerObservedConnections(tab, result.liveConnections);
  if (result.scrollState) tab.scrollState = result.scrollState;
  await afterAction(profile, tab, url, result.stateVersion, 'navigate', storage ? [storage] : []);
  const openedTabs = await spawnPopupTabs(profile, tab, result.popups);
  return {
    ...(publicRest as HollowPerceiveResult),
    ...(openedTabs.length ? { openedTabs } : {}),
  };
}

export interface TabActOutcome {
  status: number;
  payload: Record<string, unknown>;
}

type TabAction = Omit<ActAction, 'type'> & {
  type: string;
  fileId?: string;
  /** Sequence only: reselect the tab's last chosen element ID. */
  useChosenId?: boolean;
};

function recordActionState(tab: Tab, actions: TabAction[], metas: ActMeta[]): void {
  actions.forEach((action, i) => {
    const meta = metas[i];
    if (action.type === 'fill' && action.elementId !== undefined && action.value !== undefined) {
      if (meta?.inputType !== 'password') {
        tab.formValues[String(action.elementId)] = { value: action.value, at: Date.now() };
      }
    }
    if (['set-file', 'upload', 'chooser-resolve'].includes(action.type)) {
      const elementId = meta?.elementId ?? action.elementId;
      const fileIds = actionFileIds(action as ActAction);
      if (elementId !== undefined) {
        tab.fileSelections ??= {};
        if (fileIds.length === 0) {
          delete tab.fileSelections[String(elementId)];
          tab.events.push({
            type: 'upload',
            detail: `file selection cleared on element #${elementId}`,
            at: Date.now(),
          });
        } else {
          tab.fileSelections[String(elementId)] = fileIds;
          tab.events.push({
            type: 'upload',
            detail: `vault file(s) ${fileIds.join(', ')} attached to element #${elementId}`,
            at: Date.now(),
          });
        }
      }
    }
    if ((action.type === 'click' || action.type === 'select') && action.elementId !== undefined) {
      tab.chosenIds.push({
        elementId: action.elementId,
        action: action.type,
        url: tab.currentUrl,
        at: Date.now(),
      });
    }
  });
}

async function assertTabCapability(profile: Profile, tab: Tab, actionType: string): Promise<void> {
  const capability = capabilityForAction(actionType);
  if (!capability) {
    throw Object.assign(new Error(`Unknown action type: ${actionType}`), { status: 400 });
  }
  try {
    assertCapability(tab, capability);
  } catch (err) {
    if (err instanceof CapabilityDeniedError) {
      tab.events.push({ type: 'capability-denied', detail: capability, at: Date.now() });
      await saveTab(tab);
    }
    throw err;
  }
  void profile;
}

/** Capture a download onto the profile shelf. Capability pre-checked. */
async function captureDownload(
  profile: Profile,
  tab: Tab,
  url: string,
): Promise<{ record: DownloadRecord } | { error: TabActOutcome }> {
  let origin: string | null = null;
  try { origin = new URL(url).origin; } catch { /* fetchDownload reports */ }
  if (origin && profile.permissions[origin]?.download === false) {
    return {
      error: {
        status: 403,
        payload: {
          error: `Downloads are denied by profile permission for ${origin}`,
          code: 'download_permission_denied',
        },
      },
    };
  }
  let fetched;
  try {
    fetched = await fetchDownload(url, profile.cookies, profile.settings);
  } catch (err) {
    return {
      error: {
        status: 502,
        payload: {
          error: err instanceof Error ? err.message : 'Download fetch failed',
          code: 'download_failed',
          ...((err as { reason?: string })?.reason ? { reason: (err as { reason?: string }).reason } : {}),
        },
      },
    };
  }
  profile.cookies = mergeCookies(sanitizeJar(profile.cookies), sanitizeJar(fetched.cookies), fetched.finalUrl);
  const record: DownloadRecord = {
    id: randomUUID(),
    tabId: tab.tabId,
    url: fetched.finalUrl,
    filename: fetched.filename,
    contentType: fetched.verdict.sniffedType ?? fetched.contentType,
    bytes: fetched.bytes.length,
    sha256: fetched.sha256,
    ...(fetched.verdict.accepted ? {} : { reason: fetched.verdict.reason }),
    status: fetched.verdict.accepted ? 'ready' : 'rejected',
    at: Date.now(),
  };
  await recordDownload(profile, record, fetched.verdict.accepted ? fetched.bytes : undefined);
  tab.events.push({
    type: 'download',
    detail: `${record.status} ${record.filename ?? record.id} ${record.bytes ?? 0}B`,
    at: Date.now(),
  });
  await saveTab(tab);
  return { record };
}

async function resolveElementHref(tab: Tab, elementId: number): Promise<string | null> {
  const session = await loadSession(tab.sessionId);
  if (!session) return null;
  const { window, document } = await buildDOM(session.html, session.url, { externalResources: 'none' });
  try {
    const all = Array.from(
      document.querySelectorAll('a, button, input:not([type="hidden"]), select, textarea, [role], [onclick], [tabindex]')
    );
    const target = all[elementId - 1] as unknown as HTMLElement | undefined;
    const href = target?.getAttribute?.('href');
    return href ? new URL(href, session.url).toString() : null;
  } finally {
    window.happyDOM.close();
  }
}

function unauthorizedFileOutcome(profile: Profile, action: TabAction): TabActOutcome | null {
  if (!['set-file', 'upload', 'drop-file', 'chooser-resolve'].includes(action.type)) return null;
  const fileIds = actionFileIds(action as ActAction);
  const missing = fileIds.find(id => !profile.files.some(f => f.id === id));
  if (!missing) return null;
  return {
    status: 404,
    payload: {
      error: `Vault file ${missing} is not an authorized reference in this profile.`,
      code: 'unauthorized-reference',
      uploadOutcome: {
        status: 'failed', mechanism: 'unknown', fileId: missing, fileIds,
        verification: { signal: 'none', detail: 'Reference resolution failed.' },
        failure: {
          code: 'unauthorized-reference', node: 'resolve',
          message: 'File reference does not belong to this profile vault.',
        },
      },
    },
  };
}

function checkpointUploadSessions(tab: Tab, payload: Record<string, unknown>): void {
  const outcome = payload.uploadOutcome as {
    status?: string; mechanism?: string; fileId?: string;
    network?: { route?: string; uploadSessionId?: string; bytesSent?: number; requests?: unknown[] };
  } | undefined;
  if (!outcome?.network?.uploadSessionId) return;
  tab.uploadSessions ??= [];
  const id = outcome.network.uploadSessionId;
  const existing = tab.uploadSessions.find(u => u.id === id);
  const record = {
    id,
    fileId: outcome.fileId,
    mechanism: outcome.mechanism ?? 'unknown',
    route: outcome.network.route ?? 'other',
    status: outcome.status ?? 'submitted',
    bytesSent: outcome.network.bytesSent ?? 0,
    requests: outcome.network.requests?.length ?? 0,
    updatedAt: Date.now(),
  };
  if (existing) Object.assign(existing, record);
  else tab.uploadSessions.push(record);
  if (tab.uploadSessions.length > 20) tab.uploadSessions = tab.uploadSessions.slice(-20);
}


/**
 * Chooser lifecycle on the tab checkpoint: a click that opened a
 * chooser records it pending with a file-chooser-opened event;
 * resolve and cancel clear it with their own events. The pending
 * descriptor survives across acts because it lives on the tab, not
 * in the ephemeral page execution.
 */
function applyChooserLifecycle(tab: Tab, meta: ActMeta): void {
  if (meta.fileChooser) {
    const pending: PendingChooser = {
      chooserId: randomUUID(),
      ...(meta.fileChooser.elementId !== undefined
        ? { elementId: meta.fileChooser.elementId } : {}),
      multiple: meta.fileChooser.multiple,
      accept: meta.fileChooser.accept ?? null,
      capture: meta.fileChooser.capture ?? null,
      url: tab.currentUrl,
      openedAt: Date.now(),
      ...(meta.fileChooser.triggerElementId !== undefined
        ? { triggerElementId: meta.fileChooser.triggerElementId } : {}),
      ...(meta.fileChooser.dynamic ? { dynamic: true } : {}),
    };
    tab.pendingChooser = pending;
    tab.events.push({
      type: 'file-chooser-opened',
      detail: `file chooser opened${pending.elementId ? ` on element #${pending.elementId}` : ''}` +
        `${pending.multiple ? ' (multiple)' : ''}${pending.accept ? ` accept=${pending.accept}` : ''}` +
        `${pending.capture ? ` capture=${pending.capture}` : ''}; resolve or cancel via the chooser endpoint`,
      at: Date.now(),
      data: { ...pending },
    });
  }
  if (meta.chooserResolved) {
    tab.events.push({
      type: 'file-chooser-resolved',
      detail: 'pending file chooser resolved with vault file(s)',
      at: Date.now(),
      data: { chooserId: tab.pendingChooser?.chooserId ?? null },
    });
    tab.pendingChooser = null;
  }
  if (meta.chooserCancelled) {
    tab.events.push({
      type: 'file-chooser-cancelled',
      detail: meta.chooserCancelled.cancelEventFired
        ? 'pending file chooser cancelled; cancel event fired on the input'
        : 'pending file chooser cancelled; input no longer in page, no cancel event fired',
      at: Date.now(),
      data: {
        chooserId: tab.pendingChooser?.chooserId ?? null,
        cancelEventFired: meta.chooserCancelled.cancelEventFired,
      },
    });
    tab.pendingChooser = null;
  }
}

/**
 * Resolve or cancel the tab pending file chooser. Resolve requires
 * the upload capability and authorized vault references; cancel
 * fires the cancel event on the input. No pending chooser is a
 * structured 409, never a silent no-op.
 */
export async function resolveTabChooser(
  profile: Profile,
  tab: Tab,
  body: { fileIds?: string[]; fileId?: string; cancel?: boolean },
  expectedVersion?: number,
): Promise<TabActOutcome> {
  if (!tab.pendingChooser) {
    return {
      status: 409,
      payload: {
        error: 'No pending file chooser on this tab. Click a file input, its label, or an upload button first.',
        code: 'no-pending-chooser',
      },
    };
  }
  if (body.cancel) {
    return tabAct(profile, tab, { type: 'chooser-cancel' }, expectedVersion);
  }
  const fileIds = body.fileIds ?? (body.fileId ? [body.fileId] : undefined);
  if (fileIds === undefined) {
    return {
      status: 400,
      payload: { error: 'Provide `fileIds` (empty array clears) or `cancel: true`.' },
    };
  }
  return tabAct(profile, tab, { type: 'chooser-resolve', fileIds }, expectedVersion);
}

export async function tabAct(
  profile: Profile,
  tab: Tab,
  action: TabAction,
  expectedVersion?: number,
  reconstruct?: boolean,
  idempotencyKey?: string,
): Promise<TabActOutcome> {
  if (idempotencyKey !== undefined && (typeof idempotencyKey !== 'string' || idempotencyKey.length > 128)) {
    return { status: 400, payload: { error: 'idempotencyKey must be a string up to 128 characters' } };
  }
  await assertTabCapability(profile, tab, action.type);
  const unauthorized = unauthorizedFileOutcome(profile, action);
  if (unauthorized) return unauthorized;

  if (action.type === 'back' || action.type === 'forward') {
    const nextIndex = tab.stackIndex + (action.type === 'back' ? -1 : 1);
    const url = tab.stack[nextIndex];
    if (!url) {
      return { status: 400, payload: { error: `No ${action.type} entry in tab history` } };
    }
    const result = await tabPerceive(profile, tab, { url, expectedVersion });
    return { status: 200, payload: { ...result, contentTrust: 'untrusted-page-content' } };
  }

  if (action.type === 'download') {
    const url = action.url ??
      (action.elementId !== undefined ? await resolveElementHref(tab, action.elementId) : null);
    if (!url) {
      return { status: 400, payload: { error: 'download requires `url` or an elementId with an href' } };
    }
    const captured = await captureDownload(profile, tab, url);
    if ('error' in captured) return captured.error;
    return {
      status: 200,
      payload: {
        download: captured.record,
        stateVersion: tab.stateVersion,
        contentTrust: 'untrusted-page-content',
      },
    };
  }

  if (action.type === 'script' || action.type === 'evaluate') {
    return {
      status: 501,
      payload: {
        error: 'Script execution is granted on this tab but not implemented. ' +
          'The capability wall stays closed until a sandboxed evaluator ships.',
        code: 'not_implemented',
      },
    };
  }

  const session = await loadSession(tab.sessionId);
  const outcome = await performAct(tab.sessionId, action as ActAction, expectedVersion, undefined, {
    settings: profile.settings,
    storage: partitionFor(profile, session?.url ?? tab.currentUrl ?? '', tab),
    storageForUrl: (url) => partitionFor(profile, url, tab),
    files: await resolveVaultFiles(profile, tab, [action],
      (session?.journal?.entries ?? []).flatMap(e => e.action.fileIds ?? [])),
    fileSelections: tab.fileSelections,
    pendingChooser: tab.pendingChooser ?? undefined,
    keeperKey: `profile:${profile.profileId}:tab:${tab.tabId}`,
    reconstruct, idempotencyKey,
  });
  if (outcome.status !== 200) return { status: outcome.status, payload: outcome.payload };

  recordActionState(tab, [action], outcome.metas ?? [outcome.meta]);
  applyChooserLifecycle(tab, outcome.meta);
  registerObservedConnections(tab, outcome.meta.liveConnections);
  if (outcome.meta.scrollState) tab.scrollState = outcome.meta.scrollState;
  if (outcome.meta.formSubmission) {
    tab.events.push({
      type: 'form-submit',
      detail: `${outcome.meta.formSubmission.method} ${outcome.meta.formSubmission.actionUrl} -> ${outcome.meta.formSubmission.statusCode} ${outcome.meta.formSubmission.finalUrl}`,
      at: Date.now(),
    });
  }
  const stateVersion = typeof outcome.payload.stateVersion === 'number'
    ? outcome.payload.stateVersion
    : tab.stateVersion;
  await afterAction(
    profile, tab, outcome.meta.finalUrl ?? tab.currentUrl ?? '',
    stateVersion, 'act', outcome.storageHarvests ?? [],
  );

  const payload = { ...outcome.payload };
  if (outcome.storageReport) payload.storageReport = outcome.storageReport;
  if (tab.pendingChooser && outcome.meta.fileChooser) {
    payload.fileChooser = { ...outcome.meta.fileChooser, chooserId: tab.pendingChooser.chooserId };
  }
  checkpointUploadSessions(tab, payload);
  if (payload.uploadOutcome) {
    const uo = payload.uploadOutcome as { status?: string; mechanism?: string };
    tab.events.push({
      type: 'upload',
      detail: `${uo.mechanism ?? 'upload'} ${uo.status ?? ''}`.trim(),
      at: Date.now(),
    });
    await saveTab(tab);
  }
  const openedTabs = await spawnPopupTabs(profile, tab, outcome.meta.popups);
  if (openedTabs.length) payload.openedTabs = openedTabs;
  if (outcome.meta.downloadUrl) {
    if (tab.capabilities.download) {
      const captured = await captureDownload(profile, tab, outcome.meta.downloadUrl);
      if ('record' in captured) payload.download = captured.record;
      else payload.downloadError = captured.error.payload;
    } else {
      tab.events.push({ type: 'capability-denied', detail: 'download', at: Date.now() });
      await saveTab(tab);
      payload.downloadBlocked = 'Tab download capability is not granted; file was not captured.';
    }
  }
  return { status: 200, payload };
}

/**
 * Atomic sequence (level E): actions execute in one page execution so
 * JS state survives between them. `reselect` expands to a click on the
 * tab's last chosen element ID. An idempotency key makes retries safe:
 * a repeated key replays the recorded outcome without executing.
 */
async function tabActSequenceInner(
  profile: Profile,
  tab: Tab,
  rawActions: TabAction[],
  expectedVersion?: number,
  idempotencyKey?: string,
  reconstruct?: boolean,
): Promise<TabActOutcome> {
  if (!Array.isArray(rawActions) || rawActions.length === 0 || rawActions.length > 20) {
    return { status: 400, payload: { error: 'actions must contain 1 to 20 actions' } };
  }
  if (idempotencyKey !== undefined && (typeof idempotencyKey !== 'string' || idempotencyKey.length > 128)) {
    return { status: 400, payload: { error: 'idempotencyKey must be a string up to 128 characters' } };
  }
  tab.idempotency ??= {};

  const lastChosen = [...tab.chosenIds].reverse()
    .find(c => c.url === tab.currentUrl) ?? tab.chosenIds[tab.chosenIds.length - 1];
  const actions: TabAction[] = [];
  for (const raw of rawActions) {
    if (raw.type === 'reselect') {
      if (!lastChosen) {
        return { status: 400, payload: { error: 'reselect requested but the tab has no chosen element ID' } };
      }
      actions.push({ type: 'click', elementId: lastChosen.elementId });
    } else if (raw.useChosenId) {
      if (!lastChosen) {
        return { status: 400, payload: { error: 'useChosenId requested but the tab has no chosen element ID' } };
      }
      actions.push({ ...raw, elementId: lastChosen.elementId });
    } else {
      actions.push(raw);
    }
  }

  for (const action of actions) {
    await assertTabCapability(profile, tab, action.type);
    const unauthorized = unauthorizedFileOutcome(profile, action);
    if (unauthorized) return unauthorized;
  }

  const session = await loadSession(tab.sessionId);
  const outcome = await performActSequence(
    tab.sessionId,
    actions as ActAction[],
    expectedVersion,
    undefined,
    {
      settings: profile.settings,
      storage: partitionFor(profile, session?.url ?? tab.currentUrl ?? '', tab),
      storageForUrl: (url) => partitionFor(profile, url, tab),
      files: await resolveVaultFiles(profile, tab, actions,
        (session?.journal?.entries ?? []).flatMap(e => e.action.fileIds ?? [])),
      fileSelections: tab.fileSelections,
      keeperKey: `profile:${profile.profileId}:tab:${tab.tabId}`,
      reconstruct,
    },
  );
  if (outcome.status !== 200) return { status: outcome.status, payload: outcome.payload };

  recordActionState(tab, actions, outcome.metas ?? []);
  registerObservedConnections(tab, outcome.meta.liveConnections);
  if (outcome.meta.scrollState) tab.scrollState = outcome.meta.scrollState;
  if (outcome.meta.formSubmission) {
    tab.events.push({
      type: 'form-submit',
      detail: `${outcome.meta.formSubmission.method} ${outcome.meta.formSubmission.actionUrl} -> ${outcome.meta.formSubmission.statusCode} ${outcome.meta.formSubmission.finalUrl}`,
      at: Date.now(),
    });
  }
  const stateVersion = typeof outcome.payload.stateVersion === 'number'
    ? outcome.payload.stateVersion
    : tab.stateVersion;
  tab.events.push({
    type: 'sequence',
    detail: `${actions.map(a => a.type).join(',')}${idempotencyKey ? ' idempotent' : ''}`,
    at: Date.now(),
  });
  await afterAction(
    profile, tab, outcome.meta.finalUrl ?? tab.currentUrl ?? '',
    stateVersion, 'act', outcome.storageHarvests ?? [],
  );

  const payload = { ...outcome.payload };
  if (outcome.storageReport) payload.storageReport = outcome.storageReport;
  checkpointUploadSessions(tab, payload);
  const openedTabs = await spawnPopupTabs(profile, tab, outcome.meta.popups);
  if (openedTabs.length) payload.openedTabs = openedTabs;
  if (outcome.meta.downloadUrl) {
    if (tab.capabilities.download) {
      const captured = await captureDownload(profile, tab, outcome.meta.downloadUrl);
      if ('record' in captured) payload.download = captured.record;
      else payload.downloadError = captured.error.payload;
    } else {
      payload.downloadBlocked = 'Tab download capability is not granted; file was not captured.';
    }
  }

  if (idempotencyKey) {
    tab.idempotency[idempotencyKey] = {
      at: Date.now(),
      stateVersion,
      finalUrl: tab.currentUrl,
      payload,
    };
    await saveTab(tab);
  }
  return { status: 200, payload };
}

/**
 * Atomic idempotency: claim the key BEFORE executing (Redis SET NX /
 * synchronous mem claim). A concurrent duplicate waits for the first
 * execution's recorded outcome and replays it; it never executes a
 * second time. A claim whose outcome is unknown (crash mid-execution)
 * blocks re-execution with 409 rather than risking a duplicate
 * external transaction.
 */
export async function tabActSequence(
  profile: Profile, tab: Tab, rawActions: TabAction[],
  expectedVersion?: number, idempotencyKey?: string, reconstruct?: boolean,
): Promise<TabActOutcome> {
  if (!idempotencyKey) return tabActSequenceInner(profile, tab, rawActions, expectedVersion, undefined, reconstruct);
  if (typeof idempotencyKey !== 'string' || idempotencyKey.length > 128) {
    return { status: 400, payload: { error: 'idempotencyKey must be a string up to 128 characters' } };
  }
  const claimKey = `hollow:v2:idem:${tab.tabId}:${idempotencyKey}`;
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
            return { status: 200, payload: { ...rec.payload, idempotentReplay: true, stateVersion: rec.stateVersion } };
          }
          if (rec.status === 'unknown') break;
        } catch { break; }
      }
      await new Promise(r => setTimeout(r, 100));
    }
    return { status: 409, payload: { error: 'Idempotency key already in flight or outcome unknown; not re-executing', code: 'idempotency_in_flight' } };
  }
  try {
    const outcome = await tabActSequenceInner(profile, tab, rawActions, expectedVersion, idempotencyKey, reconstruct);
    if (outcome.status === 200) {
      await storeClaimSet(claimKey, JSON.stringify({
        status: 'done', token, payload: outcome.payload,
        stateVersion: outcome.payload.stateVersion, at: Date.now(),
      }), 3600);
    } else {
      // Rejected before/without committing (validation, capability,
      // stale target): release so a corrected retry can proceed.
      await storeClaimRelease(claimKey, token);
    }
    return outcome;
  } catch (err) {
    await storeClaimSet(claimKey, JSON.stringify({ status: 'unknown', token, at: Date.now() }), 3600);
    throw err;
  }
}

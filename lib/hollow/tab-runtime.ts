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
import { performAct, performActSequence, type ActMeta } from './act';
import { loadSession } from './session';
import { buildDOM } from './dom';
import { fetchDownload } from './downloads';
import { mergeCookies, sanitizeJar } from './cookies';
import {
  type Profile, type Tab, type DownloadRecord, assertCapability,
  capabilityForAction, recordNavigation, appendHistory, saveTab,
  syncJarIntoProfile, getStoragePartition, applyStorageHarvest,
  recordDownload, CapabilityDeniedError,
} from './browser';
import type {
  ActAction, HollowPerceiveResult, StorageHarvest, StorageSnapshot,
} from './types';

function titleFromHtml(html: string | undefined): string | undefined {
  if (!html) return undefined;
  const m = /<title[^>]*>([^<]{1,300})<\/title>/i.exec(html);
  return m ? m[1].trim() : undefined;
}

function partitionFor(profile: Profile, url: string): StorageSnapshot {
  const part = getStoragePartition(profile, url);
  return part
    ? { local: { ...part.local }, session: { ...part.session } }
    : { local: {}, session: {} };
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
  for (const harvest of harvests) applyStorageHarvest(profile, harvest);
  await syncJarIntoProfile(profile, session?.cookies, url);
  await saveTab(tab);
}

export async function tabPerceive(
  profile: Profile,
  tab: Tab,
  opts: { url?: string; expectedVersion?: number; includeDomDelta?: boolean },
): Promise<HollowPerceiveResult> {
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
    storage: partitionFor(profile, url),
  });
  const { storage, ...rest } = result;
  await afterAction(profile, tab, url, result.stateVersion, 'navigate', storage ? [storage] : []);
  return rest as HollowPerceiveResult;
}

export interface TabActOutcome {
  status: number;
  payload: Record<string, unknown>;
}

type TabAction = Omit<ActAction, 'type'> & {
  type: string;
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
      document.querySelectorAll('a, button, input, select, textarea, [role], [onclick], [tabindex]')
    );
    const target = all[elementId - 1] as unknown as HTMLElement | undefined;
    const href = target?.getAttribute?.('href');
    return href ? new URL(href, session.url).toString() : null;
  } finally {
    window.happyDOM.close();
  }
}

export async function tabAct(
  profile: Profile,
  tab: Tab,
  action: TabAction,
  expectedVersion?: number,
): Promise<TabActOutcome> {
  await assertTabCapability(profile, tab, action.type);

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
    storage: partitionFor(profile, session?.url ?? tab.currentUrl ?? ''),
    storageForUrl: (url) => partitionFor(profile, url),
  });
  if (outcome.status !== 200) return { status: outcome.status, payload: outcome.payload };

  recordActionState(tab, [action], outcome.metas ?? [outcome.meta]);
  const stateVersion = typeof outcome.payload.stateVersion === 'number'
    ? outcome.payload.stateVersion
    : tab.stateVersion;
  await afterAction(
    profile, tab, outcome.meta.finalUrl ?? tab.currentUrl ?? '',
    stateVersion, 'act', outcome.storageHarvests ?? [],
  );

  const payload = { ...outcome.payload };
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
export async function tabActSequence(
  profile: Profile,
  tab: Tab,
  rawActions: TabAction[],
  expectedVersion?: number,
  idempotencyKey?: string,
): Promise<TabActOutcome> {
  if (!Array.isArray(rawActions) || rawActions.length === 0 || rawActions.length > 20) {
    return { status: 400, payload: { error: 'actions must contain 1 to 20 actions' } };
  }
  if (idempotencyKey !== undefined && (typeof idempotencyKey !== 'string' || idempotencyKey.length > 128)) {
    return { status: 400, payload: { error: 'idempotencyKey must be a string up to 128 characters' } };
  }
  tab.idempotency ??= {};
  if (idempotencyKey && tab.idempotency[idempotencyKey]) {
    const prior = tab.idempotency[idempotencyKey];
    return {
      status: 200,
      payload: { ...prior.payload, idempotentReplay: true, stateVersion: prior.stateVersion },
    };
  }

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
  }

  const session = await loadSession(tab.sessionId);
  const outcome = await performActSequence(
    tab.sessionId,
    actions as ActAction[],
    expectedVersion,
    undefined,
    {
      settings: profile.settings,
      storage: partitionFor(profile, session?.url ?? tab.currentUrl ?? ''),
      storageForUrl: (url) => partitionFor(profile, url),
    },
  );
  if (outcome.status !== 200) return { status: outcome.status, payload: outcome.payload };

  recordActionState(tab, actions, outcome.metas ?? []);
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

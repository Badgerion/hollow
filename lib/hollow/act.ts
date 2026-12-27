/**
 * Shared act implementation for v1 POST /api/act and v2 tab act.
 * Extracted from the v1 route in rebuild phase 1 so both surfaces run
 * identical pipeline behavior. Phase 2 adds profile settings and origin
 * storage threading (v2 only; v1 passes neither and is unchanged) and
 * atomic act sequences: several actions in one page execution, so JS
 * state set by an early action (a chosen seat) is still alive when a
 * later action submits it. Separate acts rebuild the DOM from
 * serialized HTML and reset JS variables between them, which is why
 * level E failed through the real stack in the Dec 26 trials.
 * Throws SessionVersionConflictError on expectedVersion mismatch.
 */

import { loadSession, assertExpectedVersion } from './session';
import { buildDOM } from './dom';
import { perceive } from './pipeline';
import { getEmitter } from './sse-emitter';
import { findFiberRoots, findFiberById } from './vdom';
import type {
  ActAction, ExecutionSettings, SessionState, StorageHarvest, StorageSnapshot,
} from './types';
import { harvestDocumentCookies, sanitizeJar } from './cookies';
import { harvestStorage } from './storage';
import { serializeDocument } from './serialize';

export interface ActMeta {
  actionType: string;
  elementId?: number;
  /** Input type of a filled element, so callers never persist passwords. */
  inputType?: string;
  finalUrl?: string;
  /** Set when a clicked anchor carries a download attribute. */
  downloadUrl?: string;
  downloadFilename?: string;
}

export interface ActOutcome {
  status: number;
  payload: Record<string, unknown>;
  meta: ActMeta;
  /** Per-action metas for sequences. */
  metas?: ActMeta[];
  /**
   * Harvested origin storage (v2 tab path only, present when the caller
   * supplied a storage snapshot). Internal: tab runtime persists these
   * to profile partitions; they are not part of the API payload.
   */
  storageHarvests?: StorageHarvest[];
}

export interface ActOptions {
  settings?: ExecutionSettings;
  /** Storage snapshot for the session page origin, injected pre-scripts. */
  storage?: StorageSnapshot;
  /** Resolve the partition for a navigation target origin (v2). */
  storageForUrl?: (url: string) => StorageSnapshot;
}

function originOf(url: string): string | null {
  try {
    const u = new URL(url);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.origin : null;
  } catch { return null; }
}

async function waitSettle(window: { happyDOM: { waitUntilComplete: () => Promise<unknown> } }, capMs: number): Promise<void> {
  try {
    await Promise.race([
      window.happyDOM.waitUntilComplete(),
      new Promise<void>(resolve => setTimeout(resolve, capMs)),
    ]);
  } catch { /* ignore */ }
}

interface ApplyResult {
  navigationUrl?: string;
  notFound?: boolean;
}

/**
 * Apply one action to a live DOM. Shared by single act and sequences so
 * both resolve elements and dispatch events identically.
 */
async function applyAction(
  window: Awaited<ReturnType<typeof buildDOM>>['window'],
  document: Awaited<ReturnType<typeof buildDOM>>['document'],
  session: SessionState,
  action: ActAction,
  meta: ActMeta,
  settleCapMs: number,
): Promise<ApplyResult> {
  if (action.elementId === undefined) return {};

  let target: HTMLElement | undefined;
  if (session.tier === 'vdom') {
    const roots = findFiberRoots(window as unknown as Record<string, unknown>);
    const fiber = roots.length > 0 ? findFiberById(roots, action.elementId) : null;
    if (fiber?.stateNode) target = fiber.stateNode as HTMLElement;
  } else {
    const allInteractive = Array.from(
      document.querySelectorAll('a, button, input, select, textarea, [role], [onclick], [tabindex]')
    );
    target = allInteractive[action.elementId - 1] as unknown as HTMLElement | undefined;
  }

  if (!target) return { notFound: true };
  meta.elementId = action.elementId;

  if (action.type === 'fill' && action.value !== undefined) {
    (target as unknown as HTMLInputElement).value = action.value;
    // Mirror the fill into markup so it survives serialization.
    // Password values are never written to markup.
    const targetTag = target.tagName?.toLowerCase();
    const targetType = (target.getAttribute?.('type') ?? 'text').toLowerCase();
    meta.inputType = targetType;
    if (targetTag === 'textarea') {
      target.textContent = action.value;
    } else if (targetTag === 'input' && targetType !== 'password') {
      target.setAttribute('value', action.value);
    }
    target.dispatchEvent(new (window.Event as unknown as typeof Event)('input', { bubbles: true }));
    target.dispatchEvent(new (window.Event as unknown as typeof Event)('change', { bubbles: true }));
  } else if (action.type === 'click') {
    target.click();
  } else if (action.type === 'select' && action.value !== undefined) {
    (target as unknown as HTMLSelectElement).value = action.value;
    target.dispatchEvent(new (window.Event as unknown as typeof Event)('change', { bubbles: true }));
  }

  await waitSettle(window, settleCapMs);

  if (action.type === 'click') {
    const href = target.getAttribute?.('href');
    if (href && !href.startsWith('#') && !href.startsWith('javascript:')) {
      const targetUrl = new URL(href, session.url).toString();
      if (target.hasAttribute?.('download')) {
        meta.downloadUrl = targetUrl;
        const name = target.getAttribute('download');
        if (name) meta.downloadFilename = name;
        return {};
      }
      return { navigationUrl: targetUrl };
    }
  }
  return {};
}

export async function performAct(
  sessionIdRaw: string,
  action: ActAction,
  expectedVersion?: number,
  intervention?: string,
  opts: ActOptions = {},
): Promise<ActOutcome> {
  return performActSequence(sessionIdRaw, [action], expectedVersion, intervention, opts, true);
}

const SEQUENCE_FORBIDDEN = new Set(['back', 'forward', 'download', 'script', 'evaluate']);

/**
 * Execute actions atomically in one page execution. A click that
 * navigates (or a navigate action) ends the sequence: remaining
 * actions belong to the next page and are reported as not executed,
 * never silently applied to a different document.
 */
export async function performActSequence(
  sessionIdRaw: string,
  actions: ActAction[],
  expectedVersion?: number,
  intervention?: string,
  opts: ActOptions = {},
  single = false,
): Promise<ActOutcome> {
  const meta: ActMeta = { actionType: single ? actions[0]?.type ?? 'act' : 'sequence' };
  const sessionId = sessionIdRaw.replace(/^sess:/, '');

  if (!Array.isArray(actions) || actions.length === 0 || actions.length > 20) {
    return { status: 400, payload: { error: 'actions must contain 1 to 20 actions' }, meta };
  }
  if (!single) {
    const bad = actions.find(a => SEQUENCE_FORBIDDEN.has(a.type));
    if (bad) {
      return { status: 400, payload: { error: `Action type ${bad.type} cannot run inside an atomic sequence` }, meta };
    }
    const navIndex = actions.findIndex(a => a.type === 'navigate');
    if (navIndex >= 0 && navIndex !== actions.length - 1) {
      return { status: 400, payload: { error: 'navigate must be the final action in a sequence' }, meta };
    }
  }

  const session = await loadSession(sessionId);
  if (!session) {
    return { status: 404, payload: { error: `Session ${sessionIdRaw} not found or expired` }, meta };
  }

  assertExpectedVersion(session, expectedVersion);

  const { window, document, vitality } = await buildDOM(session.html, session.url, {
    externalResources: 'full',
    cookies: session.cookies,
    storage: opts.storage,
    settings: opts.settings,
  });
  const jsErrors = vitality.getErrors();
  const metas: ActMeta[] = [];
  const harvests: StorageHarvest[] = [];
  const collectHarvest = () => {
    if (!opts.storage) return;
    const h = harvestStorage(window, session.url);
    if (h) harvests.push(h);
  };
  const finish = (outcome: ActOutcome): ActOutcome => ({
    ...outcome,
    metas,
    ...(opts.storage ? { storageHarvests: harvests } : {}),
  });

  // Navigate as a lone/final action: perceive the target, carrying the
  // jar and the target origin partition.
  const navigateTo = async (targetUrl: string): Promise<ActOutcome> => {
    collectHarvest();
    const jar = harvestDocumentCookies(sanitizeJar(session.cookies), document.cookie, session.url);
    window.happyDOM.close();
    const targetStorage = opts.storage
      ? (opts.storageForUrl?.(targetUrl) ??
        (originOf(targetUrl) === originOf(session.url)
          ? { local: harvests[harvests.length - 1]?.local ?? {}, session: harvests[harvests.length - 1]?.session ?? {} }
          : { local: {}, session: {} }))
      : undefined;
    const result = await perceive({
      url: targetUrl,
      sessionId: sessionIdRaw,
      cookies: jar,
      expectedVersion,
      settings: opts.settings,
      storage: targetStorage,
    });
    if (result.storage) harvests.push(result.storage);
    const { storage: _storage, ...rest } = result;
    return finish({
      status: 200,
      payload: {
        ...rest,
        contentTrust: 'untrusted-page-content',
        ...(single ? {} : { sequence: { executed: metas.length, total: actions.length } }),
      },
      meta: { ...meta, finalUrl: targetUrl, downloadUrl: metas.find(m => m.downloadUrl)?.downloadUrl },
    });
  };

  let executed = 0;
  for (const action of actions) {
    const actionMeta: ActMeta = { actionType: action.type };
    metas.push(actionMeta);

    if (action.type === 'navigate' && action.url) {
      executed++;
      return navigateTo(action.url);
    }

    const applied = await applyAction(window, document, session, action, actionMeta, single ? 2500 : 1200);
    if (applied.notFound) {
      window.happyDOM.close();
      return finish({
        status: 404,
        payload: {
          error: `Element ID ${action.elementId} not found`,
          ...(single ? {} : { sequence: { executed, total: actions.length, failedAt: executed } }),
        },
        meta: { ...meta, ...actionMeta },
      });
    }
    executed++;

    if (action.elementId !== undefined) {
      getEmitter().emit(sessionId, 'log_entry', {
        tag: 'ACT',
        message: `${action.type} element #${action.elementId}`,
        timestamp: new Date().toISOString(),
        elementId: action.elementId,
      });
    }

    if (applied.navigationUrl) {
      return navigateTo(applied.navigationUrl);
    }
    if (actionMeta.downloadUrl) break;
  }

  const mutatedHtml = serializeDocument(document, session.html);
  const jar = harvestDocumentCookies(sanitizeJar(session.cookies), document.cookie, session.url);
  collectHarvest();
  const lastHarvest = harvests[harvests.length - 1];
  window.happyDOM.close();

  const result = await perceive({
    html: mutatedHtml,
    url: session.url,
    sessionId,
    cookies: jar,
    expectedVersion,
    settings: opts.settings,
    storage: opts.storage
      ? { local: lastHarvest?.local ?? {}, session: lastHarvest?.session ?? {} }
      : undefined,
  });
  if (result.storage) {
    // The re-perception harvest supersedes the act-DOM harvest for the
    // same origin; keep one entry per origin, newest last.
    const idx = harvests.findIndex(h => h.origin === result.storage!.origin);
    if (idx >= 0) harvests.splice(idx, 1);
    harvests.push(result.storage);
  }
  const { storage: _storage, ...rest } = result;

  return finish({
    status: 200,
    payload: {
      ...rest,
      contentTrust: 'untrusted-page-content',
      intervention: intervention ?? null,
      jsErrors,
      ...(single ? {} : { sequence: { executed, total: actions.length } }),
    },
    meta: {
      ...meta,
      finalUrl: session.url,
      downloadUrl: metas.find(m => m.downloadUrl)?.downloadUrl,
      downloadFilename: metas.find(m => m.downloadFilename)?.downloadFilename,
      inputType: metas.find(m => m.inputType)?.inputType,
      elementId: metas[metas.length - 1]?.elementId,
    },
  });
}

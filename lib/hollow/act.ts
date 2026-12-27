/**
 * Shared act implementation for v1 POST /api/act and v2 tab act.
 * Extracted from the v1 route in rebuild phase 1 so both surfaces run
 * identical pipeline behavior. Phase 2 adds profile settings, origin
 * storage threading, and atomic act sequences. Phase 3 adds real
 * scroll and hover behavior, pop-up capture (window.open and
 * target=_blank become tab-opened records, never silent navigation),
 * native form submission (GET query, urlencoded and multipart POST,
 * redirect following, validation errors surfaced), and set-file from
 * the profile vault. Unknown or malformed actions return explicit
 * errors: silent success is how agents believe they scrolled,
 * hovered, or submitted when nothing happened.
 * Throws SessionVersionConflictError on expectedVersion mismatch.
 */

import { loadSession, assertExpectedVersion } from './session';
import { buildDOM } from './dom';
import { perceive } from './pipeline';
import { getEmitter } from './sse-emitter';
import { findFiberRoots, findFiberById } from './vdom';
import type {
  ActAction, ExecutionSettings, LiveConnectionRecord, PopupRecord,
  SessionState, StorageHarvest, StorageSnapshot,
} from './types';
import { harvestDocumentCookies, sanitizeJar } from './cookies';
import { harvestStorage } from './storage';
import { serializeDocument } from './serialize';
import {
  planFormSubmission, encodeFormSubmission, extractServerValidationErrors,
  type FormFileEntry, type ValidationError,
} from './forms';
import { fetchFormSubmission, NetworkFetchError } from './network';
import {
  checkUploadPolicy, verifyUploadOutcome, uploadFailure,
  type UploadMechanism, type UploadOutcome,
} from './uploads';
import { MAX_DOWNLOAD_BYTES } from './downloads';
import type { NetworkRequestRecord } from './types';

export interface ActMeta {
  actionType: string;
  elementId?: number;
  /** Input type of a filled element, so callers never persist passwords. */
  inputType?: string;
  finalUrl?: string;
  /** Set when a clicked anchor carries a download attribute. */
  downloadUrl?: string;
  downloadFilename?: string;
  /** Pop-ups opened by this action (window.open, target=_blank). */
  popups?: PopupRecord[];
  /** Live connections the page attempted during this action. */
  liveConnections?: LiveConnectionRecord[];
  /** Window scroll offsets after a scroll action. */
  scrollState?: { x: number; y: number };
  /** Native form submission outcome, when one ran. */
  formSubmission?: { method: string; actionUrl: string; statusCode: number; finalUrl: string };
  validationErrors?: ValidationError[];
  /** Upload flowchart outcome with terminal verification (phase 3). */
  uploadOutcome?: UploadOutcome;
  networkRequests?: NetworkRequestRecord[];
}

export interface ActOutcome {
  status: number;
  payload: Record<string, unknown>;
  meta: ActMeta;
  /** Per-action metas for sequences. */
  metas?: ActMeta[];
  storageHarvests?: StorageHarvest[];
}

export interface VaultFile {
  filename: string;
  contentType: string;
  bytes: Buffer;
}

export interface ActOptions {
  settings?: ExecutionSettings;
  storage?: StorageSnapshot;
  storageForUrl?: (url: string) => StorageSnapshot;
  /** Vault files by fileId, resolved by the tab runtime (v2 uploads). */
  files?: Record<string, VaultFile>;
  /** Prior set-file selections by elementId, re-applied before actions
   * so a file chosen in an earlier act is present at submit time. */
  fileSelections?: Record<string, string>;
}

const KNOWN_ACTIONS = new Set([
  'fill', 'click', 'navigate', 'scroll', 'select', 'hover', 'submit',
  'set-file', 'upload', 'drop-file',
]);

function validateAction(action: ActAction): string | null {
  if (!action || typeof action.type !== 'string') return 'action.type is required';
  if (!KNOWN_ACTIONS.has(action.type)) {
    return `Unknown action type: ${action.type}. Supported: ${[...KNOWN_ACTIONS].join(', ')}`;
  }
  switch (action.type) {
    case 'navigate':
      if (!action.url) return 'navigate requires `url`';
      try { new URL(action.url); } catch { return 'navigate `url` is not a valid URL'; }
      return null;
    case 'fill':
    case 'select':
      if (action.elementId === undefined) return `${action.type} requires \`elementId\``;
      if (action.value === undefined) return `${action.type} requires \`value\``;
      return null;
    case 'click':
    case 'hover':
    case 'submit':
      if (action.elementId === undefined) return `${action.type} requires \`elementId\``;
      return null;
    case 'set-file':
      if (action.elementId === undefined) return 'set-file requires `elementId`';
      if (!action.fileId) return 'set-file requires `fileId` (profile vault reference)';
      return null;
    case 'upload':
      if (!action.fileId) return 'upload requires `fileId` (profile vault reference)';
      return null;
    case 'drop-file':
      if (action.elementId === undefined) return 'drop-file requires `elementId` (drop target)';
      if (!action.fileId) return 'drop-file requires `fileId` (profile vault reference)';
      return null;
    case 'scroll':
      return null; // elementId, x/y, deltas, or bare scroll-down all valid
    default:
      return null;
  }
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

type WindowT = Awaited<ReturnType<typeof buildDOM>>['window'];
type DocumentT = Awaited<ReturnType<typeof buildDOM>>['document'];

function interactiveElements(document: DocumentT): HTMLElement[] {
  return Array.from(
    document.querySelectorAll('a, button, input, select, textarea, [role], [onclick], [tabindex]')
  ) as unknown as HTMLElement[];
}

function resolveTarget(
  window: WindowT, document: DocumentT, session: SessionState, elementId: number,
): HTMLElement | undefined {
  if (session.tier === 'vdom') {
    const roots = findFiberRoots(window as unknown as Record<string, unknown>);
    const fiber = roots.length > 0 ? findFiberById(roots, elementId) : null;
    if (fiber?.stateNode) return fiber.stateNode as HTMLElement;
  }
  return interactiveElements(document)[elementId - 1];
}

function setInputFiles(window: WindowT, target: HTMLElement, file: VaultFile): boolean {
  try {
    const win = window as unknown as {
      File: typeof File; DataTransfer: typeof DataTransfer;
    };
    const domFile = new win.File([new Uint8Array(file.bytes)], file.filename, {
      type: file.contentType || 'application/octet-stream',
    });
    const dt = new win.DataTransfer();
    dt.items.add(domFile as never);
    (target as unknown as HTMLInputElement).files = dt.files as never;
    return ((target as unknown as HTMLInputElement).files?.length ?? 0) > 0;
  } catch {
    return false;
  }
}

interface ApplyResult {
  navigationUrl?: string;
  notFound?: boolean;
  error?: string;
  uploadOutcome?: UploadOutcome;
  /** Native form submission to execute after the action loop step. */
  formPlan?: ReturnType<typeof planFormSubmission>;
}

interface ApplyContext {
  opts: ActOptions;
  popupsBefore: number;
  domPopups: PopupRecord[];
  domLiveConnections: LiveConnectionRecord[];
  domNetwork: NetworkRequestRecord[];
  networkBefore: number;
  domChoosers: { accept?: string; multiple: boolean; element: unknown }[];
  choosersBefore: number;
}

/**
 * Apply one action to a live DOM. Shared by single act and sequences.
 */
async function applyAction(
  window: WindowT,
  document: DocumentT,
  session: SessionState,
  action: ActAction,
  meta: ActMeta,
  settleCapMs: number,
  ctx: ApplyContext,
): Promise<ApplyResult> {
  const finishMeta = () => {
    const newPopups = ctx.domPopups.slice(ctx.popupsBefore);
    if (newPopups.length) meta.popups = [...(meta.popups ?? []), ...newPopups];
    if (ctx.domLiveConnections.length) meta.liveConnections = [...ctx.domLiveConnections];
  };

  // Scroll without an element scrolls the window.
  if (action.type === 'scroll' && action.elementId === undefined) {
    const viewportH = (window as unknown as { innerHeight?: number }).innerHeight ?? 800;
    const curX = window.scrollX || 0;
    const curY = window.scrollY || 0;
    const nextX = action.x ?? curX + (action.deltaX ?? 0);
    const nextY = action.y ?? curY + (action.deltaY ?? viewportH);
    window.scrollTo(nextX, nextY);
    try {
      document.dispatchEvent(new (window.Event as unknown as typeof Event)('scroll', { bubbles: true }) as never);
      window.dispatchEvent(new (window.Event as unknown as typeof Event)('scroll') as never);
    } catch { /* scroll event is best effort */ }
    await waitSettle(window, settleCapMs);
    meta.scrollState = { x: window.scrollX || 0, y: window.scrollY || 0 };
    finishMeta();
    return {};
  }

  if (action.type === 'upload' && action.elementId === undefined) {
    const file = ctx.opts.files?.[action.fileId!];
    if (!file) {
      return { uploadOutcome: uploadFailure('unauthorized-reference', 'resolve',
        `Vault file ${action.fileId} is not an authorized reference in this profile.`,
        'unknown', action.fileId) };
    }
    const input = Array.from(document.querySelectorAll('input[type="file"]'))[0] as unknown as HTMLElement | undefined;
    if (!input) {
      return { uploadOutcome: uploadFailure('no-mechanism', 'mechanism',
        'Page has no file input. Pass elementId of an upload button or drop zone.',
        'unknown', action.fileId, file.filename) };
    }
    const policy = checkUploadPolicy({
      filename: file.filename, contentType: file.contentType,
      bytes: file.bytes.length, accept: input.getAttribute?.('accept'),
      maxBytes: MAX_DOWNLOAD_BYTES, origin: originOf(session.url),
    });
    if (policy) {
      return { uploadOutcome: uploadFailure(policy.code, policy.node, policy.message,
        'native-input', action.fileId, file.filename) };
    }
    if (!setInputFiles(window, input, file)) {
      return { uploadOutcome: uploadFailure('verification-fail', 'construct',
        'Could not construct File on the page file input.', 'native-input',
        action.fileId, file.filename) };
    }
    input.dispatchEvent(new (window.Event as unknown as typeof Event)('input', { bubbles: true }) as never);
    input.dispatchEvent(new (window.Event as unknown as typeof Event)('change', { bubbles: true }) as never);
    meta.inputType = 'file';
    meta.uploadOutcome = {
      status: 'submitted', mechanism: 'native-input', fileId: action.fileId,
      filename: file.filename,
      verification: { signal: 'pending', detail: 'Attached; awaiting network or page confirmation.' },
    };
    await waitSettle(window, settleCapMs);
    finishMeta();
    return {};
  }
  if (action.elementId === undefined) return { error: `${action.type} requires \`elementId\`` };
  const target = resolveTarget(window, document, session, action.elementId);
  if (!target) return { notFound: true };
  meta.elementId = action.elementId;
  const targetTag = target.tagName?.toLowerCase();
  const targetType = (target.getAttribute?.('type') ?? 'text').toLowerCase();

  // Record submit events so a click on a submit control can fall
  // through to native submission when page JS does not prevent it.
  const submitSeen: { form: HTMLElement; prevented: boolean }[] = [];
  const submitListener = (ev: Event) => {
    const record = { form: ev.target as HTMLElement, prevented: ev.defaultPrevented };
    submitSeen.push(record);
    // Re-check after all handlers ran: capture the live event object.
    const live = ev;
    queueMicrotask(() => { record.prevented = live.defaultPrevented; });
  };
  document.addEventListener('submit', submitListener as never, true);

  try {
    if (action.type === 'fill') {
      (target as unknown as HTMLInputElement).value = action.value!;
      meta.inputType = targetType;
      if (targetTag === 'textarea') {
        target.textContent = action.value!;
      } else if (targetTag === 'input' && targetType !== 'password') {
        target.setAttribute('value', action.value!);
      }
      target.dispatchEvent(new (window.Event as unknown as typeof Event)('input', { bubbles: true }));
      target.dispatchEvent(new (window.Event as unknown as typeof Event)('change', { bubbles: true }));
    } else if (action.type === 'hover') {
      const MouseEventCtor = (window as unknown as { MouseEvent: typeof MouseEvent }).MouseEvent;
      for (const type of ['mouseover', 'mouseenter', 'mousemove']) {
        target.dispatchEvent(new MouseEventCtor(type, {
          bubbles: type !== 'mouseenter', cancelable: true,
        }) as never);
      }
      try { target.focus?.(); } catch { /* hover focus is best effort */ }
    } else if (action.type === 'scroll') {
      const el = target as unknown as HTMLElement & { scrollTop: number; scrollLeft: number };
      if (action.y !== undefined || action.deltaY !== undefined) {
        el.scrollTop = action.y ?? (el.scrollTop || 0) + (action.deltaY ?? 0);
      }
      if (action.x !== undefined || action.deltaX !== undefined) {
        el.scrollLeft = action.x ?? (el.scrollLeft || 0) + (action.deltaX ?? 0);
      }
      if (action.x === undefined && action.y === undefined &&
          action.deltaX === undefined && action.deltaY === undefined) {
        // Bare element scroll: bring it into view, window follows.
        try { el.scrollIntoView?.(); } catch { /* best effort */ }
        el.scrollTop = (el.scrollTop || 0) + ((window as unknown as { innerHeight?: number }).innerHeight ?? 800);
      }
      target.dispatchEvent(new (window.Event as unknown as typeof Event)('scroll', { bubbles: true }));
      meta.scrollState = { x: window.scrollX || 0, y: window.scrollY || 0 };
    } else if (action.type === 'select') {
      (target as unknown as HTMLSelectElement).value = action.value!;
      target.dispatchEvent(new (window.Event as unknown as typeof Event)('input', { bubbles: true }));
      target.dispatchEvent(new (window.Event as unknown as typeof Event)('change', { bubbles: true }));
    } else if (action.type === 'set-file') {
      if (targetTag !== 'input' || targetType !== 'file') {
        return { error: `Element ${action.elementId} is not a file input` };
      }
      const file = ctx.opts.files?.[action.fileId!];
      if (!file) {
        return { uploadOutcome: uploadFailure('unauthorized-reference', 'resolve',
          `Vault file ${action.fileId} is not an authorized reference in this profile.`,
          'native-input', action.fileId) };
      }
      const policy = checkUploadPolicy({
        filename: file.filename, contentType: file.contentType,
        bytes: file.bytes.length, accept: target.getAttribute?.('accept'),
        maxBytes: MAX_DOWNLOAD_BYTES, origin: originOf(session.url),
      });
      if (policy) {
        return { uploadOutcome: { ...uploadFailure(policy.code, policy.node, policy.message,
          'native-input', action.fileId, file.filename) } };
      }
      if (!setInputFiles(window, target, file)) {
        return { error: 'Could not attach vault file to the file input' };
      }
      target.dispatchEvent(new (window.Event as unknown as typeof Event)('input', { bubbles: true }));
      target.dispatchEvent(new (window.Event as unknown as typeof Event)('change', { bubbles: true }));
      meta.inputType = 'file';

    } else if (action.type === 'drop-file') {
      const file = ctx.opts.files?.[action.fileId!];
      if (!file) {
        return { uploadOutcome: uploadFailure('unauthorized-reference', 'resolve',
          `Vault file ${action.fileId} is not an authorized reference in this profile.`,
          'drag-drop', action.fileId) };
      }
      const policy = checkUploadPolicy({
        filename: file.filename, contentType: file.contentType,
        bytes: file.bytes.length, maxBytes: MAX_DOWNLOAD_BYTES,
        origin: originOf(session.url),
      });
      if (policy) {
        return { uploadOutcome: uploadFailure(policy.code, policy.node, policy.message,
          'drag-drop', action.fileId, file.filename) };
      }
      const win = window as unknown as { File: typeof File; DataTransfer: typeof DataTransfer };
      const domFile = new win.File([new Uint8Array(file.bytes)], file.filename, {
        type: file.contentType || 'application/octet-stream',
      });
      const dt = new win.DataTransfer();
      dt.items.add(domFile as never);
      for (const type of ['dragenter', 'dragover', 'drop']) {
        const ev = new (window.Event as unknown as typeof Event)(type, {
          bubbles: true, cancelable: true,
        }) as Event & { dataTransfer?: unknown };
        Object.defineProperty(ev, 'dataTransfer', { value: dt });
        target.dispatchEvent(ev as never);
      }
      meta.inputType = 'file';
    } else if (action.type === 'upload') {
      // File manager mechanism branch: native input, else click the
      // trigger and catch the dynamic chooser, else any file input
      // already in the page. No mechanism is a first-class outcome.
      const file = ctx.opts.files?.[action.fileId!];
      if (!file) {
        return { uploadOutcome: uploadFailure('unauthorized-reference', 'resolve',
          `Vault file ${action.fileId} is not an authorized reference in this profile.`,
          'unknown', action.fileId) };
      }
      const attachTo = (input: HTMLElement, mechanism: UploadMechanism): ApplyResult | null => {
        const policy = checkUploadPolicy({
          filename: file.filename, contentType: file.contentType,
          bytes: file.bytes.length, accept: input.getAttribute?.('accept'),
          maxBytes: MAX_DOWNLOAD_BYTES, origin: originOf(session.url),
        });
        if (policy) {
          return { uploadOutcome: uploadFailure(policy.code, policy.node, policy.message,
            mechanism, action.fileId, file.filename) };
        }
        if (!setInputFiles(window, input, file)) {
          return { uploadOutcome: uploadFailure('verification-fail', 'construct',
            'Could not construct File on the target input.', mechanism,
            action.fileId, file.filename) };
        }
        input.dispatchEvent(new (window.Event as unknown as typeof Event)('input', { bubbles: true }) as never);
        input.dispatchEvent(new (window.Event as unknown as typeof Event)('change', { bubbles: true }) as never);
        meta.inputType = 'file';
        meta.uploadOutcome = {
          status: 'submitted', mechanism, fileId: action.fileId,
          filename: file.filename,
          verification: { signal: 'pending', detail: 'Attached; awaiting network or page confirmation.' },
        };
        return null;
      };
      if (targetTag === 'input' && targetType === 'file') {
        const failed = attachTo(target, 'native-input');
        if (failed) return failed;
      } else {
        // Custom upload button: click triggers dynamic/hidden input.
        target.click();
        await waitSettle(window, settleCapMs);
        const newChoosers = ctx.domChoosers.slice(ctx.choosersBefore);
        const chooserInput = newChoosers[newChoosers.length - 1]?.element as HTMLElement | undefined;
        const anyInput = chooserInput ??
          (Array.from(document.querySelectorAll('input[type="file"]'))[0] as unknown as HTMLElement | undefined);
        if (!anyInput) {
          return { uploadOutcome: uploadFailure('no-mechanism', 'mechanism',
            'Clicked the upload trigger but no file input or chooser appeared, and the page has no file input. ' +
            'Try drop-file on a drop zone, or set-file on a known input.',
            'unknown', action.fileId, file.filename) };
        }
        const failed = attachTo(anyInput, newChoosers.length ? 'dynamic-chooser' : 'native-input');
        if (failed) return failed;
      }
    } else if (action.type === 'submit') {
      const form = targetTag === 'form'
        ? target
        : (target as unknown as HTMLButtonElement).form as unknown as HTMLElement | null;
      if (!form) return { error: `Element ${action.elementId} is not a form or form control` };
      const submitter = targetTag === 'form' ? null : target;
      // Fire the submit event first: page JS may preventDefault and
      // handle it (SPA), in which case native submission must not run.
      const SubmitEventCtor = (window as unknown as { SubmitEvent?: typeof Event }).SubmitEvent
        ?? (window.Event as unknown as typeof Event);
      const ev = new SubmitEventCtor('submit', { bubbles: true, cancelable: true }) as Event;
      form.dispatchEvent(ev as never);
      await waitSettle(window, settleCapMs);
      finishMeta();
      if (ev.defaultPrevented) return {};
      return { formPlan: planWithFiles(form, session.url, submitter, ctx, document) };
    } else if (action.type === 'click') {
      target.click();
    }
  } finally {
    (document as unknown as { removeEventListener: (...a: unknown[]) => void })
      .removeEventListener('submit', submitListener, true);
  }

  await waitSettle(window, settleCapMs);
  // Let queued microtasks update submitEvent.prevented.
  await Promise.resolve();
  finishMeta();

  if (action.type === 'click') {
    // Submit control in a form, JS did not prevent: native submission.
    const form = (target as unknown as HTMLButtonElement).form as unknown as HTMLElement | null;
    const isSubmitControl =
      (targetTag === 'button' && (targetType === 'submit' || !target.getAttribute?.('type'))) ||
      (targetTag === 'input' && (targetType === 'submit' || targetType === 'image'));
    if (form && isSubmitControl) {
      const submitEvent = submitSeen[submitSeen.length - 1];
      if (submitEvent && !submitEvent.prevented) {
        return { formPlan: planWithFiles(form, session.url, target, ctx, document) };
      }
      if (!submitEvent) {
        // Happy DOM did not fire submit for this click: the browser
        // contract still says native submission happens.
        return { formPlan: planWithFiles(form, session.url, target, ctx, document) };
      }
      return {}; // JS prevented: SPA handled it
    }
    const href = target.getAttribute?.('href');
    if (href && !href.startsWith('#') && !href.startsWith('javascript:')) {
      const targetUrl = new URL(href, session.url).toString();
      if (target.hasAttribute?.('download')) {
        meta.downloadUrl = targetUrl;
        const name = target.getAttribute('download');
        if (name) meta.downloadFilename = name;
        return {};
      }
      const linkTarget = (target.getAttribute?.('target') ?? '').toLowerCase();
      if (linkTarget === '_blank' || linkTarget === '_new') {
        meta.popups = [...(meta.popups ?? []), { url: targetUrl, via: 'target' as const }];
        return {};
      }
      return { navigationUrl: targetUrl };
    }
  }
  return {};
}

/** Build a form plan, attaching vault bytes for file inputs by name. */
function planWithFiles(
  form: HTMLElement,
  pageUrl: string,
  submitter: HTMLElement | null,
  ctx: ApplyContext,
  document: DocumentT,
): ReturnType<typeof planFormSubmission> {
  const filesByInputName = new Map<string, FormFileEntry>();
  const fileInputs = Array.from(form.querySelectorAll('input[type="file"]')) as unknown as HTMLElement[];
  const all = interactiveElements(document);
  for (const input of fileInputs) {
    const name = input.getAttribute?.('name');
    if (!name) continue;
    // Match by prior selection elementId, else by any vault file whose
    // selection was recorded for this input position.
    const elementId = all.indexOf(input) + 1;
    const fileId = ctx.opts.fileSelections?.[String(elementId)];
    const file = fileId ? ctx.opts.files?.[fileId] : undefined;
    if (file) {
      filesByInputName.set(name, {
        filename: file.filename, contentType: file.contentType, bytes: file.bytes,
      });
    }
  }
  return planFormSubmission(form as never, pageUrl, submitter as never, filesByInputName);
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
 * navigates, a navigate action, or a native form submission ends the
 * sequence: remaining actions belong to the next page and are
 * reported as not executed, never silently applied elsewhere.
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
  for (const action of actions) {
    const problem = validateAction(action);
    if (problem) return { status: 400, payload: { error: problem }, meta };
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

  const dom = await buildDOM(session.html, session.url, {
    externalResources: 'full',
    cookies: session.cookies,
    storage: opts.storage,
    settings: opts.settings,
  });
  const { window, document, vitality } = dom;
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
  const allPopups = () => metas.flatMap(m => m.popups ?? []);
  const allLive = () => {
    const seen = new Map<string, LiveConnectionRecord>();
    for (const m of metas) for (const c of m.liveConnections ?? []) seen.set(c.url + c.kind, c);
    for (const c of dom.liveConnections) seen.set(c.url + c.kind, c);
    return [...seen.values()];
  };

  // Re-apply prior vault file selections so submit carries the file
  // even when set-file happened in an earlier act.
  if (opts.fileSelections && opts.files) {
    for (const [elementId, fileId] of Object.entries(opts.fileSelections)) {
      const file = opts.files[fileId];
      if (!file) continue;
      const target = resolveTarget(window, document, session, Number(elementId));
      if (target && target.tagName?.toLowerCase() === 'input' &&
          (target.getAttribute?.('type') ?? '').toLowerCase() === 'file') {
        setInputFiles(window, target, file);
      }
    }
  }

  const perceiveResult = async (
    input: Parameters<typeof perceive>[0],
    extraPayload: Record<string, unknown> = {},
    finalMeta: Partial<ActMeta> = {},
  ): Promise<ActOutcome> => {
    const result = await perceive(input);
    if (result.storage) harvests.push(result.storage);
    const { storage: _storage, popups: resultPopups, liveConnections: resultLive, ...rest } = result;
    const popups = [...allPopups(), ...(resultPopups ?? [])];
    const live = [...allLive(), ...(resultLive ?? [])];
    const network = dom.networkRequests.slice(0, 50);
    const uploadMeta = [...metas].reverse().find(m => m.uploadOutcome);
    const formMeta = metas.find(m => m.formSubmission);
    let uploadOutcome = uploadMeta?.uploadOutcome;
    const uploadAction = [...actions].reverse()
      .find(a => a.type === 'set-file' || a.type === 'upload' || a.type === 'drop-file');
    if (uploadAction || network.some(r => r.fileNames?.length) || formMeta) {
      const mechanism: UploadMechanism = uploadOutcome?.mechanism ??
        (uploadAction?.type === 'drop-file' ? 'drag-drop'
          : formMeta ? 'native-input' : 'immediate-js');
      const file = uploadAction?.fileId ? opts.files?.[uploadAction.fileId] : undefined;
      const requests = formMeta && !network.some(r => r.fileNames?.length)
        ? [{
            method: formMeta.formSubmission!.method,
            url: formMeta.formSubmission!.finalUrl,
            via: 'form' as const, route: 'multipart' as const,
            status: formMeta.formSubmission!.statusCode,
            ok: formMeta.formSubmission!.statusCode < 400,
            fileNames: file ? [file.filename] : undefined,
            bytesSent: file?.bytes.length,
            at: Date.now(),
          }]
        : network;
      uploadOutcome = verifyUploadOutcome({
        mechanism,
        fileId: uploadAction?.fileId ?? uploadOutcome?.fileId,
        filename: file?.filename ?? uploadOutcome?.filename,
        requests,
        pageStateSignal: uploadOutcome?.status === 'submitted'
          ? `File attached via ${mechanism}.` : undefined,
      });
    }
    return finish({
      status: 200,
      payload: {
        ...rest,
        contentTrust: 'untrusted-page-content',
        ...(popups.length ? { popups } : {}),
        ...(live.length ? { liveConnections: live } : {}),
        ...(network.length ? { networkRequests: network } : {}),
        ...(uploadOutcome ? { uploadOutcome } : {}),
        ...(single ? {} : { sequence: { executed: metas.length, total: actions.length } }),
        ...extraPayload,
      },
      meta: {
        ...meta,
        ...finalMeta,
        popups: popups.length ? popups : undefined,
        liveConnections: live.length ? live : undefined,
        downloadUrl: metas.find(m => m.downloadUrl)?.downloadUrl,
        downloadFilename: metas.find(m => m.downloadFilename)?.downloadFilename,
        inputType: metas.find(m => m.inputType)?.inputType,
        scrollState: [...metas].reverse().find(m => m.scrollState)?.scrollState ?? result.scrollState,
        validationErrors: metas.flatMap(m => m.validationErrors ?? []),
        formSubmission: metas.find(m => m.formSubmission)?.formSubmission,
        uploadOutcome,
        networkRequests: network.length ? network : undefined,
      },
    });
  };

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
    return perceiveResult({
      url: targetUrl,
      sessionId: sessionIdRaw,
      cookies: jar,
      expectedVersion,
      settings: opts.settings,
      storage: targetStorage,
    }, {}, { finalUrl: targetUrl });
  };

  const submitForm = async (
    plan: ReturnType<typeof planFormSubmission>,
    actionMeta: ActMeta,
  ): Promise<ActOutcome> => {
    if (plan.validationErrors.length > 0) {
      actionMeta.validationErrors = plan.validationErrors;
      // Browser behavior: submission blocked, page stays, errors shown.
      const mutatedHtml = serializeDocument(document, session.html);
      const jar = harvestDocumentCookies(sanitizeJar(session.cookies), document.cookie, session.url);
      collectHarvest();
      const lastHarvest = harvests[harvests.length - 1];
      window.happyDOM.close();
      return perceiveResult({
        html: mutatedHtml, url: session.url, sessionId, cookies: jar,
        expectedVersion, settings: opts.settings,
        storage: opts.storage
          ? { local: lastHarvest?.local ?? {}, session: lastHarvest?.session ?? {} }
          : undefined,
      }, {
        validationErrors: plan.validationErrors,
        formSubmission: { method: plan.method, actionUrl: plan.actionUrl, blocked: 'client-validation' },
      }, { finalUrl: session.url });
    }
    if (plan.target && ['_blank', '_new'].includes(plan.target.toLowerCase())) {
      const encoded = encodeFormSubmission(plan);
      actionMeta.popups = [...(actionMeta.popups ?? []),
        { url: encoded.url, via: 'form-target' as const }];
      // Pop-up form: opener page stays. The pop-up tab perceives the
      // action URL; POST bodies do not transfer across tabs, stated
      // honestly in the payload.
      const mutatedHtml = serializeDocument(document, session.html);
      const jar = harvestDocumentCookies(sanitizeJar(session.cookies), document.cookie, session.url);
      collectHarvest();
      const lastHarvest = harvests[harvests.length - 1];
      window.happyDOM.close();
      return perceiveResult({
        html: mutatedHtml, url: session.url, sessionId, cookies: jar,
        expectedVersion, settings: opts.settings,
        storage: opts.storage
          ? { local: lastHarvest?.local ?? {}, session: lastHarvest?.session ?? {} }
          : undefined,
      }, {
        formSubmission: {
          method: plan.method, actionUrl: plan.actionUrl, target: plan.target,
          note: plan.method === 'POST'
            ? 'Form targeted a new tab; POST body does not transfer, pop-up tab opens the action URL.'
            : 'Form targeted a new tab; pop-up tab opens the encoded action URL.',
        },
      }, { finalUrl: session.url });
    }

    const encoded = encodeFormSubmission(plan);
    collectHarvest();
    const jar = harvestDocumentCookies(sanitizeJar(session.cookies), document.cookie, session.url);
    window.happyDOM.close();
    let fetched;
    try {
      fetched = await fetchFormSubmission(
        encoded.url, plan.method, encoded.body, encoded.contentType,
        jar, opts.settings, session.url,
      );
    } catch (err) {
      const message = err instanceof NetworkFetchError ? err.message : 'Form submission failed';
      return finish({
        status: 502,
        payload: { error: message, code: 'form_submission_failed' },
        meta: { ...meta, ...actionMeta },
      });
    }
    actionMeta.formSubmission = {
      method: plan.method, actionUrl: plan.actionUrl,
      statusCode: fetched.statusCode, finalUrl: fetched.finalUrl,
    };
    const targetStorage = opts.storage
      ? (opts.storageForUrl?.(fetched.finalUrl) ??
        (originOf(fetched.finalUrl) === originOf(session.url)
          ? { local: harvests[harvests.length - 1]?.local ?? {}, session: harvests[harvests.length - 1]?.session ?? {} }
          : { local: {}, session: {} }))
      : undefined;
    const outcome = await perceiveResult({
      html: fetched.html, url: fetched.finalUrl, sessionId,
      cookies: fetched.cookies, expectedVersion, settings: opts.settings,
      storage: targetStorage,
    }, {
      formSubmission: actionMeta.formSubmission,
    }, { finalUrl: fetched.finalUrl });
    // Server validation errors from the response page, when present.
    try {
      const check = await buildDOM(fetched.html, fetched.finalUrl, { externalResources: 'none' });
      const serverErrors = extractServerValidationErrors(check.document);
      check.window.happyDOM.close();
      if (serverErrors.length) {
        outcome.payload.validationErrors = serverErrors;
        outcome.meta.validationErrors = serverErrors;
      }
    } catch { /* extraction is best effort */ }
    return outcome;
  };

  let executed = 0;
  for (const action of actions) {
    const actionMeta: ActMeta = { actionType: action.type };
    metas.push(actionMeta);

    if (action.type === 'navigate') {
      executed++;
      return navigateTo(action.url!);
    }

    const applied = await applyAction(
      window, document, session, action, actionMeta, single ? 2500 : 1200,
      {
        opts, popupsBefore: dom.popups.length, domPopups: dom.popups,
        domLiveConnections: dom.liveConnections, domNetwork: dom.networkRequests,
        networkBefore: dom.networkRequests.length, domChoosers: dom.fileChoosers,
        choosersBefore: dom.fileChoosers.length,
      },
    );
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
    if (applied.uploadOutcome && applied.uploadOutcome.status === 'failed') {
      actionMeta.uploadOutcome = applied.uploadOutcome;
      window.happyDOM.close();
      return finish({
        status: 422,
        payload: {
          error: applied.uploadOutcome.failure?.message ?? 'Upload failed',
          code: applied.uploadOutcome.failure?.code,
          uploadOutcome: applied.uploadOutcome,
          ...(single ? {} : { sequence: { executed, total: actions.length, failedAt: executed } }),
        },
        meta: { ...meta, ...actionMeta },
      });
    }
    if (applied.error) {
      window.happyDOM.close();
      return finish({
        status: 400,
        payload: {
          error: applied.error,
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

    if (applied.formPlan) return submitForm(applied.formPlan, actionMeta);
    if (applied.navigationUrl) return navigateTo(applied.navigationUrl);
    if (actionMeta.downloadUrl) break;
  }

  const mutatedHtml = serializeDocument(document, session.html);
  const jar = harvestDocumentCookies(sanitizeJar(session.cookies), document.cookie, session.url);
  collectHarvest();
  const lastHarvest = harvests[harvests.length - 1];
  const scrollState = (window.scrollX || window.scrollY)
    ? { x: window.scrollX || 0, y: window.scrollY || 0 } : undefined;
  window.happyDOM.close();

  const outcome = await perceiveResult({
    html: mutatedHtml,
    url: session.url,
    sessionId,
    cookies: jar,
    expectedVersion,
    settings: opts.settings,
    storage: opts.storage
      ? { local: lastHarvest?.local ?? {}, session: lastHarvest?.session ?? {} }
      : undefined,
  }, {
    intervention: intervention ?? null,
    jsErrors,
    ...(scrollState ? { scrollState } : {}),
  }, { finalUrl: session.url, scrollState });
  if (outcome.meta.validationErrors && outcome.meta.validationErrors.length === 0) {
    delete outcome.meta.validationErrors;
  }
  return outcome;
}

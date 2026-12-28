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
  ActAction, ExecutionSettings, FileChooserInfo, LiveConnectionRecord,
  PopupRecord, SessionState, StorageHarvest, StorageSnapshot,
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
import { listActionable } from './actionable';
import { waitForWindowModules } from './modules';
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
  /** File chooser opened by this action, awaiting resolve or cancel. */
  fileChooser?: FileChooserInfo;
  /** Pending chooser was resolved with files by this action. */
  chooserResolved?: boolean;
  /** Pending chooser was cancelled; cancelEventFired says whether the
   * input was still in the page to receive the cancel event. */
  chooserCancelled?: { cancelEventFired: boolean };
  networkRequests?: NetworkRequestRecord[];
}

export interface ActOutcome {
  status: number;
  payload: Record<string, unknown>;
  meta: ActMeta;
  /** Per-action metas for sequences. */
  metas?: ActMeta[];
  storageHarvests?: StorageHarvest[];
  /** IndexedDB metadata counts from the last harvest. */
  storageReport?: { indexedDB: import('./types').IndexedDBReport };
}

export interface VaultFile {
  filename: string;
  contentType: string;
  bytes: Buffer;
  lastModified?: number;
}

export interface ActOptions {
  settings?: ExecutionSettings;
  storage?: StorageSnapshot;
  storageForUrl?: (url: string) => StorageSnapshot;
  /** Vault files by fileId, resolved by the tab runtime (v2 uploads). */
  files?: Record<string, VaultFile>;
  /** Prior set-file selections by elementId, re-applied before actions
   * so files chosen in an earlier act are present at submit time. */
  fileSelections?: Record<string, string[]>;
  /** Pending chooser descriptor from tab state (chooser resolve/cancel). */
  pendingChooser?: FileChooserInfo & { url?: string | null };
}

const KNOWN_ACTIONS = new Set([
  'fill', 'click', 'navigate', 'scroll', 'select', 'hover', 'submit',
  'set-file', 'upload', 'drop-file', 'chooser-resolve', 'chooser-cancel',
]);

/** Vault references named by an action: fileIds wins, fileId is legacy single. */

/**
 * Set a field value the way typing does. Frameworks with controlled
 * inputs install their own value setter on the element to track
 * changes; assigning el.value directly updates their tracker too,
 * so the following input event looks like no change and state never
 * updates, then the next re-render wipes the field. Calling the
 * prototype setter bypasses the tracker, exactly like real typing.
 */
function setFieldValue(window: unknown, target: Element, value: string): void {
  const tag = target.tagName?.toLowerCase();
  const proto = tag === 'textarea'
    ? (window as unknown as { HTMLTextAreaElement?: { prototype: object } })
        .HTMLTextAreaElement?.prototype
    : tag === 'select'
      ? (window as unknown as { HTMLSelectElement?: { prototype: object } })
          .HTMLSelectElement?.prototype
      : (window as unknown as { HTMLInputElement?: { prototype: object } })
          .HTMLInputElement?.prototype;
  const setter = proto
    ? Object.getOwnPropertyDescriptor(proto, 'value')?.set
    : undefined;
  if (setter) setter.call(target, value);
  else (target as unknown as HTMLInputElement).value = value;
}

export function actionFileIds(action: ActAction): string[] {
  if (Array.isArray(action.fileIds)) return action.fileIds;
  return action.fileId ? [action.fileId] : [];
}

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
      if (!action.fileId && action.fileIds === undefined) {
        return 'set-file requires `fileId` or `fileIds` (profile vault references; empty fileIds clears)';
      }
      return fileIdsProblem(action);
    case 'upload':
      if (!action.fileId && action.fileIds === undefined) {
        return 'upload requires `fileId` or `fileIds` (profile vault references; empty fileIds clears)';
      }
      return fileIdsProblem(action);
    case 'drop-file':
      if (action.elementId === undefined) return 'drop-file requires `elementId` (drop target)';
      if (!action.fileId && !(action.fileIds && action.fileIds.length > 0)) {
        return 'drop-file requires `fileId` or non-empty `fileIds` (profile vault references)';
      }
      return fileIdsProblem(action);
    case 'chooser-resolve':
      if (!action.fileId && action.fileIds === undefined) {
        return 'chooser-resolve requires `fileIds` (empty array clears the selection)';
      }
      return fileIdsProblem(action);
    case 'chooser-cancel':
      return null;
    case 'scroll':
      return null; // elementId, x/y, deltas, or bare scroll-down all valid
    default:
      return null;
  }
}

function fileIdsProblem(action: ActAction): string | null {
  if (action.fileIds !== undefined &&
      (!Array.isArray(action.fileIds) || action.fileIds.some(id => typeof id !== 'string' || !id))) {
    return '`fileIds` must be an array of vault file reference strings';
  }
  if (action.fileIds && action.fileIds.length > 50) return '`fileIds` is capped at 50 files';
  return null;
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
      Promise.all([
        window.happyDOM.waitUntilComplete(),
        waitForWindowModules(window as object, capMs),
      ]),
      new Promise<void>(resolve => setTimeout(resolve, capMs)),
    ]);
  } catch { /* ignore */ }
}

type WindowT = Awaited<ReturnType<typeof buildDOM>>['window'];
type DocumentT = Awaited<ReturnType<typeof buildDOM>>['document'];

function interactiveElements(document: DocumentT): HTMLElement[] {
  // Canonical enumeration shared with every map tier: elementId n
  // here is map ID n, by construction.
  return listActionable(document as never) as unknown as HTMLElement[];
}

function resolveTarget(
  window: WindowT, document: DocumentT, session: SessionState, elementId: number,
): HTMLElement | undefined {
  const canonical = interactiveElements(document)[elementId - 1];
  if (canonical) return canonical;
  if (session.tier === 'vdom') {
    const roots = findFiberRoots(window as unknown as Record<string, unknown>);
    const fiber = roots.length > 0 ? findFiberById(roots, elementId) : null;
    if (fiber?.stateNode) return fiber.stateNode as HTMLElement;
  }
  return undefined;
}

function constructDomFile(window: WindowT, file: VaultFile): unknown {
  const win = window as unknown as { File: typeof File };
  return new win.File([new Uint8Array(file.bytes)], file.filename, {
    type: file.contentType || 'application/octet-stream',
    ...(file.lastModified !== undefined ? { lastModified: file.lastModified } : {}),
  });
}

/**
 * Replace an input selection with vault files (empty array clears).
 * Replace semantics always fire input/change at the call site, even
 * when the same files are re-selected: deterministic for agents,
 * where a human picker might treat re-selection as a cancel.
 */
function setInputFiles(window: WindowT, target: HTMLElement, files: VaultFile[]): boolean {
  try {
    const win = window as unknown as { DataTransfer: typeof DataTransfer };
    const dt = new win.DataTransfer();
    for (const file of files) dt.items.add(constructDomFile(window, file) as never);
    (target as unknown as HTMLInputElement).files = dt.files as never;
    return ((target as unknown as HTMLInputElement).files?.length ?? 0) === files.length;
  } catch {
    return false;
  }
}

interface ResolvedFiles {
  files: VaultFile[];
  missingId?: string;
}

function resolveActionFiles(ctx: ApplyContext, action: ActAction): ResolvedFiles {
  const files: VaultFile[] = [];
  for (const fileId of actionFileIds(action)) {
    const file = ctx.opts.files?.[fileId];
    if (!file) return { files, missingId: fileId };
    files.push(file);
  }
  return { files };
}

/**
 * Policy node plus multiple enforcement for attaching files to an
 * input. Returns a structured failure outcome, or null when attached
 * (input/change events are the caller's to fire).
 */
function attachFilesToInput(
  window: WindowT,
  input: HTMLElement,
  files: VaultFile[],
  fileIds: string[],
  mechanism: UploadMechanism,
  session: SessionState,
): UploadOutcome | null {
  const multiple = (input as unknown as HTMLInputElement).multiple === true ||
    input.hasAttribute?.('multiple');
  if (!multiple && files.length > 1) {
    return {
      ...uploadFailure('too-many-files', 'policy',
        `Input does not accept multiple files; ${files.length} files were supplied. ` +
        'Supply one file, or target an input with the multiple attribute.',
        mechanism, fileIds[0], files[0]?.filename),
      fileIds, filenames: files.map(f => f.filename),
    };
  }
  for (let i = 0; i < files.length; i++) {
    const policy = checkUploadPolicy({
      filename: files[i].filename, contentType: files[i].contentType,
      bytes: files[i].bytes.length, accept: input.getAttribute?.('accept'),
      maxBytes: MAX_DOWNLOAD_BYTES, origin: originOf(session.url),
    });
    if (policy) {
      return {
        ...uploadFailure(policy.code, policy.node, policy.message,
          mechanism, fileIds[i], files[i].filename),
        fileIds, filenames: files.map(f => f.filename),
      };
    }
  }
  if (!setInputFiles(window, input, files)) {
    return {
      ...uploadFailure('verification-fail', 'construct',
        'Could not construct File objects on the target input.', mechanism,
        fileIds[0], files[0]?.filename),
      fileIds, filenames: files.map(f => f.filename),
    };
  }
  return null;
}

function fireInputChange(window: WindowT, input: HTMLElement): void {
  input.dispatchEvent(new (window.Event as unknown as typeof Event)('input', { bubbles: true }) as never);
  input.dispatchEvent(new (window.Event as unknown as typeof Event)('change', { bubbles: true }) as never);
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
  domChoosers: { accept?: string; multiple: boolean; capture?: string; element: unknown }[];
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
    // A click that activated a file input opened a chooser. Surface
    // it as a pending chooser for the agent to resolve or cancel,
    // unless this same action already supplied files (upload branch).
    if (action.type === 'click' && !meta.fileChooser) {
      const opened = ctx.domChoosers.slice(ctx.choosersBefore);
      const last = opened[opened.length - 1];
      if (last) {
        const all = interactiveElements(document);
        const idx = all.indexOf(last.element as HTMLElement);
        const trigger = action.elementId !== undefined ? all[action.elementId - 1] : undefined;
        const dynamic = !!trigger && trigger !== (last.element as HTMLElement) &&
          trigger.tagName?.toLowerCase() !== 'label';
        meta.fileChooser = {
          ...(idx >= 0 ? { elementId: idx + 1 } : {}),
          multiple: last.multiple,
          accept: last.accept ?? null,
          capture: last.capture ?? null,
          pending: true,
          ...(action.elementId !== undefined ? { triggerElementId: action.elementId } : {}),
          ...(dynamic ? { dynamic: true } : {}),
        };
      }
    }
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
    const fileIds = actionFileIds(action);
    const { files, missingId } = resolveActionFiles(ctx, action);
    if (missingId) {
      return { uploadOutcome: uploadFailure('unauthorized-reference', 'resolve',
        `Vault file ${missingId} is not an authorized reference in this profile.`,
        'unknown', missingId) };
    }
    const input = Array.from(document.querySelectorAll('input[type="file"]'))[0] as unknown as HTMLElement | undefined;
    if (!input) {
      return { uploadOutcome: uploadFailure('no-mechanism', 'mechanism',
        'Page has no file input. Pass elementId of an upload button or drop zone.',
        'unknown', fileIds[0], files[0]?.filename) };
    }
    const failed = attachFilesToInput(window, input, files, fileIds, 'native-input', session);
    if (failed) return { uploadOutcome: failed };
    fireInputChange(window, input);
    meta.inputType = 'file';
    const inputIdx = interactiveElements(document).indexOf(input);
    if (inputIdx >= 0) meta.elementId = inputIdx + 1;
    meta.uploadOutcome = {
      status: 'submitted', mechanism: 'native-input',
      fileId: fileIds[0], filename: files[0]?.filename,
      fileIds, filenames: files.map(f => f.filename),
      verification: { signal: 'pending', detail: files.length
        ? 'Attached; awaiting network or page confirmation.'
        : 'Selection cleared.' },
    };
    await waitSettle(window, settleCapMs);
    finishMeta();
    return {};
  }

  // Pending chooser resolution. The chooser was opened by an earlier
  // click act and checkpointed on the tab; this act rebuilds the
  // page from the checkpoint and attaches to the same input (by
  // elementId, falling back to the first input matching the chooser
  // descriptor), or fires the cancel event the page listens for.
  if (action.type === 'chooser-resolve' || action.type === 'chooser-cancel') {
    const pending = ctx.opts.pendingChooser;
    const findInput = (): HTMLElement | undefined => {
      const elementId = action.elementId ?? pending?.elementId;
      if (elementId !== undefined) {
        const el = resolveTarget(window, document, session, elementId);
        if (el && el.tagName?.toLowerCase() === 'input' &&
            (el.getAttribute?.('type') ?? '').toLowerCase() === 'file') return el;
      }
      const inputs = Array.from(document.querySelectorAll('input[type="file"]')) as unknown as HTMLElement[];
      return inputs.find(el =>
        ((el as unknown as HTMLInputElement).multiple === true) === (pending?.multiple ?? false) &&
        (el.getAttribute?.('accept') ?? null) === (pending?.accept ?? null)) ?? inputs[0];
    };
    let input = findInput();
    if (action.type === 'chooser-resolve' && pending?.dynamic &&
        pending.triggerElementId !== undefined) {
      // The dynamic input in the checkpoint has no change listener:
      // it was wired by page JS in a dead page execution. Re-click
      // the trigger so the page recreates a wired input, then attach
      // to that newest chooser input, as a same-execution picker would.
      const trigger = resolveTarget(window, document, session, pending.triggerElementId);
      if (trigger) {
        const choosersBeforeResolve = ctx.domChoosers.length;
        trigger.click();
        await waitSettle(window, settleCapMs);
        const reopened = ctx.domChoosers.slice(choosersBeforeResolve);
        const fresh = reopened[reopened.length - 1]?.element as HTMLElement | undefined;
        if (fresh) input = fresh;
      }
    }
    if (action.type === 'chooser-cancel') {
      let cancelEventFired = false;
      if (input) {
        input.dispatchEvent(new (window.Event as unknown as typeof Event)('cancel', { bubbles: true }) as never);
        cancelEventFired = true;
      }
      meta.chooserCancelled = { cancelEventFired };
      meta.inputType = 'file';
      await waitSettle(window, settleCapMs);
      finishMeta();
      return {};
    }
    const fileIds = actionFileIds(action);
    const { files, missingId } = resolveActionFiles(ctx, action);
    if (missingId) {
      return { uploadOutcome: uploadFailure('unauthorized-reference', 'resolve',
        `Vault file ${missingId} is not an authorized reference in this profile.`,
        'dynamic-chooser', missingId) };
    }
    if (!input) {
      return { uploadOutcome: uploadFailure('no-mechanism', 'mechanism',
        'Pending chooser input is no longer in the page. Cancel the chooser or click the upload trigger again.',
        'dynamic-chooser', fileIds[0], files[0]?.filename) };
    }
    const failed = attachFilesToInput(window, input, files, fileIds, 'dynamic-chooser', session);
    if (failed) return { uploadOutcome: failed };
    fireInputChange(window, input);
    meta.inputType = 'file';
    meta.chooserResolved = true;
    const idx = interactiveElements(document).indexOf(input);
    if (idx >= 0) meta.elementId = idx + 1;
    meta.uploadOutcome = {
      status: 'submitted', mechanism: 'dynamic-chooser',
      fileId: fileIds[0], filename: files[0]?.filename,
      fileIds, filenames: files.map(f => f.filename),
      verification: { signal: 'pending', detail: files.length
        ? 'Attached via pending chooser; awaiting network or page confirmation.'
        : 'Selection cleared via pending chooser.' },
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
      try { target.focus?.(); } catch { /* focus is best effort */ }
      setFieldValue(window, target, action.value!);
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
      setFieldValue(window, target, action.value!);
      target.dispatchEvent(new (window.Event as unknown as typeof Event)('input', { bubbles: true }));
      target.dispatchEvent(new (window.Event as unknown as typeof Event)('change', { bubbles: true }));
    } else if (action.type === 'set-file') {
      if (targetTag !== 'input' || targetType !== 'file') {
        return { error: `Element ${action.elementId} is not a file input` };
      }
      const fileIds = actionFileIds(action);
      const { files, missingId } = resolveActionFiles(ctx, action);
      if (missingId) {
        return { uploadOutcome: uploadFailure('unauthorized-reference', 'resolve',
          `Vault file ${missingId} is not an authorized reference in this profile.`,
          'native-input', missingId) };
      }
      const failed = attachFilesToInput(window, target, files, fileIds, 'native-input', session);
      if (failed) return { uploadOutcome: failed };
      fireInputChange(window, target);
      meta.inputType = 'file';
      meta.uploadOutcome = {
        status: 'submitted', mechanism: 'native-input',
        fileId: fileIds[0], filename: files[0]?.filename,
        fileIds, filenames: files.map(f => f.filename),
        verification: { signal: 'pending', detail: files.length
          ? 'Attached; awaiting network or page confirmation.'
          : 'Selection cleared.' },
      };

    } else if (action.type === 'drop-file') {
      const fileIds = actionFileIds(action);
      const { files, missingId } = resolveActionFiles(ctx, action);
      if (missingId) {
        return { uploadOutcome: uploadFailure('unauthorized-reference', 'resolve',
          `Vault file ${missingId} is not an authorized reference in this profile.`,
          'drag-drop', missingId) };
      }
      for (let i = 0; i < files.length; i++) {
        const policy = checkUploadPolicy({
          filename: files[i].filename, contentType: files[i].contentType,
          bytes: files[i].bytes.length, maxBytes: MAX_DOWNLOAD_BYTES,
          origin: originOf(session.url),
        });
        if (policy) {
          return { uploadOutcome: {
            ...uploadFailure(policy.code, policy.node, policy.message,
              'drag-drop', fileIds[i], files[i].filename),
            fileIds, filenames: files.map(f => f.filename),
          } };
        }
      }
      const win = window as unknown as { DataTransfer: typeof DataTransfer };
      const dt = new win.DataTransfer();
      for (const file of files) dt.items.add(constructDomFile(window, file) as never);
      // Browsers fire dragleave at the drop target after drop;
      // without it drag-state trackers (dropzone libraries counting
      // entered targets) stay stuck in drag-active forever.
      for (const type of ['dragenter', 'dragover', 'drop', 'dragleave']) {
        const ev = new (window.Event as unknown as typeof Event)(type, {
          bubbles: true, cancelable: true,
        }) as Event & { dataTransfer?: unknown };
        Object.defineProperty(ev, 'dataTransfer', { value: dt });
        target.dispatchEvent(ev as never);
        if (type === 'dragenter') {
          // Dropzone libraries evaluate dragged files async on
          // dragenter and dispatch drag-active when that resolves.
          // Firing drop in the same tick lets the enter dispatch
          // land after drop's reset, sticking drag-active on.
          // Human drags separate enter and drop; yield likewise.
          await new Promise(resolve => setTimeout(resolve, 25));
        }
      }
      meta.inputType = 'file';
      meta.uploadOutcome = {
        status: 'submitted', mechanism: 'drag-drop',
        fileId: fileIds[0], filename: files[0]?.filename,
        fileIds, filenames: files.map(f => f.filename),
        verification: { signal: 'pending', detail: 'Dropped; awaiting network or page confirmation.' },
      };
    } else if (action.type === 'upload') {
      // File manager mechanism branch: native input, else click the
      // trigger and catch the dynamic chooser, else any file input
      // already in the page. No mechanism is a first-class outcome.
      const fileIds = actionFileIds(action);
      const { files, missingId } = resolveActionFiles(ctx, action);
      if (missingId) {
        return { uploadOutcome: uploadFailure('unauthorized-reference', 'resolve',
          `Vault file ${missingId} is not an authorized reference in this profile.`,
          'unknown', missingId) };
      }
      const attachTo = (input: HTMLElement, mechanism: UploadMechanism): ApplyResult | null => {
        const failed = attachFilesToInput(window, input, files, fileIds, mechanism, session);
        if (failed) return { uploadOutcome: failed };
        fireInputChange(window, input);
        meta.inputType = 'file';
        const inputIdx = interactiveElements(document).indexOf(input);
        if (inputIdx >= 0) meta.elementId = inputIdx + 1;
        meta.uploadOutcome = {
          status: 'submitted', mechanism,
          fileId: fileIds[0], filename: files[0]?.filename,
          fileIds, filenames: files.map(f => f.filename),
          verification: { signal: 'pending', detail: files.length
            ? 'Attached; awaiting network or page confirmation.'
            : 'Selection cleared.' },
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
            'unknown', fileIds[0], files[0]?.filename) };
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
  const filesByInputName = new Map<string, FormFileEntry[]>();
  const fileInputs = Array.from(form.querySelectorAll('input[type="file"]')) as unknown as HTMLElement[];
  const all = interactiveElements(document);
  for (const input of fileInputs) {
    const name = input.getAttribute?.('name');
    if (!name) continue;
    // Match by prior selection elementId: every vault file recorded
    // for this input position rides the submission.
    const elementId = all.indexOf(input) + 1;
    const entries: FormFileEntry[] = [];
    for (const fileId of ctx.opts.fileSelections?.[String(elementId)] ?? []) {
      const file = ctx.opts.files?.[fileId];
      if (file) {
        entries.push({
          filename: file.filename, contentType: file.contentType, bytes: file.bytes,
        });
      }
    }
    if (entries.length) filesByInputName.set(name, entries);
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

const SEQUENCE_FORBIDDEN = new Set(['back', 'forward', 'download', 'script', 'evaluate', 'chooser-resolve', 'chooser-cancel']);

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
  const collectHarvest = async () => {
    if (!opts.storage) return;
    await dom.indexedDB.drain();
    const h = harvestStorage(window, session.url, dom.indexedDB);
    if (h) harvests.push(h);
  };
  const finish = (outcome: ActOutcome): ActOutcome => ({
    ...outcome,
    metas,
    ...(opts.storage ? { storageHarvests: harvests } : {}),
    ...(harvests[harvests.length - 1]?.indexedDBReport
      ? { storageReport: { indexedDB: harvests[harvests.length - 1].indexedDBReport! } }
      : {}),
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
    for (const [elementId, fileIds] of Object.entries(opts.fileSelections)) {
      const files = fileIds.map(id => opts.files![id]).filter(Boolean);
      if (!files.length) continue;
      const target = resolveTarget(window, document, session, Number(elementId));
      if (target && target.tagName?.toLowerCase() === 'input' &&
          (target.getAttribute?.('type') ?? '').toLowerCase() === 'file') {
        setInputFiles(window, target, files);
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
      .find(a => a.type === 'set-file' || a.type === 'upload' || a.type === 'drop-file' || a.type === 'chooser-resolve');
    if (uploadAction || network.some(r => r.fileNames?.length) || formMeta) {
      const mechanism: UploadMechanism = uploadOutcome?.mechanism ??
        (uploadAction?.type === 'drop-file' ? 'drag-drop'
          : formMeta ? 'native-input' : 'immediate-js');
      const actionIds = uploadAction ? actionFileIds(uploadAction) : [];
      const actionFiles = actionIds.map(id => opts.files?.[id]).filter(Boolean) as VaultFile[];
      const file = actionFiles[0];
      const requests = formMeta && !network.some(r => r.fileNames?.length)
        ? [{
            method: formMeta.formSubmission!.method,
            url: formMeta.formSubmission!.finalUrl,
            via: 'form' as const, route: 'multipart' as const,
            status: formMeta.formSubmission!.statusCode,
            ok: formMeta.formSubmission!.statusCode < 400,
            fileNames: actionFiles.length ? actionFiles.map(f => f.filename) : undefined,
            bytesSent: actionFiles.length
              ? actionFiles.reduce((sum, f) => sum + f.bytes.length, 0) : undefined,
            at: Date.now(),
          }]
        : network;
      uploadOutcome = verifyUploadOutcome({
        mechanism,
        fileId: actionIds[0] ?? uploadOutcome?.fileId,
        filename: file?.filename ?? uploadOutcome?.filename,
        fileIds: actionIds.length ? actionIds : uploadOutcome?.fileIds,
        filenames: actionFiles.length
          ? actionFiles.map(f => f.filename) : uploadOutcome?.filenames,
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
        ...(metas.find(m => m.fileChooser)?.fileChooser
          ? { fileChooser: metas.find(m => m.fileChooser)!.fileChooser } : {}),
        ...(metas.some(m => m.chooserResolved) ? { chooserResolved: true } : {}),
        ...(metas.find(m => m.chooserCancelled)?.chooserCancelled
          ? { chooserCancelled: metas.find(m => m.chooserCancelled)!.chooserCancelled } : {}),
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
        fileChooser: metas.find(m => m.fileChooser)?.fileChooser,
        chooserResolved: metas.some(m => m.chooserResolved) || undefined,
        chooserCancelled: metas.find(m => m.chooserCancelled)?.chooserCancelled,
        networkRequests: network.length ? network : undefined,
      },
    });
  };

  const navigateTo = async (targetUrl: string): Promise<ActOutcome> => {
    await collectHarvest();
    const jar = harvestDocumentCookies(sanitizeJar(session.cookies), document.cookie, session.url);
    window.happyDOM.close();
    const targetStorage = opts.storage
      ? (opts.storageForUrl?.(targetUrl) ??
        (originOf(targetUrl) === originOf(session.url)
          ? { local: harvests[harvests.length - 1]?.local ?? {}, session: harvests[harvests.length - 1]?.session ?? {}, indexedDB: harvests[harvests.length - 1]?.indexedDB }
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
      await collectHarvest();
      const mutatedHtml = serializeDocument(document, session.html);
      const jar = harvestDocumentCookies(sanitizeJar(session.cookies), document.cookie, session.url);
      const lastHarvest = harvests[harvests.length - 1];
      window.happyDOM.close();
      return perceiveResult({
        html: mutatedHtml, htmlIsCheckpoint: true, url: session.url, sessionId, cookies: jar,
        expectedVersion, settings: opts.settings,
        storage: opts.storage
          ? { local: lastHarvest?.local ?? {}, session: lastHarvest?.session ?? {}, indexedDB: lastHarvest?.indexedDB }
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
      await collectHarvest();
      const mutatedHtml = serializeDocument(document, session.html);
      const jar = harvestDocumentCookies(sanitizeJar(session.cookies), document.cookie, session.url);
      const lastHarvest = harvests[harvests.length - 1];
      window.happyDOM.close();
      return perceiveResult({
        html: mutatedHtml, htmlIsCheckpoint: true, url: session.url, sessionId, cookies: jar,
        expectedVersion, settings: opts.settings,
        storage: opts.storage
          ? { local: lastHarvest?.local ?? {}, session: lastHarvest?.session ?? {}, indexedDB: lastHarvest?.indexedDB }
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
    await collectHarvest();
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
          ? { local: harvests[harvests.length - 1]?.local ?? {}, session: harvests[harvests.length - 1]?.session ?? {}, indexedDB: harvests[harvests.length - 1]?.indexedDB }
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

  await collectHarvest();
  const mutatedHtml = serializeDocument(document, session.html);
  const jar = harvestDocumentCookies(sanitizeJar(session.cookies), document.cookie, session.url);
  const lastHarvest = harvests[harvests.length - 1];
  const scrollState = (window.scrollX || window.scrollY)
    ? { x: window.scrollX || 0, y: window.scrollY || 0 } : undefined;
  window.happyDOM.close();

  const outcome = await perceiveResult({
    html: mutatedHtml, htmlIsCheckpoint: true,
    url: session.url,
    sessionId,
    cookies: jar,
    expectedVersion,
    settings: opts.settings,
    storage: opts.storage
      ? { local: lastHarvest?.local ?? {}, session: lastHarvest?.session ?? {}, indexedDB: lastHarvest?.indexedDB }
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

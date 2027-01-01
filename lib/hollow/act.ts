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

import { loadSession, saveSession, assertExpectedVersion } from './session';
import { stasisEnabled, stasisAct } from './stasis-pipeline';
import { withIdempotency } from './idempotency';
import { buildDOM } from './dom';
import { perceive, perceiveCore } from './pipeline';
import { getEmitter } from './sse-emitter';
import { findFiberRoots, findFiberById } from './vdom';
import type {
  ActAction, ExecutionSettings, FileChooserInfo, LiveConnectionRecord,
  PopupRecord, SessionState, StorageHarvest, StorageSnapshot,
} from './types';
import { harvestDocumentCookies, mergeCookies, sanitizeJar } from './cookies';
import { harvestStorage } from './storage';
import { serializeDocument } from './serialize';
import {
  planFormSubmission, encodeFormSubmission, extractServerValidationErrors,
  type FormFileEntry, type ValidationError,
} from './forms';
import { fetchFormSubmission, fetchUrl, NetworkFetchError } from './network';
import {
  checkUploadPolicy, verifyUploadOutcome, uploadFailure,
  type UploadMechanism, type UploadOutcome,
} from './uploads';
import { MAX_DOWNLOAD_BYTES } from './downloads';
import { listActionable } from './actionable';
import { windowModulesPending } from './modules';
import type { NetworkRequestRecord } from './types';
import {
  snapshotPage, evaluateOutcome, outcomeWarning, probeValueOf,
  type ActOutcomeReport, type PageSnapshot,
} from './outcome';
import {
  acquireLivePage, retainLivePage, invalidateLivePage, withLivePageLock,
  hashString, hashJson, type ExecutionPath, type HeldLivePage,
} from './live-keeper';
import {
  buildJournalEntry, fingerprintElement, fingerprintScore, gradePresence,
  planReconstruction, resolveReplayTarget, resolveReplayClass,
  staticMinimumClass, targetStateOf, REPLAY_CLASSES,
  type FreshPageEvidence, type JournalEntry, type JournalFingerprint,
  type ReconstructionReport, type TargetState,
} from './journal';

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
  /** Commit verification for this action (see outcome.ts). */
  outcome?: ActOutcomeReport;
  /** Internal snapshots used to finalize outcome after navigation. */
  outcomeSnapshots?: { before: PageSnapshot; after: PageSnapshot };
  outcomeNavigationUrl?: string;
  /** Internal: journal capture for selective replay. */
  journalFingerprint?: JournalFingerprint;
  journalPreState?: TargetState;
  formAttempted?: boolean;
  submitControl?: boolean;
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

/**
 * Where act wall-clock went, compact enough to ship every time.
 * Budget: median act under 3s on form pages, p95 under 8s.
 * Rebuild (page scripts re-executed so handlers exist) is the
 * floor; settle caps bound the tail so an act degrades to a
 * partial outcome with a warning instead of dying at the
 * invocation limit. budgetExceeded flags a single act over the
 * p95 budget, it does not mean the action failed: outcome says
 * whether it committed.
 */
export interface ActTimings {
  /** keeper-live: dispatched on the retained live page, no rebuild.
   * rebuilt: page scripts re-executed from the checkpoint. */
  execution: ExecutionPath;
  keeperHit: boolean;
  /** Why the keeper did not serve this act, on rebuilt acts. */
  keeperMissReason?: string;
  loadMs: number;
  rebuildMs: number;
  rebuildParseMs: number;
  rebuildJsWaitMs: number;
  fingerprintMs: number;
  dispatchMs: number;
  postPerceiveMs: number;
  totalMs: number;
  budgetMs: number;
  budgetExceeded: boolean;
}

export const ACT_BUDGET_MS = 8_000;
export const ACT_MEDIAN_TARGET_MS = 3_000;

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
  /** Keeper isolation key: profile plus tab in v2, session in v1. */
  keeperKey?: string;
  /**
   * Selective replay reconstruction before the act. Default:
   * reconstruct on keeper miss when the journal requires it.
   * true forces rebuild plus replay even on a keeper hit, false
   * disables reconstruction and acts on raw checkpoint state.
   */
  reconstruct?: boolean;
  /** Include post-act HTML as domDelta (Mirror repaint). */
  includeDomDelta?: boolean;
  runtime?: 'happy-dom' | 'stasis';
  idempotencyKey?: string;
  /** Internal: reconstruct and perceive only, no requested action. */
  reconstructOnly?: boolean;
}

const KNOWN_ACTIONS = new Set([
  'fill', 'click', 'navigate', 'scroll', 'select', 'hover', 'submit',
  'key', 'set-file', 'upload', 'drop-file', 'chooser-resolve', 'chooser-cancel',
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

/**
 * Realistic interaction sequences.
 *
 * Autocomplete/combobox widgets (Greenhouse country flyout, flight
 * origin/destination, custom-question dropdowns) do not open on a
 * bare value-set plus input/change: they listen for focus, keydown,
 * beforeinput, per-character input with data, and mousedown on
 * options. The old fill dispatched none of those, so the value
 * persisted, no options ever rendered, and the next click silently
 * did nothing. These helpers replay the event order a real user's
 * keyboard and mouse produce, through the native value setter so
 * controlled inputs still see each step as typing.
 */

type AnyWindow = Record<string, unknown>;

function makeEvent(
  window: unknown, ctorName: string, type: string, init: Record<string, unknown>,
): Event {
  const win = window as AnyWindow;
  const Ctor = (win[ctorName] ?? win.Event) as typeof Event;
  try {
    return new Ctor(type, init as EventInit);
  } catch {
    const ev = new (win.Event as typeof Event)(type, init as EventInit);
    for (const [k, v] of Object.entries(init)) {
      if (k !== 'bubbles' && k !== 'cancelable' && k !== 'composed') {
        try { Object.defineProperty(ev, k, { value: v }); } catch { /* read-only */ }
      }
    }
    return ev;
  }
}

function dispatch(
  window: unknown, target: Element, ctorName: string, type: string,
  init: Record<string, unknown> = {},
): boolean {
  const ev = makeEvent(window, ctorName, type, {
    bubbles: true, cancelable: true, composed: true, ...init,
  });
  return target.dispatchEvent(ev as never);
}

/** Focus like a user arriving in the field; no blur is ever forced. */
function focusElement(document: DocumentT, target: HTMLElement): void {
  try {
    if ((document as unknown as { activeElement?: unknown }).activeElement !== target) {
      target.focus?.();
    }
  } catch { /* focus is best effort */ }
}

function roleTokensOf(el: Element): string[] {
  return (el.getAttribute?.('role') ?? '').trim().toLowerCase().split(/\s+/).filter(Boolean);
}

/** Combobox/autocomplete shape: fill and click must leave it open. */
function isComboboxLike(target: HTMLElement): boolean {
  const roles = roleTokensOf(target);
  if (roles.includes('combobox')) return true;
  if (target.hasAttribute?.('aria-expanded') ||
      target.hasAttribute?.('aria-autocomplete') ||
      target.hasAttribute?.('aria-controls') ||
      target.hasAttribute?.('aria-owns') ||
      target.hasAttribute?.('list')) return true;
  const haspopup = (target.getAttribute?.('aria-haspopup') ?? '').toLowerCase();
  return haspopup === 'listbox' || haspopup === 'menu' || haspopup === 'true';
}

/** Pickable dropdown items currently in the document. */
function optionCount(document: DocumentT): number {
  try {
    return document.querySelectorAll(
      '[role="option" i], [role="menuitem" i], [role="menuitemcheckbox" i], ' +
      '[role="menuitemradio" i], [aria-selected], ' +
      '[role="listbox" i] > *, [role="menu" i] > *',
    ).length;
  } catch {
    return 0;
  }
}

/**
 * Bounded wait for async dropdown rendering (debounced fetch,
 * setTimeout render) after a fill/click on a combobox-like target.
 * Exits as soon as the option count grows and holds for two polls;
 * a combobox that never opens costs the cap, a plain field costs
 * nothing because callers only invoke this for combobox shapes.
 */
async function waitForOptions(
  document: DocumentT, before: number, capMs = 900,
): Promise<void> {
  const deadline = Date.now() + capMs;
  let stablePolls = 0;
  let last = optionCount(document);
  while (Date.now() < deadline) {
    if (last > before) {
      stablePolls++;
      if (stablePolls >= 2) return;
    }
    await new Promise(resolve => setTimeout(resolve, 40));
    const now = optionCount(document);
    if (now !== last) { last = now; stablePolls = 0; }
  }
}

const KEY_CODES: Record<string, [string, number]> = {
  ' ': ['Space', 32], '\n': ['Enter', 13], '\t': ['Tab', 9],
  '.': ['Period', 190], ',': ['Comma', 188], '-': ['Minus', 189],
  '_': ['Minus', 189], '@': ['Digit2', 50], '/': ['Slash', 191],
  "'": ['Quote', 222], ':': ['Semicolon', 186], ';': ['Semicolon', 186],
};

const NAMED_KEYS: Record<string, [string, number]> = {
  ArrowDown: ['ArrowDown', 40], ArrowUp: ['ArrowUp', 38],
  ArrowLeft: ['ArrowLeft', 37], ArrowRight: ['ArrowRight', 39],
  Enter: ['Enter', 13], Escape: ['Escape', 27], Tab: ['Tab', 9],
  Home: ['Home', 36], End: ['End', 35],
  PageDown: ['PageDown', 34], PageUp: ['PageUp', 33],
  Backspace: ['Backspace', 8], Delete: ['Delete', 46],
  ' ': ['Space', 32],
};

function keyInit(char: string): Record<string, unknown> {
  if (NAMED_KEYS[char]) {
    const [code, keyCode] = NAMED_KEYS[char];
    return { key: char, code, keyCode, which: keyCode, charCode: 0, shiftKey: false };
  }
  let code = 'Unidentified';
  let keyCode = 0;
  if (/^[a-zA-Z]$/.test(char)) {
    code = `Key${char.toUpperCase()}`;
    keyCode = char.toUpperCase().charCodeAt(0);
  } else if (/^[0-9]$/.test(char)) {
    code = `Digit${char}`;
    keyCode = char.charCodeAt(0);
  } else if (KEY_CODES[char]) {
    [code, keyCode] = KEY_CODES[char];
  }
  return {
    key: char === '\n' ? 'Enter' : char,
    code, keyCode, which: keyCode, charCode: char.charCodeAt(0),
    shiftKey: /^[A-Z]$/.test(char) || '_@:"'.includes(char),
  };
}

const TEXT_LIKE_TYPES = new Set([
  'text', 'search', 'email', 'tel', 'url', 'password', '',
]);

/**
 * Type a value character by character: focus, then per character
 * keydown, keypress, beforeinput, native-setter value update,
 * input (with data), keyup. Values longer than ~60 chars type the
 * first 60 per character and the rest in bursts so a long cover
 * letter does not fire thousands of events; the final input event
 * always carries the complete value. Focus is kept afterwards so
 * an opened dropdown stays open for the next perceive/act; change
 * fires only for non-combobox fields (a real user has not committed
 * a combobox until they pick an option).
 */
function typeValue(
  window: WindowT, document: DocumentT, target: HTMLElement, value: string,
): void {
  focusElement(document, target);
  const tag = target.tagName?.toLowerCase();
  const editable = target.getAttribute?.('contenteditable');
  const isEditable = (editable !== null && editable !== undefined &&
    editable.toLowerCase() !== 'false') ||
    (tag !== 'input' && tag !== 'textarea' && tag !== 'select');
  const readValue = (): string => isEditable
    ? (target.textContent ?? '')
    : String((target as unknown as HTMLInputElement).value ?? '');
  const writeValue = (v: string): void => {
    if (isEditable) target.textContent = v;
    else setFieldValue(window, target, v);
  };

  // Replace semantics: clear an existing value the way selecting
  // all and deleting does, so handlers see the field empty first.
  if (readValue() && readValue() !== value) {
    dispatch(window, target, 'KeyboardEvent', 'keydown', {
      key: 'Backspace', code: 'Backspace', keyCode: 8, which: 8,
    });
    dispatch(window, target, 'InputEvent', 'beforeinput', {
      data: null, inputType: 'deleteContentBackward',
    });
    writeValue('');
    dispatch(window, target, 'InputEvent', 'input', {
      data: null, inputType: 'deleteContentBackward',
    });
    dispatch(window, target, 'KeyboardEvent', 'keyup', {
      key: 'Backspace', code: 'Backspace', keyCode: 8, which: 8,
    });
  }

  const chars = Array.from(value);
  const perChar = Math.min(chars.length, 60);
  const typeChunk = (chunk: string, single: boolean): void => {
    const lastChar = chunk[chunk.length - 1] ?? '';
    const init = single ? keyInit(chunk) : { key: 'Unidentified', code: '', keyCode: 0, which: 0 };
    const keydownOk = dispatch(window, target, 'KeyboardEvent', 'keydown', init);
    if (single) {
      dispatch(window, target, 'KeyboardEvent', 'keypress', {
        ...keyInit(chunk),
      });
    }
    const beforeOk = dispatch(window, target, 'InputEvent', 'beforeinput', {
      data: chunk, inputType: 'insertText',
    });
    if (keydownOk && beforeOk) {
      // Append to the live value: a handler that transforms input
      // (masking, upper-casing) keeps its transform.
      writeValue(readValue() + chunk);
      dispatch(window, target, 'InputEvent', 'input', {
        data: single ? chunk : chunk, inputType: 'insertText',
      });
    }
    dispatch(window, target, 'KeyboardEvent', 'keyup',
      single ? keyInit(chunk) : { key: lastChar, code: '', keyCode: 0, which: 0 });
  };

  for (let i = 0; i < perChar; i++) typeChunk(chars[i], true);
  for (let i = perChar; i < chars.length; i += 40) {
    typeChunk(chars.slice(i, i + 40).join(''), false);
  }

  // Reconcile: a handler that prevented some keystrokes, or a
  // controlled re-render mid-type, must not leave the field short
  // of the requested value. The final input carries the full value.
  if (readValue() !== value) {
    writeValue(value);
    dispatch(window, target, 'InputEvent', 'input', {
      data: value, inputType: 'insertText',
    });
  }
  try {
    const el = target as unknown as HTMLInputElement;
    el.setSelectionRange?.(value.length, value.length);
  } catch { /* selection is best effort */ }
  if (!isComboboxLike(target)) {
    dispatch(window, target, 'Event', 'change', {});
  }
}

/**
 * Pointer sequence a real click produces. Many dropdown libraries
 * select on mousedown/pointerdown (before blur can close the list),
 * so a bare element.click() never picks the option. The final
 * click() call preserves activation behavior (checkbox toggle,
 * file chooser, submit). Combobox and field targets are focused
 * first so focus-opened lists render; option targets are not
 * focused, which would blur the combobox and close the list
 * before mouseup lands.
 */
function clickElement(
  window: WindowT, document: DocumentT, target: HTMLElement,
): void {
  const tag = target.tagName?.toLowerCase();
  const focusFirst = isComboboxLike(target) ||
    tag === 'input' || tag === 'textarea' || tag === 'select' ||
    target.getAttribute?.('contenteditable') !== null &&
    target.getAttribute?.('contenteditable') !== undefined;
  if (focusFirst) focusElement(document, target);
  const pointer = { button: 0, buttons: 1, pointerId: 1, pointerType: 'mouse', isPrimary: true };
  dispatch(window, target, 'PointerEvent', 'pointerdown', pointer);
  dispatch(window, target, 'MouseEvent', 'mousedown', { button: 0, buttons: 1 });
  dispatch(window, target, 'PointerEvent', 'pointerup', { ...pointer, buttons: 0 });
  dispatch(window, target, 'MouseEvent', 'mouseup', { button: 0, buttons: 0 });
  target.click();
}

/**
 * Choose a native <select> option by submitted value or by visible
 * text (exact, then prefix, then contains, case-insensitive): the
 * map label shows both forms and agents send either. Returns an
 * error string naming the available options when nothing matches,
 * instead of silently leaving the select empty.
 */
function selectOption(
  window: WindowT, document: DocumentT, target: HTMLElement, value: string,
): string | null {
  focusElement(document, target);
  const options = Array.from(target.querySelectorAll('option')) as unknown as
    (HTMLElement & { value: string; text: string; selected: boolean })[];
  const wanted = value.trim().toLowerCase();
  const textOf = (o: { text: string }) => (o.text ?? '').trim().toLowerCase();
  const match =
    options.find(o => o.value === value) ??
    options.find(o => textOf(o) === wanted) ??
    options.find(o => o.value.toLowerCase() === wanted) ??
    (wanted ? options.find(o => textOf(o).startsWith(wanted)) : undefined) ??
    (wanted ? options.find(o => textOf(o).includes(wanted)) : undefined);
  if (!match && value !== '') {
    const available = options.slice(0, 12)
      .map(o => (o.text ?? '').trim() || o.value).filter(Boolean).join(', ');
    return `No option matching "${value}" in select` +
      (available ? `. Available: ${available}${options.length > 12 ? `, +${options.length - 12} more` : ''}` : '');
  }
  for (const o of options) o.selected = o === match;
  const select = target as unknown as HTMLSelectElement;
  try { select.selectedIndex = match ? options.indexOf(match) : -1; } catch { /* best effort */ }
  setFieldValue(window, target, match ? match.value : '');
  dispatch(window, target, 'InputEvent', 'input', { data: null, inputType: 'insertReplacementText' });
  dispatch(window, target, 'Event', 'change', {});
  return null;
}

/**
 * Reopen a dropdown that was open in the checkpoint map but closed
 * when this act rebuilt the page and re-ran its scripts (a React
 * remount resets combobox state and unmounts the option list).
 * Without this, the option IDs the agent just read resolve to
 * different elements, or nothing, in the click act that follows a
 * fill. Detection: checkpoint HTML carries option/menuitem roles
 * that the rebuilt document no longer has. Recovery replays what
 * the user had done: restore the combobox value from its checkpoint
 * attribute, focus it, and re-fire keydown/input so the widget
 * re-renders its list before any elementId is resolved.
 */
async function reopenCheckpointDropdown(
  window: WindowT, document: DocumentT, checkpointHtml: string,
): Promise<void> {
  const checkpointOptions =
    (checkpointHtml.match(/role\s*=\s*["']?(option|menuitem)/gi) ?? []).length;
  // Bare-li options carry no role to count; a listbox/menu that had
  // element children in the checkpoint counts as having been open.
  // An empty container in the checkpoint must not trigger a reopen:
  // opening it now would shift IDs the agent read from the map.
  const checkpointBareItems =
    /role\s*=\s*["']?(listbox|menu)["'][^>]*>\s*<(li|div|span|button|a)[\s>]/i
      .test(checkpointHtml);
  if (checkpointOptions === 0 && !checkpointBareItems) return;
  if (optionCount(document) > 0 &&
      optionCount(document) >= checkpointOptions) return;
  const candidates = Array.from(document.querySelectorAll(
    'input[role="combobox" i], [role="combobox" i], input[aria-expanded], ' +
    'input[aria-autocomplete], input[list]',
  )) as unknown as HTMLElement[];
  if (!candidates.length) return;
  // The checkpoint value must come from the checkpoint HTML, not
  // the rebuilt element: a framework remount resets the value
  // property and, in Happy DOM, its reflected attribute too.
  let checkpointValue = '';
  let checkpointId = '';
  for (const tag of checkpointHtml.match(/<(?:input|div|button)[^>]*>/gi) ?? []) {
    if (!/role\s*=\s*["']?combobox|aria-expanded|aria-autocomplete|\slist\s*=/i.test(tag)) continue;
    const value = tag.match(/\svalue\s*=\s*"([^"]*)"/i)?.[1] ??
      tag.match(/\svalue\s*=\s*'([^']*)'/i)?.[1] ?? '';
    if (!value) continue;
    checkpointValue = value
      .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
      .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
    checkpointId = tag.match(/\sid\s*=\s*"([^"]*)"/i)?.[1] ?? '';
    break;
  }
  const target = candidates.find(el =>
    checkpointId && el.getAttribute?.('id') === checkpointId) ??
    candidates.find(el =>
      (el.getAttribute?.('value') ?? '') !== '' ||
      String((el as unknown as HTMLInputElement).value ?? '') !== '') ??
    candidates[0];
  const liveValue = String((target as unknown as HTMLInputElement).value ?? '');
  focusElement(document, target);
  if (checkpointValue && liveValue !== checkpointValue) {
    setFieldValue(window, target, checkpointValue);
  }
  // Focus restoration during rebuild already fired focus with the
  // reset (empty) state, which closes focus-opened lists. Re-fire
  // focus now that the checkpoint value is back.
  dispatch(window, target, 'FocusEvent', 'focus', { bubbles: false });
  dispatch(window, target, 'FocusEvent', 'focusin', {});
  const before = optionCount(document);
  dispatch(window, target, 'KeyboardEvent', 'keydown', {
    key: 'ArrowDown', code: 'ArrowDown', keyCode: 40, which: 40,
  });
  dispatch(window, target, 'InputEvent', 'input', {
    data: null, inputType: 'insertText',
  });
  dispatch(window, target, 'KeyboardEvent', 'keyup', {
    key: 'ArrowDown', code: 'ArrowDown', keyCode: 40, which: 40,
  });
  await waitForOptions(document, before, 500);
  if (optionCount(document) <= before) {
    // Some widgets only open on a click of the combobox itself.
    // Only when nothing reopened: clicking an open combobox would
    // toggle it shut again.
    clickElement(window, document, target);
    await waitForOptions(document, before, 500);
  }
}

export function actionFileIds(action: ActAction): string[] {
  if (Array.isArray(action.fileIds)) return action.fileIds;
  return action.fileId ? [action.fileId] : [];
}

function validateAction(action: ActAction): string | null {
  if (!action || typeof action.type !== 'string') return 'action.type is required';
  if (action.replayClass !== undefined) {
    if (!REPLAY_CLASSES.includes(action.replayClass)) {
      return `replayClass must be one of: ${REPLAY_CLASSES.join(', ')}`;
    }
    const minimum = staticMinimumClass(action);
    if (resolveReplayClass(minimum, action.replayClass).downwardRejected) {
      return `replayClass ${action.replayClass} lowers caution below the minimum ` +
        `${minimum} for ${action.type}; overrides may only raise caution`;
    }
  }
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
    case 'key':
      if (action.elementId === undefined) return 'key requires `elementId`';
      if (!action.key) return 'key requires `key` (ArrowDown, Enter, Escape, Tab, or a single character)';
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

/**
 * Post-dispatch quiescence, bounded by capMs.
 *
 * The old settle raced waitUntilComplete, which waits on every
 * timer and task the page scheduled, analytics beacons included,
 * so ordinary clicks routinely burned the full 2.5s cap waiting
 * for work that could not change the outcome. Authority now is
 * observable quiescence: DOM signature stable for 200ms, no
 * pending same-origin mutation request (a cart POST, an upload,
 * a form fetch still in flight is commit evidence not yet
 * landed), and module work drained. Debounced widgets get their
 * chance through the combobox options wait that follows.
 */
/**
 * A page that says it is still working: aria-busy, or a progressbar
 * that is not display:none. Search-style acts fire an RPC, render a
 * loading indicator, and land results seconds after DOM quiescence;
 * settling at the first stable signature checkpoints the spinner
 * and the results never arrive. Presence of the indicator extends
 * the settle cap, bounded, so the act returns results or an honest
 * budget overrun instead of a loading page graded as done.
 */
function busyIndicatorPresent(document: unknown): boolean {
  try {
    const doc = document as {
      querySelectorAll?: (s: string) => ArrayLike<{
        getAttribute?: (n: string) => string | null;
        parentElement?: unknown;
      }>;
    };
    const els = doc.querySelectorAll?.('[aria-busy="true"], [role="progressbar"]');
    if (!els) return false;
    for (let i = 0; i < els.length; i++) {
      let el: { getAttribute?: (n: string) => string | null; parentElement?: unknown } | null =
        els[i];
      let hidden = false;
      for (let depth = 0; el && depth < 12; depth++) {
        const style = (el.getAttribute?.('style') ?? '').replace(/\s+/g, '');
        if (style.includes('display:none') || style.includes('visibility:hidden')) {
          hidden = true;
          break;
        }
        el = el.parentElement as typeof el;
      }
      if (!hidden) return true;
    }
    return false;
  } catch {
    return false;
  }
}

async function waitSettle(
  window: { document?: { body?: { innerHTML?: string } | null } },
  capMs: number,
  network?: NetworkRequestRecord[],
  pageUrl?: string,
  minMs = 200,
): Promise<void> {
  const start = Date.now();
  let deadline = start + capMs;
  // Busy pages get a longer, still bounded, settle. Only for
  // single acts (capMs 2500); sequence steps keep their cap.
  const busyDeadline = capMs >= 2000 ? start + 15_000 : deadline;
  let pageOrigin = '';
  try { pageOrigin = pageUrl ? new URL(pageUrl).origin : ''; } catch { /* keep empty */ }
  const signature = () => {
    try { return window.document?.body?.innerHTML?.length ?? 0; } catch { return 0; }
  };
  const pendingMutation = () => (network ?? []).some(r =>
    r.status === undefined && !r.error && r.method !== 'GET' &&
    (() => { try { return new URL(r.url).origin === pageOrigin; } catch { return false; } })());
  try {
    let last = signature();
    let lastChangeAt = start;
    let lastNetworkCount = network?.length ?? 0;
    while (Date.now() < deadline) {
      await new Promise<void>(resolve => setTimeout(resolve, 40));
      const now = Date.now();
      const sig = signature();
      const netCount = network?.length ?? 0;
      if (sig !== last || netCount !== lastNetworkCount) {
        last = sig;
        lastNetworkCount = netCount;
        lastChangeAt = now;
      }
      const modulesPending = windowModulesPending(window as object) > 0;
      // Busy blocks settle only while work is plausibly in flight:
      // a pending request, recent DOM change, or a grace window
      // past the ordinary cap. A stuck spinner beside an error
      // state must not tax every later act the full extension.
      const busy = busyIndicatorPresent(window.document) &&
        (pendingMutation() || now - lastChangeAt < 2500 ||
         now - start < capMs + 2500);
      if (busy && deadline < busyDeadline) deadline = busyDeadline;
      // A pending mutation is commit evidence in flight, but only
      // briefly: beacons and tracking POSTs can hang long after
      // the real mutation landed. Time-box their veto, unless the
      // page itself reports busy, then the request is the work.
      const mutationVeto = pendingMutation() && (busy || now - start < 1500);
      if (now - start >= minMs && now - lastChangeAt >= 200 &&
          !mutationVeto && !modulesPending && !busy) return;
    }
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

/**
 * Checkpoint target identity.
 *
 * Map IDs are document-order positions in the checkpoint DOM. An
 * act rebuilds the page and re-runs its scripts, and pages inject
 * new actionable elements on re-run (consent, chat, zoom, promo
 * widgets), shifting every later position. Positional resolution
 * then clicks a different element than the map showed, silently.
 * The checkpoint HTML still holds the exact DOM the map was drawn
 * from, so fingerprint its actionable elements (no script run) and,
 * when the rebuilt element at an ID does not match the checkpoint
 * fingerprint, resolve to the rebuilt element that does.
 */
type TargetFingerprint = JournalFingerprint;

function fingerprintOf(el: HTMLElement): TargetFingerprint {
  return fingerprintElement(el);
}

/** Identical twins (same identity fields, differing only by position)
 * get occurrence index/count. If twin count changes across rebuild,
 * positional resolution is unsafe: the element at the ID may be the
 * surviving twin, not the target. */
function annotateTwins(prints: TargetFingerprint[]): TargetFingerprint[] {
  const key = (f: TargetFingerprint) => [f.tag,f.type,f.role,f.id,f.name,f.ariaLabel,f.href,f.text,f.placeholder].join('|');
  const counts = new Map<string, number>();
  for (const f of prints) counts.set(key(f), (counts.get(key(f)) ?? 0) + 1);
  const seen = new Map<string, number>();
  for (const f of prints) {
    const k = key(f);
    f.twinCount = counts.get(k);
    f.twinIndex = seen.get(k) ?? 0;
    seen.set(k, (seen.get(k) ?? 0) + 1);
  }
  return prints;
}

async function checkpointFingerprints(
  session: SessionState,
): Promise<TargetFingerprint[]> {
  try {
    const check = await buildDOM(session.html, session.url, {
      externalResources: 'none', disableJavaScriptEvaluation: true,
    });
    const prints = annotateTwins(interactiveElements(check.document).map(fingerprintOf));
    check.window.happyDOM.close();
    return prints;
  } catch {
    return [];
  }
}

type TargetResolver = (elementId: number) => HTMLElement | undefined;

function identityContradiction(a: TargetFingerprint, b: TargetFingerprint): boolean {
  if (a.tag !== b.tag) return true;
  for (const k of ['id','name','ariaLabel','href','placeholder'] as const) {
    if (a[k] && b[k] && a[k] !== b[k]) return true;
  }
  if (a.type && b.type && a.type !== b.type) return true;
  if (a.text && b.text && a.text !== b.text) return true;
  return false;
}

function makeTargetResolver(
  window: WindowT, document: DocumentT, session: SessionState,
  prints: TargetFingerprint[],
): TargetResolver {
  const cache = new Map<number, HTMLElement>();
  return (elementId: number) => {
    const cached = cache.get(elementId);
    if (cached && (cached as unknown as { isConnected?: boolean }).isConnected !== false &&
        document.contains(cached as never)) return cached;
    const positional = resolveTarget(window, document, session, elementId);
    const expected = prints[elementId - 1];
    // No checkpoint identity (element created after perceive, or no
    // prints): positional is the only information available.
    if (!expected) { if (positional) cache.set(elementId, positional); return positional; }
    const rebuiltPrints = annotateTwins(interactiveElements(document).map(fingerprintOf));
    const positionalPrint = rebuiltPrints[elementId - 1];
    const twinUnsafe = (expected.twinCount ?? 1) > 1 &&
      (!positionalPrint || positionalPrint.twinCount !== expected.twinCount ||
       positionalPrint.path !== expected.path);
    if (positional && !twinUnsafe && !identityContradiction(expected, fingerprintOf(positional))) {
      cache.set(elementId, positional); return positional;
    }
    if (twinUnsafe) return undefined;
    // Position drifted or target removed. Resolve only to a strong,
    // unambiguous identity match. NEVER fall back to the positional
    // element: clicking whatever now sits at a stale ID is how a
    // removed button turns into a click on a different button.
    // Returning undefined surfaces a stale-target error instead.
    const all = interactiveElements(document);
    let best: HTMLElement | undefined; let bestScore = 0; let secondScore = 0;
    for (const el of all) {
      const fp = fingerprintOf(el);
      if (identityContradiction(expected, fp)) continue;
      const score = fingerprintScore(expected, fp);
      if (score > bestScore) { secondScore = bestScore; bestScore = score; best = el; }
      else if (score > secondScore) secondScore = score;
    }
    if (best && bestScore >= 5 && bestScore - secondScore >= 1) {
      cache.set(elementId, best); return best;
    }
    return undefined;
  };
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
  resolveTarget: TargetResolver;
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
    await waitSettle(window, settleCapMs, ctx.domNetwork, session.url);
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
    await waitSettle(window, settleCapMs, ctx.domNetwork, session.url);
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
        const el = ctx.resolveTarget(elementId);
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
      const trigger = ctx.resolveTarget(pending.triggerElementId);
      if (trigger) {
        const choosersBeforeResolve = ctx.domChoosers.length;
        trigger.click();
        await waitSettle(window, settleCapMs, ctx.domNetwork, session.url);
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
      await waitSettle(window, settleCapMs, ctx.domNetwork, session.url);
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
    await waitSettle(window, settleCapMs, ctx.domNetwork, session.url);
    finishMeta();
    return {};
  }
  if (action.elementId === undefined) return { error: `${action.type} requires \`elementId\`` };
  const target = ctx.resolveTarget(action.elementId);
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
  const optionsBefore = optionCount(document);

  try {
    if (action.type === 'fill') {
      meta.inputType = targetType;
      if (targetTag === 'select') {
        const problem = selectOption(window, document, target, action.value!);
        if (problem) return { error: problem };
      } else if (targetTag === 'textarea' ||
          (targetTag === 'input' && TEXT_LIKE_TYPES.has(targetType)) ||
          target.getAttribute?.('contenteditable') !== null ||
          roleTokensOf(target).some(r =>
            r === 'combobox' || r === 'textbox' || r === 'searchbox')) {
        // Realistic typing: focus plus per-character key/input
        // sequence, focus retained so dropdowns stay open.
        typeValue(window, document, target, action.value!);
        if (targetTag === 'input' && targetType !== 'password') {
          target.setAttribute('value', action.value!);
        }
      } else {
        // Date/time/number/range/checkbox shapes: typing a raw
        // string is not how these controls take values.
        focusElement(document, target);
        setFieldValue(window, target, action.value!);
        if (targetTag === 'input' && targetType !== 'password') {
          target.setAttribute('value', action.value!);
        }
        target.dispatchEvent(new (window.Event as unknown as typeof Event)('input', { bubbles: true }));
        target.dispatchEvent(new (window.Event as unknown as typeof Event)('change', { bubbles: true }));
      }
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
      if (targetTag === 'select') {
        const problem = selectOption(window, document, target, action.value!);
        if (problem) return { error: problem };
      } else {
        // select aimed at a combobox input: type the value so its
        // dropdown filters, leaving the pick to a follow-up click.
        typeValue(window, document, target, action.value!);
      }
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
        await waitSettle(window, settleCapMs, ctx.domNetwork, session.url);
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
      await waitSettle(window, settleCapMs, ctx.domNetwork, session.url);
      finishMeta();
      if (ev.defaultPrevented) return {};
      return { formPlan: planWithFiles(form, session.url, submitter, ctx, document) };
    } else if (action.type === 'key') {
      // Keyboard commit path: combobox widgets that never surface
      // clickable options (or whose option click does not commit)
      // still take ArrowDown to highlight and Enter to pick, with
      // aria-activedescendant tracking the highlight. Focus first,
      // then the full key sequence a real press produces.
      focusElement(document, target);
      const init = keyInit(action.key!);
      const keydownOk = dispatch(window, target, 'KeyboardEvent', 'keydown', init);
      if (keydownOk && action.key!.length === 1) {
        dispatch(window, target, 'KeyboardEvent', 'keypress', init);
      }
      dispatch(window, target, 'KeyboardEvent', 'keyup', init);
    } else if (action.type === 'click') {
      clickElement(window, document, target);
    }
  } finally {
    (document as unknown as { removeEventListener: (...a: unknown[]) => void })
      .removeEventListener('submit', submitListener, true);
  }

  // Click/submit/upload handlers often render on a short delay
  // with no network in flight; give those a grace window before
  // declaring quiescence. Fill/select read back synchronously.
  const settleGraceMs = ['click', 'submit', 'upload', 'drop-file']
    .includes(action.type) ? 700 : 200;
  await waitSettle(window, settleCapMs, ctx.domNetwork, session.url, settleGraceMs);
  // Combobox fill/click: give debounced/async dropdown rendering a
  // bounded chance to land so the returned map carries the options
  // with IDs, instead of a value that looks filled and no way to
  // pick. Plain fields and ordinary clicks pay nothing here.
  if ((action.type === 'fill' || action.type === 'click' || action.type === 'select' ||
       action.type === 'key') &&
      isComboboxLike(target) && optionCount(document) <= optionsBefore) {
    await waitForOptions(document, optionsBefore);
    await waitSettle(window, Math.min(settleCapMs, 600), ctx.domNetwork, session.url);
  }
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

/**
 * Reconstruct JS-held state from the interaction journal and
 * return the resulting map. Forces rebuild plus selective replay
 * when the journal has replayable entries; a barrier or empty
 * journal maps the checkpoint as-is and says so.
 */
export async function reconstructSession(
  sessionIdRaw: string,
  expectedVersion?: number,
  opts: ActOptions = {},
): Promise<ActOutcome> {
  return performActSequence(
    sessionIdRaw, [], expectedVersion, undefined,
    { ...opts, reconstruct: true, reconstructOnly: true }, true);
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
  const keeperKey = opts.keeperKey ??
    `session:${sessionIdRaw.replace(/^sess:/, '')}`;
  const run = () => withLivePageLock(keeperKey, async () => {
    const sessionId = sessionIdRaw.replace(/^sess:/, '');
    const existing = await loadSession(sessionId);
    if ((stasisEnabled(opts.runtime) || existing?.runtime === 'stasis') && existing?.stasisSnapshot) {
      assertExpectedVersion(existing, expectedVersion);
      const meta: ActMeta = { actionType: single ? actions[0]?.type ?? 'act' : 'sequence' };
      const runResult = await stasisAct({
        snapshotB64: existing.stasisSnapshot, url: existing.url,
        actions, cookies: existing.cookies,
      });
      if (!runResult.committed) {
        return { status: 409, payload: { error: runResult.error ?? 'stasis act not committed', code: 'stale_target' }, meta };
      }
      const result = await perceiveCore({
        sessionId, url: runResult.finalUrl, html: runResult.html,
        htmlIsCheckpoint: true, includeDomDelta: opts.includeDomDelta,
        cookies: runResult.cookies, runtime: 'happy-dom',
      } as never);
      const saved = await loadSession(sessionId);
      let stateVersion = result.stateVersion;
      if (saved) {
        saved.stasisSnapshot = runResult.snapshotB64;
        saved.runtime = 'stasis';
        stateVersion = (await saveSession(saved)).version;
      }
      meta.finalUrl = runResult.finalUrl;
      return { status: 200, meta, payload: {
        ...result, stateVersion, runtime: 'stasis',
        stasis: { snapshotBytes: runResult.snapshotBytes, scriptsRun: runResult.scriptsRun, scriptsSkipped: runResult.scriptsSkipped },
        outcome: { status: 'committed', committed: true, target: runResult.targetLabel, evidenceGrade: 'moderate' },
        contentTrust: 'untrusted-page-content',
      } };
    }
    return performActSequenceInner(sessionIdRaw, actions, expectedVersion, intervention, opts, single, keeperKey);
  });
  if (opts.idempotencyKey) {
    return withIdempotency(`hollow:act:idem:${sessionIdRaw.replace(/^sess:/, '')}:${opts.idempotencyKey}`, run);
  }
  return run();
}

async function performActSequenceInner(
  sessionIdRaw: string,
  actions: ActAction[],
  expectedVersion: number | undefined,
  intervention: string | undefined,
  opts: ActOptions,
  single: boolean,
  keeperKey: string,
): Promise<ActOutcome> {
  const meta: ActMeta = { actionType: opts.reconstructOnly ? 'reconstruct' : single ? actions[0]?.type ?? 'act' : 'sequence' };
  const sessionId = sessionIdRaw.replace(/^sess:/, '');

  if (!Array.isArray(actions) || actions.length > 20 ||
      (actions.length === 0 && !opts.reconstructOnly)) {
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

  const actStart = Date.now();
  const session = await loadSession(sessionId);
  const loadMs = Date.now() - actStart;
  if (!session) {
    return { status: 404, payload: { error: `Session ${sessionIdRaw} not found or expired` }, meta };
  }
  assertExpectedVersion(session, expectedVersion);

  // Selective replay plan from the checkpoint journal. Version
  // mismatch already aborted above: never replay into stale state.
  const replayPlan = planReconstruction(session.journal);
  const reconstructionSystemEntry = (
    report: ReconstructionReport,
  ): JournalEntry => ({
    seq: 0,
    at: new Date().toISOString(),
    kind: 'reconstruction',
    page: { url: session.url, checkpointVersion: (session.version ?? 0) + 1 },
    action: { type: 'reconstruction' },
    preconditions: [],
    expected: {},
    observed: {
      outcomeStatus: report.status,
      evidenceGrade: report.status === 'complete' ? 'strong' : 'moderate',
      evidenceReasons: [
        `planned ${report.planned}, replayed ${report.replayed}, ` +
        `skipped satisfied ${report.skippedSatisfied}, ` +
        `reconciled present ${report.reconciledPresent}` +
        (report.stopReason ? `, stopped: ${report.stopReason}` : ''),
      ],
      sameOriginMutations: [],
      crossOriginBeacons: 0,
      navigated: false,
    },
    replay: {
      class: 'unknown',
      basis: 'reconstruction-report',
      expectedResult: `reconstruction ${report.status}`,
    },
  });

  // Reconstruct-only with nothing to replay: map the checkpoint
  // as-is. Rebuilding would re-run scripts and wipe JS-held DOM
  // state for no benefit. A barrier is reported, never replayed.
  if (opts.reconstructOnly && replayPlan.steps.length === 0) {
    const report: ReconstructionReport = {
      status: replayPlan.barrierSeq !== null ? 'barrier' : 'skipped',
      execution: 'checkpoint',
      planned: 0, replayed: 0, skippedSatisfied: 0, reconciledPresent: 0,
      stoppedAtSeq: replayPlan.barrierSeq,
      stopReason: replayPlan.barrierSeq !== null
        ? 'barrier entry is never replayed' : 'journal has no replayable entries',
      ...(replayPlan.journalTruncated ? { journalTruncated: true } : {}),
      steps: [],
    };
    const result = await perceive({
      sessionId,
      expectedVersion,
      includeDomDelta: opts.includeDomDelta === true,
      settings: opts.settings,
      storage: opts.storage,
      ...(replayPlan.barrierSeq !== null
        ? { journalAppend: [reconstructionSystemEntry(report)] } : {}),
    });
    const { storage: resultStorage, domDelta: resultDom, ...rest } = result;
    return {
      status: 200,
      payload: {
        ...rest,
        ...(opts.includeDomDelta && resultDom ? { domDelta: resultDom } : {}),
        reconstruction: report,
        execution: 'checkpoint',
        contentTrust: 'untrusted-page-content',
      },
      meta,
      metas: [],
      ...(resultStorage ? { storageHarvests: [resultStorage] } : {}),
    };
  }

  // Explicit reconstruct forces a rebuild: the point is proving
  // functional state survives keeper loss, so the held page goes.
  if ((opts.reconstruct === true || opts.reconstructOnly) &&
      replayPlan.steps.length > 0) {
    invalidateLivePage(keeperKey);
  }

  // Fingerprinting the checkpoint is independent of rebuilding
  // the live page: run both together so the checkpoint parse
  // overlaps script fetching instead of adding to it. The act
  // rebuild skips external CSS (handlers do not need it) and
  // settles on the act profile (beacons do not block dispatch).
  const storageHash = opts.storage
    ? hashJson({ local: opts.storage.local, session: opts.storage.session, indexedDB: opts.storage.indexedDB ?? { databases: [] } })
    : null;
  const settingsHash = opts.settings ? hashJson(opts.settings) : null;
  const checkpointHtmlHash = hashString(session.html);
  const acquired = acquireLivePage(keeperKey, {
    sessionId, url: session.url, version: session.version ?? 0,
    htmlHash: checkpointHtmlHash, storageHash, settingsHash,
  });
  const heldPage: HeldLivePage | null = acquired.entry;
  const execution: ExecutionPath = heldPage ? 'keeper-live' : 'rebuilt';
  const rebuildStart = Date.now();
  const fingerprintStart = Date.now();
  const needPrints = actions.some(a => a.elementId !== undefined);
  const cachedPrints = heldPage && heldPage.printsHtmlHash === checkpointHtmlHash
    ? heldPage.prints as TargetFingerprint[] : null;
  let [dom, prints] = await Promise.all([
    heldPage
      ? Promise.resolve(heldPage.dom)
      : buildDOM(session.html, session.url, {
          externalResources: 'full',
          externalCss: false,
          settleProfile: 'act',
          cookies: session.cookies,
          storage: opts.storage,
          settings: opts.settings,
        }),
    needPrints
      ? (cachedPrints ? Promise.resolve(cachedPrints) : checkpointFingerprints(session))
      : Promise.resolve([] as TargetFingerprint[]),
  ]);
  if (heldPage && needPrints && !cachedPrints) {
    heldPage.prints = prints;
    heldPage.printsHtmlHash = checkpointHtmlHash;
  }
  /* SPA rebuild wipe: re-running a heavy bundle on the serialized
     checkpoint can clear the root it rendered during perceive
     (Instagram login form vanishes, every ID 404s). The checkpoint
     is the post-JS DOM the map was drawn from; when the rebuild
     loses every actionable element the checkpoint had, dispatch
     against the checkpoint DOM with scripts disabled instead.
     Native form submission and fill/click dispatch still work;
     only page JS handlers are absent, which beats no target. */
  if (!heldPage && prints.length > 0 &&
      interactiveElements(dom.document).length === 0) {
    try { dom.window.happyDOM.close(); } catch { /* gone */ }
    dom = await buildDOM(session.html, session.url, {
      externalResources: 'none',
      disableJavaScriptEvaluation: true,
      cookies: session.cookies,
      storage: opts.storage,
      settings: opts.settings,
    });
  }
  const rebuildMs = heldPage ? 0 : Date.now() - rebuildStart;
  const fingerprintMs = Date.now() - fingerprintStart;
  const networkStart = dom.networkRequests.length;
  const { window, document, vitality } = dom;
  const resolve = makeTargetResolver(window, document, session, prints);
  const jsErrors = vitality.getErrors().slice(heldPage?.jsErrorsReported ?? 0);
  const metas: ActMeta[] = [];
  const harvests: StorageHarvest[] = [];
  let reconstructionReport: ReconstructionReport | undefined;
  let reconstructionDiscardAfterAct = false;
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
      const target = resolve(Number(elementId));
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
    const network = dom.networkRequests.slice(networkStart, networkStart + 50);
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
    // Journal entries append atomically with the checkpoint save
    // inside perceive, so classification uses provisional outcome
    // grading from the act snapshots. Destination challenge and
    // error state are the only signals not yet known; they affect
    // navigation and barrier entries, which are never replayed.
    const extraFormEarly = (extraPayload.formSubmission ?? undefined) as
      { method: string; actionUrl: string; statusCode?: number; finalUrl?: string; blocked?: string } | undefined;
    const journalEntries: JournalEntry[] = [];
    actions.forEach((act, i) => {
      const m = metas[i];
      if (!m?.outcomeSnapshots) return;
      const provisional = evaluateOutcome(
        act, m.outcomeSnapshots.before, m.outcomeSnapshots.after, {
          finalUrl: finalMeta.finalUrl ?? session.url,
          navigationUrl: m.outcomeNavigationUrl,
          formSubmission: m.formSubmission ?? extraFormEarly,
          validationErrorCount: m.validationErrors?.length,
          uploadStatus: uploadOutcome?.status,
          popupCount: m.popups?.length ?? 0,
          downloadUrl: m.downloadUrl,
          fileChooserOpened: !!m.fileChooser,
          chooserResolved: m.chooserResolved,
          chooserCancelled: !!m.chooserCancelled,
          network: dom.networkRequests.slice(m.outcomeSnapshots.before.networkCount),
        });
      const navigated = act.type === 'navigate' ||
        !!m.outcomeNavigationUrl ||
        (!!finalMeta.finalUrl && finalMeta.finalUrl !== session.url &&
          (!!m.formSubmission || !!extraFormEarly));
      const filenames = uploadOutcome?.filenames ??
        actionFileIds(act).map(id => opts.files?.[id]?.filename)
          .filter(Boolean) as string[];
      journalEntries.push(buildJournalEntry({
        action: act,
        pageUrl: session.url,
        checkpointVersion: (session.version ?? 0) + 1,
        documentHash: checkpointHtmlHash,
        fingerprint: m.journalFingerprint,
        preState: m.journalPreState,
        before: m.outcomeSnapshots.before,
        after: m.outcomeSnapshots.after,
        outcome: provisional,
        network: dom.networkRequests.slice(m.outcomeSnapshots.before.networkCount),
        navigated,
        formSubmitted: !!m.formAttempted || !!m.formSubmission,
        uploadStatus: uploadOutcome?.status,
        inputType: m.inputType,
        filenames: filenames.length ? filenames : undefined,
        fileChooserOpened: !!m.fileChooser,
        popupOpened: (m.popups?.length ?? 0) > 0,
        downloadUrl: m.downloadUrl,
        submitControl: m.submitControl,
      }));
    });
    const journalAppend = [
      ...(reconstructionReport
        ? [reconstructionSystemEntry(reconstructionReport)] : []),
      ...journalEntries,
    ];
    const postStart = Date.now();
    const result = await perceive({
      ...input,
      includeDomDelta: opts.includeDomDelta === true,
      ...(journalAppend.length ? { journalAppend } : {}),
    });
    const postPerceiveMs = Date.now() - postStart;
    if (result.storage) harvests.push(result.storage);
    const { storage: _storage, popups: resultPopups, liveConnections: resultLive, domDelta: resultDomDelta, ...rest } = result;
    const popups = [...allPopups(), ...(resultPopups ?? [])];
    const live = [...allLive(), ...(resultLive ?? [])];

    // Finalize commit verification now that the destination page
    // (navigation, form submission, or the mutated page) is known.
    const extraForm = (extraPayload.formSubmission ?? undefined) as
      { method: string; actionUrl: string; statusCode?: number; finalUrl?: string; blocked?: string } | undefined;
    const outcomes: ActOutcomeReport[] = [];
    actions.forEach((act, i) => {
      const m = metas[i];
      if (!m?.outcomeSnapshots) return;
      const report = evaluateOutcome(act, m.outcomeSnapshots.before, m.outcomeSnapshots.after, {
        finalUrl: result.url,
        navigationUrl: m.outcomeNavigationUrl,
        formSubmission: m.formSubmission ?? extraForm,
        validationErrorCount: m.validationErrors?.length,
        uploadStatus: uploadOutcome?.status,
        popupCount: m.popups?.length ?? 0,
        downloadUrl: m.downloadUrl,
        fileChooserOpened: !!m.fileChooser,
        chooserResolved: m.chooserResolved,
        chooserCancelled: !!m.chooserCancelled,
        destinationChallenge: result.challenge,
        destinationErrorState: result.errorState,
        network: dom.networkRequests.slice(m.outcomeSnapshots.before.networkCount),
      });
      m.outcome = report;
      outcomes.push(report);
    });
    const outcomeWarn = outcomes.map(outcomeWarning).find(Boolean);
    const totalMs = Date.now() - actStart;
    const actTimings: ActTimings = {
      execution,
      keeperHit: execution === 'keeper-live',
      ...(acquired.missReason ? { keeperMissReason: acquired.missReason } : {}),
      loadMs,
      rebuildMs,
      rebuildParseMs: heldPage ? 0 : dom.timings.parseMs,
      rebuildJsWaitMs: heldPage ? 0 : dom.timings.jsWaitMs,
      fingerprintMs,
      dispatchMs: Math.max(0, postStart - dispatchStart),
      postPerceiveMs,
      totalMs,
      budgetMs: ACT_BUDGET_MS,
      budgetExceeded: totalMs > ACT_BUDGET_MS,
    };
    const reconstructionWarn = reconstructionReport?.status === 'partial'
      ? `Reconstruction partial: ${reconstructionReport.stopReason ?? 'some journal entries were not replayed'}. ` +
        'JS-held state may be incomplete; see reconstruction steps.'
      : undefined;
    const downwardWarn = journalEntries.some(e =>
      e.replay.basis.includes('downward rejected'))
      ? 'replayClass override lowered caution below observed evidence and was rejected; observed class stands.'
      : undefined;
    const actWarning = [reconstructionWarn, downwardWarn, outcomeWarn]
      .filter(Boolean).join(' ') || (actTimings.budgetExceeded
      ? `Act took ${totalMs}ms, over the ${ACT_BUDGET_MS}ms budget. ` +
        'Outcome still reports whether it committed; rebuild of page ' +
        'scripts dominates act latency on script-heavy pages.'
      : undefined);
    return finish({
      status: 200,
      payload: {
        ...rest,
        ...(opts.includeDomDelta && resultDomDelta ? { domDelta: resultDomDelta } : {}),
        ...(outcomes.length ? { outcome: outcomes[outcomes.length - 1] } : {}),
        ...(single || outcomes.length <= 1 ? {} : { outcomes }),
        ...(actWarning ? { warning: actWarning } : {}),
        ...(reconstructionReport ? { reconstruction: reconstructionReport } : {}),
        actTimings,
        execution,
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
        outcome: metas[metas.length - 1]?.outcome,
      },
    });
  };

  // Keeper retention: the checkpoint perceiveResult just saved is
  // the source of truth; the live page is retained beside it so a
  // repeat act can dispatch without re-executing page scripts.
  // Retention refusal (caps) closes the window, never the act.
  const retainAfterCheckpoint = (mutatedHtml: string, outcome: ActOutcome): void => {
    const stateVersion = typeof outcome.payload.stateVersion === 'number'
      ? outcome.payload.stateVersion : (session.version ?? 0);
    const lastHarvest = harvests[harvests.length - 1];
    // Bound cumulative capture arrays across keeper hits.
    if (dom.networkRequests.length > 200) {
      dom.networkRequests.splice(0, dom.networkRequests.length - 200);
    }
    if (dom.popups.length > 50) dom.popups.splice(0, dom.popups.length - 50);
    if (dom.fileChoosers.length > 20) {
      dom.fileChoosers.splice(0, dom.fileChoosers.length - 20);
    }
    const retention = retainLivePage({
      key: keeperKey,
      sessionId,
      url: session.url,
      version: stateVersion,
      htmlHash: hashString(mutatedHtml),
      storageHash: opts.storage
        ? hashJson({
            local: lastHarvest?.local ?? {}, session: lastHarvest?.session ?? {},
            indexedDB: lastHarvest?.indexedDB ?? { databases: [] },
          })
        : null,
      settingsHash,
      dom,
      prints: heldPage?.printsHtmlHash === hashString(mutatedHtml)
        ? heldPage.prints : undefined,
      printsHtmlHash: heldPage?.printsHtmlHash === hashString(mutatedHtml)
        ? heldPage.printsHtmlHash : undefined,
      jsErrorsReported: vitality.getErrors().length,
      bytes: Buffer.byteLength(mutatedHtml),
    });
    outcome.payload.keeperRetained = retention.kept;
    if (retention.reason) outcome.payload.keeperRetainReason = retention.reason;
    if (!retention.kept) {
      invalidateLivePage(keeperKey);
      try { window.happyDOM.close(); } catch { /* already gone */ }
    }
  };
  // Discard the live page: navigation, a real form submission, or
  // an act error means the document no longer matches the
  // checkpoint, and dispatching on it again would be stale.
  const discardLivePage = (): void => {
    invalidateLivePage(keeperKey);
    try { window.happyDOM.close(); } catch { /* already gone */ }
  };
  const perceiveAndRetain = async (
    mutatedHtml: string,
    input: Parameters<typeof perceive>[0],
    extraPayload: Record<string, unknown> = {},
    finalMeta: Partial<ActMeta> = {},
  ): Promise<ActOutcome> => {
    try {
      const outcome = await perceiveResult(input, extraPayload, finalMeta);
      if (reconstructionDiscardAfterAct) discardLivePage();
      else retainAfterCheckpoint(mutatedHtml, outcome);
      return outcome;
    } catch (err) {
      discardLivePage();
      throw err;
    }
  };

  const navigateTo = async (targetUrl: string): Promise<ActOutcome> => {
    await collectHarvest();
    const jar = harvestDocumentCookies(sanitizeJar(session.cookies), document.cookie, session.url);
    discardLivePage();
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
      return perceiveAndRetain(mutatedHtml, {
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
      return perceiveAndRetain(mutatedHtml, {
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
    discardLivePage();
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
      const check = await buildDOM(fetched.html, fetched.finalUrl, { externalResources: 'none', disableJavaScriptEvaluation: true });
      const serverErrors = extractServerValidationErrors(check.document);
      check.window.happyDOM.close();
      if (serverErrors.length) {
        outcome.payload.validationErrors = serverErrors;
        outcome.meta.validationErrors = serverErrors;
      }
    } catch { /* extraction is best effort */ }
    return outcome;
  };

  // ── Selective replay reconstruction ─────────────────────────────
  // On keeper miss (or explicit reconstruct), rebuild already
  // happened above; replay journal entries that recreate JS-held
  // state before the requested actions dispatch. Every step is
  // verified with the same outcome grading as a normal act.
  // Server-reconcile entries check fresh server-visible state
  // first and replay only when the effect is demonstrably absent.
  const shouldReconstruct = opts.reconstruct !== false &&
    actions[0]?.type !== 'navigate' &&
    (execution === 'rebuilt' || opts.reconstruct === true || opts.reconstructOnly) &&
    (replayPlan.steps.length > 0 || replayPlan.barrierSeq !== null);
  if (shouldReconstruct) {
    const report: ReconstructionReport = {
      status: 'complete',
      execution: 'rebuilt',
      planned: replayPlan.steps.length,
      replayed: 0,
      skippedSatisfied: 0,
      reconciledPresent: 0,
      stoppedAtSeq: null,
      stopReason: null,
      ...(replayPlan.journalTruncated ? { journalTruncated: true } : {}),
      steps: [],
    };
    reconstructionReport = report;
    // Reconstruction budget is separate from the 8s act budget:
    // a fresh presence load on a script-heavy page can consume
    // that alone. 20s keeps the whole invocation well inside the
    // platform limit while degrading to partial, never timeout.
    const deadline = Date.now() + 20_000;
    let partial = false;
    const stop = (seq: number, reason: string) => {
      partial = true;
      report.stoppedAtSeq = seq;
      report.stopReason = reason;
    };

    // Fresh server-visible evidence for presence checks. The
    // checkpoint DOM contains the effect by construction, whether
    // or not the server still holds it, so it cannot answer.
    let freshEvidence: FreshPageEvidence | null = null;
    if (replayPlan.steps.some(e => e.replay.class === 'server-reconcile')) {
      try {
        const fetched = await fetchUrl(
          session.url, sanitizeJar(session.cookies), opts.settings);
        session.cookies = mergeCookies(
          sanitizeJar(session.cookies), sanitizeJar(fetched.cookies), session.url);
        const freshDom = await buildDOM(fetched.html, fetched.finalUrl, {
          externalResources: 'full',
          externalCss: false,
          settleProfile: 'act',
          cookies: session.cookies,
          storage: opts.storage,
          settings: opts.settings,
        });
        const snap = snapshotPage(
          freshDom.window, freshDom.document as unknown as Document,
          fetched.finalUrl, undefined, 0);
        const freshFields = Array.from(
          freshDom.document.querySelectorAll('input, textarea, select'),
        ) as unknown as HTMLInputElement[];
        const freshPressed = Array.from(freshDom.document.querySelectorAll(
          '[aria-pressed="true"], [aria-selected="true"]',
        )) as unknown as HTMLElement[];
        freshEvidence = {
          statusLabels: snap.statusLabels,
          text: (freshDom.document.body?.textContent ?? '')
            .replace(/\s+/g, ' ').slice(0, 20000),
          chipLabels: snap.chipLabels,
          fieldValues: freshFields
            .filter(el => (el.getAttribute?.('type') ?? '').toLowerCase() !== 'password')
            .map(el => String(el.value ?? '')).filter(Boolean).slice(0, 50),
          pressedLabels: freshPressed
            .map(el => fingerprintOf(el).label).filter(Boolean).slice(0, 50),
        };
        try { freshDom.window.happyDOM.close(); } catch { /* gone */ }
      } catch {
        freshEvidence = null;
      }
    }

    const currentActionable = () => interactiveElements(document);
    const resolveEntryTarget = (entry: JournalEntry) => {
      const fp = entry.action.targetFingerprint;
      if (!fp) return { el: undefined, index: -1, ambiguous: false, score: 0 };
      const all = currentActionable();
      const resolution = resolveReplayTarget(fp, all.map(fingerprintOf));
      return {
        el: resolution.index >= 0 ? all[resolution.index] : undefined,
        index: resolution.index,
        ambiguous: resolution.ambiguous,
        score: resolution.score,
      };
    };

    const dispatchReplay = async (
      entry: JournalEntry,
      targetIndex: number,
    ): Promise<{ outcome: ActOutcomeReport; navigatedOrSubmitted: boolean; error?: string }> => {
      const replayType = entry.action.type === 'chooser-resolve'
        ? 'set-file' : entry.action.type;
      const replayAction: ActAction = {
        type: replayType as ActAction['type'],
        ...(targetIndex >= 0 ? { elementId: targetIndex + 1 } : {}),
        ...(entry.action.value !== undefined ? { value: entry.action.value } : {}),
        ...(entry.action.key ? { key: entry.action.key } : {}),
        ...(entry.action.fileIds?.length ? { fileIds: entry.action.fileIds } : {}),
      };
      const replayMeta: ActMeta = { actionType: replayType };
      const targetBefore = targetIndex >= 0 ? currentActionable()[targetIndex] : undefined;
      const probeBefore = probeValueOf(targetBefore);
      const beforeSnap = snapshotPage(
        window, document as unknown as Document, session.url,
        targetBefore, dom.networkRequests.length);
      const networkBefore = dom.networkRequests.length;
      const remaining = Math.max(200, deadline - Date.now());
      const applied = await applyAction(
        window, document, session, replayAction, replayMeta,
        Math.min(1500, remaining),
        {
          opts,
          popupsBefore: dom.popups.length,
          domPopups: dom.popups,
          domLiveConnections: dom.liveConnections,
          domNetwork: dom.networkRequests,
          networkBefore,
          domChoosers: dom.fileChoosers,
          choosersBefore: dom.fileChoosers.length,
          // Replay targets resolve by fingerprint in the current
          // document, never by checkpoint position.
          resolveTarget: (elementId: number) => currentActionable()[elementId - 1],
        },
      );
      const targetAfter = targetBefore &&
        (document as unknown as { contains?: (n: unknown) => boolean }).contains?.(targetBefore)
        ? targetBefore
        : targetIndex >= 0 ? currentActionable()[targetIndex] : undefined;
      const afterSnap = snapshotPage(
        window, document as unknown as Document, session.url,
        targetAfter, dom.networkRequests.length, probeBefore);
      let outcome = evaluateOutcome(replayAction, beforeSnap, afterSnap, {
        finalUrl: session.url,
        uploadStatus: replayMeta.uploadOutcome?.status,
        popupCount: replayMeta.popups?.length ?? 0,
        downloadUrl: replayMeta.downloadUrl,
        fileChooserOpened: !!replayMeta.fileChooser,
        chooserResolved: replayMeta.chooserResolved,
        chooserCancelled: !!replayMeta.chooserCancelled,
        network: dom.networkRequests.slice(networkBefore),
      });
      // Delta grading alone under-verifies replay: the checkpoint
      // DOM already carries the effect, so a correct replay may
      // produce no observable delta. Read back the journal's
      // expected state instead. Target state is required when
      // recorded, because preState reset means a dead handler
      // leaves it at the pre-action value and fails here.
      if (!outcome.committed && outcome.status !== 'mismatch') {
        const exp = entry.expected;
        const t = afterSnap.target;
        const targetChecks: boolean[] = [];
        if (exp.targetState?.ariaPressed !== undefined) {
          targetChecks.push(t?.ariaPressed === exp.targetState.ariaPressed);
        }
        if (exp.targetState?.ariaSelected !== undefined) {
          targetChecks.push(t?.ariaSelected === exp.targetState.ariaSelected);
        }
        if (exp.targetState?.ariaExpanded !== undefined) {
          targetChecks.push(t?.expanded === exp.targetState.ariaExpanded);
        }
        if (exp.targetState?.checked !== undefined) {
          targetChecks.push(t?.checked === exp.targetState.checked);
        }
        const statusOk = (exp.statusAdded ?? []).length > 0 &&
          (exp.statusAdded ?? []).every(l => afterSnap.statusLabels.includes(l));
        const chipsOk = (exp.chipLabelsAfter ?? []).length > 0 &&
          (exp.chipLabelsAfter ?? []).every(l => afterSnap.chipLabels.includes(l));
        const verified = targetChecks.length > 0
          ? targetChecks.every(Boolean)
          : statusOk || chipsOk;
        if (verified) {
          outcome = {
            ...outcome,
            status: 'committed',
            committed: true,
            evidenceGrade: targetChecks.length > 0 ? 'strong' : 'moderate',
            evidenceReasons: [
              ...outcome.evidenceReasons,
              'journal expected state read back after replay',
            ],
            warning: undefined,
          };
        }
      }
      return {
        outcome,
        navigatedOrSubmitted: !!applied.navigationUrl || !!applied.formPlan,
        error: applied.error ??
          (applied.notFound ? 'replay target not found' : undefined) ??
          (applied.uploadOutcome?.status === 'failed'
            ? applied.uploadOutcome.failure?.message ?? 'replay upload failed'
            : undefined),
      };
    };

    for (const entry of replayPlan.steps) {
      if (partial) break;
      const stepStart = Date.now();
      const stepMs = () => Date.now() - stepStart;
      if (Date.now() > deadline) {
        stop(entry.seq, 'reconstruction time budget exceeded');
        report.steps.push({
          seq: entry.seq, class: entry.replay.class,
          outcome: 'not-attempted', grade: 'none', ms: stepMs(),
          note: 'time budget exceeded',
        });
        break;
      }
      const cls = entry.replay.class;

      if (cls === 'never') {
        // Barriers are plan boundaries, never steps. Defensive:
        // if one reaches here, stop before it.
        stop(entry.seq, 'barrier entry is never replayed');
        report.steps.push({
          seq: entry.seq, class: cls, outcome: 'barrier',
          grade: 'strong', ms: stepMs(),
        });
        break;
      }
      if (cls === 'unknown') {
        partial = true;
        report.steps.push({
          seq: entry.seq, class: cls, outcome: 'unreconstructed',
          grade: 'none', ms: stepMs(),
          note: entry.replay.basis,
        });
        continue;
      }
      // Already-delivered side effects need no recreation.
      if (entry.replay.basis === 'side-effect-already-delivered' ||
          entry.replay.basis === 'chooser-cancelled' ||
          entry.action.type === 'scroll') {
        report.skippedSatisfied++;
        report.steps.push({
          seq: entry.seq, class: cls, outcome: 'skipped-satisfied',
          grade: 'strong', ms: stepMs(), note: entry.replay.basis,
        });
        continue;
      }

      // Server-reconcile presence runs before target resolution:
      // the target may legitimately be gone because the effect
      // already happened (an add button replaced after adding).
      if (cls === 'server-reconcile') {
        const presence = gradePresence(entry, freshEvidence);
        if (presence.verdict === 'present') {
          report.reconciledPresent++;
          report.steps.push({
            seq: entry.seq, class: cls, outcome: 'reconciled-present',
            grade: presence.grade, ms: stepMs(),
            note: presence.reasons.join('; '),
          });
          continue;
        }
        if (presence.verdict === 'indeterminate') {
          stop(entry.seq,
            `server presence indeterminate for seq ${entry.seq}: ${presence.reasons.join('; ')}`);
          report.steps.push({
            seq: entry.seq, class: cls, outcome: 'presence-indeterminate',
            grade: presence.grade, ms: stepMs(),
            note: presence.reasons.join('; '),
          });
          break;
        }
        const missingFile = (entry.action.fileIds ?? [])
          .find(id => !opts.files?.[id]);
        if (missingFile) {
          stop(entry.seq, `vault file ${missingFile} unavailable for replay`);
          report.steps.push({
            seq: entry.seq, class: cls, outcome: 'vault-unavailable',
            grade: 'none', ms: stepMs(),
          });
          break;
        }
      }

      const resolved = resolveEntryTarget(entry);
      if (!resolved.el || resolved.score < 5) {
        stop(entry.seq, `replay target absent for seq ${entry.seq} (${entry.action.type})`);
        report.steps.push({
          seq: entry.seq, class: cls, outcome: 'target-absent',
          grade: 'none', ms: stepMs(),
        });
        break;
      }
      if (resolved.ambiguous) {
        stop(entry.seq, `replay target ambiguous for seq ${entry.seq} (${entry.action.type})`);
        report.steps.push({
          seq: entry.seq, class: cls, outcome: 'target-ambiguous',
          grade: 'none', ms: stepMs(),
          note: 'identical candidates, refusing to guess',
        });
        break;
      }

      if (cls === 'restorative') {
        const el = resolved.el as unknown as HTMLInputElement;
        const current = entry.action.type === 'select'
          ? String(el.value ?? '')
          : String(el.value ?? '');
        const expected = entry.expected.value ?? entry.action.value ?? '';
        const selectedText = entry.action.type === 'select'
          ? Array.from((resolved.el as unknown as HTMLSelectElement).options ?? [])
              .find(o => o.selected)?.text ?? ''
          : '';
        if (current === expected || selectedText === expected) {
          report.skippedSatisfied++;
          report.steps.push({
            seq: entry.seq, class: cls, outcome: 'skipped-satisfied',
            grade: 'strong', ms: stepMs(), note: 'value read back',
          });
          continue;
        }
        const { outcome, navigatedOrSubmitted, error } =
          await dispatchReplay(entry, resolved.index);
        report.replayed++;
        report.steps.push({
          seq: entry.seq, class: cls, outcome: outcome.status,
          grade: outcome.evidenceGrade, ms: stepMs(),
          ...(error ? { note: error } : {}),
        });
        if (navigatedOrSubmitted) {
          reconstructionDiscardAfterAct = true;
          stop(entry.seq, 'replay produced navigation or submission, not executed');
          break;
        }
        if (!outcome.committed) {
          stop(entry.seq, `restorative replay did not verify (${outcome.status})`);
          break;
        }
        continue;
      }

      // pure-local, or server-reconcile proven absent. Reset the
      // target DOM state to its pre-action position first: the
      // checkpoint DOM already carries the effect, and replaying
      // a toggle onto it would flip it back off while the JS
      // closure starts empty.
      if (entry.preState) {
        const el = resolved.el;
        const resetAttr = (name: string, value: string | undefined) => {
          if (value === undefined) el.removeAttribute?.(name);
          else el.setAttribute?.(name, value);
        };
        resetAttr('aria-pressed', entry.preState.ariaPressed);
        resetAttr('aria-selected', entry.preState.ariaSelected);
        resetAttr('aria-expanded', entry.preState.ariaExpanded);
        if (entry.preState.checked !== undefined) {
          (el as unknown as HTMLInputElement).checked = entry.preState.checked;
        }
        if (entry.preState.className !== undefined) {
          el.setAttribute?.('class', entry.preState.className);
        }
      }
      const { outcome, navigatedOrSubmitted, error } =
        await dispatchReplay(entry, resolved.index);
      report.replayed++;
      report.steps.push({
        seq: entry.seq, class: cls, outcome: outcome.status,
        grade: outcome.evidenceGrade, ms: stepMs(),
        ...(error ? { note: error } : {}),
      });
      if (navigatedOrSubmitted) {
        reconstructionDiscardAfterAct = true;
        stop(entry.seq, 'replay produced navigation or submission, not executed');
        break;
      }
      // Combobox typing replay grades mismatch when the page clears
      // the typed value and surfaces options instead. Options in
      // evidence prove the typing landed; the following pick is
      // the step that must commit.
      const comboboxTypingVerified = entry.action.type === 'fill' &&
        Array.isArray(outcome.evidence?.surfacedOptions) &&
        (outcome.evidence.surfacedOptions as unknown[]).length > 0;
      if (error || (!outcome.committed && !comboboxTypingVerified) ||
          (!comboboxTypingVerified &&
           outcome.evidenceGrade !== 'strong' && outcome.evidenceGrade !== 'moderate')) {
        stop(entry.seq,
          `replay step did not verify (${outcome.status}, ${outcome.evidenceGrade})` +
          (error ? `: ${error}` : ''));
        break;
      }
    }

    report.status = partial ? 'partial'
      : replayPlan.barrierSeq !== null ? 'barrier'
      : 'complete';
    if (report.status === 'barrier') {
      report.stoppedAtSeq = replayPlan.barrierSeq;
      report.stopReason = 'barrier entry is never replayed';
    }
  }

  // If the checkpoint map showed an open dropdown and
  // reconstruction did not already reopen it, make sure it is open
  // again in this rebuilt page before resolving elementIds.
  if (actions.some(a => a.elementId !== undefined)) {
    await reopenCheckpointDropdown(window, document, session.html);
  }

  const dispatchStart = Date.now();
  let executed = 0;
  for (const action of actions) {
    const actionMeta: ActMeta = { actionType: action.type };
    metas.push(actionMeta);

    const targetBefore = action.elementId !== undefined
      ? resolve(action.elementId) : undefined;
    if (targetBefore) {
      actionMeta.journalFingerprint = fingerprintOf(targetBefore);
      actionMeta.journalPreState = targetStateOf(targetBefore);
      const tTag = targetBefore.tagName?.toLowerCase();
      const tType = (targetBefore.getAttribute?.('type') ?? '').toLowerCase();
      const inForm = !!(targetBefore as unknown as HTMLButtonElement).form;
      actionMeta.submitControl = inForm && (
        (tTag === 'button' && (tType === 'submit' || !targetBefore.getAttribute?.('type'))) ||
        (tTag === 'input' && (tType === 'submit' || tType === 'image')));
    }
    const probeBefore = probeValueOf(targetBefore);
    const beforeSnap = snapshotPage(
      window, document as unknown as Document, session.url, targetBefore, dom.networkRequests.length);

    if (action.type === 'navigate') {
      actionMeta.outcomeSnapshots = { before: beforeSnap, after: beforeSnap };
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
        resolveTarget: resolve,
      },
    );
    {
      const stillThere = targetBefore &&
        (document as unknown as { contains?: (n: unknown) => boolean }).contains?.(targetBefore);
      const targetAfter = stillThere ? targetBefore
        : action.elementId !== undefined
          ? resolve(action.elementId) : undefined;
      actionMeta.outcomeSnapshots = {
        before: beforeSnap,
        after: snapshotPage(window, document as unknown as Document, session.url, targetAfter,
          dom.networkRequests.length, probeBefore),
      };
      if (applied.navigationUrl) actionMeta.outcomeNavigationUrl = applied.navigationUrl;
      if (applied.formPlan) actionMeta.formAttempted = true;
      if (!actionMeta.journalFingerprint && actionMeta.elementId !== undefined) {
        const resolvedEl = interactiveElements(document)[actionMeta.elementId - 1];
        if (resolvedEl) {
          actionMeta.journalFingerprint = fingerprintOf(resolvedEl);
          actionMeta.journalPreState = targetStateOf(resolvedEl);
        }
      }
    }
    if (applied.notFound) {
      discardLivePage();
      return finish({
        status: 404,
        payload: {
          error: `Element ID ${action.elementId} not found or stale: checkpoint target identity no longer matches any element; re-perceive`, code: 'stale_target',
          outcome: { status: 'no-change', committed: false, action: action.type,
            elementId: action.elementId, evidenceGrade: 'none',
            evidenceReasons: ['element ID did not resolve'], evidence: {},
            warning: 'Element ID did not resolve; nothing was acted on.' },
          ...(single ? {} : { sequence: { executed, total: actions.length, failedAt: executed } }),
        },
        meta: { ...meta, ...actionMeta },
      });
    }
    if (applied.uploadOutcome && applied.uploadOutcome.status === 'failed') {
      actionMeta.uploadOutcome = applied.uploadOutcome;
      discardLivePage();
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
      discardLivePage();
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

  const outcome = await perceiveAndRetain(mutatedHtml, {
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

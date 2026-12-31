/**
 * Selective interaction replay: the interaction journal.
 *
 * The checkpoint restores DOM, form values, cookies, and storage.
 * It does not restore JS-held state: a seat selection in a closure,
 * a React widget choice, a custom dropdown pick. The keeper holds
 * that state only while the same warm instance serves repeat acts.
 *
 * The journal records every executed act beside the checkpoint:
 * target fingerprint, preconditions, observed outcome and network
 * mutations, and a replay class derived from that evidence. On a
 * keeper miss, reconstruction rebuilds the page and selectively
 * replays the interactions that recreate functional state. The
 * site's own JavaScript recreates its internal variables.
 *
 * Replay safety is observed, not guessed:
 *   pure-local       no same-origin mutation, outcome committed
 *   restorative      value-bearing field, restore and read back
 *   server-reconcile same-origin mutation observed; check current
 *                    server-visible state before any repetition,
 *                    replay only when the effect is demonstrably
 *                    absent, stop when presence is indeterminate
 *   never            submit, payment, send, delete, publish, or
 *                    agent-marked; terminal barrier, never replayed
 *   unknown          weak or missing evidence; never auto-replayed
 *
 * Duplicate safety is the design centre: check-first by
 * construction, ambiguous targets stop, version mismatch aborts.
 */

import type { ActAction, NetworkRequestRecord } from './types';
import type { ActOutcomeReport, EvidenceGrade, PageSnapshot } from './outcome';
import { isTelemetryUrl } from './network';

export type ReplayClass =
  | 'pure-local' | 'restorative' | 'server-reconcile' | 'never' | 'unknown';

export const REPLAY_CLASSES: ReplayClass[] = [
  'pure-local', 'restorative', 'server-reconcile', 'never', 'unknown',
];

/** Caution order. Agent overrides may only move upward. */
const CAUTION: Record<ReplayClass, number> = {
  'pure-local': 1,
  'restorative': 1,
  'unknown': 2,
  'server-reconcile': 3,
  'never': 4,
};

export interface JournalFingerprint {
  tag: string;
  type: string;
  role: string;
  id: string;
  name: string;
  ariaLabel: string;
  href: string;
  text: string;
  label: string;
  placeholder: string;
  /** Ancestor chain with sibling positions, for identity scoring. */
  path: string;
  twinIndex?: number;
  twinCount?: number;
}

export interface TargetState {
  ariaPressed?: string;
  ariaSelected?: string;
  ariaExpanded?: string;
  checked?: boolean;
  value?: string;
  text?: string;
  className?: string;
}

export interface JournalMutation {
  method: string;
  /** Path template: identifiers stripped, never query or body. */
  path: string;
  status?: number;
}

export interface JournalEntry {
  seq: number;
  at: string;
  kind: 'act' | 'navigation' | 'barrier' | 'reconstruction';
  page: {
    url: string;
    checkpointVersion: number;
    documentHash?: string;
  };
  action: {
    type: string;
    targetFingerprint?: JournalFingerprint;
    /** Fill/select value. Never a password. */
    value?: string;
    key?: string;
    url?: string;
    /** Vault references and filenames for uploads, never bytes. */
    fileIds?: string[];
    filenames?: string[];
  };
  preconditions: { kind: string; label?: string; value?: string }[];
  /** Target DOM state before the act, restored before replay so a
   * toggle replays from its original position instead of flipping
   * the checkpoint's already-mutated DOM back off. */
  preState?: TargetState;
  expected: {
    statusLabelsAfter?: string[];
    statusAdded?: string[];
    chipLabelsAfter?: string[];
    targetState?: TargetState;
    value?: string;
    checked?: boolean;
    filename?: string;
  };
  observed: {
    outcomeStatus: string;
    evidenceGrade: EvidenceGrade;
    evidenceReasons: string[];
    sameOriginMutations: JournalMutation[];
    crossOriginBeacons: number;
    navigated: boolean;
  };
  replay: {
    class: ReplayClass;
    basis: string;
    expectedResult: string;
  };
  /** Server effect carried across a navigation (cart add before
   * checkout). Presence is checked on the current page. */
  carried?: boolean;
}

export interface JournalState {
  entries: JournalEntry[];
  nextSeq: number;
  /** True when bounds forced entries out. Never silent. */
  truncated?: boolean;
}

export const JOURNAL_MAX_ENTRIES = 100;
export const JOURNAL_MAX_BYTES = 64 * 1024;
const JOURNAL_MAX_VALUE = 4000;

function clip(v: string | null | undefined, max = 120): string {
  return (v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function pathOf(el: HTMLElement): string {
  const parts: string[] = [];
  let node: HTMLElement | null = el;
  let depth = 0;
  while (node && depth < 6) {
    const tag = (node.tagName ?? '').toLowerCase();
    if (!tag || tag === 'html') break;
    let nth = 1;
    let sib = node.previousElementSibling as HTMLElement | null;
    while (sib) {
      if ((sib.tagName ?? '').toLowerCase() === tag) nth++;
      sib = sib.previousElementSibling as HTMLElement | null;
    }
    parts.unshift(`${tag}:nth(${nth})`);
    node = node.parentElement as HTMLElement | null;
    depth++;
  }
  return parts.join(' > ');
}

export function fingerprintElement(el: HTMLElement): JournalFingerprint {
  const label = clip(el.getAttribute?.('aria-label')) || clip(el.textContent) ||
    clip(el.getAttribute?.('placeholder')) ||
    clip(el.getAttribute?.('name') ?? el.getAttribute?.('id'));
  return {
    tag: (el.tagName ?? '').toLowerCase(),
    type: (el.getAttribute?.('type') ?? '').toLowerCase(),
    role: (el.getAttribute?.('role') ?? '').toLowerCase(),
    id: el.getAttribute?.('id') ?? '',
    name: el.getAttribute?.('name') ?? '',
    ariaLabel: clip(el.getAttribute?.('aria-label')),
    href: el.getAttribute?.('href') ?? '',
    text: clip(el.textContent),
    label,
    placeholder: clip(el.getAttribute?.('placeholder')),
    path: pathOf(el),
  };
}

export function targetStateOf(el: HTMLElement): TargetState {
  const state: TargetState = {};
  const pressed = el.getAttribute?.('aria-pressed');
  if (pressed !== null && pressed !== undefined) state.ariaPressed = pressed;
  const selected = el.getAttribute?.('aria-selected');
  if (selected !== null && selected !== undefined) state.ariaSelected = selected;
  const expanded = el.getAttribute?.('aria-expanded');
  if (expanded !== null && expanded !== undefined) state.ariaExpanded = expanded;
  const type = (el.getAttribute?.('type') ?? '').toLowerCase();
  if (type === 'checkbox' || type === 'radio') {
    state.checked = (el as unknown as HTMLInputElement).checked === true;
  }
  const tag = (el.tagName ?? '').toLowerCase();
  if ((tag === 'input' && type !== 'password' && type !== 'file') ||
      tag === 'textarea' || tag === 'select') {
    state.value = clip(String((el as unknown as HTMLInputElement).value ?? ''), 200);
  }
  state.text = clip(el.textContent, 80);
  const cls = el.getAttribute?.('class');
  if (cls) state.className = clip(cls, 200);
  return state;
}

/** Identity score for act target resolution (checkpoint prints). */
export function fingerprintScore(a: JournalFingerprint, b: JournalFingerprint): number {
  if (a.tag !== b.tag) return -1;
  let score = 1;
  if (a.type && a.type === b.type) score += 1;
  if (a.role && a.role === b.role) score += 1;
  if (a.id && a.id === b.id) score += 6;
  if (a.name && a.name === b.name) score += 3;
  if (a.ariaLabel && a.ariaLabel === b.ariaLabel) score += 5;
  if (a.href && a.href === b.href) score += 5;
  if (a.text && a.text === b.text) score += 4;
  return score;
}

/**
 * Replay resolution score. Path is a weak tiebreak only: two
 * identical buttons differing only by sibling position are
 * ambiguous, and ambiguous targets stop reconstruction rather
 * than replaying onto a guessed element.
 */
export function replayScore(a: JournalFingerprint, b: JournalFingerprint): number {
  if (a.tag !== b.tag) return -1;
  let score = 1;
  if (a.type && a.type === b.type) score += 1;
  if (a.role && a.role === b.role) score += 1;
  if (a.id && a.id === b.id) score += 6;
  if (a.name && a.name === b.name) score += 3;
  if (a.ariaLabel && a.ariaLabel === b.ariaLabel) score += 5;
  if (a.href && a.href === b.href) score += 5;
  if (a.text && a.text === b.text) score += 4;
  if (a.placeholder && a.placeholder === b.placeholder) score += 3;
  if (a.path && a.path === b.path) score += 1;
  return score;
}

export interface ReplayResolution {
  index: number;
  score: number;
  ambiguous: boolean;
  runnerUpScore: number;
}

export function resolveReplayTarget(
  expected: JournalFingerprint,
  candidates: JournalFingerprint[],
): ReplayResolution {
  let best = -1;
  let bestScore = 0;
  let runnerUp = 0;
  candidates.forEach((cand, i) => {
    const score = replayScore(expected, cand);
    if (score > bestScore) { runnerUp = bestScore; bestScore = score; best = i; }
    else if (score > runnerUp) runnerUp = score;
  });
  return {
    index: best,
    score: bestScore,
    runnerUpScore: runnerUp,
    ambiguous: best >= 0 && runnerUp >= 5 && bestScore - runnerUp < 2,
  };
}

/** Strip identifiers from a mutation path. No query, no fragment. */
export function templatePath(rawUrl: string): string {
  let path = rawUrl;
  try { path = new URL(rawUrl).pathname; } catch { /* keep raw path */ }
  return path
    .split('?')[0].split('#')[0]
    .replace(/[0-9a-f]{8}-[0-9a-f-]{27,}/gi, ':id')
    .replace(/\/\d+(?=\/|$)/g, '/:id')
    .replace(/\/[A-Za-z0-9_-]{24,}(?=\/|$)/g, '/:id')
    .slice(0, 120);
}

function originOf(url: string): string | null {
  try {
    const u = new URL(url);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.origin : null;
  } catch { return null; }
}

export function observedMutations(
  pageUrl: string,
  network: NetworkRequestRecord[] | undefined,
): { mutations: JournalMutation[]; crossOriginBeacons: number } {
  const origin = originOf(pageUrl);
  const mutations: JournalMutation[] = [];
  let crossOriginBeacons = 0;
  for (const r of network ?? []) {
    const method = (r.method ?? 'GET').toUpperCase();
    if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) continue;
    // Telemetry records that an act happened; it is not server
    // state to reconcile. Counting it made ordinary fills
    // server-reconcile and blocked reconstruction at seq 1.
    if (isTelemetryUrl(r.url)) { crossOriginBeacons++; continue; }
    if (origin && originOf(r.url) === origin) {
      if (mutations.length < 5) {
        mutations.push({
          method,
          path: templatePath(r.url),
          ...(r.status !== undefined ? { status: r.status } : {}),
        });
      }
    } else {
      crossOriginBeacons++;
    }
  }
  return { mutations, crossOriginBeacons };
}

const NEVER_LABEL = /\b(pay|payment|send|delete|publish|submit|place order|confirm order|checkout|buy now|complete purchase)\b/i;

export interface ClassificationInput {
  action: ActAction;
  outcome?: ActOutcomeReport;
  mutations: JournalMutation[];
  navigated: boolean;
  formSubmitted: boolean;
  uploadStatus?: string;
  inputType?: string;
  targetLabel?: string;
  targetRole?: string;
  targetTag?: string;
  isCombobox?: boolean;
  fileChooserOpened?: boolean;
  popupOpened?: boolean;
  downloadUrl?: string;
  submitControl?: boolean;
  /** aria-pressed/selected/expanded or checked flipped on target. */
  targetStateChanged?: boolean;
}

/**
 * Observed classification. Semantic never-detection only raises
 * caution: a checkout click classified never becomes a barrier
 * the agent re-clicks, which is safe; the reverse error is not.
 */
export function classifyReplay(input: ClassificationInput): { class: ReplayClass; basis: string } {
  const { action, outcome, mutations } = input;
  const committed = outcome?.committed === true &&
    (outcome.evidenceGrade === 'strong' || outcome.evidenceGrade === 'moderate');

  if (action.type === 'submit' || input.formSubmitted) {
    return { class: 'never', basis: 'form-submission' };
  }
  if (action.type === 'click' && input.submitControl) {
    return { class: 'never', basis: 'submit-control' };
  }
  if (action.type === 'click' && input.targetLabel && NEVER_LABEL.test(input.targetLabel)) {
    return { class: 'never', basis: 'semantic-barrier-label' };
  }
  if (action.type === 'navigate' || input.navigated) {
    return { class: 'pure-local', basis: 'navigation-boundary' };
  }
  if (['set-file', 'upload', 'drop-file', 'chooser-resolve'].includes(action.type)) {
    if (input.uploadStatus === 'failed') {
      return { class: 'unknown', basis: 'upload-failed' };
    }
    const fileIds = action.fileIds ?? (action.fileId ? [action.fileId] : []);
    if (fileIds.length === 0) return { class: 'restorative', basis: 'selection-cleared' };
    return { class: 'server-reconcile', basis: 'upload-presence-check' };
  }
  if (action.type === 'chooser-cancel') {
    return { class: 'pure-local', basis: 'chooser-cancelled' };
  }
  if (action.type === 'fill' || action.type === 'select') {
    if (input.inputType === 'password') {
      return { class: 'unknown', basis: 'password-never-journaled' };
    }
    if ((action.value ?? '').length > JOURNAL_MAX_VALUE) {
      return { class: 'unknown', basis: 'value-too-large-to-journal' };
    }
    // Mutations during typing are suggest queries or autosave of
    // the same value. Replaying the fill recreates that value and
    // cannot duplicate a server effect, so typing never raises to
    // server-reconcile. Presence checks on a fresh page can never
    // prove a typed value, which previously blocked reconstruction
    // at the first combobox fill of every search form.
    if (input.isCombobox) {
      // Typed text alone is not the state: replaying the typing
      // resurfaces the options the pick depends on.
      return { class: 'pure-local', basis: 'combobox-typing' };
    }
    return { class: 'restorative', basis: 'field-value-read-back' };
  }
  if (action.type === 'scroll') {
    return { class: 'restorative', basis: 'scroll-position' };
  }
  if (action.type === 'key') {
    const key = action.key ?? '';
    if (['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageDown', 'PageUp'].includes(key)) {
      return committed
        ? { class: 'pure-local', basis: 'keyboard-highlight' }
        : { class: 'unknown', basis: 'keyboard-no-observable-effect' };
    }
    if (key.length === 1) return { class: 'restorative', basis: 'typed-character' };
    // Enter, Escape, Tab: Enter may have committed a selection or
    // submitted a form. Never guess which on replay.
    return { class: 'unknown', basis: 'keyboard-commit-not-replayable' };
  }
  // click, hover, and anything else
  if (input.downloadUrl || input.popupOpened || input.fileChooserOpened) {
    return { class: 'pure-local', basis: 'side-effect-already-delivered' };
  }
  if (mutations.length > 0) {
    return { class: 'server-reconcile', basis: 'observed-mutation' };
  }
  if (committed) return { class: 'pure-local', basis: 'observed-no-mutation' };
  if (input.targetStateChanged) {
    // Option picks on custom dropdowns grade weak in outcome
    // terms when no combobox value moves, but an aria-selected or
    // aria-pressed flip on the target itself is direct evidence
    // the local handler ran.
    return { class: 'pure-local', basis: 'observed-target-state-flip' };
  }
  return { class: 'unknown', basis: 'weak-or-missing-evidence' };
}

/** Minimum class knowable before dispatch, for override checks. */
export function staticMinimumClass(action: ActAction): ReplayClass {
  if (action.type === 'submit') return 'never';
  if (['set-file', 'upload', 'drop-file', 'chooser-resolve'].includes(action.type)) {
    const fileIds = action.fileIds ?? (action.fileId ? [action.fileId] : []);
    return fileIds.length ? 'server-reconcile' : 'restorative';
  }
  if (action.type === 'fill' || action.type === 'select' || action.type === 'scroll') {
    return 'restorative';
  }
  return 'pure-local';
}

/**
 * Resolve agent override against observed class. Upward only:
 * returns the higher-caution class and whether the override tried
 * to lower caution (rejected, observed class stands).
 */
export function resolveReplayClass(
  observed: ReplayClass,
  override: ReplayClass | undefined,
): { class: ReplayClass; basis: string; downwardRejected: boolean } {
  if (!override) return { class: observed, basis: 'observed', downwardRejected: false };
  if (CAUTION[override] > CAUTION[observed]) {
    return { class: override, basis: 'agent-override-upward', downwardRejected: false };
  }
  if (CAUTION[override] < CAUTION[observed]) {
    return { class: observed, basis: 'observed', downwardRejected: true };
  }
  return { class: observed, basis: 'observed', downwardRejected: false };
}

export interface BuildEntryInput {
  action: ActAction;
  pageUrl: string;
  checkpointVersion: number;
  documentHash?: string;
  fingerprint?: JournalFingerprint;
  preState?: TargetState;
  before?: PageSnapshot;
  after?: PageSnapshot;
  outcome?: ActOutcomeReport;
  network?: NetworkRequestRecord[];
  navigated: boolean;
  formSubmitted: boolean;
  uploadStatus?: string;
  inputType?: string;
  filenames?: string[];
  fileChooserOpened?: boolean;
  popupOpened?: boolean;
  downloadUrl?: string;
  submitControl?: boolean;
}

export function buildJournalEntry(input: BuildEntryInput): JournalEntry {
  const { action } = input;
  const { mutations, crossOriginBeacons } = observedMutations(input.pageUrl, input.network);
  const targetLabel = input.fingerprint?.label ?? input.outcome?.target;
  const classified = classifyReplay({
    action,
    outcome: input.outcome,
    mutations,
    navigated: input.navigated,
    formSubmitted: input.formSubmitted,
    uploadStatus: input.uploadStatus,
    inputType: input.inputType ?? input.fingerprint?.type,
    targetLabel,
    targetRole: input.fingerprint?.role,
    targetTag: input.fingerprint?.tag,
    isCombobox: input.before?.target?.isCombobox ?? input.after?.target?.isCombobox,
    fileChooserOpened: input.fileChooserOpened,
    popupOpened: input.popupOpened,
    downloadUrl: input.downloadUrl,
    submitControl: input.submitControl,
    targetStateChanged: (() => {
      const b = input.before?.target;
      const a = input.after?.target;
      if (!b || !a) return false;
      return b.ariaPressed !== a.ariaPressed ||
        b.ariaSelected !== a.ariaSelected ||
        b.expanded !== a.expanded ||
        b.checked !== a.checked;
    })(),
  });
  const resolved = resolveReplayClass(classified.class, action.replayClass);
  const replayClass = resolved.class;
  const basis = resolved.downwardRejected
    ? `${classified.basis}; agent override downward rejected`
    : resolved.basis === 'agent-override-upward'
      ? `${classified.basis}; agent override upward`
      : classified.basis;

  const kind: JournalEntry['kind'] =
    replayClass === 'never' ? 'barrier'
    : action.type === 'navigate' || input.navigated ? 'navigation'
    : 'act';

  const statusBefore = new Set(input.before?.statusLabels ?? []);
  const statusAdded = (input.after?.statusLabels ?? [])
    .filter(l => !statusBefore.has(l)).slice(0, 5);
  const isPassword = (input.inputType ?? input.fingerprint?.type) === 'password';
  const value = (action.type === 'fill' || action.type === 'select') && !isPassword &&
      (action.value ?? '').length <= JOURNAL_MAX_VALUE
    ? action.value : undefined;
  const fileIds = action.fileIds ?? (action.fileId ? [action.fileId] : undefined);

  const expectedResult = kind === 'navigation'
    ? `landed on ${clip(action.url ?? input.pageUrl, 120)}`
    : replayClass === 'never'
      ? `barrier: ${clip(targetLabel ?? action.type, 80)} already executed, never replayed`
      : statusAdded.length
        ? clip(statusAdded.join('; '), 160)
        : input.after?.target?.label
          ? `${clip(input.after.target.label, 80)} state restored`
          : `${action.type} effect restored`;

  return {
    seq: 0,
    at: new Date().toISOString(),
    kind,
    page: {
      url: input.pageUrl,
      checkpointVersion: input.checkpointVersion,
      ...(input.documentHash ? { documentHash: input.documentHash } : {}),
    },
    action: {
      type: action.type,
      ...(input.fingerprint ? { targetFingerprint: input.fingerprint } : {}),
      ...(value !== undefined ? { value } : {}),
      ...(action.key ? { key: action.key } : {}),
      ...(action.type === 'navigate' && action.url ? { url: action.url } : {}),
      ...(fileIds && fileIds.length ? { fileIds } : {}),
      ...(input.filenames && input.filenames.length
        ? { filenames: input.filenames.slice(0, 10) } : {}),
    },
    preconditions: [
      { kind: 'url-path', value: templatePath(input.pageUrl) },
      ...(targetLabel ? [{ kind: 'element-present', label: clip(targetLabel, 80) }] : []),
    ],
    ...(input.preState ? { preState: input.preState } : {}),
    expected: {
      ...(input.after?.statusLabels.length
        ? { statusLabelsAfter: input.after.statusLabels.slice(0, 8) } : {}),
      ...(statusAdded.length ? { statusAdded } : {}),
      ...(input.after?.chipLabels.length
        ? { chipLabelsAfter: input.after.chipLabels.slice(0, 8) } : {}),
      ...(input.after?.target ? {
        targetState: {
          ...(input.after.target.ariaPressed !== undefined
            ? { ariaPressed: input.after.target.ariaPressed } : {}),
          ...(input.after.target.ariaSelected !== undefined
            ? { ariaSelected: input.after.target.ariaSelected } : {}),
          ...(input.after.target.expanded !== undefined
            ? { ariaExpanded: input.after.target.expanded } : {}),
          ...(input.after.target.checked !== undefined
            ? { checked: input.after.target.checked } : {}),
          text: clip(input.after.target.label, 80),
        },
      } : {}),
      ...(value !== undefined ? { value } : {}),
      ...(input.after?.target?.checked !== undefined
        ? { checked: input.after.target.checked } : {}),
      ...(input.filenames?.[0] ? { filename: input.filenames[0] } : {}),
    },
    observed: {
      outcomeStatus: input.outcome?.status ?? 'unknown',
      evidenceGrade: input.outcome?.evidenceGrade ?? 'none',
      evidenceReasons: (input.outcome?.evidenceReasons ?? []).slice(0, 5),
      sameOriginMutations: mutations,
      crossOriginBeacons,
      navigated: input.navigated,
    },
    replay: { class: replayClass, basis, expectedResult },
  };
}

function fingerprintKey(entry: JournalEntry): string {
  const f = entry.action.targetFingerprint;
  if (!f) return '';
  return [f.tag, f.type, f.role, f.id, f.name, f.ariaLabel, f.href, f.text, f.path].join('|');
}

/**
 * Append entries with compaction:
 * - navigation invalidates prior-page entries except carried
 *   server-reconcile effects
 * - a navigated barrier does the same; a same-page barrier keeps
 *   prior entries, reconstruction replays them and stops at it
 * - later fill/select supersedes earlier on the same fingerprint
 * - adjacent toggle pairs that return to the original state cancel
 * - bounds 100 entries / 64KB, oldest droppable first, barrier and
 *   server-reconcile entries are never dropped silently: if they
 *   alone exceed bounds they stay and truncated is flagged
 */
export function appendJournal(
  prior: JournalState | undefined,
  incoming: JournalEntry[],
): JournalState {
  let entries: JournalEntry[] = [...(prior?.entries ?? [])];
  let nextSeq = prior?.nextSeq ?? 1;
  let truncated = prior?.truncated ?? false;

  for (const raw of incoming) {
    const entry: JournalEntry = { ...raw, seq: raw.seq > 0 ? raw.seq : nextSeq };
    nextSeq = Math.max(nextSeq, entry.seq + 1);

    if (entry.kind === 'navigation' ||
        (entry.kind === 'barrier' && entry.observed.navigated)) {
      entries = entries
        .filter(e => e.replay.class === 'server-reconcile' && e.kind === 'act')
        .map(e => ({ ...e, carried: true }));
      entries.push(entry);
      continue;
    }
    if (entry.kind === 'reconstruction') {
      entries = entries.filter(e => e.kind !== 'reconstruction');
      entries.push(entry);
      continue;
    }
    if ((entry.action.type === 'fill' || entry.action.type === 'select') &&
        entry.replay.class !== 'server-reconcile' && entry.replay.class !== 'never') {
      const key = fingerprintKey(entry);
      if (key) {
        entries = entries.filter(e =>
          !((e.action.type === 'fill' || e.action.type === 'select') &&
            fingerprintKey(e) === key && !e.carried));
      }
    }
    // Adjacent toggle cancel: same fingerprint click, pure-local,
    // expected state returns to the first entry's pre-state.
    const last = entries[entries.length - 1];
    if (last && entry.action.type === 'click' && last.action.type === 'click' &&
        entry.replay.class === 'pure-local' && last.replay.class === 'pure-local' &&
        fingerprintKey(entry) && fingerprintKey(entry) === fingerprintKey(last) &&
        last.preState && entry.expected.targetState &&
        (last.preState.ariaPressed ?? '') === (entry.expected.targetState.ariaPressed ?? '') &&
        (last.preState.ariaExpanded ?? '') === (entry.expected.targetState.ariaExpanded ?? '') &&
        (last.preState.checked ?? false) === (entry.expected.targetState.checked ?? false) &&
        (last.preState.ariaPressed !== undefined ||
         last.preState.ariaExpanded !== undefined ||
         last.preState.checked !== undefined)) {
      entries.pop();
      continue;
    }
    entries.push(entry);
  }

  const droppable = (e: JournalEntry) =>
    e.replay.class !== 'never' && e.replay.class !== 'server-reconcile';
  while (entries.length > JOURNAL_MAX_ENTRIES ||
         Buffer.byteLength(JSON.stringify(entries)) > JOURNAL_MAX_BYTES) {
    const idx = entries.findIndex(droppable);
    if (idx < 0) { truncated = true; break; }
    entries.splice(idx, 1);
    truncated = true;
  }
  return { entries, nextSeq, ...(truncated ? { truncated: true } : {}) };
}

export interface ReconstructionPlan {
  steps: JournalEntry[];
  /** Barrier reached at the end of the plan, if any. */
  barrierSeq: number | null;
  journalTruncated: boolean;
}

/**
 * Minimal replay suffix: entries since the last navigation, plus
 * carried server-reconcile effects. A same-page barrier truncates
 * the plan at the barrier unless later same-page entries exist, in
 * which case the barrier itself is skipped and reported, never
 * replayed. A navigated barrier already truncated history at
 * append time.
 */
export function planReconstruction(
  journal: JournalState | undefined,
): ReconstructionPlan {
  const entries = journal?.entries ?? [];
  const steps: JournalEntry[] = [];
  let barrierSeq: number | null = null;
  for (const entry of entries) {
    if (entry.kind === 'reconstruction') continue;
    if (entry.kind === 'navigation') continue;
    if (entry.kind === 'barrier') {
      barrierSeq = entry.seq;
      continue;
    }
    steps.push(entry);
  }
  // Entries after a barrier mean the page continued past it; the
  // barrier stays skipped. A barrier with nothing after it is the
  // terminal point reconstruction stops at.
  const lastBarrier = [...entries].reverse().find(e => e.kind === 'barrier');
  const hasAfterBarrier = lastBarrier
    ? entries.some(e => e.seq > lastBarrier.seq && e.kind === 'act')
    : false;
  return {
    steps,
    barrierSeq: lastBarrier && !hasAfterBarrier ? lastBarrier.seq : null,
    journalTruncated: journal?.truncated ?? false,
  };
}

export type PresenceVerdict = 'present' | 'absent' | 'indeterminate';

export interface PresenceEvidence {
  verdict: PresenceVerdict;
  grade: EvidenceGrade;
  reasons: string[];
}

export interface FreshPageEvidence {
  statusLabels: string[];
  text: string;
  chipLabels: string[];
  /** Non-password field values on the fresh page. */
  fieldValues?: string[];
  /** Labels of elements rendered aria-pressed or aria-selected true. */
  pressedLabels?: string[];
}

/**
 * Grade server-visible presence from a fresh page load. The
 * checkpoint DOM cannot answer this: it contains the effect by
 * construction, whether or not the server still holds it.
 */
export function gradePresence(
  entry: JournalEntry,
  fresh: FreshPageEvidence | null,
): PresenceEvidence {
  if (!fresh) {
    return { verdict: 'indeterminate', grade: 'none',
      reasons: ['fresh server-visible page could not be loaded'] };
  }
  const freshStatus = fresh.statusLabels.map(l => l.toLowerCase());
  const freshText = fresh.text.toLowerCase();

  if (entry.expected.filename) {
    if (freshText.includes(entry.expected.filename.toLowerCase())) {
      return { verdict: 'present', grade: 'strong',
        reasons: [`filename ${entry.expected.filename} present on fresh page`] };
    }
    if (/\b(no files|no uploads|nothing uploaded|empty)\b/.test(freshText)) {
      return { verdict: 'absent', grade: 'moderate',
        reasons: ['filename absent and fresh page reports empty'] };
    }
    return { verdict: 'indeterminate', grade: 'weak',
      reasons: ['filename absent but no empty-state evidence'] };
  }

  if (entry.expected.value) {
    const values = fresh.fieldValues ?? [];
    if (values.includes(entry.expected.value)) {
      return { verdict: 'present', grade: 'strong',
        reasons: ['field value present on fresh page'] };
    }
    if (values.length > 0) {
      return { verdict: 'absent', grade: 'moderate',
        reasons: ['field value absent from fresh page fields'] };
    }
  }
  const targetLabel = entry.action.targetFingerprint?.label?.toLowerCase();
  const wantsPressed = entry.expected.targetState?.ariaPressed === 'true' ||
    entry.expected.targetState?.ariaSelected === 'true';
  if (targetLabel && wantsPressed && fresh.pressedLabels) {
    if (fresh.pressedLabels.map(l => l.toLowerCase()).includes(targetLabel)) {
      return { verdict: 'present', grade: 'strong',
        reasons: [`"${targetLabel}" rendered selected on fresh page`] };
    }
    if (freshText.includes(targetLabel)) {
      return { verdict: 'absent', grade: 'moderate',
        reasons: [`"${targetLabel}" present but not selected on fresh page`] };
    }
  }
  const added = (entry.expected.statusAdded ?? []).map(l => l.toLowerCase());
  for (const label of added) {
    if (freshStatus.includes(label)) {
      return { verdict: 'present', grade: 'strong',
        reasons: [`status label "${label}" present on fresh page`] };
    }
  }
  const chips = (entry.expected.chipLabelsAfter ?? []).map(l => l.toLowerCase());
  for (const chip of chips) {
    if (fresh.chipLabels.map(l => l.toLowerCase()).includes(chip)) {
      return { verdict: 'present', grade: 'moderate',
        reasons: [`selected chip "${chip}" present on fresh page`] };
    }
  }
  // Contradictory status: same subject token, different state.
  const subjects = ['cart', 'basket', 'bag', 'seat', 'upload', 'file', 'order'];
  for (const label of added) {
    const subject = subjects.find(s => label.includes(s));
    if (!subject) continue;
    const freshForSubject = freshStatus.filter(l => l.includes(subject));
    if (freshForSubject.length > 0) {
      const emptyish = freshForSubject.some(l =>
        /\b(empty|none|0 items|no items)\b/.test(l));
      return { verdict: 'absent', grade: emptyish ? 'strong' : 'moderate',
        reasons: [`fresh ${subject} status "${freshForSubject[0]}" contradicts expected "${label}"`] };
    }
  }
  if (added.length > 0 && freshStatus.length > 0) {
    return { verdict: 'indeterminate', grade: 'weak',
      reasons: ['expected status label absent, no contradictory label'] };
  }
  return { verdict: 'indeterminate', grade: 'none',
    reasons: ['no status, filename, or chip evidence to grade presence'] };
}

export interface ReconstructionStepReport {
  seq: number;
  class: ReplayClass;
  outcome: string;
  grade: EvidenceGrade;
  ms: number;
  note?: string;
}

export interface ReconstructionReport {
  status: 'complete' | 'partial' | 'skipped' | 'barrier';
  execution: 'rebuilt' | 'keeper-live' | 'checkpoint';
  planned: number;
  replayed: number;
  skippedSatisfied: number;
  reconciledPresent: number;
  stoppedAtSeq: number | null;
  stopReason: string | null;
  journalTruncated?: boolean;
  steps: ReconstructionStepReport[];
}

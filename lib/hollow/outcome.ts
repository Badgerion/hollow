/**
 * Act commit verification.
 *
 * Confidence describes map quality, never whether an action did
 * anything. Every act therefore carries an explicit outcome: what
 * was intended, what was read back after the act settled, and a
 * status an agent can branch on without inferring from the map.
 *
 *   committed   intended change was read back (field value, checked
 *               state, selected option, observable page delta, a
 *               same-origin mutating request, popup, download)
 *   no-change   nothing observable changed; the act may have been
 *               swallowed by the page and must not be assumed done
 *   navigated   the page moved to the expected destination
 *   mismatch    the page moved, or a field holds something other
 *               than what was intended
 *   unknown     evidence is inconclusive (hover, opaque widgets,
 *               or a page-text change with no corroboration)
 *
 * Evidence is graded, and the grade gates the status:
 *   strong      read back directly (field value, checked state,
 *               selected option, form status code, URL relation,
 *               status-label delta plus a same-origin mutation)
 *   moderate    one corroborating signal (status-label delta alone,
 *               same-origin mutation alone, aria-expanded flip)
 *   weak        page text changed and nothing else corroborates;
 *               timers, carousels, and injected widgets do this on
 *               their own, so weak evidence alone is unknown,
 *               never committed
 *   none        nothing observable changed
 *
 * Evidence stays compact: short labels, truncated values, counts,
 * and at most a handful of same-origin requests. Password values
 * are never echoed. Cross-origin requests (analytics beacons fire
 * on almost every page) are counted but never treated as commit
 * evidence; only same-origin mutations count.
 */

import type { ActAction, NetworkRequestRecord } from './types';
import { listActionable } from './actionable';
import { isTelemetryUrl } from './network';

export type OutcomeStatus =
  | 'committed' | 'no-change' | 'navigated' | 'mismatch' | 'unknown';

export type EvidenceGrade = 'strong' | 'moderate' | 'weak' | 'none';

export interface ActOutcomeReport {
  status: OutcomeStatus;
  /** True only when the intended change was verified. */
  committed: boolean;
  action: string;
  elementId?: number;
  /** Short label of the resolved target, so a misrouted click is visible. */
  target?: string;
  /** Strength of the evidence behind the status. Weak never commits. */
  evidenceGrade: EvidenceGrade;
  /** Which signals produced the grade, in plain words. */
  evidenceReasons: string[];
  evidence: Record<string, unknown>;
  warning?: string;
}

export interface TargetSnapshot {
  tag: string;
  type: string;
  role: string;
  label: string;
  href?: string;
  value?: string;
  checked?: boolean;
  selectedText?: string;
  selectedValue?: string;
  expanded?: string;
  ariaSelected?: string;
  ariaPressed?: string;
  className?: string;
  /** aria-activedescendant id: keyboard highlight position in a listbox. */
  activeDescendant?: string;
  isOption: boolean;
  isCombobox: boolean;
  fileCount?: number;
}

export interface SurfacedOption {
  elementId: number;
  label: string;
  selected?: boolean;
}

export interface PageSnapshot {
  url: string;
  title: string;
  textHash: number;
  /** Hash with volatile tokens (numbers, times, dates) stripped, so
   * a ticking timer or rotating counter does not read as change. */
  stableTextHash?: number;
  textLength: number;
  elementCount: number;
  optionCount: number;
  scrollX: number;
  scrollY: number;
  /** Short status-like labels: live regions, badges, cart/basket labels. */
  statusLabels: string[];
  /** Values of combobox/autocomplete inputs, for option-pick checks. */
  comboboxValues: string[];
  /** Selected-value chips (multi-select widgets clear the input). */
  chipLabels: string[];
  /** Pickable dropdown options with map element IDs, capped. */
  options: SurfacedOption[];
  /**
   * Item-creation probe: how many item-like elements carry text
   * exactly equal to the probed input value. Enter-to-add widgets
   * create a list item and clear the input, with no status label
   * and no server mutation; exact-value item appearance plus a
   * cleared input is the read-back for that shape.
   */
  itemProbe?: { value: string; matchingItems: number };
  target?: TargetSnapshot;
  networkCount: number;
}

const MAX_LABEL = 120;
const MAX_VALUE = 120;

function clip(s: string, max = MAX_LABEL): string {
  const clean = s.replace(/\s+/g, ' ').trim();
  return clean.length > max ? clean.slice(0, max - 1) + '…' : clean;
}

function hashText(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** Remove tokens that rotate on their own: numbers, times, dates,
 * prices, percentages. What remains is the page's stable wording. */
export function stableText(s: string): string {
  return s
    .replace(/\b\d{1,2}:\d{2}(?::\d{2})?\s*(?:am|pm)?\b/gi, '#time')
    .replace(/\b\d{4}-\d{2}-\d{2}\b/g, '#date')
    .replace(/[$€£¥]?\s?\d[\d,]*(?:\.\d+)?%?/g, '#')
    .replace(/\s+/g, ' ')
    .trim();
}

type El = HTMLElement & {
  value?: string; checked?: boolean; files?: { length: number } | null;
  selectedIndex?: number; options?: ArrayLike<{ text: string; value: string; selected: boolean }>;
};

function labelOf(el: El): string {
  const aria = el.getAttribute?.('aria-label');
  if (aria) return clip(aria);
  const text = clip(el.textContent ?? '');
  if (text) return text;
  const placeholder = el.getAttribute?.('placeholder');
  if (placeholder) return clip(placeholder);
  const name = el.getAttribute?.('name') ?? el.getAttribute?.('id') ?? '';
  return clip(name);
}

function snapshotTarget(el: El, pageUrl: string): TargetSnapshot {
  const tag = (el.tagName ?? '').toLowerCase();
  const type = (el.getAttribute?.('type') ?? '').toLowerCase();
  const role = (el.getAttribute?.('role') ?? '').toLowerCase();
  const rawHref = el.getAttribute?.('href') ?? undefined;
  let href: string | undefined;
  if (rawHref) {
    try { href = new URL(rawHref, pageUrl).toString(); } catch { href = rawHref; }
  }
  const parentRole = (el.parentElement?.getAttribute?.('role') ?? '').toLowerCase();
  const snap: TargetSnapshot = {
    tag, type, role,
    label: labelOf(el),
    href,
    isOption: role === 'option' || role === 'menuitem' ||
      role === 'menuitemcheckbox' || role === 'menuitemradio' ||
      parentRole === 'listbox' || parentRole === 'menu',
    isCombobox: role === 'combobox' || el.hasAttribute?.('aria-expanded') === true ||
      el.hasAttribute?.('aria-autocomplete') === true || el.hasAttribute?.('list') === true,
  };
  if (tag === 'select' && el.options) {
    const opts = Array.from(el.options);
    const sel = opts.find(o => o.selected) ?? opts[el.selectedIndex ?? -1];
    snap.selectedText = sel ? clip(sel.text ?? '') : '';
    snap.selectedValue = sel ? clip(sel.value ?? '', MAX_VALUE) : '';
    snap.value = snap.selectedValue;
  } else if (tag === 'input' || tag === 'textarea' || snap.isCombobox) {
    snap.value = type === 'password'
      ? `[redacted:${String(el.value ?? '').length}]`
      : clip(String(el.value ?? ''), MAX_VALUE);
  }
  if (type === 'checkbox' || type === 'radio') snap.checked = el.checked === true;
  const expanded = el.getAttribute?.('aria-expanded');
  if (expanded !== null && expanded !== undefined) snap.expanded = expanded;
  const ariaSelected = el.getAttribute?.('aria-selected');
  if (ariaSelected !== null && ariaSelected !== undefined) snap.ariaSelected = ariaSelected;
  const ariaPressed = el.getAttribute?.('aria-pressed');
  if (ariaPressed !== null && ariaPressed !== undefined) snap.ariaPressed = ariaPressed;
  const className = el.getAttribute?.('class');
  if (className) snap.className = clip(className, 200);
  const activeDescendant = el.getAttribute?.('aria-activedescendant');
  if (activeDescendant) snap.activeDescendant = activeDescendant;
  if (type === 'file') snap.fileCount = el.files?.length ?? 0;
  return snap;
}

function statusLabelsOf(document: Document): string[] {
  const labels: string[] = [];
  const seen = new Set<string>();
  const push = (raw: string) => {
    const label = clip(raw, 80);
    if (!label || seen.has(label) || labels.length >= 12) return;
    seen.add(label);
    labels.push(label);
  };
  try {
    const live = document.querySelectorAll(
      '[role="status" i], [role="alert" i], [aria-live="polite" i], [aria-live="assertive" i]',
    );
    for (const el of Array.from(live).slice(0, 8)) push(el.textContent ?? '');
  } catch { /* selector support varies */ }
  try {
    // Cart/basket/bag labels and count badges: the status an agent
    // checks after an add-style click. Generic UI vocabulary, not
    // tied to any store.
    const candidates = document.querySelectorAll(
      'a[aria-label*="cart" i], a[aria-label*="basket" i], a[aria-label*="bag" i], ' +
      'button[aria-label*="cart" i], button[aria-label*="basket" i], button[aria-label*="bag" i], ' +
      '[class*="cart-count" i], [class*="basket-count" i], [class*="badge" i]',
    );
    for (const el of Array.from(candidates).slice(0, 12)) {
      push(el.getAttribute?.('aria-label') ?? el.textContent ?? '');
    }
  } catch { /* selector support varies */ }
  return labels;
}

const ITEM_SELECTOR =
  'li, [role="listitem" i], [role="option" i], [role="treeitem" i], ' +
  'tr, [role="row" i], dt, dd, label, p, span, div';

/**
 * Count item-like elements whose whole normalized text equals the
 * probed value exactly. Substring matches never count: rotating
 * content that merely contains the value is not item creation.
 * Nested wrappers of one item (li > div > label) each count, in
 * both snapshots alike, so the before/after increase is the signal.
 * The target and its ancestors are excluded; their text is the
 * form around the input, not a created item.
 */
function countMatchingItems(
  document: Document, target: HTMLElement | undefined, value: string,
): number {
  const wanted = value.replace(/\s+/g, ' ').trim();
  if (!wanted) return 0;
  let count = 0;
  try {
    const candidates = document.querySelectorAll(ITEM_SELECTOR);
    for (const el of Array.from(candidates).slice(0, 4000)) {
      if (target && (el === (target as unknown as Element) ||
          (el as Element).contains?.(target as unknown as Element))) continue;
      // Only leaf-ish carriers: an element wrapping other elements
      // counts only when it is a list/row item in its own right.
      const tag = (el.tagName ?? '').toLowerCase();
      const role = (el.getAttribute?.('role') ?? '').toLowerCase();
      const itemLike = tag === 'li' || tag === 'tr' || tag === 'dt' || tag === 'dd' ||
        role === 'listitem' || role === 'option' || role === 'treeitem' || role === 'row';
      if (!itemLike && el.children.length > 0) continue;
      const text = (el.textContent ?? '').replace(/\s+/g, ' ').trim();
      if (text === wanted) count++;
    }
  } catch { /* probe is best effort */ }
  return count;
}

/** Raw field value eligible for the item-creation probe. */
export function probeValueOf(target: HTMLElement | undefined): string | undefined {
  if (!target) return undefined;
  const t = target as El;
  const tag = (t.tagName ?? '').toLowerCase();
  const type = (t.getAttribute?.('type') ?? '').toLowerCase();
  if ((tag === 'input' || tag === 'textarea') && type !== 'password') {
    return String(t.value ?? '');
  }
  return undefined;
}

export function snapshotPage(
  window: { scrollX?: number; scrollY?: number },
  document: Document,
  pageUrl: string,
  target: HTMLElement | undefined,
  networkCount: number,
  probeValue?: string,
): PageSnapshot {
  let text = '';
  try { text = document.body?.textContent ?? ''; } catch { text = ''; }
  const normalized = text.replace(/\s+/g, ' ').trim();
  let elementCount = 0;
  let optionCount = 0;
  const comboboxValues: string[] = [];
  const chipLabels: string[] = [];
  const options: SurfacedOption[] = [];
  try {
    elementCount = document.querySelectorAll('*').length;
    const optionEls = document.querySelectorAll(
      '[role="option" i], [role="menuitem" i], [role="listbox" i] > *, [role="menu" i] > *',
    );
    optionCount = optionEls.length;
    // Surface pickable options with their canonical map IDs so a
    // combobox fill response names what can be picked next, instead
    // of a bare count the agent must hunt for in the map. Nested
    // duplicates (option inside listbox child) collapse by label.
    if (optionCount > 0) {
      const actionable = listActionable(document as never);
      const seenLabels = new Set<string>();
      for (const el of Array.from(optionEls)) {
        if (options.length >= 20) break;
        const idx = actionable.indexOf(el as Element);
        if (idx < 0) continue;
        const label = labelOf(el as El);
        if (!label || seenLabels.has(label.toLowerCase())) continue;
        seenLabels.add(label.toLowerCase());
        options.push({
          elementId: idx + 1,
          label,
          ...((el as Element).getAttribute?.('aria-selected') === 'true'
            ? { selected: true } : {}),
        });
      }
    }
    const combos = document.querySelectorAll(
      'input[role="combobox" i], [role="combobox" i], input[aria-expanded], ' +
      'input[aria-autocomplete], input[list]',
    );
    for (const el of Array.from(combos).slice(0, 6)) {
      comboboxValues.push(clip(String((el as El).value ?? ''), MAX_VALUE));
    }
    const chips = document.querySelectorAll(
      '[class*="multi-value" i], [class*="chip" i], [class*="token" i], [class*="pill" i]',
    );
    for (const el of Array.from(chips).slice(0, 12)) {
      const label = clip(el.textContent ?? '', 60);
      if (label && !chipLabels.includes(label)) chipLabels.push(label);
    }
  } catch { /* counts are best effort */ }
  // Probe value: explicit (the caller passes the pre-act input
  // value for the after snapshot, when the widget may have cleared
  // it), else the target field's current value. Passwords never probe.
  const probe = probeValue ?? probeValueOf(target);
  const itemProbe = probe !== undefined && probe.trim()
    ? { value: clip(probe, MAX_VALUE),
        matchingItems: countMatchingItems(document, target, probe) }
    : undefined;
  return {
    url: pageUrl,
    title: clip(document.title ?? '', 80),
    textHash: hashText(normalized),
    stableTextHash: hashText(stableText(normalized)),
    textLength: normalized.length,
    elementCount,
    optionCount,
    scrollX: window.scrollX || 0,
    scrollY: window.scrollY || 0,
    statusLabels: statusLabelsOf(document),
    comboboxValues,
    chipLabels,
    options,
    ...(itemProbe ? { itemProbe } : {}),
    target: target ? snapshotTarget(target as El, pageUrl) : undefined,
    networkCount,
  };
}

export interface OutcomeExtras {
  /** Final URL after navigation/form submission, when the act moved. */
  finalUrl?: string;
  navigationUrl?: string;
  formSubmission?: { method: string; actionUrl: string; statusCode?: number; finalUrl?: string; blocked?: string };
  validationErrorCount?: number;
  uploadStatus?: string;
  popupCount?: number;
  downloadUrl?: string;
  fileChooserOpened?: boolean;
  chooserResolved?: boolean;
  chooserCancelled?: boolean;
  /** Destination page was a bot challenge / JS wall, not content. */
  destinationChallenge?: { provider?: string; reason?: string };
  /** Destination page was an error state, not the requested content. */
  destinationErrorState?: { kind?: string; reason?: string; message?: string };
  /** Requests recorded during the act (after the before snapshot). */
  network?: NetworkRequestRecord[];
}

function originOf(url: string): string | null {
  try {
    const u = new URL(url);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.origin : null;
  } catch { return null; }
}

function networkEvidence(pageUrl: string, network: NetworkRequestRecord[] | undefined) {
  const reqs = network ?? [];
  const origin = originOf(pageUrl);
  const sameOrigin = reqs.filter(r => origin && originOf(r.url) === origin);
  const mutating = sameOrigin.filter(r =>
    ['POST', 'PUT', 'PATCH', 'DELETE'].includes((r.method ?? 'GET').toUpperCase()) &&
    !isTelemetryUrl(r.url));
  const summarize = (r: NetworkRequestRecord) => {
    let path = r.url;
    try { const u = new URL(r.url); path = u.pathname; } catch { /* keep raw */ }
    return {
      method: (r.method ?? 'GET').toUpperCase(),
      path: clip(path, 80),
      ...(r.status !== undefined ? { status: r.status } : {}),
      ...(r.ok !== undefined ? { ok: r.ok } : {}),
    };
  };
  return {
    requestsDuringAct: reqs.length,
    sameOriginMutations: mutating.length,
    ...(mutating.length ? { mutations: mutating.slice(0, 5).map(summarize) } : {}),
    ...(sameOrigin.length && !mutating.length
      ? { sameOriginRequests: sameOrigin.slice(0, 3).map(summarize) } : {}),
  };
}

function pageDelta(before: PageSnapshot, after: PageSnapshot) {
  const statusBefore = new Set(before.statusLabels);
  const statusAfter = new Set(after.statusLabels);
  const statusAdded = after.statusLabels.filter(l => !statusBefore.has(l));
  const statusRemoved = before.statusLabels.filter(l => !statusAfter.has(l));
  const textChanged = before.textHash !== after.textHash;
  const stableTextChanged =
    (before.stableTextHash ?? before.textHash) !==
    (after.stableTextHash ?? after.textHash);
  return {
    textChanged,
    stableTextChanged,
    // Only volatile tokens moved (timer, counter, carousel price):
    // the page wording is identical once numbers are stripped.
    volatileTextOnly: textChanged && !stableTextChanged,
    textDeltaChars: after.textLength - before.textLength,
    textLengthBefore: before.textLength,
    textLengthAfter: after.textLength,
    elementCountBefore: before.elementCount,
    elementCountAfter: after.elementCount,
    optionCountBefore: before.optionCount,
    optionCountAfter: after.optionCount,
    ...(statusAdded.length ? { statusAdded: statusAdded.slice(0, 5) } : {}),
    ...(statusRemoved.length ? { statusRemoved: statusRemoved.slice(0, 5) } : {}),
    statusChanged: statusAdded.length > 0 || statusRemoved.length > 0,
  };
}

/** Material URL divergence, tolerant of normal redirects. */
export function urlRelation(expected: string, actual: string):
  'same' | 'redirect' | 'mismatch' {
  let e: URL; let a: URL;
  try { e = new URL(expected); a = new URL(actual); } catch { return 'mismatch'; }
  const normPath = (p: string) => p.replace(/\/+$/, '') || '/';
  if (e.origin === a.origin && normPath(e.pathname) === normPath(a.pathname)) {
    return 'same';
  }
  if (e.origin !== a.origin) {
    // www/apex and http/https hops are ordinary redirects.
    const bare = (h: string) => h.replace(/^www\./, '');
    if (bare(e.hostname) === bare(a.hostname) &&
        normPath(e.pathname) === normPath(a.pathname)) return 'redirect';
    return 'mismatch';
  }
  // Same origin, different path: locale prefixes, trailing-slash
  // canonicalization, and slug redirects share path segments.
  const segs = (p: string) => normPath(p).split('/').filter(Boolean);
  const eSegs = segs(e.pathname);
  const aSegs = segs(a.pathname);
  const shared = eSegs.filter(s => aSegs.includes(s));
  const authLike = /\b(login|log-in|signin|sign-in|auth|oauth|challenge|captcha)\b/i
    .test(a.pathname);
  const expectedAuth = /\b(login|log-in|signin|sign-in|auth|oauth)\b/i.test(e.pathname);
  if (authLike && !expectedAuth) return 'mismatch';
  if (shared.length > 0) return 'redirect';
  if (eSegs.length === 0 || aSegs.length === 0) return 'mismatch';
  return 'mismatch';
}

function report(
  action: ActAction, before: PageSnapshot,
  status: OutcomeStatus, evidence: Record<string, unknown>, warning?: string,
  grade: EvidenceGrade = 'strong', reasons: string[] = [],
): ActOutcomeReport {
  return {
    status,
    committed: status === 'committed' || status === 'navigated',
    action: action.type,
    ...(action.elementId !== undefined ? { elementId: action.elementId } : {}),
    ...(before.target?.label ? { target: before.target.label } : {}),
    evidenceGrade: grade,
    evidenceReasons: reasons,
    evidence,
    ...(warning ? { warning } : {}),
  };
}

type Delta = ReturnType<typeof pageDelta>;
type Net = ReturnType<typeof networkEvidence>;

/**
 * Grade a generic page-delta claim. Status-label delta and a
 * same-origin mutation corroborate each other (strong); either one
 * alone is moderate; page text alone is weak and must not commit,
 * because timers, carousels, and injected widgets change text
 * without the act doing anything.
 */
function gradeDelta(
  delta: Delta, net: Net, extra: { expandedChanged?: boolean } = {},
): { grade: EvidenceGrade; reasons: string[] } {
  const reasons: string[] = [];
  if (delta.statusChanged) reasons.push('status label changed');
  if (net.sameOriginMutations > 0) {
    reasons.push(`${net.sameOriginMutations} same-origin mutating request(s)`);
  }
  if (extra.expandedChanged) reasons.push('aria-expanded flipped');
  if (delta.statusChanged && net.sameOriginMutations > 0) {
    return { grade: 'strong', reasons };
  }
  if (reasons.length > 0) return { grade: 'moderate', reasons };
  if (delta.stableTextChanged) {
    return {
      grade: 'weak',
      reasons: [`page text changed (${delta.textDeltaChars >= 0 ? '+' : ''}${delta.textDeltaChars} chars) with no status, mutation, or read-back corroboration`],
    };
  }
  if (delta.volatileTextOnly) {
    return {
      grade: 'none',
      reasons: ['only volatile text tokens changed (numbers, times, counters); stable page wording identical'],
    };
  }
  return { grade: 'none', reasons: ['no observable change'] };
}

const WEAK_WARNING =
  'Only page text changed, with no status-label, same-origin mutation, ' +
  'or read-back corroboration. That is weak evidence: timers and ' +
  'injected widgets do the same. Verify from the map before assuming ' +
  'the act took effect.';

const NO_CHANGE_WARNING =
  'No observable change after this act: the page may have swallowed it. ' +
  'Do not assume it took effect; verify from the map or retry differently.';

/**
 * Evaluate one act from before/after snapshots. Navigation and
 * form outcomes are finalized by the caller passing finalUrl once
 * the destination page has been perceived.
 */
export function evaluateOutcome(
  action: ActAction,
  before: PageSnapshot,
  after: PageSnapshot,
  extras: OutcomeExtras = {},
): ActOutcomeReport {
  const net = networkEvidence(before.url, extras.network);
  const delta = pageDelta(before, after);
  const observableChange =
    delta.statusChanged || net.sameOriginMutations > 0 ||
    delta.stableTextChanged ||
    (extras.popupCount ?? 0) > 0 || !!extras.downloadUrl ||
    !!extras.fileChooserOpened;

  // Landing on a challenge wall or error page is a mismatch even
  // when the URL matches the href: the agent did not reach the
  // content the link promised. Only when the act actually moved
  // pages, so acting on a page that was already an error state
  // does not blame the act for it.
  const landedUrl = extras.finalUrl ?? after.url;
  const movedPages = landedUrl !== before.url;
  if (movedPages &&
      (action.type === 'click' || action.type === 'navigate' || action.type === 'submit') &&
      (extras.destinationChallenge || extras.destinationErrorState)) {
    const wall = extras.destinationChallenge
      ? { destinationChallenge: extras.destinationChallenge }
      : { destinationErrorState: extras.destinationErrorState };
    const what = extras.destinationChallenge
      ? 'a bot challenge / JS wall'
      : `an error state page (${extras.destinationErrorState?.kind ?? 'error'})`;
    return report(action, before, 'mismatch',
      { actualUrl: landedUrl, ...wall, ...delta },
      `Act landed on ${what}, not the requested content. ` +
      'The URL may match the href, but the destination did not serve the page.',
      'strong', [`destination detected as ${what}`]);
  }

  // Uploads carry their own verified outcome; mirror it here so an
  // agent reading only `outcome` still gets the truth.
  if (action.type === 'set-file' || action.type === 'upload' ||
      action.type === 'drop-file' || action.type === 'chooser-resolve') {
    const fileCountAfter = after.target?.fileCount;
    if (extras.uploadStatus === 'failed') {
      return report(action, before, 'mismatch',
        { uploadStatus: extras.uploadStatus, ...(fileCountAfter !== undefined ? { fileCountAfter } : {}) },
        'Upload failed; see uploadOutcome for the structured reason.',
        'strong', ['upload outcome verified as failed']);
    }
    if (extras.uploadStatus) {
      return report(action, before, 'committed',
        { uploadStatus: extras.uploadStatus, ...(fileCountAfter !== undefined ? { fileCountAfter } : {}), ...net },
        undefined, 'strong', ['upload outcome verified']);
    }
    return report(action, before, 'unknown', { ...net },
      'Upload outcome was not reported; check uploadOutcome and the map.',
      'weak', ['no upload outcome reported']);
  }
  if (action.type === 'chooser-cancel') {
    return report(action, before,
      extras.chooserCancelled ? 'committed' : 'unknown',
      { chooserCancelled: !!extras.chooserCancelled },
      undefined, extras.chooserCancelled ? 'strong' : 'weak',
      [extras.chooserCancelled ? 'chooser cancel event fired' : 'no chooser cancel confirmation']);
  }

  if (action.type === 'navigate') {
    const expected = action.url ?? '';
    const actual = extras.finalUrl ?? after.url;
    const rel = urlRelation(expected, actual);
    if (rel === 'mismatch') {
      return report(action, before, 'mismatch',
        { expectedUrl: expected, actualUrl: actual },
        `Navigation landed somewhere materially different from the requested URL.`,
        'strong', ['actual URL diverges materially from requested URL']);
    }
    return report(action, before, 'navigated',
      { expectedUrl: expected, actualUrl: actual, ...(rel === 'redirect' ? { redirected: true } : {}) },
      undefined, 'strong', ['actual URL matches requested URL']);
  }

  if (action.type === 'fill' || action.type === 'select') {
    const intended = action.value ?? '';
    const t = after.target;
    if (!t) {
      return report(action, before, 'unknown',
        { intended: clip(intended, MAX_VALUE) },
        'Target field was not present after the act; value could not be read back.',
        'weak', ['no field read-back available']);
    }
    if (t.tag === 'select') {
      const match = (t.selectedValue ?? '') === intended ||
        (t.selectedText ?? '').toLowerCase() === intended.trim().toLowerCase();
      return match
        ? report(action, before, 'committed',
            { intended: clip(intended, MAX_VALUE), selectedText: t.selectedText, selectedValue: t.selectedValue },
            undefined, 'strong', ['selected option read back'])
        : report(action, before, 'mismatch',
            { intended: clip(intended, MAX_VALUE), selectedText: t.selectedText, selectedValue: t.selectedValue },
            'Select holds a different option than intended.',
            'strong', ['selected option read back']);
    }
    const isPassword = t.type === 'password';
    const readBack = t.value ?? '';
    const match = isPassword
      ? readBack === `[redacted:${intended.length}]`
      : readBack === clip(intended, MAX_VALUE) || readBack === intended;
    const beforeLabels = new Set((before.options ?? []).map(o => o.label.toLowerCase()));
    const surfaced = (after.options ?? []).filter(
      o => !beforeLabels.has(o.label.toLowerCase()));
    const evidence = {
      intended: isPassword ? `[redacted:${intended.length}]` : clip(intended, MAX_VALUE),
      valueAfter: readBack,
      ...(before.target?.isCombobox || t.isCombobox
        ? { optionsAfter: after.optionCount, selectionCommitted: false,
            ...(surfaced.length ? { surfacedOptions: surfaced } : {}),
            note: surfaced.length
              ? 'Combobox value is typed text; pick a surfacedOptions elementId (or press ArrowDown then Enter with a key act) to commit a selection.'
              : 'Combobox value is typed text; a selection commits only when an option is picked. No new options surfaced in the map.' }
        : {}),
    };
    // A combobox fill that surfaces no new options proves only
    // that text landed; the suggest handler may not be wired at
    // all. Grade it moderate, not strong.
    const comboboxNoOptions = (before.target?.isCombobox || t.isCombobox) &&
      surfaced.length === 0;
    return match
      ? report(action, before, 'committed', evidence,
          comboboxNoOptions
            ? 'Typed text landed but no options surfaced; the suggest handler may not be wired on this page.'
            : undefined,
          comboboxNoOptions ? 'moderate' : 'strong',
          comboboxNoOptions
            ? ['field value read back', 'no options surfaced']
            : ['field value read back'])
      : report(action, before, 'mismatch', evidence,
          'Field value after the act differs from the intended value (the page may have transformed or rejected it).',
          'strong', ['field value read back']);
  }

  if (action.type === 'key') {
    const key = action.key ?? '';
    const valuesBefore = before.comboboxValues;
    const valuesAfter = after.comboboxValues;
    const valueChanged = valuesAfter.some((v, i) => v !== valuesBefore[i]);
    const activeBefore = before.target?.activeDescendant;
    const activeAfter = after.target?.activeDescendant;
    const beforeLabels = new Set((before.options ?? []).map(o => o.label.toLowerCase()));
    const surfaced = (after.options ?? []).filter(
      o => !beforeLabels.has(o.label.toLowerCase()));
    const evidence = {
      key,
      comboboxValuesBefore: valuesBefore,
      comboboxValuesAfter: valuesAfter,
      ...(activeBefore || activeAfter
        ? { activeDescendantBefore: activeBefore ?? null,
            activeDescendantAfter: activeAfter ?? null } : {}),
      ...(surfaced.length ? { surfacedOptions: surfaced } : {}),
      ...delta, ...net,
    };
    // Enter (or Tab) committing a highlighted option moves the
    // combobox value: that read-back is the selection proof.
    if (valueChanged && valuesAfter.some(Boolean)) {
      return report(action, before, 'committed',
        { ...evidence, selectionCommitted: true },
        undefined, 'strong', ['combobox value read back after key press']);
    }
    if (activeAfter && activeAfter !== activeBefore) {
      return report(action, before, 'committed',
        { ...evidence, selectionCommitted: false,
          note: 'Keyboard highlight moved; press Enter to commit the highlighted option.' },
        undefined, 'moderate', ['aria-activedescendant moved']);
    }
    if (after.optionCount > before.optionCount || surfaced.length) {
      return report(action, before, 'committed',
        { ...evidence, selectionCommitted: false,
          optionsBefore: before.optionCount, optionsAfter: after.optionCount },
        undefined, 'strong', ['options surfaced after key press']);
    }
    // Item creation: Enter in an add-item input creates a list
    // item carrying the exact typed value and clears the input.
    // No status label, no server mutation, so delta grading alone
    // called this weak unknown even when the item plainly exists.
    // Exact-value appearance is read-back, not text churn: a
    // rotating widget containing the value as a substring, or the
    // value already present before with no increase, never counts.
    if (/^enter$/i.test(key) && before.itemProbe && after.itemProbe &&
        before.itemProbe.value === after.itemProbe.value &&
        after.itemProbe.matchingItems > before.itemProbe.matchingItems) {
      const value = before.itemProbe.value;
      const inputCleared = after.target !== undefined &&
        (after.target.value ?? '') === '';
      const strong = inputCleared && value.trim().length >= 2;
      return report(action, before, 'committed',
        { ...evidence,
          itemCreation: {
            value,
            matchingItemsBefore: before.itemProbe.matchingItems,
            matchingItemsAfter: after.itemProbe.matchingItems,
            inputCleared,
          } },
        undefined, strong ? 'strong' : 'moderate',
        ['new item carrying the exact input value appeared',
          ...(inputCleared ? ['input cleared after Enter'] : [])]);
    }
    const g = gradeDelta(delta, net);
    if (g.grade === 'strong' || g.grade === 'moderate') {
      return report(action, before, 'committed', evidence,
        undefined, g.grade, g.reasons);
    }
    if (g.grade === 'weak') {
      return report(action, before, 'unknown', evidence, WEAK_WARNING, 'weak', g.reasons);
    }
    return report(action, before, 'no-change', evidence,
      `Key press ${key || '(unnamed)'} produced no observable change; the widget may not take keyboard input this way.`,
      'none', g.reasons);
  }

  if (action.type === 'scroll') {
    const moved = before.scrollX !== after.scrollX || before.scrollY !== after.scrollY;
    if (moved) {
      return report(action, before, 'committed',
        { scrollBefore: { x: before.scrollX, y: before.scrollY },
          scrollAfter: { x: after.scrollX, y: after.scrollY } },
        undefined, 'strong', ['scroll position read back']);
    }
    if (delta.stableTextChanged) {
      return report(action, before, 'unknown',
        { scrollBefore: { x: before.scrollX, y: before.scrollY },
          scrollAfter: { x: after.scrollX, y: after.scrollY }, ...delta },
        WEAK_WARNING, 'weak', gradeDelta(delta, net).reasons);
    }
    return report(action, before, 'no-change',
      { scrollBefore: { x: before.scrollX, y: before.scrollY },
        scrollAfter: { x: after.scrollX, y: after.scrollY } },
      NO_CHANGE_WARNING, 'none', ['scroll position unchanged']);
  }

  if (action.type === 'hover') {
    const g = gradeDelta(delta, net);
    if (g.grade === 'strong' || g.grade === 'moderate') {
      return report(action, before, 'committed', { ...delta, ...net },
        undefined, g.grade, g.reasons);
    }
    return report(action, before, 'unknown', { ...delta, ...net },
      g.grade === 'weak' ? WEAK_WARNING
        : 'Hover produced no observable change; menus it opens may not have rendered.',
      g.grade, g.reasons);
  }

  // Form submission, native or JS-handled.
  if (extras.formSubmission || action.type === 'submit') {
    const form = extras.formSubmission;
    if (form?.blocked) {
      return report(action, before, 'no-change',
        { formSubmission: form, validationErrors: extras.validationErrorCount ?? 0 },
        'Submission was blocked by client validation; nothing was sent.',
        'strong', ['client validation blocked the submission']);
    }
    if (form && form.statusCode !== undefined) {
      const ok = form.statusCode < 400;
      return report(action, before, ok ? 'committed' : 'mismatch',
        { formSubmission: form, actualUrl: extras.finalUrl ?? form.finalUrl,
          ...(extras.validationErrorCount ? { validationErrors: extras.validationErrorCount } : {}) },
        ok ? undefined : `Form submission returned HTTP ${form.statusCode}.`,
        'strong', [`form submission HTTP ${form.statusCode}`]);
    }
    const g = gradeDelta(delta, net);
    if (g.grade === 'strong' || g.grade === 'moderate') {
      return report(action, before, 'committed',
        { handledByPage: true, ...delta, ...net }, undefined, g.grade, g.reasons);
    }
    if (g.grade === 'weak') {
      return report(action, before, 'unknown',
        { handledByPage: true, ...delta, ...net }, WEAK_WARNING, 'weak', g.reasons);
    }
    return report(action, before, 'no-change', { ...delta, ...net },
      NO_CHANGE_WARNING, 'none', g.reasons);
  }

  if (action.type === 'click') {
    const t = before.target;
    // Link click: expected href vs where the page actually landed.
    if (t?.href && !t.href.startsWith('javascript:') &&
        (extras.navigationUrl || extras.finalUrl)) {
      const actual = extras.finalUrl ?? extras.navigationUrl!;
      const rel = urlRelation(t.href, actual);
      const evidence = {
        expectedHref: t.href, actualUrl: actual,
        ...(rel === 'redirect' ? { redirected: true } : {}),
      };
      if (rel === 'mismatch') {
        return report(action, before, 'mismatch', evidence,
          'Clicked link landed somewhere materially different from its href ' +
          '(auth wall, error page, or a misrouted click). Check target and expectedHref against the map.',
          'strong', ['actual URL diverges materially from href']);
      }
      return report(action, before, 'navigated', evidence,
        undefined, 'strong', ['actual URL matches href']);
    }
    if (extras.downloadUrl) {
      return report(action, before, 'committed', { downloadUrl: extras.downloadUrl },
        undefined, 'strong', ['download captured']);
    }
    if ((extras.popupCount ?? 0) > 0) {
      return report(action, before, 'committed',
        { popupsOpened: extras.popupCount, expectedHref: t?.href },
        undefined, 'strong', ['popup tab opened']);
    }
    if (extras.fileChooserOpened) {
      return report(action, before, 'committed', { fileChooserOpened: true },
        undefined, 'strong', ['file chooser opened']);
    }
    // Checkbox / radio toggle read back.
    if (t && (t.type === 'checkbox' || t.type === 'radio')) {
      const checkedBefore = t.checked === true;
      const checkedAfter = after.target?.checked === true;
      const expectedAfter = t.type === 'radio' ? true : !checkedBefore;
      const evidence = { checkedBefore, checkedAfter };
      return checkedAfter === expectedAfter
        ? report(action, before, 'committed', evidence,
            undefined, 'strong', ['checked state read back'])
        : report(action, before, 'no-change', evidence,
            'Toggle state did not change after the click.',
            'strong', ['checked state read back']);
    }
    // Autocomplete option pick: the combobox value must move to the
    // option (or a page transform of it), not stay as typed text.
    if (t?.isOption) {
      const optionText = t.label;
      const valuesAfter = after.comboboxValues;
      const valuesBefore = before.comboboxValues;
      const changed = valuesAfter.some((v, i) => v !== valuesBefore[i]);
      // A typed prefix ("Vic") sitting unchanged is not a pick of
      // "Victoria": require exact option text, or a value that
      // moved during the click into a form of the option.
      const picked = valuesAfter.find((v, i) =>
        v && (v.toLowerCase() === optionText.toLowerCase() ||
          (v !== valuesBefore[i] &&
            (optionText.toLowerCase().includes(v.toLowerCase()) ||
             v.toLowerCase().includes(optionText.toLowerCase())))));
      const evidence = {
        optionText, comboboxValuesBefore: valuesBefore,
        comboboxValuesAfter: valuesAfter, ...delta, ...net,
      };
      const chipPicked = (after.chipLabels ?? []).some(c =>
        c.toLowerCase() === optionText.toLowerCase()) &&
        !(before.chipLabels ?? []).some(c =>
          c.toLowerCase() === optionText.toLowerCase());
      if (chipPicked) {
        return report(action, before, 'committed',
          { ...evidence, chipLabelsAfter: after.chipLabels,
            note: 'Multi-select chip carries the picked option; input cleared by the widget.' },
          undefined, 'strong', ['selected-value chip read back']);
      }
      if (picked) return report(action, before, 'committed', evidence,
        undefined, 'strong', ['combobox value read back']);
      if (changed && valuesAfter.some(Boolean)) {
        return report(action, before, 'committed',
          { ...evidence, note: 'Combobox value changed to a page-transformed form of the option.' },
          undefined, 'moderate', ['combobox value changed during the pick']);
      }
      if (observableChange) {
        return report(action, before, 'unknown', evidence,
          'Option click changed the page but no combobox value moved to the option; selection is unverified.',
          'weak', gradeDelta(delta, net).reasons);
      }
      return report(action, before, 'no-change', evidence,
        'Option click did not commit: combobox value is unchanged from the typed text.',
        'strong', ['combobox value read back unchanged']);
    }
    // Combobox click that opens its list.
    if (t?.isCombobox) {
      const opened = after.optionCount > before.optionCount ||
        (t.expanded !== 'true' && after.target?.expanded === 'true');
      return opened
        ? report(action, before, 'committed',
            { optionsBefore: before.optionCount, optionsAfter: after.optionCount,
              expandedAfter: after.target?.expanded },
            undefined, 'strong', ['options surfaced after the click'])
        : report(action, before, 'no-change',
            { optionsBefore: before.optionCount, optionsAfter: after.optionCount },
            'Combobox click did not open any options.',
            'strong', ['option count read back unchanged']);
    }
    if (t?.href && t.href.includes('#') &&
        t.href.split('#')[0] === before.url.split('#')[0]) {
      const g = gradeDelta(delta, net);
      const evidence = { expectedHref: t.href, ...delta, ...net,
        note: 'Same-page anchor; scroll position is not verified.' };
      if (g.grade === 'strong' || g.grade === 'moderate') {
        return report(action, before, 'committed', evidence, undefined, g.grade, g.reasons);
      }
      return report(action, before, 'unknown', evidence,
        g.grade === 'weak' ? WEAK_WARNING : undefined, g.grade, g.reasons);
    }
    // Generic button / element click: graded delta or silence.
    // Text change alone is weak and reports unknown, never
    // committed: that is the add-to-cart overclaim from baseline 3.
    const expandedChanged = t?.expanded !== undefined &&
      after.target?.expanded !== undefined && t.expanded !== after.target.expanded;
    const g = gradeDelta(delta, net, { expandedChanged });
    const evidence = { ...delta, ...net,
      ...(expandedChanged ? { expandedBefore: t!.expanded, expandedAfter: after.target!.expanded } : {}) };
    if (g.grade === 'strong' || g.grade === 'moderate') {
      return report(action, before, 'committed', evidence, undefined, g.grade, g.reasons);
    }
    if (g.grade === 'weak') {
      return report(action, before, 'unknown', evidence, WEAK_WARNING, 'weak', g.reasons);
    }
    return report(action, before, 'no-change', evidence,
      NO_CHANGE_WARNING, 'none', g.reasons);
  }

  const g = gradeDelta(delta, net);
  if (g.grade === 'strong' || g.grade === 'moderate') {
    return report(action, before, 'committed', { ...delta, ...net },
      undefined, g.grade, g.reasons);
  }
  return report(action, before, 'unknown', { ...delta, ...net },
    g.grade === 'weak' ? WEAK_WARNING : undefined, g.grade, g.reasons);
}

/** One-line warning for payloads and MCP text, when outcome is bad. */
export function outcomeWarning(outcome: ActOutcomeReport | undefined): string | undefined {
  if (!outcome) return undefined;
  if (outcome.status === 'no-change' || outcome.status === 'mismatch' ||
      (outcome.status === 'unknown' && outcome.warning)) {
    return `Act outcome: ${outcome.status}. ${outcome.warning ?? ''}`.trim();
  }
  return undefined;
}

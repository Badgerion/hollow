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
 *   unknown     evidence is inconclusive (hover, opaque widgets)
 *
 * Evidence stays compact: short labels, truncated values, counts,
 * and at most a handful of same-origin requests. Password values
 * are never echoed. Cross-origin requests (analytics beacons fire
 * on almost every page) are counted but never treated as commit
 * evidence; only same-origin mutations count.
 */

import type { ActAction, NetworkRequestRecord } from './types';

export type OutcomeStatus =
  | 'committed' | 'no-change' | 'navigated' | 'mismatch' | 'unknown';

export interface ActOutcomeReport {
  status: OutcomeStatus;
  /** True only when the intended change was verified. */
  committed: boolean;
  action: string;
  elementId?: number;
  /** Short label of the resolved target, so a misrouted click is visible. */
  target?: string;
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
  isOption: boolean;
  isCombobox: boolean;
  fileCount?: number;
}

export interface PageSnapshot {
  url: string;
  title: string;
  textHash: number;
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

export function snapshotPage(
  window: { scrollX?: number; scrollY?: number },
  document: Document,
  pageUrl: string,
  target: HTMLElement | undefined,
  networkCount: number,
): PageSnapshot {
  let text = '';
  try { text = document.body?.textContent ?? ''; } catch { text = ''; }
  const normalized = text.replace(/\s+/g, ' ').trim();
  let elementCount = 0;
  let optionCount = 0;
  const comboboxValues: string[] = [];
  const chipLabels: string[] = [];
  try {
    elementCount = document.querySelectorAll('*').length;
    optionCount = document.querySelectorAll(
      '[role="option" i], [role="menuitem" i], [role="listbox" i] > *, [role="menu" i] > *',
    ).length;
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
  return {
    url: pageUrl,
    title: clip(document.title ?? '', 80),
    textHash: hashText(normalized),
    textLength: normalized.length,
    elementCount,
    optionCount,
    scrollX: window.scrollX || 0,
    scrollY: window.scrollY || 0,
    statusLabels: statusLabelsOf(document),
    comboboxValues,
    chipLabels,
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
    ['POST', 'PUT', 'PATCH', 'DELETE'].includes((r.method ?? 'GET').toUpperCase()));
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
  return {
    textChanged: before.textHash !== after.textHash,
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
): ActOutcomeReport {
  return {
    status,
    committed: status === 'committed' || status === 'navigated',
    action: action.type,
    ...(action.elementId !== undefined ? { elementId: action.elementId } : {}),
    ...(before.target?.label ? { target: before.target.label } : {}),
    evidence,
    ...(warning ? { warning } : {}),
  };
}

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
    delta.textChanged ||
    // Element-count drift alone proves nothing: pages inject
    // analytics and widget nodes during any act window.
    (delta.textChanged && Math.abs(delta.elementCountAfter - delta.elementCountBefore) >= 2) ||
    (extras.popupCount ?? 0) > 0 || !!extras.downloadUrl ||
    !!extras.fileChooserOpened;

  // Uploads carry their own verified outcome; mirror it here so an
  // agent reading only `outcome` still gets the truth.
  if (action.type === 'set-file' || action.type === 'upload' ||
      action.type === 'drop-file' || action.type === 'chooser-resolve') {
    const fileCountAfter = after.target?.fileCount;
    if (extras.uploadStatus === 'failed') {
      return report(action, before, 'mismatch',
        { uploadStatus: extras.uploadStatus, ...(fileCountAfter !== undefined ? { fileCountAfter } : {}) },
        'Upload failed; see uploadOutcome for the structured reason.');
    }
    if (extras.uploadStatus) {
      return report(action, before, 'committed',
        { uploadStatus: extras.uploadStatus, ...(fileCountAfter !== undefined ? { fileCountAfter } : {}), ...net });
    }
    return report(action, before, 'unknown', { ...net },
      'Upload outcome was not reported; check uploadOutcome and the map.');
  }
  if (action.type === 'chooser-cancel') {
    return report(action, before,
      extras.chooserCancelled ? 'committed' : 'unknown',
      { chooserCancelled: !!extras.chooserCancelled });
  }

  if (action.type === 'navigate') {
    const expected = action.url ?? '';
    const actual = extras.finalUrl ?? after.url;
    const rel = urlRelation(expected, actual);
    if (rel === 'mismatch') {
      return report(action, before, 'mismatch',
        { expectedUrl: expected, actualUrl: actual },
        `Navigation landed somewhere materially different from the requested URL.`);
    }
    return report(action, before, 'navigated',
      { expectedUrl: expected, actualUrl: actual, ...(rel === 'redirect' ? { redirected: true } : {}) });
  }

  if (action.type === 'fill' || action.type === 'select') {
    const intended = action.value ?? '';
    const t = after.target;
    if (!t) {
      return report(action, before, 'unknown',
        { intended: clip(intended, MAX_VALUE) },
        'Target field was not present after the act; value could not be read back.');
    }
    if (t.tag === 'select') {
      const match = (t.selectedValue ?? '') === intended ||
        (t.selectedText ?? '').toLowerCase() === intended.trim().toLowerCase();
      return match
        ? report(action, before, 'committed',
            { intended: clip(intended, MAX_VALUE), selectedText: t.selectedText, selectedValue: t.selectedValue })
        : report(action, before, 'mismatch',
            { intended: clip(intended, MAX_VALUE), selectedText: t.selectedText, selectedValue: t.selectedValue },
            'Select holds a different option than intended.');
    }
    const isPassword = t.type === 'password';
    const readBack = t.value ?? '';
    const match = isPassword
      ? readBack === `[redacted:${intended.length}]`
      : readBack === clip(intended, MAX_VALUE) || readBack === intended;
    const evidence = {
      intended: isPassword ? `[redacted:${intended.length}]` : clip(intended, MAX_VALUE),
      valueAfter: readBack,
      ...(before.target?.isCombobox || t.isCombobox
        ? { optionsAfter: after.optionCount, selectionCommitted: false,
            note: 'Combobox value is typed text; a selection commits only when an option is picked.' }
        : {}),
    };
    return match
      ? report(action, before, 'committed', evidence)
      : report(action, before, 'mismatch', evidence,
          'Field value after the act differs from the intended value (the page may have transformed or rejected it).');
  }

  if (action.type === 'scroll') {
    const moved = before.scrollX !== after.scrollX || before.scrollY !== after.scrollY ||
      delta.textChanged;
    return report(action, before, moved ? 'committed' : 'no-change',
      { scrollBefore: { x: before.scrollX, y: before.scrollY },
        scrollAfter: { x: after.scrollX, y: after.scrollY } },
      moved ? undefined : NO_CHANGE_WARNING);
  }

  if (action.type === 'hover') {
    return observableChange
      ? report(action, before, 'committed', { ...delta, ...net })
      : report(action, before, 'unknown', { ...delta, ...net },
          'Hover produced no observable change; menus it opens may not have rendered.');
  }

  // Form submission, native or JS-handled.
  if (extras.formSubmission || action.type === 'submit') {
    const form = extras.formSubmission;
    if (form?.blocked) {
      return report(action, before, 'no-change',
        { formSubmission: form, validationErrors: extras.validationErrorCount ?? 0 },
        'Submission was blocked by client validation; nothing was sent.');
    }
    if (form && form.statusCode !== undefined) {
      const ok = form.statusCode < 400;
      return report(action, before, ok ? 'committed' : 'mismatch',
        { formSubmission: form, actualUrl: extras.finalUrl ?? form.finalUrl,
          ...(extras.validationErrorCount ? { validationErrors: extras.validationErrorCount } : {}) },
        ok ? undefined : `Form submission returned HTTP ${form.statusCode}.`);
    }
    if (observableChange) {
      return report(action, before, 'committed',
        { handledByPage: true, ...delta, ...net });
    }
    return report(action, before, 'no-change', { ...delta, ...net }, NO_CHANGE_WARNING);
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
          '(auth wall, error page, or a misrouted click). Check target and expectedHref against the map.');
      }
      return report(action, before, 'navigated', evidence);
    }
    if (extras.downloadUrl) {
      return report(action, before, 'committed', { downloadUrl: extras.downloadUrl });
    }
    if ((extras.popupCount ?? 0) > 0) {
      return report(action, before, 'committed',
        { popupsOpened: extras.popupCount, expectedHref: t?.href });
    }
    if (extras.fileChooserOpened) {
      return report(action, before, 'committed', { fileChooserOpened: true });
    }
    // Checkbox / radio toggle read back.
    if (t && (t.type === 'checkbox' || t.type === 'radio')) {
      const checkedBefore = t.checked === true;
      const checkedAfter = after.target?.checked === true;
      const expectedAfter = t.type === 'radio' ? true : !checkedBefore;
      const evidence = { checkedBefore, checkedAfter };
      return checkedAfter === expectedAfter
        ? report(action, before, 'committed', evidence)
        : report(action, before, 'no-change', evidence,
            'Toggle state did not change after the click.');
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
            note: 'Multi-select chip carries the picked option; input cleared by the widget.' });
      }
      if (picked) return report(action, before, 'committed', evidence);
      if (changed && valuesAfter.some(Boolean)) {
        return report(action, before, 'committed',
          { ...evidence, note: 'Combobox value changed to a page-transformed form of the option.' });
      }
      if (observableChange) {
        return report(action, before, 'unknown', evidence,
          'Option click changed the page but no combobox value moved to the option; selection is unverified.');
      }
      return report(action, before, 'no-change', evidence,
        'Option click did not commit: combobox value is unchanged from the typed text.');
    }
    // Combobox click that opens its list.
    if (t?.isCombobox) {
      const opened = after.optionCount > before.optionCount ||
        (t.expanded !== 'true' && after.target?.expanded === 'true');
      return opened
        ? report(action, before, 'committed',
            { optionsBefore: before.optionCount, optionsAfter: after.optionCount,
              expandedAfter: after.target?.expanded })
        : report(action, before, 'no-change',
            { optionsBefore: before.optionCount, optionsAfter: after.optionCount },
            'Combobox click did not open any options.');
    }
    if (t?.href && t.href.includes('#') &&
        t.href.split('#')[0] === before.url.split('#')[0]) {
      return report(action, before, observableChange ? 'committed' : 'unknown',
        { expectedHref: t.href, note: 'Same-page anchor; scroll position is not verified.' });
    }
    // Generic button / element click: observable delta or silence.
    const expandedChanged = t?.expanded !== undefined &&
      after.target?.expanded !== undefined && t.expanded !== after.target.expanded;
    if (observableChange || expandedChanged) {
      return report(action, before, 'committed',
        { ...delta, ...net,
          ...(expandedChanged ? { expandedBefore: t!.expanded, expandedAfter: after.target!.expanded } : {}) });
    }
    return report(action, before, 'no-change', { ...delta, ...net }, NO_CHANGE_WARNING);
  }

  return report(action, before, observableChange ? 'committed' : 'unknown',
    { ...delta, ...net });
}

/** One-line warning for payloads and MCP text, when outcome is bad. */
export function outcomeWarning(outcome: ActOutcomeReport | undefined): string | undefined {
  if (!outcome) return undefined;
  if (outcome.status === 'no-change' || outcome.status === 'mismatch') {
    return `Act outcome: ${outcome.status}. ${outcome.warning ?? ''}`.trim();
  }
  return undefined;
}

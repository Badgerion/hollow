/**
 * DOM serialization fidelity (Dec 26, 2026, Gb report).
 *
 * outerHTML serializes attributes, not live properties. A clicked
 * checkbox changes its `checked` property, not necessarily its
 * attribute, so a checkpoint written with plain outerHTML silently
 * loses selections: every individual click succeeds, the overall
 * task still fails because prior choices vanish on reconstruction.
 *
 * Before serializing, sync live properties back to attributes:
 * checked (checkbox/radio), value (inputs except password/file),
 * textarea text, option selected, details/dialog open. Properties
 * attributes cannot express (indeterminate, scroll offsets, focus)
 * ride as data-hollow-* overlay attributes and are restored by
 * restoreSerializedState after reconstruction in buildDOM.
 *
 * Password values are never synced: a filled password must not land
 * in the stored checkpoint HTML.
 *
 * Known limits: custom element internal state and shadow DOM are
 * not captured by outerHTML and remain lost; JS variables are the
 * atomic-sequence / level E problem, not this one.
 */

type AnyEl = {
  tagName?: string;
  getAttribute?: (name: string) => string | null;
  setAttribute?: (name: string, value: string) => void;
  removeAttribute?: (name: string) => void;
  hasAttribute?: (name: string) => boolean;
  querySelectorAll?: (sel: string) => Iterable<unknown>;
  [key: string]: unknown;
};

function toggleAttr(el: AnyEl, name: string, on: boolean): void {
  try {
    if (on) el.setAttribute?.(name, '');
    else el.removeAttribute?.(name);
  } catch { /* a hostile element must not break serialization */ }
}

/** Sync live form/control properties into attributes, in place. */
export function syncLiveStateToAttributes(document: unknown): void {
  const doc = document as AnyEl & { activeElement?: AnyEl | null };
  if (!doc?.querySelectorAll) return;

  for (const node of doc.querySelectorAll('input')) {
    const el = node as AnyEl;
    const type = String(el.getAttribute?.('type') ?? 'text').toLowerCase();
    try {
      if (type === 'checkbox' || type === 'radio') {
        toggleAttr(el, 'checked', el.checked === true);
        toggleAttr(el, 'data-hollow-indeterminate', el.indeterminate === true);
      } else if (type !== 'password' && type !== 'file') {
        if (typeof el.value === 'string' && el.getAttribute?.('value') !== el.value) {
          el.setAttribute?.('value', el.value);
        }
      }
    } catch { /* skip element */ }
  }

  for (const node of doc.querySelectorAll('textarea')) {
    const el = node as AnyEl;
    try {
      if (typeof el.value === 'string' && el.textContent !== el.value) {
        el.textContent = el.value;
      }
    } catch { /* skip element */ }
  }

  for (const node of doc.querySelectorAll('option')) {
    const el = node as AnyEl;
    try {
      toggleAttr(el, 'selected', el.selected === true);
    } catch { /* skip element */ }
  }

  for (const node of doc.querySelectorAll('details, dialog')) {
    const el = node as AnyEl;
    try {
      if (typeof el.open === 'boolean') toggleAttr(el, 'open', el.open);
    } catch { /* skip element */ }
  }

  // Overlay: scroll offsets and focus have no attribute form.
  for (const node of doc.querySelectorAll('[data-hollow-scroll], [data-hollow-focus]')) {
    const el = node as AnyEl;
    el.removeAttribute?.('data-hollow-scroll');
    el.removeAttribute?.('data-hollow-focus');
  }
  try {
    const scrolled = doc.querySelectorAll('html, body, body *');
    let marked = 0;
    for (const node of scrolled) {
      if (marked >= 50) break;
      const el = node as AnyEl;
      const top = typeof el.scrollTop === 'number' ? el.scrollTop : 0;
      const left = typeof el.scrollLeft === 'number' ? el.scrollLeft : 0;
      if (top > 0 || left > 0) {
        el.setAttribute?.('data-hollow-scroll', `${top},${left}`);
        marked++;
      }
    }
  } catch { /* scroll overlay is best effort */ }
  try {
    const active = doc.activeElement;
    const tag = active?.tagName?.toLowerCase();
    if (active && tag && tag !== 'body' && tag !== 'html') {
      active.setAttribute?.('data-hollow-focus', '');
    }
  } catch { /* focus overlay is best effort */ }
}

/**
 * Restore overlay state (indeterminate, scroll, focus) after a
 * checkpoint HTML string is reconstructed. Overlay attributes are
 * removed so they never leak into maps or the next checkpoint
 * unless still true at that serialization.
 */
export function restoreSerializedState(document: unknown): void {
  const doc = document as AnyEl;
  if (!doc?.querySelectorAll) return;
  for (const node of doc.querySelectorAll('[data-hollow-indeterminate]')) {
    const el = node as AnyEl;
    try { el.indeterminate = true; } catch { /* ignore */ }
    el.removeAttribute?.('data-hollow-indeterminate');
  }
  for (const node of doc.querySelectorAll('[data-hollow-scroll]')) {
    const el = node as AnyEl;
    const raw = el.getAttribute?.('data-hollow-scroll') ?? '';
    const [top, left] = raw.split(',').map(Number);
    try {
      if (Number.isFinite(top)) el.scrollTop = top;
      if (Number.isFinite(left)) el.scrollLeft = left;
    } catch { /* ignore */ }
    el.removeAttribute?.('data-hollow-scroll');
  }
  for (const node of doc.querySelectorAll('[data-hollow-focus]')) {
    const el = node as AnyEl & { focus?: (opts?: unknown) => void };
    el.removeAttribute?.('data-hollow-focus');
    try { el.focus?.({ preventScroll: true }); } catch {
      try { el.focus?.(); } catch { /* ignore */ }
    }
  }
}

/** Serialize a live document to checkpoint HTML with state fidelity. */
export function serializeDocument(document: unknown, fallback: string): string {
  const doc = document as { documentElement?: { outerHTML?: string } } | null;
  try {
    syncLiveStateToAttributes(document);
  } catch { /* fall through to plain serialization */ }
  return doc?.documentElement?.outerHTML ?? fallback;
}

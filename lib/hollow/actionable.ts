/**
 * Canonical actionable-element contract.
 *
 * One predicate, one document-order enumeration, shared by every map
 * tier (spatial, pruned, structure-only, text, vdom) and by act.
 * Map ID n must resolve to the same element act elementId n targets,
 * on every page shape. The predicate depends only on DOM structure
 * and attributes, never on computed style or layout: visibility
 * differs between perceive (external CSS may be skipped) and act
 * (full load), so a style-dependent predicate shifts IDs between
 * the map an agent read and the act it issues. Hidden actionable
 * elements (display:none file inputs, collapsed menus) keep their
 * IDs and are marked hidden in the map instead of dropped.
 *
 * Hidden inputs (type=hidden) are never actionable: agents cannot
 * fill them, and counting them shifts every later ID.
 */

const INTERACTIVE_ROLES = new Set([
  'button', 'link', 'checkbox', 'radio', 'textbox', 'searchbox',
  'combobox', 'listbox', 'menuitem', 'menuitemcheckbox',
  'menuitemradio', 'tab', 'switch', 'option', 'treeitem',
  'slider', 'spinbutton',
]);

/** Ancestors whose descendants are not rendered page content. */
const INERT_ANCESTORS = new Set(['head', 'template', 'noscript', 'svg', 'math']);

function hasInertAncestor(el: Element): boolean {
  let node: Element | null = el.parentElement;
  while (node) {
    if (INERT_ANCESTORS.has(node.tagName.toLowerCase())) return true;
    node = node.parentElement;
  }
  return false;
}

export function isActionable(el: Element): boolean {
  const tag = el.tagName.toLowerCase();
  if (tag === 'input') {
    return (el.getAttribute('type') ?? 'text').toLowerCase() !== 'hidden';
  }
  if (tag === 'button' || tag === 'select' || tag === 'textarea') return true;
  if (tag === 'a' && el.hasAttribute('href')) return true;

  const role = el.getAttribute('role')?.trim().toLowerCase();
  if (role && INTERACTIVE_ROLES.has(role)) return true;

  if (el.hasAttribute('onclick')) return true;

  const tabindex = el.getAttribute('tabindex');
  if (tabindex !== null && tabindex.trim() !== '-1') return true;

  const editable = el.getAttribute('contenteditable');
  if (editable !== null && editable.toLowerCase() !== 'false') return true;

  return false;
}

/**
 * Every actionable element under root (document or element), in
 * document order. Index + 1 is the element ID used by maps and act.
 */
export function listActionable(root: { querySelectorAll: (s: string) => ArrayLike<Element> }): Element[] {
  const candidates = root.querySelectorAll(
    'a, button, input, select, textarea, [role], [onclick], [tabindex], [contenteditable]'
  );
  const out: Element[] = [];
  for (const el of Array.from(candidates)) {
    if (isActionable(el) && !hasInertAncestor(el)) out.push(el);
  }
  return out;
}

// ─── Label extraction ────────────────────────────────────────────────────────

function cleanText(s: string | null | undefined, cap = 120): string | undefined {
  if (!s) return undefined;
  const text = s.replace(/\s+/g, ' ').trim();
  return text ? text.slice(0, cap) : undefined;
}

/** Text of a label element minus the text of nested form controls. */
function labelElementText(label: Element): string | undefined {
  let text = '';
  const walk = (node: Node) => {
    for (const child of Array.from(node.childNodes)) {
      if (child.nodeType === 3) {
        text += child.textContent ?? '';
      } else if (child.nodeType === 1) {
        const tag = (child as Element).tagName.toLowerCase();
        if (tag === 'input' || tag === 'select' || tag === 'textarea' || tag === 'button') continue;
        walk(child);
      }
    }
  };
  walk(label);
  return cleanText(text);
}


/** Nearby preceding question/heading text for a control. */
function precedingText(el: Element): string | undefined {
  let node: Element | null = el;
  for (let level = 0; level < 5 && node; level++) {
    let sibling = node.previousElementSibling;
    let checked = 0;
    while (sibling && checked < 3) {
      const tag = sibling.tagName.toLowerCase();
      if (!['input', 'select', 'textarea', 'button', 'label'].includes(tag) &&
          !sibling.querySelector('input, select, textarea')) {
        const text = cleanText(sibling.textContent);
        if (text && text.length >= 2 && text.length <= 160) return text;
      }
      sibling = sibling.previousElementSibling;
      checked++;
    }
    node = node.parentElement;
  }
  return undefined;
}

/**
 * Human label for a form field, in the order a person reads the page:
 * aria-label, aria-labelledby, label[for], wrapping label,
 * fieldset legend (radio/checkbox groups), then nearby preceding
 * text (custom-question blocks where the question is a heading or
 * div before the control, with no label association at all).
 * Returns undefined when nothing names the field; name/placeholder
 * are rendered separately by callers.
 */
export function fieldLabel(el: Element): string | undefined {
  const type = (el.getAttribute('type') ?? '').toLowerCase();
  const isChoice = type === 'radio' || type === 'checkbox';
  // Choice controls need both halves: the group question and the
  // option text. A wrapping label alone ("Yes") does not tell an
  // agent which question it answers.
  const withQuestion = (option: string | undefined): string | undefined => {
    if (!isChoice) return option;
    const question = precedingText(el);
    if (question && option && question !== option) {
      return cleanText(`${question}: ${option}`, 180);
    }
    return option ?? question;
  };

  const ariaLabel = cleanText(el.getAttribute('aria-label'));
  if (ariaLabel) return withQuestion(ariaLabel);

  const doc = el.ownerDocument;
  const labelledBy = el.getAttribute('aria-labelledby');
  if (labelledBy && doc) {
    const parts = labelledBy.split(/\s+/)
      .map(id => cleanText(doc.getElementById(id)?.textContent))
      .filter(Boolean);
    if (parts.length) return withQuestion(cleanText(parts.join(' ')));
  }

  const id = el.getAttribute('id');
  if (id && doc) {
    // Attribute selector with escaped id: ids in the wild contain
    // colons and brackets that break a bare #id selector.
    const escaped = id.replace(/["\\]/g, '\\$&');
    const label = doc.querySelector(`label[for="${escaped}"]`);
    const text = label ? labelElementText(label) : undefined;
    if (text) return withQuestion(text);
  }

  let node: Element | null = el.parentElement;
  let legend: string | undefined;
  let hops = 0;
  while (node && hops < 8) {
    const tag = node.tagName.toLowerCase();
    if (tag === 'label') {
      const text = labelElementText(node);
      if (text) return withQuestion(text);
    }
    if (tag === 'fieldset' && !legend) {
      const legendEl = Array.from(node.children)
        .find(c => c.tagName.toLowerCase() === 'legend');
      legend = legendEl ? cleanText(legendEl.textContent) : undefined;
      if (legend) return withQuestion(legend);
    }
    node = node.parentElement;
    hops++;
  }

  if (isChoice) {
    const siblingText = cleanText(el.nextSibling?.textContent) ??
      cleanText(el.parentElement?.textContent);
    if (siblingText && siblingText.length <= 80) return withQuestion(siblingText);
  }

  // Preceding-text guessing is for form fields only. On links and
  // buttons it just echoes the previous item's text as noise.
  const tag = el.tagName.toLowerCase();
  const isField = tag === 'input' || tag === 'select' || tag === 'textarea' ||
    el.getAttribute('contenteditable') !== null;
  return isField ? precedingText(el) : undefined;
}

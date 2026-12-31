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

/** Role attribute as a token list: role="option presentation" occurs. */
function roleTokens(el: Element): string[] {
  return (el.getAttribute('role') ?? '').trim().toLowerCase().split(/\s+/).filter(Boolean);
}

/** Containers whose children are pickable items even without roles. */
const OPTION_CONTAINER_ROLES = new Set(['listbox', 'menu', 'menubar', 'tree']);
const NON_PICKABLE_ROLES = new Set(['presentation', 'none', 'group', 'separator', 'heading']);

/**
 * Dropdown/autocomplete items that carry no interactive role of
 * their own: bare <li>/<div> children of a listbox or menu (the
 * common custom-flyout shape), list items nested under a group
 * inside one, and anything marked aria-selected. Without these an
 * opened dropdown renders in the page but no option gets a map ID,
 * so the agent can fill the combobox and then has nothing to pick.
 * Native <option> stays non-actionable: the <select> is the control
 * and its choices ride in the select label (see fieldLabel).
 */
function isOptionLike(el: Element): boolean {
  const tag = el.tagName.toLowerCase();
  if (tag === 'option' || tag === 'optgroup') return false;
  const roles = roleTokens(el);
  if (roles.some(r => NON_PICKABLE_ROLES.has(r))) return false;
  if (el.hasAttribute('aria-selected')) return true;
  const parent = el.parentElement;
  if (parent && roleTokens(parent).some(r => OPTION_CONTAINER_ROLES.has(r))) {
    return true;
  }
  if (tag === 'li') {
    let node = parent;
    for (let hops = 0; node && hops < 4; hops++) {
      if (roleTokens(node).some(r => OPTION_CONTAINER_ROLES.has(r))) return true;
      node = node.parentElement;
    }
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

  if (roleTokens(el).some(r => INTERACTIVE_ROLES.has(r))) return true;
  if (isOptionLike(el)) return true;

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
export function listActionable(
  root: { querySelectorAll: (s: string) => ArrayLike<Element> },
  seenDocuments: Set<object> = new Set(),
): Element[] {
  const candidates = root.querySelectorAll(
    'a, button, input, select, textarea, [role], [onclick], [tabindex], ' +
    '[contenteditable], [aria-selected]'
  );
  const seen = new Set<Element>();
  const out: Element[] = [];
  for (const el of Array.from(candidates)) {
    seen.add(el);
    if (isActionable(el) && !hasInertAncestor(el)) out.push(el);
  }
  // Option-like children of listbox/menu containers may carry no
  // attribute the selector above can match. Collect them from their
  // containers so enumeration here matches isActionable exactly:
  // a predicate true in the map but missing here shifts every
  // later ID between map and act.
  let added = false;
  for (const el of Array.from(candidates)) {
    if (!roleTokens(el).some(r => OPTION_CONTAINER_ROLES.has(r))) continue;
    const items = [
      ...Array.from(el.children),
      ...Array.from(el.querySelectorAll('li')),
    ];
    for (const item of items) {
      if (seen.has(item)) continue;
      seen.add(item);
      if (isActionable(item) && !hasInertAncestor(item)) {
        out.push(item);
        added = true;
      }
    }
  }
  if (added) {
    // Restore document order (4 = DOCUMENT_POSITION_FOLLOWING).
    out.sort((a, b) => {
      const pos = a.compareDocumentPosition(b);
      if (pos & 4) return -1;
      if (pos & 2) return 1;
      return 0;
    });
  }
  // Same-origin iframe content joins the enumeration after the
  // main document, in frame document order. Appended rather than
  // interleaved so map tiers that render the main tree plus a
  // frame section assign the same IDs act resolves. Cross-origin
  // frames expose no contentDocument and contribute nothing.
  seenDocuments.add(root as object);
  try {
    for (const frame of Array.from(root.querySelectorAll('iframe'))) {
      const doc = (frame as unknown as { contentDocument?: unknown }).contentDocument as
        { querySelectorAll: (s: string) => ArrayLike<Element> } | null;
      if (!doc || seenDocuments.has(doc as object)) continue;
      out.push(...listActionable(doc, seenDocuments));
    }
  } catch { /* frame descent is best effort */ }
  return out;
}

// ─── Label extraction ────────────────────────────────────────────────────────

function cleanText(s: string | null | undefined, cap = 240): string | undefined {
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
        if (text && text.length >= 2 && text.length <= 240) return text;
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
function baseFieldLabel(el: Element): string | undefined {
  const type = (el.getAttribute('type') ?? '').toLowerCase();
  const isChoice = type === 'radio' || type === 'checkbox';
  // Choice controls need both halves: the group question and the
  // option text. A wrapping label alone ("Yes") does not tell an
  // agent which question it answers.
  const withQuestion = (option: string | undefined): string | undefined => {
    if (!isChoice) return option;
    const question = precedingText(el);
    if (question && option && question !== option) {
      return cleanText(`${question}: ${option}`, 240);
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

/**
 * Choice list for a native <select> or an input[list] datalist,
 * rendered into the field label: "options: *Canada (CA), United
 * States (US), +3 more". Native options are not actionable elements
 * (the select is), so without this the map shows a select with no
 * visible choices and the agent cannot know what value to send.
 * "*" marks the currently selected option; "(value)" appears only
 * when the submitted value differs from the visible text. The act
 * select action accepts either form.
 */
function choiceListText(el: Element): string | undefined {
  const tag = el.tagName.toLowerCase();
  let optionEls: Element[] = [];
  if (tag === 'select') {
    optionEls = Array.from(el.querySelectorAll('option'));
  } else if (tag === 'input' && el.getAttribute('list')) {
    const list = el.ownerDocument?.getElementById(el.getAttribute('list')!);
    if (list) optionEls = Array.from(list.querySelectorAll('option'));
  }
  if (!optionEls.length) return undefined;
  const parts: string[] = [];
  let shown = 0;
  // Happy DOM's selectedness parsing ignores the selected attribute
  // when an empty-value placeholder option precedes it, leaving the
  // property on the first non-empty option. When any option carries
  // the attribute, it is the truer record of the current choice.
  const anySelectedAttr = optionEls.some(o => o.hasAttribute('selected'));
  for (const opt of optionEls) {
    const text = cleanText(opt.textContent, 60) ??
      cleanText(opt.getAttribute('label'), 60) ??
      cleanText(opt.getAttribute('value'), 60);
    if (!text) continue;
    const value = opt.getAttribute('value');
    const selected = anySelectedAttr
      ? opt.hasAttribute('selected')
      : (opt as unknown as { selected?: boolean }).selected === true;
    const rendered = `${selected && tag === 'select' ? '*' : ''}${text}` +
      (value && value !== text ? ` (${value})` : '');
    // Keep the whole label inside the 240-char leaf budget; a
    // 240-country select lists the head plus an honest remainder.
    if (parts.join(', ').length + rendered.length > 170 && shown > 0) break;
    parts.push(rendered);
    shown++;
  }
  if (!parts.length) return undefined;
  const rest = optionEls.length - shown;
  return `options: ${parts.join(', ')}${rest > 0 ? `, +${rest} more` : ''}`;
}

export function fieldLabel(el: Element): string | undefined {
  const base = baseFieldLabel(el);
  const choices = choiceListText(el);
  if (!choices) return base;
  return cleanText(base ? `${base} | ${choices}` : choices, 240);
}

const SKIP_LAYOUT_TAGS = new Set([
  'script', 'style', 'head', 'meta', 'link', 'noscript',
  'template', 'svg', 'path', 'defs', 'symbol',
]);
export function isLayoutElement(el: Element): boolean {
  return !SKIP_LAYOUT_TAGS.has(el.tagName.toLowerCase());
}

/**
 * GDG Spatial — generates the structured spatial perception tree.
 *
 * Source: exact Yoga + Grid coordinates.
 * Output: a human/LLM-readable text tree with actionable element IDs,
 * coordinates, and layout context — ~300–500 tokens for a typical page.
 *
 * Format (from spec):
 *
 *   [Viewport: 1280x800]
 *
 *   [nav: flex-row y:0 h:44]
 *     [1] a "Home"          x:0    w:80   h:44  ← actionable
 *
 *   [footer: grid 3-col y:740 h:60]
 *     [7] a "Privacy"       col:1
 */

import type { Window } from 'happy-dom';
import { capGdgMap } from './map-cap';
import { isActionable, isLayoutElement } from './actionable';
import { getActionType, getVisibleText } from './dom';
import { fieldLabel } from './actionable';
import { resolveStyles } from './css-resolver';
import type { LayoutBox, PrunedLayoutInfo } from './yoga-layout';
import type { ElementLayout, LayoutContext } from './types';

const VIEWPORT_WIDTH = parseInt(process.env.HOLLOW_VIEWPORT_WIDTH ?? '1280', 10);
const VIEWPORT_HEIGHT = parseInt(process.env.HOLLOW_VIEWPORT_HEIGHT ?? '800', 10);

// ─── Element tree builder ─────────────────────────────────────────────────────

let nextId = 1;
let leafTextLines = 0;
let leafTextChars = 0;
const MAX_LEAF_TEXT_LINES = 60;
// Leaf text was cut at 80 chars by getVisibleText, mid-sentence on
// every paragraph. Render up to 240 chars per leaf from the element's
// own text, bounded by a total budget so text-heavy pages stay sane.
const MAX_LEAF_TEXT_CHARS_PER_LINE = 240;
const MAX_LEAF_TEXT_CHARS_TOTAL = 12_000;

/**
 * A box with zero height spanning the viewport (or all zeros) is not a
 * measurement, it is layout giving up on that element. Printing
 * x:0 y:0 w:1280 h:0 for every element claims spatial knowledge that
 * does not exist; omit the coordinates instead.
 */
export function isDegenerateBox(
  box: { x: number; y: number; width: number; height: number },
  viewportWidth = VIEWPORT_WIDTH
): boolean {
  if (box.width === 0 && box.height === 0) return true;
  if (box.height === 0 && box.width >= viewportWidth * 0.9) return true;
  return false;
}

export function buildElementTree(
  el: Element,
  win: Window,
  layoutMap: Map<Element, LayoutBox>,
  gridLayouts: Map<Element, LayoutBox>,
  parentContext: LayoutContext,
  gridMeta: Map<Element, { col: number; row: number }>,
  gridColCounts: Map<Element, number>,
  structureOnly = false,
  prunedStyles?: Map<Element, ReturnType<typeof resolveStyles>>,
  ancestorHidden = false
): ElementLayout | null {
  if (!isLayoutElement(el)) return null;

  // Prefer grid layout over Yoga layout for grid children
  // Structure-only fallback: when layout was skipped (page over the Yoga
  // element cap) or an element has no box, still emit it with zero geometry
  // so actionable IDs and text survive instead of an empty map.
  const box = gridLayouts.get(el) ?? layoutMap.get(el) ?? { x: 0, y: 0, width: 0, height: 0 };

  // Structure-only mode (layout skipped on large pages): resolving computed
  // styles per element is the dominant cost and buys nothing without boxes.
  // Pruned mode: styles come from the layout pass (real cascade inside
  // a time budget, cheap inline-only after it). Resolving here would
  // re-run the cascade for every element on the page, which is exactly
  // the cost pruning exists to avoid. Visibility is not re-checked in
  // pruned mode so element IDs match structure-only assignment exactly;
  // unrendered elements simply carry no layout box.
  const styles = structureOnly
    ? ({ display: 'block', visibility: 'visible', position: 'static', transform: 'none', flexDirection: 'row' } as ReturnType<typeof resolveStyles>)
    : prunedStyles
      ? (prunedStyles.get(el) ?? ({ display: 'block', visibility: 'visible', position: 'static', transform: 'none', flexDirection: 'row' } as ReturnType<typeof resolveStyles>))
      : resolveStyles(el, win);
  // Hidden subtrees keep their actionable IDs (canonical contract):
  // dropping them shifts IDs versus act, which enumerates by DOM
  // structure alone. They render marked hidden, without leaf text.
  const hidden = ancestorHidden || styles.visibility === 'hidden' || styles.display === 'none';

  const tag = el.tagName.toLowerCase();
  const actionable = isActionable(el);
  const text = getVisibleText(el, actionable);
  const inputType = tag === 'input' ? (el.getAttribute('type') ?? 'text') : undefined;
  const isField = tag === 'input' || tag === 'textarea' || tag === 'select';
  // Current value, so an agent can verify a fill landed. Password and
  // hidden values are never exposed in the map.
  let value: string | undefined;
  if (isField && inputType !== 'password' && inputType !== 'hidden') {
    const raw = (el as unknown as { value?: unknown }).value;
    value = typeof raw === 'string' && raw ? raw : (el.getAttribute('value') ?? undefined);
  }

  // Determine layout context this element provides to its children
  let myContext: LayoutContext = 'block';
  if (styles.display === 'flex' || styles.display === 'inline-flex') {
    myContext = 'flex';
  } else if (styles.display === 'grid' || styles.display === 'inline-grid') {
    myContext = 'grid';
  } else if (styles.display === 'inline' || styles.display === 'inline-block') {
    myContext = 'inline';
  }

  const gridInfo = gridMeta.get(el);

  const layout: ElementLayout = {
    id: actionable ? nextId++ : null,
    tag,
    text,
    x: Math.round(box.x),
    y: Math.round(box.y),
    width: Math.round(box.width),
    height: Math.round(box.height),
    isActionable: actionable,
    hasLayout: gridLayouts.has(el) || layoutMap.has(el),
    actionType: actionable ? getActionType(el) : undefined,
    inputType,
    href: tag === 'a' ? (el.getAttribute('href') ?? undefined) : undefined,
    placeholder: el.getAttribute('placeholder') ?? undefined,
    name: isField
      ? (el.getAttribute('name') ?? el.getAttribute('aria-label') ?? el.getAttribute('id') ?? undefined)
      : undefined,
    value,
    label: isField || actionable ? fieldLabel(el) : undefined,
    checked: inputType === 'checkbox' || inputType === 'radio'
      ? (el as unknown as { checked?: boolean }).checked === true ||
        el.hasAttribute('checked')
      : undefined,
    hidden: hidden || undefined,
    isAbsolute: styles.position === 'absolute',
    isFixed: styles.position === 'fixed',
    hasTransform: !!(styles.transform && styles.transform !== 'none'),
    hasJsDrivenResize: false,
    layoutContext: parentContext,
    flexDirection: parentContext === 'flex' ? styles.flexDirection : undefined,
    gridCol: gridInfo?.col,
    gridRow: gridInfo?.row,
    // This element's own layout mode (for container header rendering)
    ownFlexDirection: myContext === 'flex' ? styles.flexDirection : undefined,
    ownGridCols: myContext === 'grid' ? (gridColCounts.get(el) ?? undefined) : undefined,
    element: el,
    children: [],
  };

  // Recurse into children
  for (const child of Array.from(el.children)) {
    const childLayout = buildElementTree(
      child, win, layoutMap, gridLayouts, myContext, gridMeta, gridColCounts, structureOnly, prunedStyles, hidden
    );
    if (childLayout) layout.children.push(childLayout);
  }

  return layout;
}

// ─── Text renderer ────────────────────────────────────────────────────────────

function pad(s: string, len: number): string {
  return s.length >= len ? s : s + ' '.repeat(len - s.length);
}

function coord(label: string, val: number): string {
  return `${label}:${val}`;
}

/** Label for an actionable element, including field name and value. */
function actionableLabel(el: ElementLayout): string {
  const text = el.text ? ` "${el.text}"` : '';
  const fieldLabelPart = el.label && el.label !== el.text
    ? ` label:"${el.label.replace(/"/g, "'")}"` : '';
  const statePart = `${el.checked ? ' checked' : ''}${el.hidden ? ' hidden' : ''}`;
  if (el.inputType) {
    let label = `[${el.id}] input:${el.inputType}${fieldLabelPart}`;
    if (el.placeholder) label += ` (${el.placeholder})`;
    if (el.name) label += ` name:${el.name}`;
    if (el.value) label += ` value:"${el.value.replace(/"/g, "'").slice(0, 40)}"`;
    return label + statePart;
  }
  if (el.tag === 'textarea' || el.tag === 'select') {
    let label = `[${el.id}] ${el.tag}${text}${fieldLabelPart}`;
    if (el.name) label += ` name:${el.name}`;
    if (el.value && el.tag === 'select') label += ` value:"${el.value.replace(/"/g, "'").slice(0, 40)}"`;
    return label + statePart;
  }
  return `[${el.id}] ${el.tag}${text}${fieldLabelPart}${statePart}`;
}

const SEMANTIC_CONTAINERS = new Set(['nav','main','header','footer','form','section','article','aside','ul','ol','table','fieldset','dialog','details','figure','search']);
const MEDIA_TAGS = new Set(['img','video','audio','canvas','svg','iframe','picture','hr']);
const meaningfulCache = new WeakMap<ElementLayout, boolean>();
function hasMeaningful(el: ElementLayout): boolean {
  const hit = meaningfulCache.get(el); if (hit !== undefined) return hit;
  meaningfulCache.set(el, false);
  const own = el.isActionable || MEDIA_TAGS.has(el.tag) ||
    (!el.hidden && !!el.text && el.text.trim().length >= 2);
  const result = own || el.children.some(hasMeaningful);
  meaningfulCache.set(el, result); return result;
}
function meaningfulChildren(el: ElementLayout): ElementLayout[] { return el.children.filter(hasMeaningful); }
function deeper(indent: string): string { return indent.length >= 12 ? indent : indent + '  '; }

function renderElement(el: ElementLayout, indent: string, lines: string[], structureOnly = false, pruned = false): void {
  if (el.isActionable && el.id !== null) {
    // Actionable leaf — full coordinate line
    const parts: string[] = [];

    if (structureOnly || (pruned && !el.hasLayout)) {
      // No layout was computed for this element: do not print fake
      // 0,0,0,0 boxes. In pruned mode this covers hidden elements and
      // actionable elements outside the kept set.
      const label = actionableLabel(el);
      parts.push(`${indent}${label}${el.href ? `  href:${el.href}` : ''}`);
    } else if (el.layoutContext === 'grid' && el.gridCol !== undefined) {
      // Grid items: show col position instead of absolute coords
      const label = actionableLabel(el);
      parts.push(`${indent}${pad(label, 30)} col:${el.gridCol}`);
      if (el.gridRow !== undefined && el.gridRow > 1) {
        parts[parts.length - 1] += `  row:${el.gridRow}`;
      }
    } else if (isDegenerateBox(el)) {
      // Degenerate geometry: no fake coordinates. Links keep their href
      // so the line still carries the one fact that is known exactly.
      const label = actionableLabel(el);
      parts.push(`${indent}${label}${el.href ? `  href:${el.href}` : ''}  [coords unavailable]`);
    } else {
      // Flex/block items: show x, y, w, h
      const label = actionableLabel(el);

      const coords = [
        el.x > 0 || el.layoutContext !== 'flex' ? coord('x', el.x) : '',
        coord('y', el.y),
        coord('w', el.width),
        coord('h', el.height),
      ]
        .filter(Boolean)
        .join('  ');

      parts.push(`${indent}${pad(label, 32)} ${coords}`);
    }

    lines.push(...parts);
  }

  // Render children regardless of whether parent is actionable
  for (const child of el.children) {
    renderElement(child, deeper(indent), lines, structureOnly, pruned);
  }
}

/**
 * A container block is a non-actionable element with multiple children
 * or notable layout properties. We emit a header line for it.
 */
function isContainerBlock(el: ElementLayout): boolean {
  if (el.isActionable || el.children.length === 0) return false;
  const kids = meaningfulChildren(el);
  if (kids.length === 0) return false;
  // Single-child wrapper chains (the div-soup shape of app shells)
  // carry no grouping information: collapse them entirely, however
  // deep, until a node actually branches or means something.
  if (kids.length === 1 && !SEMANTIC_CONTAINERS.has(el.tag)) return false;
  if (SEMANTIC_CONTAINERS.has(el.tag) || el.tag === 'body') return true;
  // Generic wrappers earn a header only when their layout mode
  // groups several meaningful children (flex row / grid).
  return kids.length > 1 && (el.ownFlexDirection !== undefined || el.ownGridCols !== undefined);
}

function renderContainer(el: ElementLayout, indent: string, lines: string[], structureOnly = false, pruned = false): void {
  if (isContainerBlock(el)) {
    const tag = el.tag;
    let header = `[${tag}`;

    // Layout mode annotation — use the element's own layout properties
    if (el.ownFlexDirection !== undefined) {
      const dir = el.ownFlexDirection;
      header += `: flex-${dir === 'column' ? 'col' : 'row'}`;
    } else if (el.ownGridCols !== undefined) {
      header += `: grid ${el.ownGridCols}-col`;
    }

    // Position info
    if (el.y > 0) header += ` y:${el.y}`;
    if (el.height > 0) header += ` h:${el.height}`;

    header += ']';
    lines.push(`${indent}${header}`);

    for (const child of meaningfulChildren(el)) {
      renderTree(child, deeper(indent), lines, structureOnly, pruned);
    }
  } else {
    for (const child of meaningfulChildren(el)) {
      renderTree(child, indent, lines, structureOnly, pruned);
    }
  }
}

const LEAF_TEXT_TAGS = new Set([
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'li', 'td', 'th', 'label',
  'span', 'div', 'output', 'figcaption', 'blockquote', 'dt', 'dd',
  // Small inline leaves carry real content: bylines, timestamps,
  // prices, emphasized fragments. A leaf allowlist without them
  // silently drops exactly the short text that attributes the
  // long text around it.
  'small', 'strong', 'em', 'b', 'i', 'code', 'time', 'cite', 'q',
  'abbr', 'mark', 'sub', 'sup', 'a', 'summary', 'caption', 'legend',
  'address', 'dfn', 'kbd', 'samp', 'var', 'data', 'bdi', 'bdo',
]);

/** Inline formatting elements: text inside them is one reading unit
 * with the direct text around them, in document order. */
const INLINE_TEXT_TAGS = new Set([
  'span', 'small', 'strong', 'em', 'b', 'i', 'code', 'time', 'cite',
  'q', 'abbr', 'mark', 'sub', 'sup', 'a', 'dfn', 'kbd', 'samp',
  'var', 'data', 'bdi', 'bdo', 'label', 'output',
]);

function emitLeafText(el: ElementLayout, indent: string, lines: string[], raw: string): boolean {
  if (leafTextLines >= MAX_LEAF_TEXT_LINES || leafTextChars >= MAX_LEAF_TEXT_CHARS_TOTAL) {
    return false;
  }
  const budget = Math.min(MAX_LEAF_TEXT_CHARS_PER_LINE, MAX_LEAF_TEXT_CHARS_TOTAL - leafTextChars);
  const text = raw.slice(0, budget).replace(/"/g, "'");
  if (text.length < 2) return false;
  leafTextLines++;
  leafTextChars += text.length;
  lines.push(`${indent}${el.tag} "${text}"`);
  return true;
}

function fullTextOf(el: ElementLayout): string {
  return ((el.element as { textContent?: string } | undefined)?.textContent ?? el.text)
    .replace(/\s+/g, ' ').trim();
}

/**
 * Mixed content: direct text beside inline element children, such
 * as a byline span wrapping a small element, or a tags div wrapping
 * href-less anchors. Rendering only childless leaves dropped both
 * the direct text and the nested leaf. When every descendant is
 * inline formatting and none is actionable or hidden, the whole
 * subtree is one reading unit: emit its full text once, in order,
 * instead of fragments. Longer subtrees fall through to per-child
 * rendering so nothing truncates silently.
 */
function collapsibleInlineText(el: ElementLayout): string | null {
  if (el.children.length === 0 || !LEAF_TEXT_TAGS.has(el.tag)) return null;
  const stack = [...el.children];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.isActionable || node.hidden || !INLINE_TEXT_TAGS.has(node.tag)) return null;
    stack.push(...node.children);
  }
  const full = fullTextOf(el);
  if (full.length < 2 || full.length > MAX_LEAF_TEXT_CHARS_PER_LINE) return null;
  return full;
}

function renderTree(el: ElementLayout, indent: string, lines: string[], structureOnly = false, pruned = false): void {
  if (el.hidden && !el.isActionable) {
    // Hidden container: no header or leaf text, but actionable
    // descendants keep their lines and IDs.
    for (const child of el.children) {
      renderTree(child, indent, lines, structureOnly, pruned);
    }
    return;
  }
  if (el.isActionable && el.id !== null) {
    renderElement(el, indent, lines, structureOnly, pruned);
    return;
  }
  // Empty wrappers (spacers, icon shells, loading skeletons with no
  // text or actionable descendant) are noise, not structure.
  if (!hasMeaningful(el)) return;
  // Leaf text (headings, status lines, revealed menu text) was dropped:
  // only actionable elements and container headers rendered. Outcome
  // text an agent must verify ("Application received", "Approved")
  // lives in exactly these leaves. Emit capped, so token cost stays
  // bounded on text-heavy pages.
  if (el.children.length === 0 && el.text && el.text.length >= 2 &&
      LEAF_TEXT_TAGS.has(el.tag)) {
    // el.text is capped upstream (dom.ts getVisibleText); the
    // leaf's own textContent carries the full sentence.
    const full = fullTextOf(el);
    if (emitLeafText(el, indent, lines, full.length >= 2 ? full : el.text)) return;
  }
  // Mixed inline content collapses to one ordered line. This is
  // the byline/tags shape: direct text plus small inline leaves.
  const inlineText = collapsibleInlineText(el);
  if (inlineText && emitLeafText(el, indent, lines, inlineText)) return;
  // Direct text beside element children (a paragraph introducing a
  // link, a label wrapping a field) is content, not structure.
  // Emit it before the children; children render their own text,
  // so nothing duplicates.
  if (el.children.length > 0 && el.text && el.text.length >= 2 &&
      LEAF_TEXT_TAGS.has(el.tag)) {
    emitLeafText(el, indent, lines, el.text);
  }
  renderContainer(el, indent, lines, structureOnly, pruned);
}

// ─── Fixed/sticky header detection ───────────────────────────────────────────
//
// Hollow computes coordinates relative to document top (y=0 at the very
// beginning of the document).  Chrome's getBoundingClientRect() returns
// coordinates relative to the *viewport* top — so if the page is scrolled,
// or if there is a fixed/sticky header occupying the top of the viewport,
// the two coordinate systems diverge by exactly that offset.
//
// We can't correct for this without knowing the actual scroll position at
// the time Chrome measured, so instead we detect the condition and annotate
// the GDG map so downstream consumers know which coordinate system is in use.

function hasFixedOrStickyHeader(
  body: Element,
  win: Window,
  prunedStyles?: Map<Element, ReturnType<typeof resolveStyles>>
): boolean {
  const MAX_DEPTH = 2; // check body children and grandchildren

  function check(el: Element, depth: number): boolean {
    const styles = prunedStyles ? prunedStyles.get(el) : resolveStyles(el, win);
    if (!styles) return false;
    const pos = styles.position;
    if (pos === 'fixed' || pos === 'sticky') {
      // Only flag if the element is near the top of the viewport
      const top = parseFloat(styles.top);
      if (isNaN(top) || top <= 10) return true;
    }
    if (depth < MAX_DEPTH) {
      for (const child of Array.from(el.children)) {
        if (check(child, depth + 1)) return true;
      }
    }
    return false;
  }

  for (const child of Array.from(body.children)) {
    if (check(child, 0)) return true;
  }
  return false;
}

// ─── Main entry point ─────────────────────────────────────────────────────────

export interface GDGSpatialOutput {
  map: string;
  elements: Map<number, ElementLayout>;
  /** Full tree from body's direct children — includes non-actionable containers. */
  roots: ElementLayout[];
  actionableCount: number;
  tokenEstimate: number;
  hasFixedHeader: boolean;
  structureOnly: boolean;
  pruned: boolean;
}

export function generateGDGSpatial(
  body: Element,
  win: Window,
  layoutMap: Map<Element, LayoutBox>,
  gridLayouts: Map<Element, LayoutBox>,
  gridMeta: Map<Element, { col: number; row: number }>,
  gridColCounts: Map<Element, number>,
  prunedInfo?: PrunedLayoutInfo
): GDGSpatialOutput {
  // Reset ID counter per call
  nextId = 1;
  leafTextLines = 0;
  leafTextChars = 0;

  const elements = new Map<number, ElementLayout>();
  const roots: ElementLayout[] = [];

  const structureOnly = layoutMap.size === 0 && gridLayouts.size === 0;
  const pruned = !!prunedInfo && !structureOnly;
  for (const child of Array.from(body.children)) {
    const layout = buildElementTree(
      child, win, layoutMap, gridLayouts, 'block', gridMeta, gridColCounts,
      structureOnly, pruned ? prunedInfo.styles : undefined
    );
    if (layout) roots.push(layout);
  }

  // Collect all actionable elements into the ID map
  function collect(el: ElementLayout): void {
    if (el.id !== null) elements.set(el.id, el);
    for (const child of el.children) collect(child);
  }
  for (const root of roots) collect(root);

  // Detect fixed/sticky header before rendering so we can annotate the map
  const hasFixedHeader = structureOnly ? false : hasFixedOrStickyHeader(body, win, pruned ? prunedInfo.styles : undefined);

  // Render the text tree
  const lines: string[] = [`[Viewport: ${VIEWPORT_WIDTH}x${VIEWPORT_HEIGHT}]`];

  if (structureOnly) {
    lines.push('[Structure-only: page too large for layout, coordinates unavailable, element IDs and text only]');
  } else if (pruned) {
    lines.push(
      `[Pruned layout: ${prunedInfo.plan.keep.size} of ${prunedInfo.plan.totalElements} elements laid out, ` +
      'coordinates approximate, element IDs complete]'
    );
  }

  if (hasFixedHeader) {
    lines.push('[Note: coordinates relative to document top. Subtract scroll offset for viewport-relative positions.]');
  }

  lines.push('');

  for (const root of roots) {
    renderTree(root, '', lines, structureOnly, pruned);
  }

  const map = capGdgMap(lines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd());

  // Rough token estimate: ~1 token per 4 chars
  const tokenEstimate = Math.ceil(map.length / 4);

  return { map, elements, roots, actionableCount: elements.size, tokenEstimate, hasFixedHeader, structureOnly, pruned };
}

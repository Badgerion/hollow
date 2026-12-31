/**
 * Pruning before layout for heavy pages.
 *
 * Pages over the Yoga element cap used to skip layout entirely and emit
 * a structure-only map: IDs and text, no coordinates. The dominant cost
 * on such pages is not Yoga, it is computed-style resolution: the first
 * getComputedStyle per element runs the full cascade, which on a page
 * with a large inline stylesheet costs milliseconds per element.
 *
 * Pruning selects the elements worth laying out (actionable elements,
 * headings, leaf text, images with alt text, and the ancestors that give
 * them structure), collapses single-child wrapper chains by promoting
 * kept descendants to their nearest kept ancestor, and leaves the rest
 * out of the layout tree. The GDG map still walks the full DOM and
 * assigns element IDs exactly as structure-only mode did; pruning only
 * decides which elements get coordinates.
 */

import { isActionable, isLayoutElement } from './actionable';
import { getVisibleText } from './dom';

/** Pages at or under this many elements keep the exact existing path. */
export const FULL_LAYOUT_MAX_ELEMENTS = 400;
/** Hard budget for kept layout nodes on a pruned page. */
export const MAX_KEPT_NODES = 700;
/**
 * Above this many actionable elements even the valuable set is too large
 * to lay out honestly inside the latency budget, so the page keeps the
 * structure-only fallback.
 */
export const MAX_PRUNED_ACTIONABLE = 850;
/** Leaf-text elements kept for layout; the map renders at most 60 lines. */
const MAX_KEPT_LEAF_TEXT = 80;

const HEADING_TAGS = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6']);
const LANDMARK_TAGS = new Set([
  'header', 'nav', 'main', 'footer', 'aside', 'section', 'article',
  'form', 'table', 'thead', 'tbody', 'tr', 'ul', 'ol', 'li', 'fieldset',
]);
const LEAF_TEXT_TAGS = new Set([
  'p', 'li', 'td', 'th', 'label', 'span', 'div', 'output',
  'figcaption', 'blockquote', 'dt', 'dd',
  // Small inline leaves (bylines, timestamps, prices) are content;
  // pruning them out of layout must not follow from tag size.
  'small', 'strong', 'em', 'b', 'i', 'code', 'time', 'cite', 'q',
  'abbr', 'mark', 'sub', 'sup', 'summary', 'caption', 'legend',
  'address', 'dfn', 'kbd', 'samp', 'var', 'data', 'bdi', 'bdo',
]);

export interface PrunePlan {
  /** Elements that enter the layout tree. */
  keep: Set<Element>;
  totalElements: number;
  actionableCount: number;
  headingCount: number;
  leafTextCount: number;
  /** Elements excluded from the layout tree. */
  prunedCount: number;
}

function isValuableLeafText(el: Element): boolean {
  const tag = el.tagName.toLowerCase();
  if (!LEAF_TEXT_TAGS.has(tag)) return false;
  if (el.children.length > 0) return false;
  return getVisibleText(el).length >= 2;
}

/**
 * Build a prune plan for a heavy page, or return null when the page
 * should keep the existing path: small pages (full layout) and truly
 * huge pages (structure-only fallback).
 */
export function planPruning(body: Element): PrunePlan | null {
  const all = Array.from(body.querySelectorAll('*')).filter(isLayoutElement);
  const totalElements = all.length;
  if (totalElements <= FULL_LAYOUT_MAX_ELEMENTS) return null;

  const actionable: Element[] = [];
  const headings: Element[] = [];
  const leafText: Element[] = [];
  const images: Element[] = [];
  for (const el of all) {
    const tag = el.tagName.toLowerCase();
    if (isActionable(el)) {
      // Hidden inputs carry no geometry worth computing.
      if (tag === 'input' && (el.getAttribute('type') ?? '').toLowerCase() === 'hidden') continue;
      actionable.push(el);
    } else if (HEADING_TAGS.has(tag)) {
      headings.push(el);
    } else if (tag === 'img' && (el.getAttribute('alt') ?? '').trim()) {
      images.push(el);
    } else if (leafText.length < MAX_KEPT_LEAF_TEXT && isValuableLeafText(el)) {
      leafText.push(el);
    }
  }

  if (actionable.length > MAX_PRUNED_ACTIONABLE) return null;

  // Headings and leaf text inside a link or button duplicate the
  // actionable label the map already renders; they do not need their
  // own layout node.
  const insideActionable = (el: Element): boolean => {
    let node = el.parentElement;
    while (node && node !== body) {
      if (isActionable(node)) return true;
      node = node.parentElement;
    }
    return false;
  };
  const keptHeadings = headings.filter((el) => !insideActionable(el));
  const keptLeafText = leafText.filter((el) => !insideActionable(el));

  // Reserve budget for structural ancestors: without them kept elements
  // promote to the root and coordinates lose all grouping. Leaf text
  // yields first, then images, then headings; actionable never yields.
  const MAX_VALUABLE = MAX_KEPT_NODES - 140;
  let valuable = [...actionable, ...keptHeadings, ...images, ...keptLeafText];
  if (valuable.length > MAX_VALUABLE) {
    valuable = [...actionable, ...keptHeadings, ...images];
  }
  if (valuable.length > MAX_VALUABLE) {
    valuable = [...actionable, ...keptHeadings.slice(0, Math.max(0, MAX_VALUABLE - actionable.length))];
  }
  const keep = new Set<Element>(valuable);

  // Count valuable descendants per ancestor so structural ancestors
  // (branching containers, landmarks) win the remaining budget over
  // single-child wrapper chains, which collapse by promotion instead.
  const descendantCount = new Map<Element, number>();
  for (const el of valuable) {
    let node = el.parentElement;
    while (node && node !== body) {
      descendantCount.set(node, (descendantCount.get(node) ?? 0) + 1);
      node = node.parentElement;
    }
  }

  const ancestors = Array.from(descendantCount.keys()).filter((el) => !keep.has(el));
  const depth = (el: Element): number => {
    let d = 0;
    let node = el.parentElement;
    while (node && node !== body) { d++; node = node.parentElement; }
    return d;
  };
  ancestors.sort((a, b) => {
    const aLand = LANDMARK_TAGS.has(a.tagName.toLowerCase()) ? 1 : 0;
    const bLand = LANDMARK_TAGS.has(b.tagName.toLowerCase()) ? 1 : 0;
    if (aLand !== bLand) return bLand - aLand;
    const aBranch = (descendantCount.get(a) ?? 0) >= 2 ? 1 : 0;
    const bBranch = (descendantCount.get(b) ?? 0) >= 2 ? 1 : 0;
    if (aBranch !== bBranch) return bBranch - aBranch;
    // Shallower ancestors frame more of the page; prefer them.
    return depth(a) - depth(b);
  });

  for (const el of ancestors) {
    if (keep.size >= MAX_KEPT_NODES) break;
    keep.add(el);
  }

  return {
    keep,
    totalElements,
    actionableCount: actionable.length,
    headingCount: keptHeadings.length,
    leafTextCount: keptLeafText.length,
    prunedCount: totalElements - keep.size,
  };
}

/**
 * Yoga layout engine — computes Flexbox X/Y/W/H for every DOM element.
 *
 * Uses hollow's native layout engine (lib/hollow/yoga): TypeScript
 * flexbox layout inside this codebase, no external dependency, no
 * WASM, no async initialisation. See lib/hollow/yoga/NOTICE.md for
 * provenance of the engine it replaced.
 *
 * Maps computed CSS styles → Yoga node properties, builds the parent-child
 * tree, calls calculateLayout(), extracts the coordinate map.
 */

import Yoga from './yoga/index';

// Immediate health check — fails fast on cold start if the package is broken.
try {
  const _probe = Yoga.Node.create();
  _probe.free();
  console.log('[hollow/yoga] loaded synchronously — Node.create functional');
} catch (err) {
  console.error('[hollow/yoga] native layout engine failed to initialise:', err);
  throw err; // surface immediately rather than failing silently later
}

import type { Window } from 'happy-dom';
import { isLayoutElement, isActionable } from './actionable';
import { resolveStyles, resolveStylesCheap, parsePx, hasCSSVariable } from './css-resolver';
import { planPruning, FULL_LAYOUT_MAX_ELEMENTS, type PrunePlan } from './prune';
import { resolveGridLayout } from './grid-resolver';
import type { ComputedStyles, ConfidenceDeduction } from './types';

export interface LayoutBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PrunedLayoutInfo {
  plan: PrunePlan;
  /** Styles actually used per kept element, for the GDG map. */
  styles: Map<Element, ComputedStyles>;
  /** Kept elements whose styles came from the real cascade. */
  realStyleCount: number;
  /** Kept elements laid out from cheap inline-only styles. */
  cheapStyleCount: number;
  /** Kept elements excluded from layout because they are not rendered. */
  hiddenCount: number;
}

export interface YogaResult {
  layoutMap: Map<Element, LayoutBox>;
  deductions: ConfidenceDeduction[];
  pruned?: PrunedLayoutInfo;
}

const VIEWPORT_WIDTH = parseInt(process.env.HOLLOW_VIEWPORT_WIDTH ?? '1280', 10);
const VIEWPORT_HEIGHT = parseInt(process.env.HOLLOW_VIEWPORT_HEIGHT ?? '800', 10);

// ─── Yoga constant helpers ────────────────────────────────────────────────────

function flexDirection(val: string): number {
  switch (val) {
    case 'row': return Yoga.FLEX_DIRECTION_ROW;
    case 'row-reverse': return Yoga.FLEX_DIRECTION_ROW_REVERSE;
    case 'column': return Yoga.FLEX_DIRECTION_COLUMN;
    case 'column-reverse': return Yoga.FLEX_DIRECTION_COLUMN_REVERSE;
    default: return Yoga.FLEX_DIRECTION_ROW;
  }
}

function justifyContent(val: string): number {
  switch (val) {
    case 'flex-start': case 'start': return Yoga.JUSTIFY_FLEX_START;
    case 'center': return Yoga.JUSTIFY_CENTER;
    case 'flex-end': case 'end': return Yoga.JUSTIFY_FLEX_END;
    case 'space-between': return Yoga.JUSTIFY_SPACE_BETWEEN;
    case 'space-around': return Yoga.JUSTIFY_SPACE_AROUND;
    case 'space-evenly': return Yoga.JUSTIFY_SPACE_EVENLY;
    default: return Yoga.JUSTIFY_FLEX_START;
  }
}

function alignItems(val: string): number {
  switch (val) {
    case 'flex-start': case 'start': return Yoga.ALIGN_FLEX_START;
    case 'center': return Yoga.ALIGN_CENTER;
    case 'flex-end': case 'end': return Yoga.ALIGN_FLEX_END;
    case 'stretch': return Yoga.ALIGN_STRETCH;
    case 'baseline': return Yoga.ALIGN_BASELINE;
    default: return Yoga.ALIGN_STRETCH;
  }
}

function alignContent(val: string): number {
  switch (val) {
    case 'flex-start': case 'start': return Yoga.ALIGN_FLEX_START;
    case 'center': return Yoga.ALIGN_CENTER;
    case 'flex-end': case 'end': return Yoga.ALIGN_FLEX_END;
    case 'stretch': return Yoga.ALIGN_STRETCH;
    case 'space-between': return Yoga.ALIGN_SPACE_BETWEEN;
    case 'space-around': return Yoga.ALIGN_SPACE_AROUND;
    default: return Yoga.ALIGN_STRETCH;
  }
}

function flexWrap(val: string): number {
  switch (val) {
    case 'wrap': return Yoga.WRAP_WRAP;
    case 'wrap-reverse': return Yoga.WRAP_WRAP_REVERSE;
    default: return Yoga.WRAP_NO_WRAP;
  }
}

function positionType(val: string): number {
  if (val === 'absolute' || val === 'fixed') return Yoga.POSITION_TYPE_ABSOLUTE;
  return Yoga.POSITION_TYPE_RELATIVE;
}

function overflow(val: string): number {
  switch (val) {
    case 'hidden': return Yoga.OVERFLOW_HIDDEN;
    case 'scroll': return Yoga.OVERFLOW_SCROLL;
    default: return Yoga.OVERFLOW_VISIBLE;
  }
}

// ─── Apply styles to a Yoga node ─────────────────────────────────────────────

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function applyStyles(node: any, styles: ComputedStyles): void {
  node.setPositionType(positionType(styles.position));
  node.setOverflow(overflow(styles.overflow));

  const isFlexContainer = styles.display === 'flex' || styles.display === 'inline-flex';
  if (isFlexContainer) {
    node.setFlexDirection(flexDirection(styles.flexDirection));
    node.setJustifyContent(justifyContent(styles.justifyContent));
    node.setAlignItems(alignItems(styles.alignItems));
    node.setAlignContent(alignContent(styles.alignContent));
    node.setFlexWrap(flexWrap(styles.flexWrap));
  }

  node.setFlexGrow(styles.flexGrow);
  node.setFlexShrink(styles.flexShrink);

  if (styles.flexBasis && styles.flexBasis !== 'auto') {
    const fb = parsePx(styles.flexBasis);
    if (!isNaN(fb) && fb > 0) node.setFlexBasis(fb);
  }

  applyDimension(node, 'width', styles.width);
  applyDimension(node, 'height', styles.height);
  applyDimension(node, 'minWidth', styles.minWidth);
  applyDimension(node, 'maxWidth', styles.maxWidth);
  applyDimension(node, 'minHeight', styles.minHeight);
  applyDimension(node, 'maxHeight', styles.maxHeight);

  node.setMargin(Yoga.EDGE_TOP, styles.marginTop);
  node.setMargin(Yoga.EDGE_RIGHT, styles.marginRight);
  node.setMargin(Yoga.EDGE_BOTTOM, styles.marginBottom);
  node.setMargin(Yoga.EDGE_LEFT, styles.marginLeft);

  node.setPadding(Yoga.EDGE_TOP, styles.paddingTop);
  node.setPadding(Yoga.EDGE_RIGHT, styles.paddingRight);
  node.setPadding(Yoga.EDGE_BOTTOM, styles.paddingBottom);
  node.setPadding(Yoga.EDGE_LEFT, styles.paddingLeft);

  node.setBorder(Yoga.EDGE_TOP, styles.borderTopWidth);
  node.setBorder(Yoga.EDGE_RIGHT, styles.borderRightWidth);
  node.setBorder(Yoga.EDGE_BOTTOM, styles.borderBottomWidth);
  node.setBorder(Yoga.EDGE_LEFT, styles.borderLeftWidth);

  if (styles.position === 'absolute' || styles.position === 'fixed') {
    const top = parsePx(styles.top);
    const left = parsePx(styles.left);
    const right = parsePx(styles.right);
    const bottom = parsePx(styles.bottom);
    if (!isNaN(top) && styles.top !== 'auto') node.setPosition(Yoga.EDGE_TOP, top);
    if (!isNaN(left) && styles.left !== 'auto') node.setPosition(Yoga.EDGE_LEFT, left);
    if (!isNaN(right) && styles.right !== 'auto') node.setPosition(Yoga.EDGE_RIGHT, right);
    if (!isNaN(bottom) && styles.bottom !== 'auto') node.setPosition(Yoga.EDGE_BOTTOM, bottom);
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function applyDimension(node: any, dim: string, value: string): void {
  if (!value || value === 'auto' || value === 'none') return;

  if (value.endsWith('%')) {
    const pct = parseFloat(value);
    if (isNaN(pct)) return;
    switch (dim) {
      case 'width': node.setWidthPercent(pct); break;
      case 'height': node.setHeightPercent(pct); break;
      case 'minWidth': node.setMinWidthPercent(pct); break;
      case 'maxWidth': node.setMaxWidthPercent(pct); break;
      case 'minHeight': node.setMinHeightPercent(pct); break;
      case 'maxHeight': node.setMaxHeightPercent(pct); break;
    }
    return;
  }

  const px = parsePx(value);
  if (isNaN(px) || px === 0) return;

  switch (dim) {
    case 'width': node.setWidth(px); break;
    case 'height': node.setHeight(px); break;
    case 'minWidth': node.setMinWidth(px); break;
    case 'maxWidth': node.setMaxWidth(px); break;
    case 'minHeight': node.setMinHeight(px); break;
    case 'maxHeight': node.setMaxHeight(px); break;
  }
}

// ─── Tree traversal ───────────────────────────────────────────────────────────

interface NodeEntry {
  el: Element;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  yogaNode: any;
  styles: ComputedStyles;
}

// Returns true if the node was inserted into the parent, false if skipped.
// IMPORTANT: callers must only increment their childIndex when this returns
// true — if a skipped child still advances the index, the next sibling's
// insertChild call gets index > parent.getChildCount() and throws, silently
// dropping every sibling that follows.
function buildYogaTree(
  el: Element,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  parentNode: any,
  parentIndex: number,
  win: Window,
  nodeMap: Map<Element, NodeEntry>,
  deductions: ConfidenceDeduction[]
): boolean {
  if (!isLayoutElement(el)) return false;

  let styles: ComputedStyles;
  try {
    styles = resolveStyles(el, win);
  } catch (err) {
    console.warn(`[hollow/yoga] resolveStyles threw for <${el.tagName.toLowerCase()}> — skipping element:`, err instanceof Error ? err.message : err);
    return false;
  }

  if (styles.visibility === 'hidden' || styles.display === 'none') return false;

  // Guard: Node.create() can throw on malformed page content.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let node: any;
  try {
    node = Yoga.Node.create();
  } catch (err) {
    console.warn(`[hollow/yoga] Node.create() failed for <${el.tagName.toLowerCase()}>:`, err);
    return false;
  }

  try {
    applyStyles(node, styles);
  } catch {
    // If Yoga rejects a style value, continue with node defaults
  }

  if (styles.position === 'absolute' || styles.position === 'fixed') {
    deductions.push({
      reason: `${styles.position === 'fixed' ? 'fixed' : 'absolute'} element <${el.tagName.toLowerCase()}>`,
      amount: 0.05,
    });
  }

  if (styles.transform && styles.transform !== 'none' && styles.transform !== '') {
    deductions.push({
      reason: `transform on <${el.tagName.toLowerCase()}>`,
      amount: 0.05,
    });
  }

  const layoutProps = [styles.width, styles.height, styles.flexBasis, styles.gridTemplateColumns];
  for (const prop of layoutProps) {
    if (hasCSSVariable(prop)) {
      deductions.push({ reason: 'unresolved CSS variable affecting layout', amount: 0.03 });
      break;
    }
  }

  try {
    parentNode.insertChild(node, parentIndex);
  } catch (err) {
    console.warn(`[hollow/yoga] insertChild failed for <${el.tagName.toLowerCase()}> at index ${parentIndex}:`, err);
    try { node.free(); } catch { /* ignore */ }
    return false;
  }

  nodeMap.set(el, { el, yogaNode: node, styles });

  const isGridContainer = styles.display === 'grid' || styles.display === 'inline-grid';

  if (!isGridContainer) {
    let childIndex = 0;
    for (const child of Array.from(el.children)) {
      try {
        // Only advance the index when the child was actually inserted.
        if (buildYogaTree(child, node, childIndex, win, nodeMap, deductions)) {
          childIndex++;
        }
      } catch (err) {
        console.warn(`[hollow/yoga] child tree failed for <${child.tagName?.toLowerCase()}>:`, err);
        // continue with remaining siblings; do NOT increment childIndex
      }
    }
  }

  return true;
}

// ─── Extract layout from calculated tree ─────────────────────────────────────

function extractLayouts(
  el: Element,
  parentX: number,
  parentY: number,
  nodeMap: Map<Element, NodeEntry>,
  layoutMap: Map<Element, LayoutBox>
): void {
  const entry = nodeMap.get(el);
  if (!entry) return;

  const computed = entry.yogaNode.getComputedLayout();
  const x = parentX + computed.left;
  const y = parentY + computed.top;

  layoutMap.set(el, { x, y, width: computed.width, height: computed.height });

  const isGridContainer =
    entry.styles.display === 'grid' || entry.styles.display === 'inline-grid';

  if (!isGridContainer) {
    for (const child of Array.from(el.children)) {
      extractLayouts(child, x, y, nodeMap, layoutMap);
    }
  }
}

// ─── Free all Yoga nodes ──────────────────────────────────────────────────────

function freeAll(nodeMap: Map<Element, NodeEntry>): void {
  for (const { yogaNode } of nodeMap.values()) {
    try { yogaNode.free(); } catch { /* ignore */ }
  }
}

// ─── Sub-tree layout (for grid cell descendants) ─────────────────────────────

export function calculateSubtreeLayoutSync(
  el: Element,
  parentBox: LayoutBox,
  win: Window,
  layoutMap: Map<Element, LayoutBox>,
  deductions: ConfidenceDeduction[]
): void {
  const nodeMap = new Map<Element, NodeEntry>();

  const root = Yoga.Node.create();
  root.setWidth(parentBox.width);
  root.setHeight(parentBox.height);
  root.setFlexDirection(Yoga.FLEX_DIRECTION_COLUMN);

  let childIndex = 0;
  for (const child of Array.from(el.children)) {
    if (buildYogaTree(child, root, childIndex, win, nodeMap, deductions)) {
      childIndex++;
    }
  }

  root.calculateLayout(parentBox.width, parentBox.height, Yoga.DIRECTION_LTR);

  for (const child of Array.from(el.children)) {
    extractLayouts(child, parentBox.x, parentBox.y, nodeMap, layoutMap);
  }

  freeAll(nodeMap);
  root.free();
}

// ─── Main entry point ─────────────────────────────────────────────────────────

// Pages above FULL_LAYOUT_MAX_ELEMENTS are pruned before layout: only
// actionable elements, headings, leaf text, and structural ancestors
// enter the Yoga tree, with wrapper chains collapsed by promotion.
// Truly huge pages (more actionable elements than the prune budget)
// keep the structure-only fallback: empty layoutMap, IDs and text only.

/**
 * Time budget for real computed-style resolution inside pruned layout.
 * The first getComputedStyle per element runs the full cascade and can
 * cost milliseconds per element on pages with large inline stylesheets,
 * so real styles are resolved in priority order until the budget is
 * spent; remaining kept elements use cheap inline-only styles.
 */
const PRUNE_STYLE_BUDGET_MS = parseInt(process.env.HOLLOW_PRUNE_STYLE_BUDGET_MS ?? '450', 10);

function styleSignature(el: Element): string {
  // Ancestor classes matter: visibility inherits and descendant
  // selectors key off ancestors, so sharing across different ancestor
  // chains mislabels visible elements as hidden and the reverse.
  const chain: string[] = [];
  let node = el.parentElement;
  while (node && node.tagName.toLowerCase() !== 'body') {
    chain.push(`${node.tagName}.${node.getAttribute('class') ?? ''}`);
    node = node.parentElement;
  }
  return [
    el.tagName,
    el.getAttribute('class') ?? '',
    el.getAttribute('style') ?? '',
    chain.join('>'),
  ].join('|');
}

interface PrunedEntry {
  el: Element;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  yogaNode: any;
  parent: PrunedEntry | null;
}

function calculatePrunedLayoutSync(
  body: Element,
  win: Window,
  plan: PrunePlan
): YogaResult {
  const deductions: ConfidenceDeduction[] = [];
  const styles = new Map<Element, ComputedStyles>();

  // Resolve styles for kept elements in priority order: shallow
  // ancestors first (they frame every descendant coordinate), then
  // actionable elements and headings, then the rest in document order.
  // Identical tag/class/inline/parent signatures share one cascade run.
  const kept = Array.from(plan.keep);
  const depthOf = (el: Element): number => {
    let d = 0;
    let node = el.parentElement;
    while (node && node !== body) { d++; node = node.parentElement; }
    return d;
  };
  const priority = (el: Element): number => {
    const tag = el.tagName.toLowerCase();
    if (depthOf(el) <= 2) return 0;
    if (isActionable(el) || /^h[1-6]$/.test(tag)) return 1;
    return 2;
  };
  const ordered = [...kept].sort((a, b) => priority(a) - priority(b));

  const signatureCache = new Map<string, ComputedStyles>();
  const deadline = Date.now() + PRUNE_STYLE_BUDGET_MS;
  let realStyleCount = 0;
  let cheapStyleCount = 0;
  for (const el of ordered) {
    const sig = styleSignature(el);
    const shared = signatureCache.get(sig);
    if (shared) {
      styles.set(el, shared);
      realStyleCount++;
      continue;
    }
    if (Date.now() < deadline) {
      try {
        const resolved = resolveStyles(el, win);
        signatureCache.set(sig, resolved);
        styles.set(el, resolved);
        realStyleCount++;
        continue;
      } catch { /* fall through to cheap styles */ }
    }
    styles.set(el, resolveStylesCheap(el));
    cheapStyleCount++;
  }

  // Build the Yoga tree over kept elements only. Non-kept elements are
  // transparent: their kept descendants promote to the nearest kept
  // ancestor, preserving document order.
  const root = Yoga.Node.create();
  root.setWidth(VIEWPORT_WIDTH);
  root.setFlexDirection(Yoga.FLEX_DIRECTION_COLUMN);

  const entries = new Map<Element, PrunedEntry>();
  let hiddenCount = 0;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function build(el: Element, parentNode: any, parentEntry: PrunedEntry | null, startIndex: number): number {
    if (!isLayoutElement(el)) return startIndex;
    let index = startIndex;
    if (plan.keep.has(el)) {
      const elStyles = styles.get(el) ?? resolveStylesCheap(el);
      if (elStyles.display === 'none' || elStyles.visibility === 'hidden') {
        // Not rendered: no box. Children still promote so a visible
        // descendant of a hidden wrapper keeps its coordinates, and
        // the GDG map renders this element without fake geometry.
        hiddenCount++;
      } else {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        let node: any;
        try {
          node = Yoga.Node.create();
          applyStyles(node, elStyles);
          parentNode.insertChild(node, index);
        } catch {
          try { node?.free(); } catch { /* ignore */ }
          node = null;
        }
        if (node) {
          const entry: PrunedEntry = { el, yogaNode: node, parent: parentEntry };
          entries.set(el, entry);
          let childIndex = 0;
          for (const child of Array.from(el.children)) {
            childIndex = build(child, node, entry, childIndex);
          }
          return index + 1;
        }
      }
    }
    for (const child of Array.from(el.children)) {
      index = build(child, parentNode, parentEntry, index);
    }
    return index;
  }

  let childIndex = 0;
  for (const child of Array.from(body.children)) {
    childIndex = build(child, root, null, childIndex);
  }

  root.calculateLayout(VIEWPORT_WIDTH, undefined, Yoga.DIRECTION_LTR);

  const layoutMap = new Map<Element, LayoutBox>();
  for (const entry of entries.values()) {
    let x = 0;
    let y = 0;
    let cursor: PrunedEntry | null = entry;
    while (cursor) {
      const computed = cursor.yogaNode.getComputedLayout();
      x += computed.left;
      y += computed.top;
      cursor = cursor.parent;
    }
    const own = entry.yogaNode.getComputedLayout();
    layoutMap.set(entry.el, { x, y, width: own.width, height: own.height });
  }

  for (const entry of entries.values()) {
    try { entry.yogaNode.free(); } catch { /* ignore */ }
  }
  root.free();

  const cheapShare = kept.length ? cheapStyleCount / kept.length : 0;
  deductions.push({
    reason: `pruned layout: ${plan.keep.size} of ${plan.totalElements} elements laid out, coordinates approximate`,
    amount: cheapShare > 0.5 ? 0.08 : 0.04,
  });
  console.log(
    `[hollow/yoga] pruned layout — kept=${plan.keep.size}/${plan.totalElements}` +
    ` mapped=${layoutMap.size} realStyles=${realStyleCount} cheapStyles=${cheapStyleCount} hidden=${hiddenCount}`
  );

  return {
    layoutMap,
    deductions,
    pruned: { plan, styles, realStyleCount, cheapStyleCount, hiddenCount },
  };
}

export function calculateLayoutSync(body: Element, win: Window): YogaResult {
  const nodeMap = new Map<Element, NodeEntry>();
  const deductions: ConfidenceDeduction[] = [];

  // Fast element count guard — querySelectorAll is synchronous and cheap
  const totalElements = body.querySelectorAll('*').length;
  if (totalElements > FULL_LAYOUT_MAX_ELEMENTS) {
    const plan = planPruning(body);
    if (plan) return calculatePrunedLayoutSync(body, win, plan);
    console.log(
      `[hollow/yoga] skipping layout — ${totalElements} elements, too many actionable to prune`
    );
    deductions.push({ reason: `page too large for layout (${totalElements} elements) — structure-only map`, amount: 0.15 });
    return { layoutMap: new Map<Element, LayoutBox>(), deductions };
  }

  const root = Yoga.Node.create();
  root.setWidth(VIEWPORT_WIDTH);
  root.setHeight(VIEWPORT_HEIGHT);
  root.setFlexDirection(Yoga.FLEX_DIRECTION_COLUMN);

  console.log(`[hollow/yoga] VIEWPORT_WIDTH=${VIEWPORT_WIDTH} VIEWPORT_HEIGHT=${VIEWPORT_HEIGHT}`);
  console.log(`[hollow/yoga] root node set to ${VIEWPORT_WIDTH}x${VIEWPORT_HEIGHT}, building tree…`);

  // Log raw CSS of first body child before building tree — tells us whether
  // getComputedStyle is returning real values or empty strings in serverless.
  const firstChild = Array.from(body.children)[0];
  if (firstChild) {
    let rawStyles: ComputedStyles;
    try {
      rawStyles = resolveStyles(firstChild, win);
    } catch {
      rawStyles = { display: 'block', visibility: 'visible', opacity: '1', width: 'auto', height: 'auto', minWidth: '0', maxWidth: 'none', minHeight: '0', maxHeight: 'none', marginTop: 0, marginRight: 0, marginBottom: 0, marginLeft: 0, paddingTop: 0, paddingRight: 0, paddingBottom: 0, paddingLeft: 0, borderTopWidth: 0, borderRightWidth: 0, borderBottomWidth: 0, borderLeftWidth: 0, boxSizing: 'content-box', position: 'static', top: 'auto', left: 'auto', right: 'auto', bottom: 'auto', transform: 'none', overflow: 'visible', flexDirection: 'row', justifyContent: 'flex-start', alignItems: 'stretch', alignContent: 'stretch', flexWrap: 'nowrap', flexGrow: 0, flexShrink: 1, flexBasis: 'auto', order: 0, gridTemplateColumns: 'none', gridTemplateRows: 'none', gridAutoColumns: 'auto', gridAutoRows: 'auto', gridColumn: 'auto', gridRow: 'auto', gap: 'normal', columnGap: 'normal', rowGap: 'normal' };
    }
    console.log(
      `[hollow/yoga] first child <${firstChild.tagName.toLowerCase()}> raw styles:` +
      ` display=${rawStyles.display}` +
      ` width=${rawStyles.width}` +
      ` height=${rawStyles.height}` +
      ` position=${rawStyles.position}` +
      ` flexGrow=${rawStyles.flexGrow}` +
      ` flexShrink=${rawStyles.flexShrink}` +
      ` visibility=${rawStyles.visibility}`
    );
  }

  let childIndex = 0;
  for (const child of Array.from(body.children)) {
    // Only advance childIndex when the node was actually inserted.
    // Skipped nodes (script/style/invisible) must NOT consume an index slot —
    // insertChild(node, index) throws when index > current child count.
    if (buildYogaTree(child, root, childIndex, win, nodeMap, deductions)) {
      childIndex++;
    }
  }

  console.log(`[hollow/yoga] tree built — ${nodeMap.size} nodes, ${root.getChildCount()} direct body children inserted`);

  // Confirm root is sized before we ask Yoga to compute layout.
  console.log(`[hollow/yoga] root before calculateLayout: setWidth=${VIEWPORT_WIDTH} setHeight=${VIEWPORT_HEIGHT} childCount=${root.getChildCount()}`);

  root.calculateLayout(VIEWPORT_WIDTH, VIEWPORT_HEIGHT, Yoga.DIRECTION_LTR);

  const rootComputed = root.getComputedLayout();
  console.log(
    `[hollow/yoga] root after calculateLayout: w=${rootComputed.width} h=${rootComputed.height}` +
    ` (expected ${VIEWPORT_WIDTH}x${VIEWPORT_HEIGHT})`
  );

  if (firstChild) {
    const firstEntry = nodeMap.get(firstChild);
    if (firstEntry) {
      const spot = firstEntry.yogaNode.getComputedLayout();
      console.log(
        `[hollow/yoga] first child <${firstChild.tagName.toLowerCase()}> computed:` +
        ` w=${spot.width} h=${spot.height} x=${spot.left} y=${spot.top}`
      );
    } else {
      console.log(`[hollow/yoga] first child <${firstChild.tagName.toLowerCase()}> not in nodeMap (invisible/skipped)`);
    }
  }

  const layoutMap = new Map<Element, LayoutBox>();
  for (const child of Array.from(body.children)) {
    extractLayouts(child, 0, 0, nodeMap, layoutMap);
  }

  console.log(`[hollow/yoga] layout complete — ${layoutMap.size} elements mapped`);

  freeAll(nodeMap);
  root.free();

  return { layoutMap, deductions };
}

export interface GridLayoutResult {
  gridLayouts: Map<Element, LayoutBox>;
  gridMeta: Map<Element, { col: number; row: number }>;
  gridColCounts: Map<Element, number>;
}

/**
 * CSS Grid pass over a Yoga layout: grid containers' children get
 * boxes from the grid resolver, then their subtrees lay out inside
 * those boxes. Shared by the perceive pipeline and the
 * representation render so both see identical coordinates. Pruned
 * layout skips this (grid containers stack as blocks there, and the
 * pruned deduction already says coordinates are approximate).
 */
export async function applyGridLayout(
  body: Element,
  win: Window,
  layoutMap: Map<Element, LayoutBox>,
  deductions: ConfidenceDeduction[]
): Promise<GridLayoutResult> {
  const gridLayouts = new Map<Element, LayoutBox>();
  const gridMeta = new Map<Element, { col: number; row: number }>();
  const gridColCounts = new Map<Element, number>();
  if (layoutMap.size === 0) return { gridLayouts, gridMeta, gridColCounts };

  function resolveGridContainers(el: Element): void {
    const styles = resolveStyles(el, win);
    const isGrid = styles.display === 'grid' || styles.display === 'inline-grid';
    if (isGrid) {
      const containerBox = layoutMap.get(el);
      if (containerBox) {
        const childStyles = new Map<Element, ComputedStyles>();
        for (const child of Array.from(el.children)) {
          childStyles.set(child, resolveStyles(child, win));
        }
        const { childLayouts, resolvedPlacements, colCount } = resolveGridLayout(
          el, containerBox, styles, childStyles
        );
        gridColCounts.set(el, colCount);
        for (const [child, box] of childLayouts) {
          gridLayouts.set(child, box);
          const placement = resolvedPlacements.get(child);
          if (placement) {
            gridMeta.set(child, { col: placement.colStart, row: placement.rowStart });
          }
        }
      }
    }
    for (const child of Array.from(el.children)) {
      resolveGridContainers(child);
    }
  }

  resolveGridContainers(body);
  for (const [el, box] of gridLayouts) {
    calculateSubtreeLayoutSync(el, box, win, layoutMap, deductions);
  }
  return { gridLayouts, gridMeta, gridColCounts };
}

export async function calculateLayout(body: Element, win: Window): Promise<YogaResult> {
  return calculateLayoutSync(body, win);
}
export const calculateSubtreeLayout = calculateSubtreeLayoutSync;

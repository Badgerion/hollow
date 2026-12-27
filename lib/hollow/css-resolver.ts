/**
 * CSS Resolver — extracts computed styles from DOM elements.
 *
 * Uses happy-dom's getComputedStyle where available, supplemented by
 * direct attribute parsing for reliability. Returns a normalized
 * ComputedStyles object ready to be fed into Yoga or the Grid resolver.
 */

import type { Window } from 'happy-dom';
import type { ComputedStyles } from './types';

// ─── Numeric CSS value parsing ────────────────────────────────────────────────

/**
 * Parse a CSS pixel value. Returns 0 for auto/none/inherit/unresolvable.
 * Em/rem treated at 16px base. Percent returns NaN (caller decides).
 */
export function parsePx(value: string | null | undefined): number {
  if (!value || value === 'auto' || value === 'none' || value === 'inherit' || value === 'initial') {
    return 0;
  }
  const trimmed = value.trim();

  const match = trimmed.match(/^(-?\d+(?:\.\d+)?)(px|em|rem|%|vh|vw|pt|cm|mm)?$/);
  if (!match) return 0;

  const num = parseFloat(match[1]);
  const unit = match[2] ?? 'px';

  switch (unit) {
    case 'px': return num;
    case 'em':
    case 'rem': return num * 16;
    case 'pt': return num * 1.333;
    case '%': return NaN; // signal: percentage — caller uses Yoga percent API
    case 'vh': return num * 8; // viewport 800px / 100
    case 'vw': return num * 12.8; // viewport 1280px / 100
    default: return num;
  }
}

function parseFloat0(value: string | null | undefined): number {
  if (!value) return 0;
  const n = parseFloat(value);
  return isNaN(n) ? 0 : n;
}

// ─── Computed style extraction ────────────────────────────────────────────────

const DEFAULTS: ComputedStyles = {
  display: 'block',
  visibility: 'visible',
  opacity: '1',
  width: 'auto',
  height: 'auto',
  minWidth: '0',
  maxWidth: 'none',
  minHeight: '0',
  maxHeight: 'none',
  marginTop: 0, marginRight: 0, marginBottom: 0, marginLeft: 0,
  paddingTop: 0, paddingRight: 0, paddingBottom: 0, paddingLeft: 0,
  borderTopWidth: 0, borderRightWidth: 0, borderBottomWidth: 0, borderLeftWidth: 0,
  boxSizing: 'content-box',
  position: 'static',
  top: 'auto', left: 'auto', right: 'auto', bottom: 'auto',
  transform: 'none',
  overflow: 'visible',
  flexDirection: 'row',
  justifyContent: 'flex-start',
  alignItems: 'stretch',
  alignContent: 'stretch',
  flexWrap: 'nowrap',
  flexGrow: 0,
  flexShrink: 1,
  flexBasis: 'auto',
  order: 0,
  gridTemplateColumns: 'none',
  gridTemplateRows: 'none',
  gridAutoColumns: 'auto',
  gridAutoRows: 'auto',
  gridColumn: 'auto',
  gridRow: 'auto',
  gap: 'normal',
  columnGap: 'normal',
  rowGap: 'normal',
};

/**
 * Outer guard: catches anything that escapes the inner per-property try/catches.
 * Happy DOM's parseCSSRules can throw from deep within getPropertyValue on
 * partially-initialised or JS-timeout DOM states. Belt-and-suspenders: inner
 * catches handle per-property failures; this catches everything else so the
 * pipeline never crashes on a single bad element.
 */
const styleCache = new WeakMap<Element, ComputedStyles>();

export function resolveStyles(el: Element, win: Window): ComputedStyles {
  const cached = styleCache.get(el);
  if (cached) return cached;
  try {
    const styles = resolveStylesInner(el, win);
    styleCache.set(el, styles);
    return styles;
  } catch (err) {
    console.warn(
      '[hollow/css-resolver] resolveStyles escaped inner catches — returning defaults:',
      err instanceof Error ? err.message : err
    );
    return { ...DEFAULTS };
  }
}

function resolveStylesInner(el: Element, win: Window): ComputedStyles {
  let computed: CSSStyleDeclaration | null = null;

  try {
    computed = win.getComputedStyle(
      el as unknown as Parameters<typeof win.getComputedStyle>[0]
    ) as unknown as CSSStyleDeclaration;
  } catch {
    // Happy DOM may throw on certain element types; fall through to inline
  }

  function get(prop: string): string {
    // Prefer computed style. Happy DOM's parseCSSRules can throw when the DOM
    // is partially-initialised (e.g. after the JS execution timeout fires).
    // On any throw, null out `computed` so all remaining reads in this call
    // fall through to inline style without retrying the broken cascade.
    if (computed) {
      try {
        const val = computed.getPropertyValue(prop);
        if (val && val !== '') return val.trim();
      } catch {
        computed = null;
      }
    }
    // Fall back to inline style
    const el2 = el as unknown as HTMLElement;
    if ('style' in el2) {
      try {
        const val = (el2.style as CSSStyleDeclaration).getPropertyValue(prop);
        if (val && val !== '') return val.trim();
      } catch {
        // ignore
      }
    }
    return '';
  }

  return stylesFromGetter(el, get);
}

function stylesFromGetter(el: Element, get: (prop: string) => string): ComputedStyles {
  const display = get('display') || getDefaultDisplay(el);
  return {
    display,
    visibility: get('visibility') || DEFAULTS.visibility,
    opacity: get('opacity') || DEFAULTS.opacity,

    width: get('width') || DEFAULTS.width,
    height: get('height') || DEFAULTS.height,
    minWidth: get('min-width') || DEFAULTS.minWidth,
    maxWidth: get('max-width') || DEFAULTS.maxWidth,
    minHeight: get('min-height') || DEFAULTS.minHeight,
    maxHeight: get('max-height') || DEFAULTS.maxHeight,

    marginTop: parsePx(get('margin-top')),
    marginRight: parsePx(get('margin-right')),
    marginBottom: parsePx(get('margin-bottom')),
    marginLeft: parsePx(get('margin-left')),

    paddingTop: parsePx(get('padding-top')),
    paddingRight: parsePx(get('padding-right')),
    paddingBottom: parsePx(get('padding-bottom')),
    paddingLeft: parsePx(get('padding-left')),

    borderTopWidth: parsePx(get('border-top-width')),
    borderRightWidth: parsePx(get('border-right-width')),
    borderBottomWidth: parsePx(get('border-bottom-width')),
    borderLeftWidth: parsePx(get('border-left-width')),

    boxSizing: get('box-sizing') || DEFAULTS.boxSizing,
    position: get('position') || DEFAULTS.position,
    top: get('top') || DEFAULTS.top,
    left: get('left') || DEFAULTS.left,
    right: get('right') || DEFAULTS.right,
    bottom: get('bottom') || DEFAULTS.bottom,
    transform: get('transform') || DEFAULTS.transform,
    overflow: get('overflow') || DEFAULTS.overflow,

    // Flexbox
    flexDirection: get('flex-direction') || DEFAULTS.flexDirection,
    justifyContent: get('justify-content') || DEFAULTS.justifyContent,
    alignItems: get('align-items') || DEFAULTS.alignItems,
    alignContent: get('align-content') || DEFAULTS.alignContent,
    flexWrap: get('flex-wrap') || DEFAULTS.flexWrap,
    flexGrow: parseFloat0(get('flex-grow')),
    flexShrink: parseFloat0(get('flex-shrink') || '1'),
    flexBasis: get('flex-basis') || DEFAULTS.flexBasis,
    order: parseFloat0(get('order')),

    // Grid
    gridTemplateColumns: get('grid-template-columns') || DEFAULTS.gridTemplateColumns,
    gridTemplateRows: get('grid-template-rows') || DEFAULTS.gridTemplateRows,
    gridAutoColumns: get('grid-auto-columns') || DEFAULTS.gridAutoColumns,
    gridAutoRows: get('grid-auto-rows') || DEFAULTS.gridAutoRows,
    gridColumn: get('grid-column') || DEFAULTS.gridColumn,
    gridRow: get('grid-row') || DEFAULTS.gridRow,
    gap: get('gap') || DEFAULTS.gap,
    columnGap: get('column-gap') || DEFAULTS.columnGap,
    rowGap: get('row-gap') || DEFAULTS.rowGap,

    color: get('color') || undefined,
    backgroundColor: get('background-color') || undefined,
    fontSize: get('font-size') || undefined,
    fontWeight: get('font-weight') || undefined,
    borderColor: get('border-top-color') || get('border-color') || undefined,
  };
}

/** HTML elements with non-block default display values */
function getDefaultDisplay(el: Element): string {
  const tag = el.tagName.toLowerCase();
  const inlineTags = new Set([
    'span', 'a', 'strong', 'em', 'b', 'i', 'u', 's', 'small',
    'abbr', 'cite', 'code', 'kbd', 'mark', 'q', 'samp', 'sub',
    'sup', 'time', 'var', 'label', 'button',
  ]);
  const inlineBlockTags = new Set(['img', 'input', 'textarea', 'select', 'button']);
  const flexTags = new Set(['nav', 'header', 'footer', 'main']);
  const tableTags = new Set(['table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td']);

  if (inlineTags.has(tag)) return 'inline';
  if (inlineBlockTags.has(tag)) return 'inline-block';
  if (flexTags.has(tag)) return 'block'; // default; CSS may override
  if (tableTags.has(tag)) return 'table';
  return 'block';
}

/** Return true if CSS variables are present in a value (unresolved in happy-dom) */
export function hasCSSVariable(value: string): boolean {
  return value.includes('var(--');
}

/**
 * Cheap styles for pruned layout: inline style attribute plus defaults,
 * never the computed-style cascade. The first getComputedStyle per
 * element is the dominant cost on heavy pages, so pruned mode resolves
 * real styles only inside a time budget and falls back to this for the
 * remaining kept elements. Coordinates from cheap styles are estimates
 * and the confidence deduction says so.
 */
export function resolveStylesCheap(el: Element): ComputedStyles {
  // Parse the style attribute text directly: reading it back through
  // the CSSOM costs a getPropertyValue call per property per element,
  // which adds up across hundreds of kept elements.
  const attr = el.getAttribute('style') ?? '';
  const decls = new Map<string, string>();
  if (attr) {
    for (const part of attr.split(';')) {
      const colon = part.indexOf(':');
      if (colon <= 0) continue;
      decls.set(part.slice(0, colon).trim().toLowerCase(), part.slice(colon + 1).trim());
    }
  }
  function get(prop: string): string {
    return decls.get(prop) ?? '';
  }
  const styles = stylesFromGetter(el, get);
  // Width and height attributes carry real geometry for replaced
  // elements even when no stylesheet was consulted.
  if (styles.width === 'auto') {
    const w = el.getAttribute('width');
    if (w && /^\d+(\.\d+)?$/.test(w)) styles.width = `${w}px`;
  }
  if (styles.height === 'auto') {
    const h = el.getAttribute('height');
    if (h && /^\d+(\.\d+)?$/.test(h)) styles.height = `${h}px`;
  }
  return styles;
}

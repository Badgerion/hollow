/**
 * Agent screenshot: a representation render, not browser pixels.
 *
 * Hollow never runs a browser, so there is no framebuffer to capture.
 * What it can do is draw its own representation: the pruned layout
 * boxes, page colors, text, and element ID badges matching the GDG
 * map, rasterized server-side into a PNG a vision agent can look at
 * when the map alone is ambiguous (overlap, modals, visual grouping).
 * The map stays primary; this is an optional second view, labeled
 * as a render in the image header, PNG metadata, and HTTP headers.
 *
 * Source of truth is the tab checkpoint: the stored post-JS HTML is
 * re-laid-out with JavaScript evaluation off, so rendering a
 * screenshot never re-runs page scripts, never fetches the page,
 * and never bumps stateVersion. Images are labeled placeholders,
 * canvas/video/iframe regions are hatched opaque, and no external
 * resource is fetched for pixels (stylesheets load under the same
 * rules as perceive, through the SSRF-guarded subresource path).
 * Results cache by tab + stateVersion + render options.
 */

import { buildDOM, getVisibleText } from './dom';
import { calculateLayout, applyGridLayout } from './yoga-layout';
import { generateGDGSpatial } from './gdg-spatial';
import { resolveStyles } from './css-resolver';
import { loadSession, assertExpectedVersion } from './session';
import { RasterCanvas, encodePng, textWidth, rgba, type Rgba } from './raster';
import type { Profile, Tab } from './browser';
import type { ComputedStyles, ElementLayout } from './types';

const VIEWPORT_WIDTH = parseInt(process.env.HOLLOW_VIEWPORT_WIDTH ?? '1280', 10);
const VIEWPORT_HEIGHT = parseInt(process.env.HOLLOW_VIEWPORT_HEIGHT ?? '800', 10);
const HEADER_H = 46;
const FOOTER_H = 22;
const MAX_FULL_PAGE_H = 4000;
const MAX_OUTPUT_WIDTH = 1600;
const MIN_OUTPUT_WIDTH = 320;

export interface ScreenshotOptions {
  /** Render the whole page height (capped) instead of the viewport crop. */
  fullPage?: boolean;
  /** Output width in px, 320 to 1600. Default: layout viewport width. */
  width?: number;
  /** Element ID badges and actionable outlines. Default true. */
  labels?: boolean;
  /** Refuse to render a checkpoint newer than the one the agent saw. */
  expectedVersion?: number;
}

export interface ScreenshotResult {
  png: Buffer;
  width: number;
  height: number;
  stateVersion: number;
  url: string;
  tier: string;
  renderKind: 'spatial' | 'pruned' | 'structure-only';
  actionableCount: number;
  badgesDrawn: number;
  elementIdsDrawn: number[];
  /** Boxes whose height/width was estimated (layout gave zero). */
  estimatedBoxes: number;
  truncated: boolean;
  cacheHit: boolean;
  /** Set when the last perceive tier numbers elements differently. */
  idWarning?: string;
}

// ─── Color parsing ───────────────────────────────────────────────────────────

const NAMED: Record<string, [number, number, number]> = {
  black: [0, 0, 0], white: [255, 255, 255], red: [255, 0, 0],
  green: [0, 128, 0], blue: [0, 0, 255], yellow: [255, 255, 0],
  orange: [255, 165, 0], purple: [128, 0, 128], pink: [255, 192, 203],
  brown: [165, 42, 42], gray: [128, 128, 128], grey: [128, 128, 128],
  silver: [192, 192, 192], maroon: [128, 0, 0], olive: [128, 128, 0],
  lime: [0, 255, 0], aqua: [0, 255, 255], teal: [0, 128, 128],
  navy: [0, 0, 128], fuchsia: [255, 0, 255],
};

export function parseColor(value: string | undefined | null): Rgba | null {
  if (!value) return null;
  const v = value.trim().toLowerCase();
  if (!v || v === 'transparent' || v === 'none' || v === 'inherit' ||
      v === 'initial' || v === 'currentcolor' || v.includes('var(')) return null;
  const named = NAMED[v];
  if (named) return rgba(named[0], named[1], named[2]);
  const hex = /^#([0-9a-f]{3,8})$/.exec(v);
  if (hex) {
    const h = hex[1];
    if (h.length === 3 || h.length === 4) {
      return rgba(
        parseInt(h[0] + h[0], 16), parseInt(h[1] + h[1], 16),
        parseInt(h[2] + h[2], 16),
        h.length === 4 ? parseInt(h[3] + h[3], 16) : 255,
      );
    }
    if (h.length === 6 || h.length === 8) {
      return rgba(
        parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16),
        parseInt(h.slice(4, 6), 16),
        h.length === 8 ? parseInt(h.slice(6, 8), 16) : 255,
      );
    }
    return null;
  }
  const fn = /^rgba?\(([^)]+)\)$/.exec(v);
  if (fn) {
    const parts = fn[1].split(/[\s,/]+/).filter(Boolean);
    if (parts.length < 3) return null;
    const chan = (s: string) => s.endsWith('%')
      ? Math.round(parseFloat(s) * 2.55)
      : Math.round(parseFloat(s));
    const r = chan(parts[0]);
    const g = chan(parts[1]);
    const b = chan(parts[2]);
    if ([r, g, b].some(n => Number.isNaN(n))) return null;
    let a = 255;
    if (parts[3] !== undefined) {
      const raw = parseFloat(parts[3]);
      if (!Number.isNaN(raw)) a = Math.round((parts[3].endsWith('%') ? raw / 100 : raw) * 255);
    }
    return rgba(
      Math.max(0, Math.min(255, r)), Math.max(0, Math.min(255, g)),
      Math.max(0, Math.min(255, b)), Math.max(0, Math.min(255, a)),
    );
  }
  return null;
}

function luminance(c: Rgba): number {
  return (0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b) / 255;
}

// ─── Cache, keyed by checkpoint version ──────────────────────────────────────

interface CacheEntry { result: ScreenshotResult; bytes: number }
const cache = new Map<string, CacheEntry>();
let cacheBytes = 0;
const CACHE_MAX_ENTRIES = 24;
const CACHE_MAX_BYTES = 32 * 1024 * 1024;

function cacheGet(key: string): ScreenshotResult | null {
  const entry = cache.get(key);
  if (!entry) return null;
  cache.delete(key);
  cache.set(key, entry); // refresh recency
  return { ...entry.result, cacheHit: true };
}

function cacheSet(key: string, result: ScreenshotResult): void {
  const bytes = result.png.length;
  if (bytes > CACHE_MAX_BYTES) return;
  const prior = cache.get(key);
  if (prior) cacheBytes -= prior.bytes;
  cache.set(key, { result, bytes });
  cacheBytes += bytes;
  while (cache.size > CACHE_MAX_ENTRIES || cacheBytes > CACHE_MAX_BYTES) {
    const oldest = cache.keys().next().value as string;
    const entry = cache.get(oldest);
    if (!entry) break;
    cacheBytes -= entry.bytes;
    cache.delete(oldest);
  }
}

// ─── Render ──────────────────────────────────────────────────────────────────

interface FlatNode {
  node: ElementLayout;
  el: Element | null;
  depth: number;
  order: number;
  overlay: boolean;
  fixed: boolean;
  /**
   * Effective render geometry. Yoga has no intrinsic text height,
   * so auto-height headings and paragraphs lay out at height 0 with
   * siblings stacked on the same y. The render estimates text
   * height and reflows collapsed siblings downward so the image is
   * readable; the map coordinates stay untouched and the header
   * says when estimation happened.
   */
  effX: number;
  effY: number;
  effW: number;
  effH: number;
  estimated: boolean;
}

const OPAQUE_TAGS = new Set(['canvas', 'video', 'iframe', 'embed', 'object']);
const FULL_TEXT_TAGS = new Set([
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'li', 'td', 'th', 'label',
  'figcaption', 'blockquote', 'dt', 'dd', 'button', 'a', 'option',
]);
const LANDMARK_TAGS = new Set([
  'header', 'nav', 'main', 'footer', 'aside', 'section', 'article',
  'form', 'table', 'ul', 'ol', 'dialog',
]);


/** Text length covered by actionable descendants (no double count). */
function actionableTextLength(node: ElementLayout): number {
  let total = 0;
  const walk = (n: ElementLayout) => {
    for (const child of n.children) {
      if (child.isActionable && child.id !== null) {
        total += (child.text ?? '').replace(/\s+/g, ' ').trim().length;
      } else {
        walk(child);
      }
    }
  };
  walk(node);
  return total;
}

/**
 * A full-text container (td, li, p) whose words mostly belong to
 * actionable descendants must not draw the text itself: it would
 * land at the container position, swallow the links, and lose the
 * badge gutter. The actionable descendants draw their own labels.
 */
function containerTextIsActionable(node: ElementLayout, fullText: string): boolean {
  if (node.isActionable) return false;
  const len = fullText.replace(/\s+/g, ' ').trim().length;
  return len > 0 && actionableTextLength(node) >= len * 0.6;
}

function flatten(roots: ElementLayout[]): FlatNode[] {
  const out: FlatNode[] = [];
  let order = 0;
  const walk = (node: ElementLayout, depth: number, overlay: boolean, fixed: boolean) => {
    const el = (node.element as Element | undefined) ?? null;
    const role = el?.getAttribute?.('role') ?? '';
    const isOverlay = overlay || node.isFixed || node.isAbsolute ||
      node.tag === 'dialog' || role === 'dialog' || role === 'alertdialog';
    const isFixed = fixed || node.isFixed;
    out.push({ node, el, depth, order: order++, overlay: isOverlay, fixed: isFixed, effX: node.x, effY: node.y, effW: node.width, effH: node.height, estimated: false });
    for (const child of node.children) walk(child, depth + 1, isOverlay, isFixed);
  };
  for (const root of roots) walk(root, 0, false, false);
  return out;
}

function wrapText(text: string, maxWidth: number, scale: number): string[] {
  const lines: string[] = [];
  for (const paragraph of text.split('\n')) {
    const words = paragraph.split(/\s+/).filter(Boolean);
    if (words.length === 0) continue;
    let line = '';
    for (const word of words) {
      const candidate = line ? `${line} ${word}` : word;
      if (textWidth(candidate, scale) <= maxWidth || !line) {
        // Hard-truncate a single word wider than the box.
        line = textWidth(candidate, scale) <= maxWidth
          ? candidate
          : candidate.slice(0, Math.max(1, Math.floor(maxWidth / (6 * scale))));
      } else {
        lines.push(line);
        line = word;
      }
    }
    if (line) lines.push(line);
  }
  return lines;
}

function truncateToWidth(text: string, maxWidth: number, scale: number): string {
  if (textWidth(text, scale) <= maxWidth) return text;
  const maxChars = Math.max(0, Math.floor(maxWidth / (6 * scale)) - 3);
  return text.slice(0, maxChars) + '...';
}

interface RenderArgs {
  roots: ElementLayout[];
  elements: Map<number, ElementLayout>;
  structureOnly: boolean;
  pruned: boolean;
  stylesFor: (el: Element) => ComputedStyles | undefined;
  pageBackground: Rgba;
  url: string;
  title: string;
  stateVersion: number;
  tier: string;
  scroll: { x: number; y: number };
  viewportHeight: number;
  fullPage: boolean;
  outWidth: number;
  labels: boolean;
}

function renderRepresentation(args: RenderArgs): Omit<ScreenshotResult, 'cacheHit'> {
  const scale = args.outWidth / VIEWPORT_WIDTH;
  const flat = flatten(args.roots);
  const flatByNode = new Map<ElementLayout, FlatNode>(flat.map(f => [f.node, f]));
  let estimatedBoxes = 0;
  if (!args.structureOnly) {
    for (const f of flat) {
      const { node, el } = f;
      if (!node.hasLayout) continue;
      const attrW = parseFloat(el?.getAttribute?.('width') ?? '') || 0;
      const attrH = parseFloat(el?.getAttribute?.('height') ?? '') || 0;
      if (f.effW <= 0 && attrW > 0) { f.effW = attrW; f.estimated = true; }
      if ((node.tag === 'img' || OPAQUE_TAGS.has(node.tag)) &&
          attrW > 0 && f.effW > attrW * 1.5) {
        f.effW = attrW;
        f.estimated = true;
      }
      if (f.effH <= 0 && attrH > 0) { f.effH = attrH; f.estimated = true; }
      const styles = el ? args.stylesFor(el) : undefined;
      const fontPx = parseFloat(styles?.fontSize ?? '') || 16;
      const fs = Math.max(1, Math.min(4, Math.round((fontPx * scale) / 9)));
      let text = '';
      if (node.tag === 'input') text = node.value || node.placeholder || node.name || '';
      else if (FULL_TEXT_TAGS.has(node.tag) && el) {
        text = getVisibleText(el, true) || node.text;
        if (containerTextIsActionable(node, text)) text = '';
      }
      else text = node.text;
      text = text.replace(/\s+/g, ' ').trim();
      if (f.effW <= 0 && (text || node.isActionable)) {
        f.effW = Math.min(VIEWPORT_WIDTH - node.x,
          Math.max(48, textWidth(text, fs) / scale + 24));
        f.estimated = true;
      }
      if (text && f.effW > 0 && (FULL_TEXT_TAGS.has(node.tag) || node.isActionable)) {
        const wrapped = wrapText(text, f.effW * scale - 8, fs).length;
        const lines = Math.min(wrapped, node.isActionable ? 6 : 12);
        const needed = (lines * 9 * fs + 4) / scale;
        if (f.effH < needed) {
          f.effH = needed;
          f.estimated = true;
        }
      }
      if (f.effH <= 0 && (node.isActionable || node.tag === 'img' || OPAQUE_TAGS.has(node.tag))) {
        f.effH = node.tag === 'img' || OPAQUE_TAGS.has(node.tag) ? 90 : 28;
        f.estimated = true;
      }
      if (f.estimated) estimatedBoxes++;
    }
    // Reflow for legibility: pruned layout often gives rows tiny or
    // zero heights with siblings stacked on the same y. In-flow
    // siblings whose x ranges overlap are pushed below the previous
    // sibling subtree extent; side-by-side siblings (disjoint x)
    // keep their positions. Absolute/fixed overlays never move.
    // Map coordinates stay untouched; the header labels the render
    // as reflowed when this changes anything.
    const isPositioned = (f: FlatNode): boolean => {
      if (f.fixed) return true;
      const pos = f.el ? args.stylesFor(f.el)?.position : undefined;
      return pos === 'absolute' || pos === 'fixed';
    };
    const reflowChildren = (node: ElementLayout, inheritedShift: number): number => {
      let extent = -Infinity;
      const placed: { x: number; w: number; bottom: number }[] = [];
      for (const child of node.children) {
        const f = flatByNode.get(child);
        if (!f) continue;
        let shift = inheritedShift;
        if (!isPositioned(f) && f.effW > 0) {
          for (const p of placed) {
            const overlap = Math.min(f.effX + f.effW, p.x + p.w) -
              Math.max(f.effX, p.x);
            if (overlap > Math.min(f.effW, p.w) * 0.5) {
              shift = Math.max(shift, p.bottom - child.y);
            }
          }
        }
        f.effY = child.y + shift;
        const childExtent = reflowChildren(child, shift);
        const bottom = Math.max(f.effY + f.effH, childExtent);
        // Place by subtree extent, not own height: table rows and
        // other containers often lay out at height 0 while their
        // descendants occupy real space.
        if (!isPositioned(f) && f.effW > 0 && bottom > f.effY) {
          placed.push({ x: f.effX, w: f.effW, bottom });
        }
        extent = Math.max(extent, bottom);
      }
      return extent;
    };
    const rootNode = {
      children: args.roots,
    } as unknown as ElementLayout;
    reflowChildren(rootNode, 0);
    estimatedBoxes = flat.filter(f =>
      f.effY !== f.node.y || f.effH !== f.node.height ||
      f.effW !== f.node.width).length;
  }
  const boxed = flat.filter(f => f.node.hasLayout && f.effW > 0 && f.effH > 0);
  const contentHeight = boxed.reduce((m, f) => Math.max(m, f.effY + f.effH), 0);
  const cropX = args.fullPage ? 0 : args.scroll.x;
  const cropY = args.fullPage ? 0 : args.scroll.y;
  const pageH = args.fullPage
    ? Math.min(Math.max(contentHeight, 1), MAX_FULL_PAGE_H)
    : args.viewportHeight;
  const truncated = args.fullPage && contentHeight > MAX_FULL_PAGE_H;
  const outH = HEADER_H + Math.round(pageH * scale) + (truncated ? FOOTER_H : 0);
  const canvas = new RasterCanvas(args.outWidth, outH, args.pageBackground);
  const darkPage = luminance(args.pageBackground) < 0.4;
  const toX = (x: number) => (x - cropX) * scale;
  const toY = (y: number, fixed: boolean) =>
    HEADER_H + ((fixed && !args.fullPage ? y : y - cropY) * scale);
  const inCrop = (f: FlatNode) => {
    const y = f.fixed && !args.fullPage ? f.effY : f.effY - cropY;
    return y + f.effH > 0 && y < pageH &&
      f.effX + f.effW > cropX && f.effX < cropX + VIEWPORT_WIDTH;
  };

  const drawBox = (f: FlatNode) => {
    const { node, el } = f;
    const x = toX(f.effX);
    const y = toY(f.effY, f.fixed);
    const w = f.effW * scale;
    const h = f.effH * scale;
    const styles = el ? args.stylesFor(el) : undefined;
    const bg = parseColor(styles?.backgroundColor);
    if (bg && bg.a > 0) canvas.fillRect(x, y, w, h, bg);

    if (node.tag === 'img' || OPAQUE_TAGS.has(node.tag)) {
      const hatch = darkPage ? rgba(255, 255, 255, 70) : rgba(0, 0, 0, 55);
      canvas.fillRect(x, y, w, h, darkPage ? rgba(255, 255, 255, 22) : rgba(0, 0, 0, 16));
      canvas.hatchRect(x, y, w, h, hatch, 10);
      canvas.strokeRect(x, y, w, h, darkPage ? rgba(255, 255, 255, 120) : rgba(0, 0, 0, 110));
      const alt = el?.getAttribute?.('alt')?.trim();
      const label = node.tag === 'img'
        ? `IMG${alt ? `: ${alt}` : ''}`
        : `${node.tag.toUpperCase()} (opaque)`;
      const fs = w > 240 && h > 44 ? 2 : 1;
      if (w > 34 && h > 12) {
        canvas.drawText(
          x + 4, y + 4,
          truncateToWidth(label, w - 8, fs), fs,
          darkPage ? rgba(235, 235, 235) : rgba(40, 40, 40),
        );
      }
      return;
    }

    const borderW = Math.max(
      styles?.borderTopWidth ?? 0, styles?.borderRightWidth ?? 0,
      styles?.borderBottomWidth ?? 0, styles?.borderLeftWidth ?? 0,
    );
    const fieldLike = ['input', 'select', 'textarea', 'button'].includes(node.tag);
    if (borderW > 0 || fieldLike) {
      const border = parseColor(styles?.borderColor) ??
        (darkPage ? rgba(200, 200, 200) : rgba(130, 130, 130));
      canvas.strokeRect(x, y, w, h, border, Math.max(1, Math.round(borderW * scale)));
      if (fieldLike && !bg) {
        canvas.fillRect(x + 1, y + 1, Math.max(0, w - 2), Math.max(0, h - 2),
          node.tag === 'button'
            ? (darkPage ? rgba(70, 70, 70) : rgba(238, 238, 238))
            : (darkPage ? rgba(30, 30, 30) : rgba(255, 255, 255)));
      }
    } else if (!bg && LANDMARK_TAGS.has(node.tag) && w > 40 && h > 20) {
      canvas.strokeRect(x, y, w, h, darkPage ? rgba(255, 255, 255, 34) : rgba(0, 0, 0, 30));
    } else if (!bg && w > 60 && h > 30) {
      canvas.strokeRect(x, y, w, h, darkPage ? rgba(255, 255, 255, 16) : rgba(0, 0, 0, 14));
    }
  };

  const coveredText = new Set<FlatNode>();
  const drawText = (f: FlatNode) => {
    if (coveredText.has(f)) return;
    const { node, el } = f;
    if (node.tag === 'img' || OPAQUE_TAGS.has(node.tag)) return;
    const x = toX(f.effX);
    const y = toY(f.effY, f.fixed);
    const w = f.effW * scale;
    const h = f.effH * scale;
    if (w < 14 || h < 9) return;
    const styles = el ? args.stylesFor(el) : undefined;
    const fontPx = parseFloat(styles?.fontSize ?? '') || 16;
    const fs = Math.max(1, Math.min(4, Math.round((fontPx * scale) / 9)));
    const bold = /bold|[6-9]00/.test(styles?.fontWeight ?? '') ||
      /^h[1-6]$/.test(node.tag) || node.tag === 'strong' || node.tag === 'b';
    let color = parseColor(styles?.color);
    if (!color || color.a === 0) {
      color = node.tag === 'a'
        ? (darkPage ? rgba(130, 180, 255) : rgba(6, 69, 173))
        : (darkPage ? rgba(235, 235, 235) : rgba(17, 17, 17));
    }

    // Checkbox and radio: draw the control, not a text label.
    if (node.tag === 'input' && (node.inputType === 'checkbox' || node.inputType === 'radio')) {
      const size = Math.min(w, h, 18 * scale + 6);
      const bx = x + Math.max(0, (w - size) / 2);
      const by = y + Math.max(0, (h - size) / 2);
      canvas.strokeRect(bx, by, size, size, color, Math.max(1, Math.round(scale)));
      const checked = el
        ? ((el as unknown as { checked?: boolean }).checked ?? el.hasAttribute('checked'))
        : false;
      if (checked) {
        canvas.fillRect(bx + size * 0.22, by + size * 0.22, size * 0.56, size * 0.56,
          rgba(24, 102, 214));
      }
      return;
    }

    let text = '';
    if (node.tag === 'input') {
      text = node.inputType === 'password'
        ? (node.value ? '********' : (node.placeholder ?? ''))
        : (node.value || node.placeholder || node.name || '');
      if (node.inputType === 'file' && !text) text = 'file input';
      if ((node.inputType === 'submit' || node.inputType === 'button') && !text) {
        text = el?.getAttribute?.('value') ?? node.text;
      }
    } else if (node.tag === 'textarea' || node.tag === 'select') {
      text = node.value || node.placeholder || node.text;
    } else if (FULL_TEXT_TAGS.has(node.tag) && el) {
      text = getVisibleText(el, true) || node.text;
      if (containerTextIsActionable(node, text)) return;
      // Descendants of a full-text node would repeat the same words.
      const mark = (n: ElementLayout) => {
        for (const child of n.children) {
          const cf = flatByNode.get(child);
          if (cf) coveredText.add(cf);
          mark(child);
        }
      };
      mark(node);
    } else {
      text = node.text;
    }
    text = text.replace(/\s+/g, ' ').trim();
    if (!text) return;

    let padX = Math.min(8, Math.max(2, w * 0.04));
    if (args.labels && node.isActionable && node.id !== null) {
      // Reserve a gutter so the ID badge never covers the label.
      padX = Math.max(padX, textWidth(String(node.id), 1) + 12);
    }
    const lines = wrapText(text, w - padX * 2, fs);
    const lineH = 9 * fs;
    const maxLines = Math.max(1, Math.floor((h - 2) / lineH));
    const shown = lines.slice(0, maxLines);
    if (lines.length > maxLines && shown.length > 0) {
      shown[shown.length - 1] = truncateToWidth(
        shown[shown.length - 1] + '...', w - padX * 2, fs);
    }
    // Single-line controls center vertically; blocks start at top.
    const singleLine = shown.length === 1 && h <= lineH * 2.2;
    let ty = singleLine ? y + (h - 7 * fs) / 2 : y + 2;
    for (const line of shown) {
      if (ty + 7 * fs > HEADER_H + pageH * scale + 1) break;
      canvas.drawText(x + padX, ty, line, fs, color, bold);
      ty += lineH;
    }
  };

  const elementIdsDrawn: number[] = [];
  if (args.structureOnly) {
    // No coordinates exist for this page. Render the actionable list
    // in ID order and say so, instead of inventing geometry.
    const rowH = 20;
    const maxRows = Math.floor((pageH * scale) / rowH);
    const items = [...args.elements.values()].sort((a, b) => (a.id ?? 0) - (b.id ?? 0));
    items.slice(0, maxRows).forEach((node, i) => {
      const y = HEADER_H + i * rowH;
      if (i % 2 === 0) {
        canvas.fillRect(0, y, args.outWidth, rowH,
          darkPage ? rgba(255, 255, 255, 14) : rgba(0, 0, 0, 10));
      }
      if (args.labels && node.id !== null) {
        const badge = String(node.id);
        const bw = textWidth(badge, 1) + 8;
        canvas.fillRect(6, y + 3, bw, 14, rgba(24, 102, 214));
        canvas.drawText(10, y + 6, badge, 1, rgba(255, 255, 255), true);
        elementIdsDrawn.push(node.id);
      }
      const label = `${node.tag}${node.inputType ? `:${node.inputType}` : ''} ${node.text}`.trim();
      canvas.drawText(64, y + 6, truncateToWidth(label, args.outWidth - 72, 1),
        1, darkPage ? rgba(235, 235, 235) : rgba(17, 17, 17));
    });
    if (items.length > maxRows) {
      canvas.drawText(6, HEADER_H + maxRows * rowH + 4,
        `... ${items.length - maxRows} more actionable elements, see the map`, 1,
        darkPage ? rgba(200, 200, 200) : rgba(90, 90, 90));
    }
  } else {
    const visible = boxed.filter(inCrop);
    const byDepthOrder = (a: FlatNode, b: FlatNode) =>
      a.depth - b.depth || a.order - b.order;
    // Backgrounds and borders first, parents under children, normal
    // flow before overlay (absolute/fixed/dialog) subtrees.
    for (const f of visible.filter(f => !f.overlay).sort(byDepthOrder)) drawBox(f);
    for (const f of visible.filter(f => f.overlay).sort(byDepthOrder)) drawBox(f);
    for (const f of visible.filter(f => !f.overlay).sort((a, b) => a.order - b.order)) drawText(f);
    for (const f of visible.filter(f => f.overlay).sort((a, b) => a.order - b.order)) drawText(f);

    if (args.labels) {
      const badgeColor = (node: ElementLayout): Rgba => {
        if (node.actionType === 'fill') return rgba(180, 83, 9);
        if (node.actionType === 'select') return rgba(109, 40, 217);
        return rgba(24, 102, 214);
      };
      for (const f of visible) {
        const { node } = f;
        if (!node.isActionable || node.id === null) continue;
        const x = toX(f.effX);
        const y = toY(f.effY, f.fixed);
        const w = f.effW * scale;
        const h = f.effH * scale;
        const color = badgeColor(node);
        canvas.strokeRect(x, y, w, h, rgba(color.r, color.g, color.b, 170),
          Math.max(1, Math.round(scale)));
        const badge = String(node.id);
        const bw = textWidth(badge, 1) + 8;
        const bh = 14;
        const bx = Math.max(0, Math.min(args.outWidth - bw, x));
        const by = Math.max(HEADER_H, Math.min(outH - bh, y));
        canvas.fillRect(bx, by, bw, bh, color);
        canvas.drawText(bx + 4, by + 3, badge, 1, rgba(255, 255, 255), true);
        elementIdsDrawn.push(node.id);
      }
    }
  }

  // Header strip: the honesty label lives inside the image.
  canvas.fillRect(0, 0, args.outWidth, HEADER_H, rgba(13, 17, 23));
  canvas.fillRect(0, HEADER_H - 2, args.outWidth, 2, rgba(24, 102, 214));
  const titleScale = args.outWidth >= 640 ? 2 : 1;
  canvas.drawText(8, 5, 'HOLLOW REPRESENTATION RENDER', titleScale, rgba(255, 255, 255), true);
  const right = 'not browser pixels';
  canvas.drawText(args.outWidth - textWidth(right, 1) - 8, 8, right, 1, rgba(160, 175, 195));
  const kind = (args.structureOnly
    ? 'structure-only list, no coordinates'
    : args.pruned
      ? 'pruned layout, coordinates approximate'
      : 'spatial layout') +
    (estimatedBoxes > 0 ? ', reflowed for legibility' : '');
  const sub = `${args.url}  v${args.stateVersion}  tier:${args.tier}  ${kind}` +
    (args.fullPage ? '  full page' : `  viewport y:${cropY}`);
  canvas.drawText(8, HEADER_H - 13, truncateToWidth(sub, args.outWidth - 16, 1),
    1, rgba(160, 175, 195));

  if (truncated) {
    canvas.fillRect(0, outH - FOOTER_H, args.outWidth, FOOTER_H, rgba(13, 17, 23));
    canvas.drawText(8, outH - FOOTER_H + 7,
      `page truncated at ${MAX_FULL_PAGE_H}px of ${Math.round(contentHeight)}px, use viewport crops`,
      1, rgba(255, 200, 120));
  }

  const png = encodePng(canvas, {
    'hollow-render': 'representation render, not browser pixels',
    'hollow-url': args.url,
    'hollow-state-version': String(args.stateVersion),
    'hollow-tier': args.tier,
    'hollow-kind': kind,
  });

  return {
    png,
    width: args.outWidth,
    height: outH,
    stateVersion: args.stateVersion,
    url: args.url,
    tier: args.tier,
    renderKind: args.structureOnly ? 'structure-only' : args.pruned ? 'pruned' : 'spatial',
    actionableCount: args.elements.size,
    badgesDrawn: elementIdsDrawn.length,
    elementIdsDrawn,
    estimatedBoxes,
    truncated,
  };
}

// ─── Tab screenshot ──────────────────────────────────────────────────────────

export async function tabScreenshot(
  profile: Profile,
  tab: Tab,
  opts: ScreenshotOptions = {},
): Promise<ScreenshotResult> {
  const session = await loadSession(tab.sessionId);
  if (!session || !session.html) {
    throw Object.assign(
      new Error('Tab has no perceived page yet. Perceive a URL in the tab first, then screenshot.'),
      { status: 409, code: 'no_checkpoint' },
    );
  }
  assertExpectedVersion(session, opts.expectedVersion);
  const stateVersion = session.version ?? tab.stateVersion ?? 0;
  const fullPage = !!opts.fullPage;
  const labels = opts.labels !== false;
  const outWidth = Math.max(MIN_OUTPUT_WIDTH, Math.min(MAX_OUTPUT_WIDTH,
    Math.round(opts.width ?? VIEWPORT_WIDTH)));
  const scroll = tab.scrollState ?? { x: 0, y: 0 };
  const cacheKey = [
    tab.tabId, stateVersion, fullPage ? 'full' : `vp${scroll.x},${scroll.y}`,
    outWidth, labels ? 'labels' : 'nolabels',
  ].join(':');
  const hit = cacheGet(cacheKey);
  if (hit) return hit;

  const { window, document } = await buildDOM(session.html, session.url, {
    externalResources: 'auto',
    disableJavaScriptEvaluation: true,
    settings: profile.settings,
  });
  try {
    const body = document.body as unknown as Element;
    if (!body) {
      throw Object.assign(new Error('Checkpoint HTML produced no document body'),
        { status: 422, code: 'render_failed' });
    }
    const layout = await calculateLayout(body, window);
    let gridLayouts = new Map<Element, import('./yoga-layout').LayoutBox>();
    let gridMeta = new Map<Element, { col: number; row: number }>();
    let gridColCounts = new Map<Element, number>();
    if (layout.layoutMap.size > 0 && !layout.pruned) {
      const grid = await applyGridLayout(body, window, layout.layoutMap, layout.deductions);
      gridLayouts = grid.gridLayouts;
      gridMeta = grid.gridMeta;
      gridColCounts = grid.gridColCounts;
    }
    const gdg = generateGDGSpatial(
      body, window, layout.layoutMap, gridLayouts, gridMeta, gridColCounts, layout.pruned,
    );
    const prunedStyles = layout.pruned?.styles;
    const stylesFor = (el: Element): ComputedStyles | undefined => {
      const kept = prunedStyles?.get(el);
      if (kept) return kept;
      if (gdg.structureOnly) return undefined;
      try { return resolveStyles(el, window); } catch { return undefined; }
    };
    const bodyBg = parseColor(stylesFor(body)?.backgroundColor);
    const htmlBg = document.documentElement
      ? parseColor(stylesFor(document.documentElement as unknown as Element)?.backgroundColor)
      : null;
    const pageBackground = bodyBg && bodyBg.a > 0 ? bodyBg
      : htmlBg && htmlBg.a > 0 ? htmlBg
        : rgba(255, 255, 255);
    const titleMatch = /<title[^>]*>([^<]{1,300})<\/title>/i.exec(session.html);
    const tier = session.tier ?? 'unknown';
    const rendered = renderRepresentation({
      roots: gdg.roots,
      elements: gdg.elements,
      structureOnly: gdg.structureOnly,
      pruned: gdg.pruned,
      stylesFor,
      pageBackground,
      url: session.url,
      title: titleMatch ? titleMatch[1].trim() : (tab.title ?? ''),
      stateVersion,
      tier,
      scroll,
      viewportHeight: profile.settings.viewport?.height ?? VIEWPORT_HEIGHT,
      fullPage,
      outWidth,
      labels,
    });
    const result: ScreenshotResult = {
      ...rendered,
      cacheHit: false,
      ...(['text', 'vdom', 'mobile-api'].includes(tier)
        ? {
            idWarning:
              `Last perceive tier was ${tier}, which numbers elements differently. ` +
              'Badges in this render are spatial-map IDs; re-perceive or trust the map IDs for act.',
          }
        : {}),
    };
    cacheSet(cacheKey, result);
    return result;
  } finally {
    try { window.happyDOM.close(); } catch { /* already closed */ }
  }
}

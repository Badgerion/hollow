/**
 * Page-visible geometry: getBoundingClientRect / offset* / client* /
 * scroll* backed by the same layout engine that draws the agent map,
 * so page JS and the map agree. Lazy: layout computes on first
 * geometry read and caches until a DOM mutation invalidates it.
 */
import { calculateLayoutSync, applyGridLayout, type LayoutBox } from './yoga-layout';

export function installGeometry(window: unknown): void {
  const win = window as {
    document: Document; Element: typeof Element; HTMLElement: typeof HTMLElement;
    MutationObserver?: typeof MutationObserver; innerWidth: number; innerHeight: number;
    __hollowGeometry?: boolean;
  };
  if (win.__hollowGeometry) return;
  win.__hollowGeometry = true;
  let cache: Map<Element, LayoutBox> | null = null;
  let computing = false;
  const invalidate = () => { cache = null; };
  try {
    if (win.MutationObserver) {
      const mo = new win.MutationObserver(invalidate);
      // Observe after parse too: documentElement exists pre-write.
      mo.observe(win.document as never, { subtree: true, childList: true, attributes: true, characterData: true });
    }
  } catch { /* cache still keyed per read below */ }

  function layout(): Map<Element, LayoutBox> {
    if (cache) return cache;
    if (computing) return new Map();
    computing = true;
    try {
      const body = win.document.body as unknown as Element | null;
      if (!body) return new Map();
      const { layoutMap, deductions } = calculateLayoutSync(body, win as never);
      // Grid pass is synchronous in body; fire and merge.
      void applyGridLayout(body, win as never, layoutMap, deductions);
      cache = layoutMap;
      return cache;
    } catch { return new Map(); }
    finally { computing = false; }
  }
  function box(el: Element): LayoutBox {
    const b = layout().get(el);
    if (b) return b;
    // Inline specified size fallback (element outside layout tree).
    const style = (el as HTMLElement).style;
    const w = parseFloat(style?.width ?? '') || 0;
    const h = parseFloat(style?.height ?? '') || 0;
    return { x: 0, y: 0, width: w, height: h };
  }
  const proto = win.Element.prototype as unknown as Record<string, unknown>;
  proto.getBoundingClientRect = function (this: Element) {
    const b = box(this);
    const scrollX = (win as { scrollX?: number }).scrollX ?? 0;
    const scrollY = (win as { scrollY?: number }).scrollY ?? 0;
    const x = b.x - scrollX, y = b.y - scrollY;
    return { x, y, left: x, top: y, right: x + b.width, bottom: y + b.height,
      width: b.width, height: b.height, toJSON() { return this; } };
  };
  proto.getClientRects = function (this: Element) {
    const r = (this as Element).getBoundingClientRect();
    return r.width || r.height ? [r] : [];
  };
  const htmlProto = win.HTMLElement.prototype as unknown as Record<string, unknown>;
  const define = (name: string, get: (el: HTMLElement) => number) => {
    try { Object.defineProperty(htmlProto, name, { configurable: true, get() { return get(this as HTMLElement); } }); } catch { /* keep native */ }
  };
  define('offsetWidth', el => Math.round(box(el).width));
  define('offsetHeight', el => Math.round(box(el).height));
  define('offsetLeft', el => Math.round(box(el).x - (el.offsetParent ? box(el.offsetParent as Element).x : 0)));
  define('offsetTop', el => Math.round(box(el).y - (el.offsetParent ? box(el.offsetParent as Element).y : 0)));
  define('clientWidth', el => Math.round(box(el).width));
  define('clientHeight', el => Math.round(box(el).height));
  define('clientLeft', () => 0);
  define('clientTop', () => 0);
  define('scrollWidth', el => Math.round(box(el).width));
  define('scrollHeight', el => Math.round(box(el).height));
}

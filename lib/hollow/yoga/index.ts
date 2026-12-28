/**
 * Hollow layout engine: native TypeScript flexbox layout.
 *
 * This replaces the external yoga-layout-prebuilt dependency (a 588KB
 * asm.js blob compiled from C++, opaque to inspection or fixing).
 * Gb direction Dec 27, 2026: every component inside hollow code,
 * built together natively, so we know what to fix.
 *
 * Scope: the API surface hollow actually uses, with Yoga-compatible
 * semantics where hollow depends on them:
 *  - border-box dimensions (width includes padding and border)
 *  - default flexDirection column, alignItems stretch,
 *    alignContent flex-start, flexShrink 0
 *  - percent dimensions resolve against the parent content box;
 *    percent against an indefinite parent behaves as auto
 *  - absolute children position against the padding box
 *  - baseline alignment without a baseline function aligns the
 *    bottom margin edge
 *  - computed layout rounds to the integer pixel grid, edges first,
 *    so siblings tile without gaps
 *  - no measure functions, aspect ratio, gap, or display:none:
 *    hollow never sets them (text measurement is not modeled;
 *    leaf content size is padding plus border)
 *
 * The algorithm follows the CSS flexbox sizing model: flex base
 * sizes, hypothetical sizes clamped by min/max, line breaking,
 * flexible length resolution with min/max freezing, cross sizing,
 * then justify/align distribution. Parity against the previous
 * engine is covered by scripts/test-yoga-parity.ts fixtures and
 * was differential-tested against the old package before removal.
 *
 * Provenance: original implementation written for hollow. The
 * previous engine was Yoga (facebook/yoga, BSD-style license with
 * patent grant) via yoga-layout-prebuilt (MIT, Vadim Demedes);
 * no code from either is copied here. See NOTICE.md.
 */

// ─── Constants (values match the previous engine's enums) ────────────────────

export const ALIGN_AUTO = 0;
export const ALIGN_FLEX_START = 1;
export const ALIGN_CENTER = 2;
export const ALIGN_FLEX_END = 3;
export const ALIGN_STRETCH = 4;
export const ALIGN_BASELINE = 5;
export const ALIGN_SPACE_BETWEEN = 6;
export const ALIGN_SPACE_AROUND = 7;

export const DIRECTION_INHERIT = 0;
export const DIRECTION_LTR = 1;
export const DIRECTION_RTL = 2;

export const EDGE_LEFT = 0;
export const EDGE_TOP = 1;
export const EDGE_RIGHT = 2;
export const EDGE_BOTTOM = 3;
export const EDGE_START = 4;
export const EDGE_END = 5;
export const EDGE_HORIZONTAL = 6;
export const EDGE_VERTICAL = 7;
export const EDGE_ALL = 8;

export const FLEX_DIRECTION_COLUMN = 0;
export const FLEX_DIRECTION_COLUMN_REVERSE = 1;
export const FLEX_DIRECTION_ROW = 2;
export const FLEX_DIRECTION_ROW_REVERSE = 3;

export const JUSTIFY_FLEX_START = 0;
export const JUSTIFY_CENTER = 1;
export const JUSTIFY_FLEX_END = 2;
export const JUSTIFY_SPACE_BETWEEN = 3;
export const JUSTIFY_SPACE_AROUND = 4;
export const JUSTIFY_SPACE_EVENLY = 5;

export const OVERFLOW_VISIBLE = 0;
export const OVERFLOW_HIDDEN = 1;
export const OVERFLOW_SCROLL = 2;

export const POSITION_TYPE_RELATIVE = 0;
export const POSITION_TYPE_ABSOLUTE = 1;

export const WRAP_NO_WRAP = 0;
export const WRAP_WRAP = 1;
export const WRAP_WRAP_REVERSE = 2;

// ─── Types ────────────────────────────────────────────────────────────────────

type DimUnit = 'auto' | 'px' | 'percent';
interface Dim { unit: DimUnit; value: number }
const AUTO: Dim = { unit: 'auto', value: 0 };
const px = (value: number): Dim => ({ unit: 'px', value });
const pct = (value: number): Dim => ({ unit: 'percent', value });

interface Edges { left: number; top: number; right: number; bottom: number }
const zeroEdges = (): Edges => ({ left: 0, top: 0, right: 0, bottom: 0 });

export interface ComputedLayout {
  left: number;
  right: number;
  top: number;
  bottom: number;
  width: number;
  height: number;
}

interface Style {
  flexDirection: number;
  justifyContent: number;
  alignItems: number;
  alignContent: number;
  alignSelf: number;
  flexWrap: number;
  flexGrow: number;
  flexShrink: number;
  flexBasis: Dim;
  positionType: number;
  overflow: number;
  width: Dim;
  height: Dim;
  minWidth: Dim;
  maxWidth: Dim;
  minHeight: Dim;
  maxHeight: Dim;
  margin: Edges;
  padding: Edges;
  border: Edges;
  position: { left?: number; top?: number; right?: number; bottom?: number };
}

function defaultStyle(): Style {
  return {
    flexDirection: FLEX_DIRECTION_COLUMN,
    justifyContent: JUSTIFY_FLEX_START,
    alignItems: ALIGN_STRETCH,
    alignContent: ALIGN_FLEX_START,
    alignSelf: ALIGN_AUTO,
    flexWrap: WRAP_NO_WRAP,
    flexGrow: 0,
    flexShrink: 0,
    flexBasis: AUTO,
    positionType: POSITION_TYPE_RELATIVE,
    overflow: OVERFLOW_VISIBLE,
    width: AUTO,
    height: AUTO,
    minWidth: AUTO,
    maxWidth: AUTO,
    minHeight: AUTO,
    maxHeight: AUTO,
    margin: zeroEdges(),
    padding: zeroEdges(),
    border: zeroEdges(),
    position: {},
  };
}

const isRow = (dir: number) =>
  dir === FLEX_DIRECTION_ROW || dir === FLEX_DIRECTION_ROW_REVERSE;
const isReverse = (dir: number) =>
  dir === FLEX_DIRECTION_ROW_REVERSE || dir === FLEX_DIRECTION_COLUMN_REVERSE;

function resolveDim(dim: Dim, parentContent: number | undefined): number | undefined {
  if (dim.unit === 'px') return dim.value;
  if (dim.unit === 'percent') {
    return parentContent === undefined ? undefined : (dim.value / 100) * parentContent;
  }
  return undefined;
}

function clampSize(
  value: number,
  min: Dim,
  max: Dim,
  parentContent: number | undefined
): number {
  const lo = resolveDim(min, parentContent);
  const hi = resolveDim(max, parentContent);
  let v = value;
  if (hi !== undefined) v = Math.min(v, hi);
  if (lo !== undefined) v = Math.max(v, lo);
  return Math.max(0, v);
}

// ─── Node ─────────────────────────────────────────────────────────────────────

type SizeMode = 'definite' | 'atMost' | 'none';

interface MeasureContext {
  /** Parent content-box size, for percent resolution. */
  parentContentW?: number;
  parentContentH?: number;
  /**
   * How the parent size is known: definite in origin (style,
   * imposed, percent of definite), at-most (available constraint
   * while measuring), or none (content-derived final size).
   * Percent dimensions and flex-basis resolve against definite
   * and at-most sizes, and behave as auto against none. This
   * matches the previous engine.
   */
  parentModeW?: SizeMode;
  parentModeH?: SizeMode;
  /** Root only: an auto size fills the available size exactly. */
  fillAvailW?: boolean;
  fillAvailH?: boolean;
  /** Whether avail caps an auto size (main uncapped for flex base). */
  capAvailW?: boolean;
  capAvailH?: boolean;
  /** Whether an at-most size in each dimension lets flex-basis
   * resolve (false when the size is a final content-derived
   * size passed down during arrange). */
  basisAvailW?: boolean;
  basisAvailH?: boolean;
  /** Whether a forced/filled size in each dimension is definite
   * in origin for percent resolution inside this node. */
  pctW?: boolean;
  pctH?: boolean;
  /** Border-box size imposed by the parent (flex resolution, stretch, root). */
  forcedW?: number;
  forcedH?: number;
  /** At-most constraint for an auto size (wrap containers, cross fit). */
  availW?: number;
  availH?: number;
}

interface Size { width: number; height: number }

interface ItemPlacement {
  node: LayoutNode;
  /** Border-box main/cross sizes. */
  main: number;
  cross: number;
  /** Offset of the margin box from content-box main/cross start. */
  mainOffset: number;
  crossOffset: number;
}

interface ResolvedChildren {
  items: ItemPlacement[];
  /** Content-box main/cross extents the children occupy. */
  contentMain: number;
  contentCross: number;
}

export class LayoutNode {
  private style: Style = defaultStyle();
  private children: LayoutNode[] = [];
  private computed: ComputedLayout = { left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 };
  private measureCache = new Map<string, Size>();
  private freed = false;

  static create(): LayoutNode {
    return new LayoutNode();
  }

  // ── Tree ──
  insertChild(child: LayoutNode, index: number): void {
    if (index < 0 || index > this.children.length) {
      throw new Error(`insertChild index ${index} out of bounds (${this.children.length} children)`);
    }
    this.children.splice(index, 0, child);
  }
  getChild(index: number): LayoutNode {
    return this.children[index];
  }
  getChildCount(): number {
    return this.children.length;
  }
  free(): void {
    this.freed = true;
    this.children = [];
    this.measureCache.clear();
  }

  // ── Style setters (the surface hollow uses) ──
  setFlexDirection(v: number): void { this.style.flexDirection = v; }
  setJustifyContent(v: number): void { this.style.justifyContent = v; }
  setAlignItems(v: number): void { this.style.alignItems = v; }
  setAlignContent(v: number): void { this.style.alignContent = v; }
  setAlignSelf(v: number): void { this.style.alignSelf = v; }
  setFlexWrap(v: number): void { this.style.flexWrap = v; }
  setFlexGrow(v: number): void { this.style.flexGrow = v; }
  setFlexShrink(v: number): void { this.style.flexShrink = v; }
  setFlexBasis(v: number): void { this.style.flexBasis = px(v); }
  setFlexBasisPercent(v: number): void { this.style.flexBasis = pct(v); }
  setFlexBasisAuto(): void { this.style.flexBasis = AUTO; }
  setPositionType(v: number): void { this.style.positionType = v; }
  setOverflow(v: number): void { this.style.overflow = v; }
  setWidth(v: number): void { this.style.width = px(v); }
  setWidthPercent(v: number): void { this.style.width = pct(v); }
  setWidthAuto(): void { this.style.width = AUTO; }
  setHeight(v: number): void { this.style.height = px(v); }
  setHeightPercent(v: number): void { this.style.height = pct(v); }
  setHeightAuto(): void { this.style.height = AUTO; }
  setMinWidth(v: number): void { this.style.minWidth = px(v); }
  setMinWidthPercent(v: number): void { this.style.minWidth = pct(v); }
  setMaxWidth(v: number): void { this.style.maxWidth = px(v); }
  setMaxWidthPercent(v: number): void { this.style.maxWidth = pct(v); }
  setMinHeight(v: number): void { this.style.minHeight = px(v); }
  setMinHeightPercent(v: number): void { this.style.minHeight = pct(v); }
  setMaxHeight(v: number): void { this.style.maxHeight = px(v); }
  setMaxHeightPercent(v: number): void { this.style.maxHeight = pct(v); }

  private setEdge(edges: Edges, edge: number, value: number): void {
    switch (edge) {
      case EDGE_LEFT: case EDGE_START: edges.left = value; break;
      case EDGE_RIGHT: case EDGE_END: edges.right = value; break;
      case EDGE_TOP: edges.top = value; break;
      case EDGE_BOTTOM: edges.bottom = value; break;
      case EDGE_HORIZONTAL: edges.left = value; edges.right = value; break;
      case EDGE_VERTICAL: edges.top = value; edges.bottom = value; break;
      case EDGE_ALL:
        edges.left = value; edges.right = value;
        edges.top = value; edges.bottom = value;
        break;
    }
  }
  setMargin(edge: number, v: number): void { this.setEdge(this.style.margin, edge, v); }
  setPadding(edge: number, v: number): void { this.setEdge(this.style.padding, edge, v); }
  setBorder(edge: number, v: number): void { this.setEdge(this.style.border, edge, v); }
  setPosition(edge: number, v: number): void {
    switch (edge) {
      case EDGE_LEFT: case EDGE_START: this.style.position.left = v; break;
      case EDGE_RIGHT: case EDGE_END: this.style.position.right = v; break;
      case EDGE_TOP: this.style.position.top = v; break;
      case EDGE_BOTTOM: this.style.position.bottom = v; break;
    }
  }

  getComputedLayout(): ComputedLayout {
    return { ...this.computed };
  }

  // ── Layout entry ──
  calculateLayout(
    width: number | undefined,
    height: number | undefined,
    direction: number = DIRECTION_LTR
  ): void {
    void direction; // hollow always lays out LTR; RTL row flip is not modeled
    this.clearCaches();
    const ctx: MeasureContext = {
      parentContentW: width,
      parentContentH: height,
      parentModeW: width !== undefined ? 'definite' : 'none',
      parentModeH: height !== undefined ? 'definite' : 'none',
      availW: width,
      availH: height,
      fillAvailW: true,
      fillAvailH: true,
      basisAvailW: true,
      basisAvailH: true,
      pctW: true,
      pctH: true,
    };
    const size = this.measure(ctx);
    this.arrange(
      0, 0, size.width, size.height,
      width !== undefined || this.style.width.unit !== 'auto',
      height !== undefined || this.style.height.unit !== 'auto'
    );
    this.roundToPixelGrid(0, 0, null);
  }

  private clearCaches(): void {
    this.measureCache.clear();
    for (const child of this.children) child.clearCaches();
  }

  private paddingBorderW(): number {
    const s = this.style;
    return s.padding.left + s.padding.right + s.border.left + s.border.right;
  }
  private paddingBorderH(): number {
    const s = this.style;
    return s.padding.top + s.padding.bottom + s.border.top + s.border.bottom;
  }

  /**
   * Border-box size of this node under the given constraints.
   * Pure with respect to computed layout; memoized per calculateLayout.
   */
  private measure(ctx: MeasureContext): Size {
    const key = [
      ctx.parentContentW, ctx.parentContentH,
      ctx.forcedW, ctx.forcedH, ctx.availW, ctx.availH,
    ].map((v) => (v === undefined ? 'u' : v.toFixed(3))).join('|')
      + `|${ctx.parentModeW ?? ''}|${ctx.parentModeH ?? ''}`
      + `|${ctx.fillAvailW ? 1 : 0}${ctx.fillAvailH ? 1 : 0}`
      + `|${ctx.capAvailW === false ? 0 : 1}${ctx.capAvailH === false ? 0 : 1}`
      + `|${ctx.basisAvailW ? 1 : 0}${ctx.basisAvailH ? 1 : 0}`
      + `|${ctx.pctW ? 1 : 0}${ctx.pctH ? 1 : 0}`;
    const hit = this.measureCache.get(key);
    if (hit) return hit;

    const s = this.style;
    const pbW = this.paddingBorderW();
    const pbH = this.paddingBorderH();

    let width = ctx.forcedW
      ?? resolveDim(
        s.width,
        ctx.parentModeW === 'definite' ? ctx.parentContentW : undefined
      );
    let height = ctx.forcedH
      ?? resolveDim(
        s.height,
        ctx.parentModeH === 'definite' ? ctx.parentContentH : undefined
      );
    if (width === undefined && ctx.fillAvailW) width = ctx.availW;
    if (height === undefined && ctx.fillAvailH) height = ctx.availH;
    const widthMode: SizeMode = width !== undefined
      ? 'definite'
      : ctx.availW !== undefined ? 'atMost' : 'none';
    const heightMode: SizeMode = height !== undefined
      ? 'definite'
      : ctx.availH !== undefined ? 'atMost' : 'none';

    if (width === undefined || height === undefined) {
      // Content size from children, resolving against whatever
      // dimensions are already definite (or the at-most constraint,
      // which is what makes wrap containers break lines).
      const contentW = width !== undefined
        ? Math.max(0, width - pbW)
        : ctx.availW !== undefined
          ? Math.max(0, ctx.availW - pbW)
          : undefined;
      const contentH = height !== undefined
        ? Math.max(0, height - pbH)
        : ctx.availH !== undefined
          ? Math.max(0, ctx.availH - pbH)
          : undefined;
      const styleW = resolveDim(
        s.width,
        ctx.parentModeW === 'definite' ? ctx.parentContentW : undefined
      );
      const styleH = resolveDim(
        s.height,
        ctx.parentModeH === 'definite' ? ctx.parentContentH : undefined
      );
      const basisModeW: SizeMode = styleW !== undefined
        ? 'definite'
        : widthMode !== 'none' && ctx.basisAvailW
          ? widthMode : 'none';
      const basisModeH: SizeMode = styleH !== undefined
        ? 'definite'
        : heightMode !== 'none' && ctx.basisAvailH
          ? heightMode : 'none';
      const pctModeW: SizeMode = styleW !== undefined
        || (width !== undefined && ctx.pctW) ? 'definite' : 'none';
      const pctModeH: SizeMode = styleH !== undefined
        || (height !== undefined && ctx.pctH) ? 'definite' : 'none';
      const resolved = this.resolveChildren(
        contentW, contentH, widthMode, heightMode,
        basisModeW, basisModeH, pctModeW, pctModeH
      );
      const row = isRow(s.flexDirection);
      if (width === undefined) {
        width = (row ? resolved.contentMain : resolved.contentCross) + pbW;
        if (ctx.availW !== undefined && ctx.capAvailW !== false) {
          width = Math.min(width, ctx.availW);
        }
      }
      if (height === undefined) {
        height = (row ? resolved.contentCross : resolved.contentMain) + pbH;
        if (ctx.availH !== undefined && ctx.capAvailH !== false) {
          height = Math.min(height, ctx.availH);
        }
      }
    }

    width = clampSize(
      width, s.minWidth, s.maxWidth,
      ctx.parentModeW === 'definite' ? ctx.parentContentW : undefined
    );
    height = clampSize(
      height, s.minHeight, s.maxHeight,
      ctx.parentModeH === 'definite' ? ctx.parentContentH : undefined
    );

    const size = { width, height };
    this.measureCache.set(key, size);
    return size;
  }

  /**
   * Flex resolution for in-flow children given this node's content box.
   * Either content dimension may be indefinite (auto-sized container).
   */
  private resolveChildren(
    contentW: number | undefined,
    contentH: number | undefined,
    modeW: SizeMode = 'definite',
    modeH: SizeMode = 'definite',
    basisModeW: SizeMode = modeW,
    basisModeH: SizeMode = modeH,
    pctModeW: SizeMode = modeW,
    pctModeH: SizeMode = modeH
  ): ResolvedChildren {
    const s = this.style;
    const row = isRow(s.flexDirection);
    const contentMain = row ? contentW : contentH;
    const contentCross = row ? contentH : contentW;
    const mainMode = row ? modeW : modeH;
    const crossMode = row ? modeH : modeW;
    const mainDefinite = mainMode === 'definite';
    const crossDefinite = crossMode === 'definite';
    const mainResolvable = (row ? basisModeW : basisModeH) !== 'none';
    const crossResolvable = crossMode !== 'none';
    // Percent style dimensions resolve only against a definite
    // size while measuring; in arrange the final size is definite
    // in origin when imposed, so they resolve there. Flex-basis
    // also resolves against an at-most constraint.
    const pctMain = (row ? pctModeW : pctModeH) === 'definite';
    const pctCross = (row ? pctModeH : pctModeW) === 'definite';
    const inFlow = this.children.filter(
      (c) => c.style.positionType !== POSITION_TYPE_ABSOLUTE
    );
    if (inFlow.length === 0) {
      return { items: [], contentMain: 0, contentCross: 0 };
    }

    interface Item {
      node: LayoutNode;
      base: number;
      hypothetical: number;
      main: number;
      cross: number;
      marginMainStart: number;
      marginMainEnd: number;
      marginCrossStart: number;
      marginCrossEnd: number;
      frozen: boolean;
    }

    const marginMain = (c: LayoutNode): [number, number] => {
      const m = c.style.margin;
      if (row) {
        return isReverse(s.flexDirection) ? [m.right, m.left] : [m.left, m.right];
      }
      return isReverse(s.flexDirection) ? [m.bottom, m.top] : [m.top, m.bottom];
    };
    const marginCross = (c: LayoutNode): [number, number] => {
      const m = c.style.margin;
      return row ? [m.top, m.bottom] : [m.left, m.right];
    };

    // Flex base + hypothetical main sizes.
    const items: Item[] = inFlow.map((child) => {
      const cs = child.style;
      const [mms, mme] = marginMain(child);
      const [mcs, mce] = marginCross(child);
      // Flex-basis and percent main sizes only resolve against a
      // definite container main size.
      let base = mainResolvable ? resolveDim(cs.flexBasis, contentMain) : undefined;
      if (base === undefined && mainResolvable) {
        base = resolveDim(row ? cs.width : cs.height, contentMain);
      } else if (base === undefined) {
        const dim = row ? cs.width : cs.height;
        base = dim.unit === 'px' ? dim.value : undefined;
      }
      if (base === undefined) {
        // Content main size: measure with cross constrained to the
        // container cross size when definite, main unconstrained.
        const measured = child.measure({
          parentContentW: contentW,
          parentContentH: contentH,
          parentModeW: pctModeW,
          parentModeH: pctModeH,
          pctW: pctModeW === 'definite',
          pctH: pctModeH === 'definite',
          availW: contentW !== undefined
            ? Math.max(0, contentW - (row ? mms + mme : mcs + mce)) : undefined,
          availH: contentH !== undefined
            ? Math.max(0, contentH - (row ? mcs + mce : mms + mme)) : undefined,
          capAvailW: row ? false : crossDefinite,
          capAvailH: row ? crossDefinite : false,
          basisAvailW: basisModeW !== 'none',
          basisAvailH: basisModeH !== 'none',
        });
        base = row ? measured.width : measured.height;
      }
      const hypothetical = clampSize(
        base,
        row ? cs.minWidth : cs.minHeight,
        row ? cs.maxWidth : cs.maxHeight,
        pctMain ? contentMain : undefined
      );
      return {
        node: child,
        base,
        hypothetical,
        main: hypothetical,
        cross: 0,
        marginMainStart: mms,
        marginMainEnd: mme,
        marginCrossStart: mcs,
        marginCrossEnd: mce,
        frozen: false,
      };
    });

    // Line breaking.
    const lines: Item[][] = [];
    if (s.flexWrap !== WRAP_NO_WRAP && contentMain !== undefined) {
      let line: Item[] = [];
      let used = 0;
      for (const item of items) {
        const outer = item.hypothetical + item.marginMainStart + item.marginMainEnd;
        if (line.length > 0 && used + outer > contentMain + 1e-6) {
          lines.push(line);
          line = [];
          used = 0;
        }
        line.push(item);
        used += outer;
      }
      if (line.length > 0) lines.push(line);
    } else {
      lines.push(items);
    }

    // Resolve flexible lengths per line.
    for (const line of lines) {
      if (contentMain === undefined || !mainDefinite) break;
      const outerSum = () =>
        line.reduce((acc, i) => acc + i.main + i.marginMainStart + i.marginMainEnd, 0);
      let free = contentMain - outerSum();
      if (Math.abs(free) < 1e-9) continue;
      const growing = free > 0;
      for (const item of line) {
        item.frozen = growing ? item.node.style.flexGrow <= 0 : item.node.style.flexShrink <= 0;
      }
      // Initial free space for the grow sum<1 partial distribution.
      const initialFree = free;
      for (let iter = 0; iter <= line.length; iter++) {
        const unfrozen = line.filter((i) => !i.frozen);
        if (unfrozen.length === 0) break;
        free = contentMain - outerSum();
        if (Math.abs(free) < 1e-9) break;
        let distributed = 0;
        if (growing) {
          const sumGrow = unfrozen.reduce((a, i) => a + i.node.style.flexGrow, 0);
          if (sumGrow <= 0) break;
          const distributable = sumGrow < 1 ? initialFree * sumGrow : free;
          for (const item of unfrozen) {
            const delta = (distributable * item.node.style.flexGrow) / sumGrow;
            item.main += delta;
            distributed += delta;
          }
        } else {
          // Previous-engine quirk, preserved for parity: the
          // shrink numerator uses the hypothetical (min/max
          // clamped) size while the denominator uses the raw
          // flex base size. With no clamping they are equal and
          // this is the standard CSS distribution.
          const scaled = unfrozen.map(
            (i) => i.node.style.flexShrink * i.hypothetical
          );
          const sumScaled = unfrozen.reduce(
            (a, i) => a + i.node.style.flexShrink * i.base, 0
          );
          if (sumScaled <= 0) break;
          unfrozen.forEach((item, idx) => {
            const delta = (free * scaled[idx]) / sumScaled;
            item.main += delta;
            distributed += delta;
          });
        }
        void distributed;
        // Freeze items that hit min/max, then redistribute.
        let frozeAny = false;
        for (const item of unfrozen) {
          const cs = item.node.style;
          const clamped = clampSize(
            item.main,
            row ? cs.minWidth : cs.minHeight,
            row ? cs.maxWidth : cs.maxHeight,
            pctMain ? contentMain : undefined
          );
          if (clamped !== item.main) {
            item.main = clamped;
            item.frozen = true;
            frozeAny = true;
          }
        }
        if (!frozeAny) break;
      }
    }

    // Cross sizes and line cross extents.
    const alignOf = (item: Item): number =>
      item.node.style.alignSelf !== ALIGN_AUTO
        ? item.node.style.alignSelf
        : s.alignItems;

    interface LineInfo { items: Item[]; cross: number; offset: number }
    const lineInfos: LineInfo[] = lines.map((line) => {
      for (const item of line) {
        const cs = item.node.style;
        const crossDim = row ? cs.height : cs.width;
        const definiteCross = pctCross
          ? resolveDim(crossDim, contentCross)
          : crossDim.unit === 'px' ? crossDim.value : undefined;
        if (definiteCross !== undefined) {
          item.cross = clampSize(
            definiteCross,
            row ? cs.minHeight : cs.minWidth,
            row ? cs.maxHeight : cs.maxWidth,
            pctCross ? contentCross : undefined
          );
        } else {
          const measured = item.node.measure({
            parentContentW: contentW,
            parentContentH: contentH,
            parentModeW: pctModeW,
            parentModeH: pctModeH,
            pctW: row ? true : pctModeW === 'definite',
            pctH: row ? pctModeH === 'definite' : true,
            forcedW: row ? item.main : undefined,
            forcedH: row ? undefined : item.main,
            availW: row ? undefined
              : contentCross !== undefined
                ? Math.max(0, contentCross - item.marginCrossStart - item.marginCrossEnd)
                : undefined,
            availH: row
              ? contentCross !== undefined
                ? Math.max(0, contentCross - item.marginCrossStart - item.marginCrossEnd)
                : undefined
              : undefined,
            capAvailW: row ? undefined : crossDefinite,
            capAvailH: row ? crossDefinite : undefined,
            basisAvailW: basisModeW !== 'none',
            basisAvailH: basisModeH !== 'none',
          });
          item.cross = row ? measured.height : measured.width;
        }
      }
      let cross: number;
      const hasBaseline = line.some((i) => alignOf(i) === ALIGN_BASELINE);
      if (hasBaseline && row) {
        // Baseline sits at the bottom margin edge without a
        // baseline function: line cross spans the deepest
        // baseline plus the largest descent below it.
        const maxBaseline = Math.max(
          ...line.map((i) => i.cross + i.marginCrossEnd)
        );
        const maxDescent = Math.max(
          ...line.map((i) => i.marginCrossStart)
        );
        cross = maxBaseline + maxDescent;
        // Items not baseline-aligned still need room.
        for (const item of line) {
          if (alignOf(item) !== ALIGN_BASELINE) {
            cross = Math.max(
              cross,
              item.cross + item.marginCrossStart + item.marginCrossEnd
            );
          }
        }
      } else {
        cross = Math.max(
          ...line.map((i) => i.cross + i.marginCrossStart + i.marginCrossEnd)
        );
      }
      return { items: line, cross, offset: 0 };
    });

    // Single line in a definite-cross container takes the full cross.
    if (lineInfos.length === 1 && contentCross !== undefined && crossDefinite) {
      lineInfos[0].cross = contentCross;
    }

    // alignContent distribution across lines.
    const totalLineCross = lineInfos.reduce((a, l) => a + l.cross, 0);
    let crossExtent = totalLineCross;
    if (contentCross !== undefined && crossDefinite && lineInfos.length > 0) {
      const freeCross = contentCross - totalLineCross;
      let start = 0;
      let gap = 0;
      if (freeCross > 0) {
        switch (s.alignContent) {
          case ALIGN_CENTER: start = freeCross / 2; break;
          case ALIGN_FLEX_END: start = freeCross; break;
          case ALIGN_SPACE_BETWEEN:
            // Previous-engine behavior: the gap is added to each
            // line's cross size instead of sitting between lines,
            // so stretch items fill the gap and center/flex-end
            // items align within the expanded line.
            if (lineInfos.length > 1) {
              const extra = freeCross / (lineInfos.length - 1);
              for (const line of lineInfos) line.cross += extra;
            }
            break;
          case ALIGN_SPACE_AROUND: {
            const extra = freeCross / lineInfos.length;
            start = extra / 2;
            for (const line of lineInfos) line.cross += extra;
            break;
          }
          case ALIGN_STRETCH: {
            const extra = freeCross / lineInfos.length;
            for (const line of lineInfos) line.cross += extra;
            break;
          }
          default: break;
        }
      }
      let cursor = start;
      for (const line of lineInfos) {
        line.offset = cursor;
        cursor += line.cross + gap;
      }
      crossExtent = contentCross;
    } else {
      let cursor = 0;
      for (const line of lineInfos) {
        line.offset = cursor;
        cursor += line.cross;
      }
    }

    // Stretch + cross alignment, justify distribution, placements.
    const placements: ItemPlacement[] = [];
    let mainExtent = 0;
    for (const line of lineInfos) {
      const lineMain = line.items.reduce(
        (a, i) => a + i.main + i.marginMainStart + i.marginMainEnd, 0
      );
      mainExtent = Math.max(mainExtent, lineMain);
      let start = 0;
      let gap = 0;
      if (contentMain !== undefined && mainDefinite) {
        const freeMain = contentMain - lineMain;
        switch (s.justifyContent) {
          case JUSTIFY_CENTER: start = freeMain / 2; break;
          case JUSTIFY_FLEX_END: start = freeMain; break;
          case JUSTIFY_SPACE_BETWEEN:
            if (line.items.length > 1 && freeMain > 0) {
              gap = freeMain / (line.items.length - 1);
            }
            break;
          case JUSTIFY_SPACE_AROUND:
            if (freeMain > 0) {
              gap = freeMain / line.items.length;
              start = gap / 2;
            } else {
              start = freeMain / 2;
            }
            break;
          case JUSTIFY_SPACE_EVENLY:
            if (freeMain > 0) {
              gap = freeMain / (line.items.length + 1);
              start = gap;
            } else {
              start = freeMain / 2;
            }
            break;
          default: break;
        }
      }
      let cursor = start;
      for (const item of line.items) {
        const align = alignOf(item);
        const cs = item.node.style;
        const crossDim2 = row ? cs.height : cs.width;
        const crossAuto = (pctCross
          ? resolveDim(crossDim2, contentCross)
          : crossDim2.unit === 'px' ? crossDim2.value : undefined) === undefined;
        if (align === ALIGN_STRETCH && crossAuto) {
          item.cross = clampSize(
            line.cross - item.marginCrossStart - item.marginCrossEnd,
            row ? cs.minHeight : cs.minWidth,
            row ? cs.maxHeight : cs.maxWidth,
            pctCross ? contentCross : undefined
          );
        }
        let crossOffset: number;
        const outerCross = item.cross + item.marginCrossStart + item.marginCrossEnd;
        switch (align) {
          case ALIGN_CENTER:
            crossOffset = line.offset + (line.cross - outerCross) / 2;
            break;
          case ALIGN_FLEX_END:
            crossOffset = line.offset + line.cross - outerCross;
            break;
          case ALIGN_BASELINE: {
            if (row) {
              const maxBaseline = Math.max(
                ...line.items.map((i) => i.cross + i.marginCrossEnd)
              );
              crossOffset =
                line.offset + maxBaseline - (item.cross + item.marginCrossEnd)
                - item.marginCrossStart;
            } else {
              crossOffset = line.offset;
            }
            break;
          }
          default:
            crossOffset = line.offset;
            break;
        }
        placements.push({
          node: item.node,
          main: item.main,
          cross: item.cross,
          mainOffset: cursor,
          crossOffset,
        });
        cursor += item.main + item.marginMainStart + item.marginMainEnd + gap;
      }
    }

    return {
      items: placements,
      contentMain: mainDefinite && contentMain !== undefined ? contentMain : mainExtent,
      contentCross: crossExtent,
    };
  }

  /**
   * Assign computed layout to this node and descendants.
   * x/y are relative to the parent border box; width/height border-box.
   */
  private arrange(
    x: number,
    y: number,
    width: number,
    height: number,
    definiteW: boolean,
    definiteH: boolean,
    basisW: boolean = definiteW,
    basisH: boolean = definiteH,
    pctW: boolean = definiteW,
    pctH: boolean = definiteH
  ): void {
    const s = this.style;
    this.computed = { left: x, top: y, right: 0, bottom: 0, width, height };

    const pbW = this.paddingBorderW();
    const pbH = this.paddingBorderH();
    const contentW = Math.max(0, width - pbW);
    const contentH = Math.max(0, height - pbH);
    const contentX = s.border.left + s.padding.left;
    const contentY = s.border.top + s.padding.top;
    const row = isRow(s.flexDirection);
    const reverse = isReverse(s.flexDirection);
    const wrapReverse = s.flexWrap === WRAP_WRAP_REVERSE;

    const resolved = this.resolveChildren(
      contentW, contentH,
      definiteW ? 'definite' : 'none',
      definiteH ? 'definite' : 'none',
      basisW ? 'definite' : 'none',
      basisH ? 'definite' : 'none',
      pctW ? 'definite' : 'none',
      pctH ? 'definite' : 'none'
    );
    for (const item of resolved.items) {
      const childW = row ? item.main : item.cross;
      const childH = row ? item.cross : item.main;
      const m = item.node.style.margin;
      let childX: number;
      let childY: number;
      if (row) {
        const mainPos = reverse
          ? contentW - item.mainOffset - (item.main + m.left + m.right) + m.left
          : item.mainOffset + m.left;
        const crossPos = wrapReverse
          ? contentH - item.crossOffset - (item.cross + m.top + m.bottom) + m.top
          : item.crossOffset + m.top;
        childX = contentX + mainPos;
        childY = contentY + crossPos;
      } else {
        const mainPos = reverse
          ? contentH - item.mainOffset - (item.main + m.top + m.bottom) + m.top
          : item.mainOffset + m.top;
        const crossPos = wrapReverse
          ? contentW - item.crossOffset - (item.cross + m.left + m.right) + m.left
          : item.crossOffset + m.left;
        childX = contentX + crossPos;
        childY = contentY + mainPos;
      }
      // Main size is imposed by flex resolution (definite origin).
      // Cross size is definite only when it came from a definite
      // style size or stretch; a content-derived cross size does
      // not make percent children resolve.
      const cs = item.node.style;
      const crossDim = row ? cs.height : cs.width;
      const crossDefiniteOrigin =
        crossDim.unit === 'px'
        || (crossDim.unit === 'percent' && (row ? definiteH : definiteW))
        || ((cs.alignSelf !== ALIGN_AUTO ? cs.alignSelf : s.alignItems) === ALIGN_STRETCH
          && crossDim.unit === 'auto'
          && (row ? pctH : pctW));
      const crossBasisOrigin =
        crossDim.unit === 'px'
        || (crossDim.unit === 'percent' && (row ? definiteH : definiteW))
        || ((cs.alignSelf !== ALIGN_AUTO ? cs.alignSelf : s.alignItems) === ALIGN_STRETCH
          && crossDim.unit === 'auto'
          && (row ? basisH : basisW));
      const crossFlexDefinite =
        crossDim.unit !== 'auto'
        || (cs.alignSelf !== ALIGN_AUTO ? cs.alignSelf : s.alignItems) === ALIGN_STRETCH;
      item.node.arrange(
        childX, childY, childW, childH,
        row ? true : crossFlexDefinite,
        row ? crossFlexDefinite : true,
        row ? basisW : crossBasisOrigin,
        row ? crossBasisOrigin : basisH,
        row ? true : crossDefiniteOrigin,
        row ? crossDefiniteOrigin : true
      );
    }

    // Absolutely positioned children: containing block is the padding box.
    const padBoxW = Math.max(0, width - s.border.left - s.border.right);
    const padBoxH = Math.max(0, height - s.border.top - s.border.bottom);
    for (const child of this.children) {
      const cs = child.style;
      if (cs.positionType !== POSITION_TYPE_ABSOLUTE) continue;
      const m = cs.margin;
      let childW = resolveDim(cs.width, definiteW ? contentW : undefined)
        ?? (cs.width.unit === 'px' ? cs.width.value : undefined);
      let childH = resolveDim(cs.height, definiteH ? contentH : undefined)
        ?? (cs.height.unit === 'px' ? cs.height.value : undefined);
      if (childW === undefined && cs.position.left !== undefined && cs.position.right !== undefined) {
        childW = padBoxW - cs.position.left - cs.position.right - m.left - m.right;
      }
      if (childH === undefined && cs.position.top !== undefined && cs.position.bottom !== undefined) {
        childH = padBoxH - cs.position.top - cs.position.bottom - m.top - m.bottom;
      }
      const measured = child.measure({
        parentContentW: contentW,
        parentContentH: contentH,
        parentModeW: definiteW ? 'definite' : 'none',
        parentModeH: definiteH ? 'definite' : 'none',
        forcedW: childW,
        forcedH: childH,
        availW: Math.max(0, padBoxW - m.left - m.right),
        availH: Math.max(0, padBoxH - m.top - m.bottom),
        basisAvailW: basisW,
        basisAvailH: basisH,
        pctW,
        pctH,
      });
      childW = measured.width;
      childH = measured.height;
      let childX: number;
      let childY: number;
      if (cs.position.left !== undefined) {
        childX = s.border.left + cs.position.left + m.left;
      } else if (cs.position.right !== undefined) {
        childX = width - s.border.right - cs.position.right - m.right - childW;
      } else {
        childX = s.border.left + m.left;
      }
      if (cs.position.top !== undefined) {
        childY = s.border.top + cs.position.top + m.top;
      } else if (cs.position.bottom !== undefined) {
        childY = height - s.border.bottom - cs.position.bottom - m.bottom - childH;
      } else {
        childY = s.border.top + m.top;
      }
      child.arrange(
        childX, childY, childW, childH,
        cs.width.unit !== 'auto'
          || (cs.position.left !== undefined && cs.position.right !== undefined),
        cs.height.unit !== 'auto'
          || (cs.position.top !== undefined && cs.position.bottom !== undefined)
      );
    }
  }

  /**
   * Round to the integer pixel grid using absolute edges, so
   * fractional siblings tile exactly. right/bottom are derived
   * for API compatibility; hollow reads left/top/width/height.
   */
  private roundToPixelGrid(
    parentAbsX: number,
    parentAbsY: number,
    parent: { width: number; height: number; roundedX: number; roundedY: number } | null
  ): void {
    const absX = parentAbsX + this.computed.left;
    const absY = parentAbsY + this.computed.top;
    const roundedX = Math.round(absX);
    const roundedY = Math.round(absY);
    const width = Math.round(absX + this.computed.width) - roundedX;
    const height = Math.round(absY + this.computed.height) - roundedY;
    this.computed = {
      left: parent === null ? this.computed.left : roundedX - parent.roundedX,
      top: parent === null ? this.computed.top : roundedY - parent.roundedY,
      right: parent === null
        ? 0
        : parent.width - (roundedX - parent.roundedX) - width,
      bottom: parent === null
        ? 0
        : parent.height - (roundedY - parent.roundedY) - height,
      width,
      height,
    };
    for (const child of this.children) {
      child.roundToPixelGrid(absX, absY, { width, height, roundedX, roundedY });
    }
  }
}

const Yoga = {
  Node: LayoutNode,
  ALIGN_AUTO,
  ALIGN_FLEX_START,
  ALIGN_CENTER,
  ALIGN_FLEX_END,
  ALIGN_STRETCH,
  ALIGN_BASELINE,
  ALIGN_SPACE_BETWEEN,
  ALIGN_SPACE_AROUND,
  DIRECTION_INHERIT,
  DIRECTION_LTR,
  DIRECTION_RTL,
  EDGE_LEFT,
  EDGE_TOP,
  EDGE_RIGHT,
  EDGE_BOTTOM,
  EDGE_START,
  EDGE_END,
  EDGE_HORIZONTAL,
  EDGE_VERTICAL,
  EDGE_ALL,
  FLEX_DIRECTION_COLUMN,
  FLEX_DIRECTION_COLUMN_REVERSE,
  FLEX_DIRECTION_ROW,
  FLEX_DIRECTION_ROW_REVERSE,
  JUSTIFY_FLEX_START,
  JUSTIFY_CENTER,
  JUSTIFY_FLEX_END,
  JUSTIFY_SPACE_BETWEEN,
  JUSTIFY_SPACE_AROUND,
  JUSTIFY_SPACE_EVENLY,
  OVERFLOW_VISIBLE,
  OVERFLOW_HIDDEN,
  OVERFLOW_SCROLL,
  POSITION_TYPE_RELATIVE,
  POSITION_TYPE_ABSOLUTE,
  WRAP_NO_WRAP,
  WRAP_WRAP,
  WRAP_WRAP_REVERSE,
};

export default Yoga;

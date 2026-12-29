/**
 * Iframe loading layer.
 *
 * The DOM runtime's own iframe page loading is left disabled: it
 * fetches frame documents through its own socket stack, bypassing
 * hollow's SSRF checks per redirect hop, cookie jar rules, and any
 * count, size, or time budget, and it does not enforce the sandbox
 * attribute. Hollow therefore loads frames itself, the same way it
 * runs classic and module scripts:
 *
 * - Frame elements are inertified before parsing (src/srcdoc move
 *   to data attributes) so the DOM runtime never loads them.
 * - Every frame gets a synchronous blank child window on adoption,
 *   so contentWindow exists the moment page code appends or reads
 *   the element. Frameworks that create about:blank side-channel
 *   frames and write into them work; that pattern was dead before,
 *   contentWindow was null.
 * - http(s) frame documents are fetched through hollow's guarded
 *   stack: scheme allowlist, SSRF check on every redirect hop,
 *   X-Frame-Options and frame-ancestors respected, size, time,
 *   count, depth, and concurrency caps. Cookies travel only to
 *   same-site frames: the jar does not record SameSite, so sending
 *   cookies cross-site could leak Lax cookies a browser would
 *   withhold. Cross-site frames get no jar cookies and their
 *   Set-Cookie headers are not captured.
 * - Origin rules are enforced here, not trusted to the DOM
 *   runtime: same-origin frames expose contentDocument and their
 *   actionable elements join the canonical ID enumeration;
 *   cross-origin and sandboxed-opaque frames expose only the
 *   browser's cross-origin window surface (postMessage, closed,
 *   focus, blur, location assignment), contentDocument is null,
 *   and no frame content reaches the map or checkpoint.
 * - Sandbox is respected: without allow-scripts frame scripts do
 *   not run; without allow-same-origin the frame is opaque-origin
 *   even for same-URL content; top navigation is blocked without
 *   allow-top-navigation.
 * - srcdoc and data: documents load without network. about:blank
 *   frames stay parent-writable.
 *
 * Checkpoint note: frame documents are not checkpointed. The
 * checkpoint stores the frame element with its source; a rebuild
 * reloads the frame. Keeper-held live pages keep frame windows
 * alive with the parent.
 */

import { urlBlockReason } from './ssrf';
import { cookieHeaderForUrl, parseSetCookie, sanitizeJar } from './cookies';
import type { StoredCookie } from './types';

export const MAX_FRAMES_TOTAL = 16;
export const MAX_FRAMES_HTTP = 10;
export const MAX_FRAME_DEPTH = 3;
export const MAX_FRAME_BYTES = 2 * 1024 * 1024;
export const FRAME_FETCH_TIMEOUT_MS = 5_000;
const MAX_FRAME_CONCURRENT = 4;

export type FrameStatus =
  | 'loaded' | 'loaded-blank' | 'loading' | 'blocked' | 'error'
  | 'skipped-cap' | 'skipped-depth' | 'skipped-external-policy'
  | 'skipped-js-disabled';

export interface FrameInfo {
  /** Origin plus path only: query strings can carry tokens. */
  src: string;
  origin: string | null;
  sameOrigin: boolean;
  status: FrameStatus;
  reason?: string;
  depth: number;
  sandbox?: string;
}

export interface FrameBudget {
  frames: number;
  httpFrames: number;
  bytes: number;
  active: number;
  queue: Array<() => void>;
}

export function newFrameBudget(): FrameBudget {
  return { frames: 0, httpFrames: 0, bytes: 0, active: 0, queue: [] };
}

type AnyWin = any; // eslint-disable-line @typescript-eslint/no-explicit-any
type AnyEl = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export interface FrameChildOptions {
  cookies: StoredCookie[];
  disableJavaScriptEvaluation: boolean;
  onWindowReady: (win: AnyWin) => void;
}

export interface IframeRuntimeOptions {
  pageUrl: string;
  topWindow: AnyWin;
  cookies?: StoredCookie[];
  /** Parent policy allows external subresources to load. */
  loadExternal: boolean;
  jsEnabled: boolean;
  depth: number;
  budget: FrameBudget;
  createWindow: (url: string, jsEnabled: boolean) => AnyWin;
  buildChild: (
    html: string, url: string, opts: FrameChildOptions, precreated: AnyWin | null,
  ) => Promise<{ window: AnyWin; document: AnyWin }>;
  onError: (message: string, source?: string) => void;
  trackPending: (work: Promise<void>) => void;
}

interface FrameRecord {
  element: AnyEl;
  runtime: IframeRuntime;
  rawSrc: string | null;
  rawSrcdoc: string | null;
  sandbox: string | null;
  childWin: AnyWin;
  /** Committed document URL; about:blank until navigation commits. */
  committedUrl: string;
  /** Committed origin, null when opaque. */
  origin: string | null;
  /** Parent may read the frame document. */
  access: boolean;
  status: FrameStatus;
  reason?: string;
  depth: number;
  loadStarted: boolean;
  closed: boolean;
  accessProxy: AnyWin;
  parentProxy: AnyWin;
  topProxy: AnyWin;
}

// ─── HTML inertification ────────────────────────────────────────────────────

/**
 * Move iframe src/srcdoc to data attributes before parsing so the
 * DOM runtime never fetches frame documents itself. Checkpoint
 * HTML already carries the data attributes and passes through.
 */
export function inertifyIframes(html: string): string {
  return html.replace(/<iframe\b([^>]*)>/gi, (whole, attrs: string) => {
    const rewritten = attrs
      .replace(/(\s)src(\s*=)/i, '$1data-hollow-frame-src$2')
      .replace(/(\s)srcdoc(\s*=)/i, '$1data-hollow-frame-srcdoc$2');
    return `<iframe${rewritten}>`;
  });
}

// ─── Origin helpers ─────────────────────────────────────────────────────────

const MULTI_LABEL_SUFFIXES = new Set([
  'co.uk', 'org.uk', 'com.au', 'net.au', 'co.nz', 'com.br', 'co.jp',
  'com.cn', 'co.in', 'com.mx', 'co.za', 'com.sg', 'com.hk', 'co.kr',
  'github.io', 'vercel.app', 'netlify.app', 'herokuapp.com', 'appspot.com',
]);

function registrableDomain(host: string): string {
  const h = host.toLowerCase();
  if (/^\d+\.\d+\.\d+\.\d+$/.test(h) || h.includes(':') || !h.includes('.')) return h;
  const labels = h.split('.');
  const lastTwo = labels.slice(-2).join('.');
  if (MULTI_LABEL_SUFFIXES.has(lastTwo) && labels.length >= 3) {
    return labels.slice(-3).join('.');
  }
  return lastTwo;
}

/** Same-site for cookie purposes: registrable domain equality. */
export function isSameSite(a: string, b: string): boolean {
  try {
    const ua = new URL(a);
    const ub = new URL(b);
    if (ua.protocol !== ub.protocol && (ua.protocol === 'http:' || ub.protocol === 'http:')) {
      // Schemeful same-site: an http frame on an https page (or the
      // reverse) does not receive the jar.
      return false;
    }
    return registrableDomain(ua.hostname) === registrableDomain(ub.hostname);
  } catch {
    return false;
  }
}

function originOf(url: string): string | null {
  try {
    const o = new URL(url).origin;
    return o && o !== 'null' ? o : null;
  } catch {
    return null;
  }
}

function publicSrc(rawSrc: string | null, rawSrcdoc: string | null, pageUrl: string): string {
  if (rawSrcdoc !== null) return 'srcdoc';
  if (!rawSrc) return 'about:blank';
  try {
    const u = new URL(rawSrc, pageUrl);
    if (u.protocol === 'http:' || u.protocol === 'https:') return u.origin + u.pathname;
    return u.protocol.replace(':', '');
  } catch {
    return 'invalid';
  }
}

// ─── Shared prototype hooks ─────────────────────────────────────────────────
//
// HTMLIFrameElement and Element prototypes are shared across every
// Happy DOM window in the process, so hooks install once and route
// through registries keyed by element and owner document, the same
// pattern as the file-chooser hook. Unmanaged documents fall back
// to the original behaviour.

const recordsKey = Symbol.for('hollow.frameRecords.v1');
const runtimesKey = Symbol.for('hollow.frameRuntimes.v1');
const hookedKey = Symbol.for('hollow.frameHooked.v1');

type Registry = {
  records: WeakMap<object, FrameRecord>;
  runtimes: WeakMap<object, IframeRuntime>;
  origSetAttribute?: (el: AnyEl, name: string, value: string) => void;
  origRemoveAttribute?: (el: AnyEl, name: string) => void;
};

function rawSetAttribute(el: AnyEl, name: string, value: string): void {
  const orig = registry().origSetAttribute;
  if (orig) orig(el, name, value);
  else el.setAttribute?.(name, value);
}
function rawRemoveAttribute(el: AnyEl, name: string): void {
  const orig = registry().origRemoveAttribute;
  if (orig) orig(el, name);
  else el.removeAttribute?.(name);
}

function registry(): Registry {
  const g = globalThis as unknown as Record<symbol, Registry>;
  if (!g[recordsKey]) {
    g[recordsKey] = { records: new WeakMap(), runtimes: new WeakMap() };
  }
  return g[recordsKey];
}

export function installFrameHooks(win: AnyWin): void {
  const proto = win.HTMLIFrameElement?.prototype;
  if (!proto || proto[hookedKey]) return;
  const reg = registry();
  const origContentWindow = Object.getOwnPropertyDescriptor(proto, 'contentWindow')?.get;
  const origContentDocument = Object.getOwnPropertyDescriptor(proto, 'contentDocument')?.get;
  const origSrc = Object.getOwnPropertyDescriptor(proto, 'src');
  const origSrcdoc = Object.getOwnPropertyDescriptor(proto, 'srcdoc');

  const recordFor = (el: AnyEl): FrameRecord | null => {
    let record = reg.records.get(el) ?? null;
    if (!record) {
      const runtime = el.ownerDocument ? reg.runtimes.get(el.ownerDocument) : undefined;
      if (runtime) record = runtime.adopt(el);
    }
    return record;
  };

  Object.defineProperty(proto, 'contentWindow', {
    configurable: true,
    enumerable: false,
    get(this: AnyEl) {
      const record = recordFor(this);
      if (record) return record.closed ? null : record.accessProxy;
      return origContentWindow?.call(this) ?? null;
    },
  });
  Object.defineProperty(proto, 'contentDocument', {
    configurable: true,
    enumerable: false,
    get(this: AnyEl) {
      const record = recordFor(this);
      if (record) {
        return record.access && !record.closed ? record.childWin.document : null;
      }
      return origContentDocument?.call(this) ?? null;
    },
  });
  Object.defineProperty(proto, 'src', {
    configurable: true,
    enumerable: false,
    get(this: AnyEl) {
      const record = reg.records.get(this);
      if (record) {
        if (!record.rawSrc) return '';
        try {
          return new URL(record.rawSrc, record.runtime.pageUrl).href;
        } catch {
          return record.rawSrc;
        }
      }
      return origSrc?.get?.call(this) ?? '';
    },
    set(this: AnyEl, value: string) {
      const record = recordFor(this);
      if (record) record.runtime.setFrameAttribute(record, 'src', String(value));
      else origSrc?.set?.call(this, value);
    },
  });
  Object.defineProperty(proto, 'srcdoc', {
    configurable: true,
    enumerable: false,
    get(this: AnyEl) {
      const record = reg.records.get(this);
      if (record) return record.rawSrcdoc ?? '';
      return origSrcdoc?.get?.call(this) ?? '';
    },
    set(this: AnyEl, value: string) {
      const record = recordFor(this);
      if (record) record.runtime.setFrameAttribute(record, 'srcdoc', String(value));
      else origSrcdoc?.set?.call(this, value);
    },
  });
  // The DOM runtime loads iframe pages itself on connection and,
  // with iframe page loading disabled, synchronously dispatches an
  // error event the moment page code appends a frame it just
  // created. Retry logic keyed on that error tears the frame down
  // before hollow's guarded load can commit. Managed frames get
  // exactly one load/error, fired by the runtime below and marked
  // as such; unmarked load/error dispatches on managed frames are
  // the DOM runtime's own and are dropped.
  const origDispatch = proto.dispatchEvent;
  proto.dispatchEvent = function (this: AnyEl, event: AnyEl) {
    const type = event?.type;
    if ((type === 'load' || type === 'error') &&
        !event?.__hollowFrameEvent) {
      const managed = reg.records.has(this) ||
        (this.ownerDocument ? reg.runtimes.has(this.ownerDocument) : false);
      if (managed) return true;
    }
    return origDispatch.call(this, event);
  };
  Object.defineProperty(proto, hookedKey, { value: true });

  const elProto = win.Element?.prototype;
  if (elProto && !elProto[hookedKey]) {
    const origSet = elProto.setAttribute;
    const origRemove = elProto.removeAttribute;
    reg.origSetAttribute = (el, name, value) => origSet.call(el, name, value);
    reg.origRemoveAttribute = (el, name) => origRemove.call(el, name);
    elProto.setAttribute = function (this: AnyEl, name: string, value: string) {
      const lower = String(name).toLowerCase();
      if (this.tagName?.toLowerCase() === 'iframe' &&
          (lower === 'src' || lower === 'srcdoc' || lower === 'sandbox')) {
        const runtime = this.ownerDocument
          ? reg.runtimes.get(this.ownerDocument) : undefined;
        if (runtime) {
          if (lower === 'sandbox') {
            origSet.call(this, name, value);
            runtime.sandboxChanged(this);
          } else {
            runtime.setFrameAttribute(runtime.adopt(this), lower, String(value));
          }
          return;
        }
      }
      return origSet.call(this, name, value);
    };
    elProto.removeAttribute = function (this: AnyEl, name: string) {
      const lower = String(name).toLowerCase();
      if (this.tagName?.toLowerCase() === 'iframe' &&
          (lower === 'src' || lower === 'srcdoc')) {
        const runtime = this.ownerDocument
          ? reg.runtimes.get(this.ownerDocument) : undefined;
        if (runtime) {
          runtime.setFrameAttribute(runtime.adopt(this), lower, null);
          return;
        }
      }
      return origRemove.call(this, name);
    };
    Object.defineProperty(elProto, hookedKey, { value: true });
  }
}

// ─── postMessage bridge ─────────────────────────────────────────────────────

function deliverMessage(
  targetWin: AnyWin, data: unknown, origin: string | null, source: AnyWin,
): void {
  try {
    let cloned = data;
    try {
      cloned = structuredClone(data);
    } catch { /* pass as-is; same process */ }
    const EventCtor = targetWin.MessageEvent;
    const event = new EventCtor('message', {
      data: cloned,
      origin: origin ?? 'null',
      source,
    });
    targetWin.dispatchEvent(event);
  } catch { /* delivery is best effort */ }
}

function targetOriginAllows(targetOrigin: unknown, recipientOrigin: string | null): boolean {
  if (targetOrigin === undefined || targetOrigin === '*') return true;
  if (typeof targetOrigin === 'object' && targetOrigin !== null) {
    return targetOriginAllows(
      (targetOrigin as { targetOrigin?: unknown }).targetOrigin, recipientOrigin);
  }
  if (typeof targetOrigin !== 'string') return false;
  if (targetOrigin === '/') return true; // same-origin shorthand, sender-checked by caller shape
  return recipientOrigin !== null && targetOrigin === recipientOrigin;
}

// ─── Runtime ────────────────────────────────────────────────────────────────

export class IframeRuntime {
  readonly pageUrl: string;
  private opts: IframeRuntimeOptions;
  private parentWin: AnyWin;
  private jar: StoredCookie[];
  private records: FrameRecord[] = [];
  private pending = 0;
  private closedAll = false;

  constructor(parentWin: AnyWin, opts: IframeRuntimeOptions) {
    this.parentWin = parentWin;
    this.opts = opts;
    this.pageUrl = opts.pageUrl;
    this.jar = sanitizeJar(opts.cookies);
    registry().runtimes.set(parentWin.document, this);
  }

  get pendingCount(): number {
    return this.pending;
  }

  /** Adopt every iframe already in the document (static HTML). */
  scan(): void {
    try {
      for (const el of Array.from(this.parentWin.document.querySelectorAll('iframe'))) {
        const record = this.adopt(el as AnyEl);
        this.maybeStartLoad(record);
      }
    } catch { /* scan is best effort */ }
  }

  /** Insertion hook: adopt inserted iframes and their descendants. */
  handleInsertion(node: AnyEl): void {
    const frames: AnyEl[] = [];
    if (node?.tagName?.toLowerCase() === 'iframe') frames.push(node);
    if (node?.querySelectorAll) {
      for (const found of Array.from(node.querySelectorAll('iframe'))) {
        frames.push(found as AnyEl);
      }
    }
    for (const el of frames) {
      const record = this.adopt(el);
      // Load starts after insertion settles: page code commonly
      // sets src right after appendChild, and the blank window
      // must exist synchronously either way.
      setTimeout(() => this.maybeStartLoad(record), 0);
    }
  }

  adopt(element: AnyEl): FrameRecord {
    const reg = registry();
    const existing = reg.records.get(element);
    if (existing) return existing;

    const rawSrc = element.getAttribute?.('data-hollow-frame-src') ??
      element.getAttribute?.('src') ?? null;
    const rawSrcdoc = element.getAttribute?.('data-hollow-frame-srcdoc') ??
      element.getAttribute?.('srcdoc') ?? null;
    // Strip live attributes through the data form so the DOM
    // runtime never loads or errors on them, and the checkpoint
    // carries the source in inert form.
    try {
      if (rawSrc !== null) {
        rawSetAttribute(element, 'data-hollow-frame-src', rawSrc);
        rawRemoveAttribute(element, 'src');
      }
      if (rawSrcdoc !== null) {
        rawSetAttribute(element, 'data-hollow-frame-srcdoc', rawSrcdoc);
        rawRemoveAttribute(element, 'srcdoc');
      }
    } catch { /* attribute shaping is best effort */ }

    const depth = this.opts.depth + 1;
    const initialUrl = rawSrcdoc !== null ? 'about:srcdoc' : 'about:blank';
    const sandboxAttr = element.getAttribute?.('sandbox') ?? null;
    const sandboxScripts = sandboxAttr === null ||
      sandboxAttr.trim().toLowerCase().split(/\s+/).includes('allow-scripts');
    const childWin = this.opts.createWindow(
      initialUrl, this.opts.jsEnabled && sandboxScripts);
    const record: FrameRecord = {
      element,
      runtime: this,
      rawSrc,
      rawSrcdoc,
      sandbox: element.getAttribute?.('sandbox') ?? null,
      childWin,
      committedUrl: initialUrl,
      origin: originOf(this.pageUrl),
      access: true,
      status: 'loading',
      depth,
      loadStarted: false,
      closed: false,
      accessProxy: null,
      parentProxy: null,
      topProxy: null,
    };
    record.accessProxy = this.makeAccessProxy(record);
    record.parentProxy = this.makeParentProxy(record, this.parentWin, false);
    record.topProxy = this.makeParentProxy(record, this.opts.topWindow, true);
    this.wireChild(record);
    reg.records.set(element, record);
    this.records.push(record);
    this.opts.budget.frames++;
    return record;
  }

  setFrameAttribute(record: FrameRecord, name: 'src' | 'srcdoc', value: string | null): void {
    if (name === 'src') {
      record.rawSrc = value;
      try {
        if (value === null) rawRemoveAttribute(record.element, 'data-hollow-frame-src');
        else rawSetAttribute(record.element, 'data-hollow-frame-src', value);
      } catch { /* best effort */ }
      if (record.rawSrcdoc === null) {
        record.loadStarted = false;
        this.maybeStartLoad(record);
      }
    } else {
      record.rawSrcdoc = value;
      try {
        if (value === null) rawRemoveAttribute(record.element, 'data-hollow-frame-srcdoc');
        else rawSetAttribute(record.element, 'data-hollow-frame-srcdoc', value);
      } catch { /* best effort */ }
      record.loadStarted = false;
      this.maybeStartLoad(record);
    }
  }

  sandboxChanged(element: AnyEl): void {
    const record = registry().records.get(element);
    if (!record) return;
    record.sandbox = element.getAttribute?.('sandbox') ?? null;
    record.loadStarted = false;
    this.maybeStartLoad(record);
  }

  private maybeStartLoad(record: FrameRecord, force = false): void {
    if (record.closed || this.closedAll) return;
    if (record.loadStarted && !force) return;
    if (!record.element.isConnected && !force) {
      // Detached frames load on insertion, like browsers.
      setTimeout(() => this.maybeStartLoad(record), 0);
      return;
    }
    record.loadStarted = true;
    const work = this.load(record).catch(err => {
      record.status = 'error';
      record.reason = err instanceof Error ? err.message : String(err);
      this.fireLoad(record, 'error');
    });
    this.pending++;
    this.opts.trackPending(work.finally(() => { this.pending--; }));
  }

  private sandboxFlags(record: FrameRecord): Set<string> | null {
    if (record.sandbox === null) return null;
    return new Set(record.sandbox.trim().toLowerCase().split(/\s+/).filter(Boolean));
  }

  private async load(record: FrameRecord): Promise<void> {
    const flags = this.sandboxFlags(record);
    const scriptsAllowed = this.opts.jsEnabled &&
      (flags === null || flags.has('allow-scripts'));
    const opaque = flags !== null && !flags.has('allow-same-origin');
    const parentOrigin = originOf(this.pageUrl);

    if (record.depth > MAX_FRAME_DEPTH) {
      record.status = 'skipped-depth';
      record.reason = `frame depth ${record.depth} exceeds cap ${MAX_FRAME_DEPTH}`;
      this.fireLoad(record, 'load');
      return;
    }
    if (this.opts.budget.frames > MAX_FRAMES_TOTAL &&
        record.rawSrcdoc === null && record.rawSrc) {
      record.status = 'skipped-cap';
      record.reason = `frame count cap ${MAX_FRAMES_TOTAL} reached`;
      this.fireLoad(record, 'load');
      return;
    }

    // srcdoc: no network, inherits origin unless sandboxed opaque.
    if (record.rawSrcdoc !== null) {
      record.origin = opaque ? null : parentOrigin;
      record.access = !opaque;
      record.committedUrl = 'about:srcdoc';
      await this.buildInto(record, record.rawSrcdoc, 'about:srcdoc', scriptsAllowed, opaque);
      record.status = 'loaded';
      this.fireLoad(record, 'load');
      return;
    }

    const raw = (record.rawSrc ?? '').trim();
    if (!raw || raw === 'about:blank') {
      record.origin = opaque ? null : parentOrigin;
      record.access = !opaque;
      record.committedUrl = 'about:blank';
      record.status = 'loaded-blank';
      this.fireLoad(record, 'load');
      return;
    }

    let target: URL;
    try {
      target = new URL(raw, this.pageUrl);
    } catch {
      record.status = 'error';
      record.reason = 'invalid frame URL';
      this.fireLoad(record, 'error');
      return;
    }

    if (target.protocol === 'data:') {
      const comma = target.href.indexOf(',');
      const meta = target.href.slice(5, comma);
      const data = target.href.slice(comma + 1);
      const html = /;base64$/i.test(meta)
        ? Buffer.from(data, 'base64').toString('utf8')
        : decodeURIComponent(data);
      record.origin = null;
      record.access = false;
      record.committedUrl = 'data:';
      await this.buildInto(record, html, 'about:blank', scriptsAllowed, true);
      record.status = 'loaded';
      this.fireLoad(record, 'load');
      return;
    }

    if (target.protocol === 'javascript:') {
      record.origin = opaque ? null : parentOrigin;
      record.access = !opaque;
      record.committedUrl = 'about:blank';
      if (scriptsAllowed) {
        try {
          record.childWin.eval(decodeURIComponent(target.href.slice('javascript:'.length)));
        } catch (err) {
          this.opts.onError(err instanceof Error ? err.message : String(err), 'javascript: frame');
        }
      }
      record.status = 'loaded-blank';
      this.fireLoad(record, 'load');
      return;
    }

    if (target.protocol !== 'http:' && target.protocol !== 'https:') {
      record.status = 'blocked';
      record.reason = `frame scheme ${target.protocol} not allowed`;
      this.fireLoad(record, 'error');
      return;
    }

    if (!this.opts.loadExternal && target.origin !== parentOrigin) {
      // SSR-rich perceives skip external subresources for latency.
      // Same-origin frame documents still load (their content is
      // page content an agent may need to act on); cross-origin
      // frames wait for an act rebuild, which loads externals.
      record.status = 'skipped-external-policy';
      record.reason = 'external resources skipped for this perceive; act rebuild loads frames';
      record.origin = opaque ? null : target.origin;
      record.access = false;
      this.fireLoad(record, 'load');
      return;
    }
    if (this.opts.budget.httpFrames >= MAX_FRAMES_HTTP) {
      record.status = 'skipped-cap';
      record.reason = `http frame cap ${MAX_FRAMES_HTTP} reached`;
      this.fireLoad(record, 'load');
      return;
    }
    this.opts.budget.httpFrames++;

    if (process.env.HOLLOW_DEBUG_FRAMES) console.log('[frames] load', target.href);
    await this.acquireSlot();
    if (process.env.HOLLOW_DEBUG_FRAMES) console.log('[frames] slot', target.href);
    try {
      const fetched = await this.fetchFrameDocument(record, target);
      if (process.env.HOLLOW_DEBUG_FRAMES) console.log('[frames] fetched', target.href, fetched?.html.length);
      if (!fetched) return; // status and load/error already set
      const { html, finalUrl } = fetched;
      const finalOrigin = originOf(finalUrl);
      record.origin = opaque ? null : finalOrigin;
      record.access = !opaque && finalOrigin === parentOrigin;
      record.committedUrl = finalUrl;
      await this.buildInto(record, html, finalUrl, scriptsAllowed, opaque);
      if (process.env.HOLLOW_DEBUG_FRAMES) console.log('[frames] built', finalUrl);
      record.status = 'loaded';
      this.fireLoad(record, 'load');
    } finally {
      this.releaseSlot();
    }
  }

  private async acquireSlot(): Promise<void> {
    const budget = this.opts.budget;
    if (budget.active < MAX_FRAME_CONCURRENT) {
      budget.active++;
      return;
    }
    await new Promise<void>(resolve => budget.queue.push(resolve));
    budget.active++;
  }

  private releaseSlot(): void {
    const budget = this.opts.budget;
    budget.active = Math.max(0, budget.active - 1);
    const next = budget.queue.shift();
    if (next) next();
  }

  private async fetchFrameDocument(
    record: FrameRecord, target: URL,
  ): Promise<{ html: string; finalUrl: string } | null> {
    let current = target.href;
    for (let hop = 0; hop <= 5; hop++) {
      const block = await urlBlockReason(current);
      if (block) {
        record.status = 'blocked';
        record.reason = block === 'Invalid URL' ? block : 'frame URL not allowed (SSRF guard)';
        this.fireLoad(record, 'error');
        return null;
      }
      const headers: Record<string, string> = {
        Accept: 'text/html,application/xhtml+xml',
        Referer: this.pageUrl,
      };
      // Cookies only same-site: the jar has no SameSite record, so
      // cross-site sending could leak cookies a browser withholds.
      if (isSameSite(this.pageUrl, current)) {
        const cookie = cookieHeaderForUrl(this.jar, current);
        if (cookie) headers.Cookie = cookie;
      }
      let response: Response;
      try {
        response = await fetch(current, {
          headers,
          redirect: 'manual',
          signal: typeof AbortSignal !== 'undefined' &&
            typeof AbortSignal.timeout === 'function'
            ? AbortSignal.timeout(FRAME_FETCH_TIMEOUT_MS) : undefined,
        });
      } catch (err) {
        record.status = 'error';
        record.reason = err instanceof Error ? err.message : 'frame fetch failed';
        this.fireLoad(record, 'error');
        return null;
      }
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get('location');
        if (!location) {
          record.status = 'error';
          record.reason = 'frame redirect without Location';
          this.fireLoad(record, 'error');
          return null;
        }
        current = new URL(location, current).href;
        continue;
      }
      // Framing policy headers.
      const xfo = response.headers.get('x-frame-options')?.toLowerCase().trim();
      const parentOrigin = originOf(this.pageUrl);
      const frameOrigin = originOf(current);
      if (xfo === 'deny' || (xfo === 'sameorigin' && frameOrigin !== parentOrigin)) {
        record.status = 'blocked';
        record.reason = `X-Frame-Options ${xfo}`;
        this.fireLoad(record, 'error');
        return null;
      }
      const csp = response.headers.get('content-security-policy') ?? '';
      const ancestors = csp.match(/frame-ancestors\s+([^;]+)/i)?.[1]?.trim().toLowerCase();
      if (ancestors) {
        const allowed = ancestors.split(/\s+/).some(token =>
          token === '*' ||
          (token === "'self'" && frameOrigin === parentOrigin) ||
          token === parentOrigin);
        if (!allowed) {
          record.status = 'blocked';
          record.reason = 'frame-ancestors policy';
          this.fireLoad(record, 'error');
          return null;
        }
      }
      const buffer = Buffer.from(await response.arrayBuffer());
      if (buffer.length > MAX_FRAME_BYTES ||
          this.opts.budget.bytes + buffer.length > MAX_FRAME_BYTES * MAX_FRAMES_HTTP) {
        record.status = 'blocked';
        record.reason = `frame document exceeds ${MAX_FRAME_BYTES} byte cap`;
        this.fireLoad(record, 'error');
        return null;
      }
      this.opts.budget.bytes += buffer.length;
      // Same-site Set-Cookie: inject non-HttpOnly into the frame
      // document after build via the child cookie option. Cross-
      // site Set-Cookie is dropped, matching third-party blocking.
      if (isSameSite(this.pageUrl, current)) {
        const setCookies = typeof response.headers.getSetCookie === 'function'
          ? response.headers.getSetCookie()
          : [];
        for (const header of setCookies) {
          const parsed = parseSetCookie(header, current);
          if (parsed && !parsed.httpOnly) {
            this.jar = [...this.jar.filter(c =>
              !(c.name === parsed.name && c.domain === parsed.domain && c.path === parsed.path)),
              parsed];
          }
        }
      }
      return { html: buffer.toString('utf8'), finalUrl: current };
    }
    record.status = 'error';
    record.reason = 'too many frame redirects';
    this.fireLoad(record, 'error');
    return null;
  }

  private async buildInto(
    record: FrameRecord, html: string, url: string,
    scriptsAllowed: boolean, opaque: boolean,
  ): Promise<void> {
    const sameSite = url.startsWith('http') && isSameSite(this.pageUrl, url);
    const cookies = opaque ? [] : sameSite || url === 'about:srcdoc' ? this.jar : [];
    // Navigation commit: the precreated blank window has an opaque
    // origin, so its location can never be rewritten to an http(s)
    // URL (history.replaceState throws, silently caught upstream)
    // and parent code checking contentWindow.location.href sees
    // about:blank forever, retrying side-channel frames until it
    // gives up. Browsers swap the inner window on navigation while
    // the WindowProxy identity persists; the access proxy here is
    // that identity, so build http(s) documents in a fresh window
    // created at the final URL and retire the blank one.
    const reuseBlank = !url.startsWith('http');
    const previousWin = record.childWin;
    await this.opts.buildChild(html, url, {
      cookies,
      // SSR-rich perceives map same-origin frame content without
      // executing frame scripts: a synchronous frame script would
      // block the parent settle poll. Act rebuilds run them.
      disableJavaScriptEvaluation: !scriptsAllowed ||
        (!this.opts.loadExternal && url.startsWith('http')),
      onWindowReady: (win) => {
        record.childWin = win;
        this.wireChild(record);
      },
    }, reuseBlank ? record.childWin : null);
    if (!reuseBlank && previousWin && previousWin !== record.childWin) {
      try { previousWin.happyDOM?.close(); } catch { /* already closed */ }
    }
  }

  /** parent/top/frameElement/opener wiring on the child window. */
  private wireChild(record: FrameRecord): void {
    const child = record.childWin;
    try {
      Object.defineProperty(child, 'parent', { value: record.parentProxy, configurable: true });
    } catch { /* best effort */ }
    try {
      Object.defineProperty(child, 'top', { value: record.topProxy, configurable: true });
    } catch { /* best effort */ }
    try {
      Object.defineProperty(child, 'frameElement', {
        value: record.access ? record.element : null, configurable: true,
      });
    } catch { /* best effort */ }
    try {
      Object.defineProperty(child, 'opener', { value: null, configurable: true });
    } catch { /* best effort */ }
  }

  /**
   * The window object parent code receives as contentWindow.
   * Same-origin: forwarding proxy whose postMessage bridges with
   * correct origin/source. Cross-origin: whitelist surface only.
   */
  private makeAccessProxy(record: FrameRecord): AnyWin {
    const runtime = this;
    return new Proxy({}, {
      get(_target, prop) {
        const child = record.childWin;
        if (prop === 'postMessage') {
          return (data: unknown, targetOrigin?: unknown) => {
            if (!targetOriginAllows(targetOrigin, record.origin)) return;
            deliverMessage(child, data, originOf(runtime.pageUrl), runtime.parentWin);
          };
        }
        if (!record.access) {
          switch (prop) {
            case 'closed': return record.closed;
            case 'focus': return () => undefined;
            case 'blur': return () => undefined;
            case 'parent': return runtime.parentWin;
            case 'top': return runtime.opts.topWindow;
            case 'self': case 'window': case 'frames': return record.accessProxy;
            case 'length': return 0;
            case 'opener': return null;
            case 'frameElement': return null;
            case 'name': return record.element.getAttribute?.('name') ?? '';
            case 'location': return {
              set href(value: string) {
                runtime.setFrameAttribute(record, 'src', String(value));
              },
              assign(value: string) {
                runtime.setFrameAttribute(record, 'src', String(value));
              },
              replace(value: string) {
                runtime.setFrameAttribute(record, 'src', String(value));
              },
            };
            default: return undefined;
          }
        }
        const value = Reflect.get(child, prop, child);
        return typeof value === 'function' ? value.bind(child) : value;
      },
      set(_target, prop, value) {
        if (!record.access) return false;
        return Reflect.set(record.childWin, prop, value, record.childWin);
      },
      has(_target, prop) {
        if (!record.access) {
          return ['postMessage', 'closed', 'focus', 'blur', 'parent', 'top',
            'self', 'window', 'frames', 'length', 'opener', 'name', 'location']
            .includes(String(prop));
        }
        return Reflect.has(record.childWin, prop);
      },
    });
  }

  /**
   * The window object frame code receives as parent/top. When the
   * frame may access the parent (same-origin, not opaque) it
   * forwards; otherwise only the cross-origin surface, with top
   * navigation gated by sandbox.
   */
  private makeParentProxy(record: FrameRecord, targetWin: AnyWin, isTop: boolean): AnyWin {
    const runtime = this;
    return new Proxy({}, {
      get(_target, prop) {
        if (prop === 'postMessage') {
          return (data: unknown, targetOrigin?: unknown) => {
            const recipientOrigin = targetWin === runtime.parentWin
              ? originOf(runtime.pageUrl)
              : originOf(String(targetWin.location?.href ?? ''));
            if (!targetOriginAllows(targetOrigin, recipientOrigin)) return;
            deliverMessage(targetWin, data, record.origin, record.accessProxy);
          };
        }
        const mayAccess = record.access &&
          originOf(String(targetWin.location?.href ?? '')) === record.origin;
        if (!mayAccess) {
          switch (prop) {
            case 'closed': return false;
            case 'focus': return () => undefined;
            case 'blur': return () => undefined;
            case 'self': case 'window': case 'frames': return record.parentProxy;
            case 'length': return 0;
            case 'opener': return null;
            case 'location': return {
              set href(value: string) {
                const flags = runtime.sandboxFlags(record);
                const allowed = flags === null || flags.has('allow-top-navigation') ||
                  flags.has('allow-top-navigation-by-user-activation');
                if (!allowed) {
                  runtime.opts.onError('sandboxed frame blocked from top navigation', record.committedUrl);
                  return;
                }
                try { targetWin.location.href = String(value); } catch { /* ignore */ }
              },
            };
            default: return undefined;
          }
        }
        const value = Reflect.get(targetWin, prop, targetWin);
        return typeof value === 'function' ? value.bind(targetWin) : value;
      },
      set(_target, prop, value) {
        const mayAccess = record.access &&
          originOf(String(targetWin.location?.href ?? '')) === record.origin;
        if (!mayAccess) return false;
        return Reflect.set(targetWin, prop, value, targetWin);
      },
    });
  }

  private fireLoad(record: FrameRecord, type: 'load' | 'error'): void {
    try {
      const EventCtor = this.parentWin.Event;
      const event = new EventCtor(type);
      (event as AnyEl).__hollowFrameEvent = true;
      record.element.dispatchEvent?.(event);
    } catch { /* best effort */ }
  }

  publicFrames(): FrameInfo[] {
    return this.records.map(record => ({
      src: publicSrc(record.rawSrc, record.rawSrcdoc, this.pageUrl),
      origin: record.origin,
      sameOrigin: record.access,
      status: record.status,
      reason: record.reason,
      depth: record.depth,
      sandbox: record.sandbox ?? undefined,
    }));
  }

  /** Same-origin frame documents, for map/actionable descent. */
  accessibleFrameDocuments(): Array<{ document: AnyWin; info: FrameInfo }> {
    const out: Array<{ document: AnyWin; info: FrameInfo }> = [];
    const infos = this.publicFrames();
    this.records.forEach((record, i) => {
      if (record.access && !record.closed && record.status === 'loaded') {
        out.push({ document: record.childWin.document, info: infos[i] });
      }
    });
    return out;
  }

  closeAll(): void {
    if (this.closedAll) return;
    this.closedAll = true;
    for (const record of this.records) {
      record.closed = true;
      try { record.childWin.happyDOM?.close(); } catch { /* already closed */ }
    }
  }
}

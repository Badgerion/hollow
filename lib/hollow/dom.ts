/**
 * Happy DOM setup — parses HTML, executes JS, and captures the live DOM.
 *
 * Returns the window + document for CSS resolution and layout.
 * All JS errors are forwarded to the VitalityMonitor.
 */

import { Window } from 'happy-dom';
import { createVitalityMonitor, type VitalityMonitor } from './vitality';
import { applyGPUPresenceLayer } from './gpu-presence';
import { documentCookieStrings, cookieHeaderForUrl, sanitizeJar } from './cookies';
import { installSubresourceGuard, urlBlockReason } from './ssrf';
import { classifyUploadRoute, extractUploadSessionId } from './uploads';

// Page scripts fetch subresources through raw http/https; guard that
// path against private targets before any window exists.
installSubresourceGuard();
import type { StoredCookie, ExecutionSettings, StorageSnapshot, PopupRecord, LiveConnectionRecord, NetworkRequestRecord } from './types';
import { randomUUID } from 'crypto';
import { injectStorage } from './storage';
import { installIndexedDB, type IndexedDBController } from './indexeddb';
import { serializeDocument, restoreSerializedState } from './serialize';
import { ModuleRuntime, inertifyModuleScripts, installModuleInsertionHooks, registerModuleRuntime } from './modules';
import { ClassicScriptRuntime, splitClassicScripts } from './classic-scripts';
import { isActionable } from './actionable';
import {
  IframeRuntime, inertifyIframes, installFrameHooks, newFrameBudget,
  type FrameBudget, type FrameInfo,
} from './iframes';
export { isActionable };

// A page's unhandled promise rejection is a page error, not a
// browser crash: route it to active vitality monitors instead of
// letting Node terminate the invocation.
const rejectionSinks = new Set<(message: string) => void>();
let rejectionHandlerInstalled = false;
function registerRejectionSink(vitality: VitalityMonitor): void {
  // Factory scope only: a sink closure created inside buildDOM
  // would retain the whole build scope, window included.
  const sink = (message: string) => vitality.capture(message);
  rejectionSinks.add(sink);
  setTimeout(() => rejectionSinks.delete(sink), 60_000).unref?.();
}

function ensureRejectionHandler(): void {
  if (rejectionHandlerInstalled || typeof process === 'undefined') return;
  rejectionHandlerInstalled = true;
  process.on('unhandledRejection', (reason: unknown) => {
    const message = `Unhandled rejection: ${
      reason instanceof Error ? reason.message : String(reason)}`;
    if (rejectionSinks.size === 0) {
      console.error(`[hollow/dom] ${message}`);
      return;
    }
    for (const sink of rejectionSinks) {
      try { sink(message); } catch { /* sink gone */ }
    }
  });
}

export interface DOMResult {
  window: Window;
  document: Window['document'];
  vitality: VitalityMonitor;
  html: string;
  jsExecutionTimedOut: boolean;
  reactDetected: boolean;
  /** Actionable elements present in the server-rendered HTML, before JS. */
  ssrActionable: number;
  /** True when external script/stylesheet files were allowed to load. */
  /** Pop-ups opened by page scripts during execution (phase 3). */
  popups: PopupRecord[];
  /** WebSocket/EventSource attempts recorded, not held (keeper tier holds). */
  liveConnections: LiveConnectionRecord[];
  /** Page fetch/XHR requests recorded by the network engine (phase 3). */
  networkRequests: NetworkRequestRecord[];
  /** File inputs whose chooser was triggered (dynamic uploaders). */
  fileChoosers: FileChooserRecord[];
  /** IndexedDB shim controller: drain before harvest. */
  indexedDB: IndexedDBController;
  externalResourcesLoaded: boolean;
  /** True when the page had external stylesheet links that were not loaded. */
  skippedExternalCss: boolean;
  timings: { parseMs: number; jsWaitMs: number };
  /** Iframes on the page: origin, access, load status. No frame content. */
  frames: FrameInfo[];
}

export interface FileChooserRecord {
  accept?: string;
  multiple: boolean;
  capture?: string;
  element: unknown;
}

export interface BuildDOMOptions {
  /**
   * auto (default): skip external JS/CSS files when the server-rendered
   * HTML already carries a rich actionable structure. External bundles on
   * such pages cost seconds, and hydration can destroy good SSR content
   * (BBC empties its own root inside Happy DOM). Inline scripts still run.
   * full: always load external files (act needs real click handlers).
   * none: never load external files.
   */
  externalResources?: 'auto' | 'full' | 'none';
  /**
   * Session cookie jar. Non-HttpOnly cookies matching the page URL are
   * injected into document.cookie before any page script runs. HttpOnly
   * cookies are never exposed to scripts.
   */
  cookies?: StoredCookie[];
  /**
   * Origin storage snapshot (v2 tab path), injected into
   * localStorage/sessionStorage before any page script runs.
   */
  storage?: StorageSnapshot;
  /** Profile settings (v2 tab path): viewport, UA, locale, timezone. */
  settings?: ExecutionSettings;
  /**
   * Do not evaluate page JavaScript. For re-reading a checkpoint:
   * the stored HTML is already the post-JS serialized DOM, so
   * re-running scripts adds side effects and nondeterminism without
   * adding content. Stylesheets still load per externalResources.
   */
  disableJavaScriptEvaluation?: boolean;
  /**
   * Load external stylesheets. Default follows externalResources.
   * Act rebuilds set false: click/fill handlers do not need CSS
   * files, and fetching them is pure latency before dispatch.
   * Inline styles still apply.
   */
  externalCss?: boolean;
  /**
   * act: rebuild exists so handlers register before dispatch, not
   * to produce a map. Shorter quiet windows, and pending same-origin
   * mutation/beacon requests do not block settling (boot data GETs
   * still do). Default perceive profile is unchanged.
   */
  settleProfile?: 'perceive' | 'act';
  /** Internal: iframe nesting depth of this document (0 = top page). */
  frameDepth?: number;
  /** Internal: shared iframe budget across the frame tree. */
  frameBudget?: FrameBudget;
  /** Internal: top window for frame parent/top wiring. */
  frameTopWindow?: unknown;
  /** Internal: reuse a precreated window (iframe blank window identity). */
  precreatedWindow?: Window;
  /** Internal: called with the window before document.write. */
  onWindowReady?: (win: Window) => void;
}

/**
 * Count actionable elements in raw HTML without parsing it.
 *
 * Only body markup counts. Tag-shaped text inside scripts, styles,
 * templates, noscript blocks, comments, and head metadata is not
 * rendered structure: SPA shells embed their data payload (job
 * descriptions, CMS content) as JSON in an inline script, and the
 * links inside that payload used to make an empty spinner shell
 * look SSR-rich. That classification disabled external bundle
 * loading, so the app that would have rendered the page never ran
 * and the map came back blank.
 */
export function countSsrActionable(html: string): number {
  let markup = html;
  const body = markup.match(/<body\b[^>]*>([\s\S]*?)<\/body\s*>/i);
  if (body) markup = body[1];
  markup = markup
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, ' ')
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript\s*>/gi, ' ')
    .replace(/<template\b[^>]*>[\s\S]*?<\/template\s*>/gi, ' ')
    .replace(/<textarea\b[^>]*>[\s\S]*?<\/textarea\s*>/gi, '<textarea>');
  return (markup.match(/<(a|button|input|select|textarea)[\s>]/gi) ?? []).length;
}

/** SSR structure rich enough that external bundles add risk, not content. */
export const SSR_RICH_ACTIONABLE = 15;

const VIEWPORT_WIDTH = parseInt(process.env.HOLLOW_VIEWPORT_WIDTH ?? '1280', 10);
const VIEWPORT_HEIGHT = parseInt(process.env.HOLLOW_VIEWPORT_HEIGHT ?? '800', 10);

// All Happy DOM windows can share the same input prototype. The shared
// click hook must never capture a particular page or another page's hook.
type ChooserInput = {
  type?: string; accept?: string; multiple?: boolean; disabled?: boolean;
  getAttribute?: (name: string) => string | null;
  __hollowChooserAt?: number;
} & { ownerDocument?: object | null };
type ChooserHandlers = WeakMap<object, (el: ChooserInput) => void>;
const chooserKey = Symbol.for('hollow.chooserHandlers.v1');

function getChooserHandlers(proto: { click: (this: ChooserInput) => void; [chooserKey]?: ChooserHandlers }): ChooserHandlers {
  if (Object.prototype.hasOwnProperty.call(proto, chooserKey)) return proto[chooserKey]!;
  const handlers: ChooserHandlers = new WeakMap();
  const original = proto.click;
  proto.click = function (this: ChooserInput) {
    if (this.ownerDocument) handlers.get(this.ownerDocument)?.(this);
    return original.call(this);
  };
  Object.defineProperty(proto, chooserKey, { value: handlers });
  return handlers;
}

export async function buildDOM(html: string, url: string, options: BuildDOMOptions = {}): Promise<DOMResult> {
  const vitality = createVitalityMonitor();
  ensureRejectionHandler();
  registerRejectionSink(vitality);

  // Happy DOM loads subresources with direct sockets and ignores
  // HTTP(S)_PROXY, which crashes the process with unhandled EPROTO in
  // proxied environments. Disable file loading there; inline scripts and
  // styles still run, and SSR HTML carries the structure.
  const proxyConfigured = !!(
    process.env.HTTPS_PROXY || process.env.https_proxy ||
    process.env.HTTP_PROXY || process.env.http_proxy ||
    process.env.ALL_PROXY || process.env.all_proxy
  );

  const ssrActionable = countSsrActionable(html);
  const ssrRich = ssrActionable >= SSR_RICH_ACTIONABLE;
  const mode = options.externalResources ?? 'auto';
  const loadExternal = !proxyConfigured && (mode === 'full' || (mode === 'auto' && !ssrRich));
  const skippedExternalCss = !loadExternal && /<link[^>]+rel=["']?stylesheet/i.test(html);
  if (!loadExternal && mode === 'auto' && ssrRich) {
    console.log(`[hollow/dom] SSR-rich page (${ssrActionable} actionable in HTML), skipping external JS/CSS files`);
  }

  const createWindow = (winUrl: string, jsOverride?: boolean): Window => new Window({
    url: winUrl,
    width: options.settings?.viewport?.width ?? VIEWPORT_WIDTH,
    height: options.settings?.viewport?.height ?? VIEWPORT_HEIGHT,
    settings: {
      disableJavaScriptFileLoading: !loadExternal,
      // Happy DOM 21 disables JS evaluation and CSS file loading by
      // default; the old disable* flags are deprecated and ignored.
      enableJavaScriptEvaluation: jsOverride ?? !options.disableJavaScriptEvaluation,
      enableCSSFileLoading: loadExternal && options.externalCss !== false,
      handleDisabledFileLoadingAsSuccess: true,
      enableFileSystemHttpRequests: false,
      suppressInsecureJavaScriptEnvironmentWarning: true,
      // Frame documents load through hollow's iframe runtime
      // (SSRF-guarded fetch, caps, sandbox, origin rules), never
      // through the DOM runtime's own socket stack.
      enableIframePageLoading: false,
    },
  });
  const window = options.precreatedWindow ?? createWindow(url);
  if (options.precreatedWindow && url !== 'about:srcdoc') {
    try {
      if (window.location.href !== url) {
        window.history.replaceState(null, '', url);
      }
    } catch { /* location shaping is best effort */ }
  }
  // A precreated frame window may have been created with script
  // evaluation on for the blank side channel; sync it to this
  // build's policy so sandbox and SSR-perceive frame documents do
  // not execute inline scripts during parse.
  try {
    const settings = (window as unknown as {
      happyDOM?: { settings?: Record<string, unknown> };
    }).happyDOM?.settings;
    if (settings) {
      settings.enableJavaScriptEvaluation =
        !options.disableJavaScriptEvaluation;
      settings.disableJavaScriptEvaluation =
        !!options.disableJavaScriptEvaluation;
    }
  } catch { /* settings sync is best effort */ }
  options.onWindowReady?.(window);

  // Intercept JS runtime errors → Vitality Monitor
  window.addEventListener('error', (event) => {
    const errEvent = event as unknown as ErrorEvent;
    vitality.capture(
      errEvent.message ?? String(errEvent),
      errEvent.filename,
      errEvent.lineno,
      errEvent.colno
    );
  });

  // window.onerror is special in browsers: the handler receives
  // (message, source, lineno, colno, error), not an ErrorEvent.
  // The DOM runtime dispatches error events to the property
  // handler like any listener, so error-reporting code that
  // treats its first argument as a string throws inside the
  // handler and can abort whatever the error interrupted.
  // Translate: store the page handler behind an accessor and
  // invoke it with the classic arguments on error events.
  try {
    const w = window as unknown as Record<string, unknown>;
    if (!w.__hollowOnerrorHooked) {
      w.__hollowOnerrorHooked = true;
      let handler: unknown = null;
      let wrapped: unknown = null;
      Object.defineProperty(window, 'onerror', {
        configurable: true,
        enumerable: true,
        // The DOM runtime invokes the property handler with the
        // ErrorEvent itself; the wrapper translates that call to
        // classic arguments and passes direct string-argument
        // calls through unchanged.
        get: () => {
          if (typeof handler !== 'function') return handler;
          if (!wrapped) {
            const fn = handler as (...args: unknown[]) => unknown;
            wrapped = (...args: unknown[]) => {
              const first = args[0] as ErrorEvent | undefined;
              if (first && typeof first === 'object' &&
                  first.type === 'error' && 'message' in first) {
                return fn.call(window,
                  first.message ?? String(first),
                  first.filename ?? '', first.lineno ?? 0,
                  first.colno ?? 0, first.error);
              }
              return fn.apply(window, args);
            };
          }
          return wrapped;
        },
        set: (value: unknown) => { handler = value; wrapped = null; },
      });
    }
  } catch { /* onerror translation is best effort */ }

  // Intercept unhandled promise rejections
  window.addEventListener('unhandledrejection', (event) => {
    const promiseEvent = event as unknown as PromiseRejectionEvent;
    const reason = promiseEvent.reason;
    const message =
      reason instanceof Error
        ? reason.message
        : typeof reason === 'string'
          ? reason
          : 'Unhandled promise rejection';
    vitality.capture(message);
  });

  // ── Polyfills ──────────────────────────────────────────────────────────────
  // Happy DOM does not expose these globals. Injecting them before document.write
  // means any inline <script> that runs during parsing sees them immediately.

  // TextEncoder / TextDecoder — missing in Happy DOM, needed by most modern
  // bundles (webpack runtime, React 18+, fetch polyfills, etc.)
  // Node's built-in TextEncoder is fully spec-compliant; expose it directly.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const win = window as any;
  if (!win.TextEncoder) win.TextEncoder = TextEncoder;   // Node global
  if (!win.TextDecoder) win.TextDecoder = TextDecoder;   // Node global

  // PerformanceObserver — missing in Happy DOM; needed by Next.js turbopack
  // runtime and other performance-tracking bundles. No-op: we don't care about
  // performance metrics, only DOM structure.
  if (!win.PerformanceObserver) {
    win.PerformanceObserver = class PerformanceObserver {
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      constructor(_cb: unknown) {}
      observe()      {}
      disconnect()   {}
      takeRecords()  { return []; }
    };
  }

  // Promise.prototype.finally — Happy DOM's Promise implementation may omit it.
  // Stripe and other Next.js bundles call .finally() on promise chains.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const WinPromise = (win.Promise ?? Promise) as any;
  if (WinPromise && !WinPromise.prototype.finally) {
    WinPromise.prototype.finally = function <T>(fn: () => unknown): Promise<T> {
      return this.then(
        (val: T)  => Promise.resolve(fn()).then(() => val),
        (err: unknown) => Promise.resolve(fn()).then(() => { throw err; })
      );
    };
  }

  // MessageChannel — missing in Happy DOM. React's scheduler and
  // other render queues post through it; without it they throw
  // "MessageChannel is not defined" partway through mounting (seen
  // on application forms) or fall back to slow timers. Node's
  // implementation is spec-shaped; unref the ports so a channel a
  // page leaves open never holds the invocation alive.
  if (!win.MessageChannel && typeof MessageChannel !== 'undefined') {
    const HostMessageChannel = MessageChannel;
    win.MessageChannel = class HollowMessageChannel extends HostMessageChannel {
      constructor() {
        super();
        const p1 = this.port1 as unknown as { unref?: () => void };
        const p2 = this.port2 as unknown as { unref?: () => void };
        p1.unref?.();
        p2.unref?.();
      }
    };
  }

  // IntersectionObserver — stub that never fires callbacks.
  // Sites use it for lazy-load, scroll-triggered animations, and sticky
  // headers. None of those affect initial DOM structure. A no-op constructor
  // prevents the "IntersectionObserver is not defined" throw that aborts
  // bundle execution before the rest of the page renders.
  if (!win.IntersectionObserver) {
    win.IntersectionObserver = class IntersectionObserver {
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      constructor(_cb: unknown, _opts?: unknown) {}
      observe()    {}
      unobserve()  {}
      disconnect() {}
      takeRecords() { return []; }
    };
  }

  // ── React DevTools hook ────────────────────────────────────────────────────
  // Must be injected BEFORE document.write so React registers itself on the
  // hook when its bundle initialises. React checks for this global at boot
  // time and calls hook.inject(renderer) + hook.onCommitFiberRoot(id, root).
  if (!win.__REACT_DEVTOOLS_GLOBAL_HOOK__) {
    win.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
      renderers:     new Map(),
      supportsFiber: true,
      fiberRoots:    [] as unknown[],
      isDisabled:    false,
      inject(renderer: unknown) {
        const id = this.renderers.size;
        this.renderers.set(id, renderer);
        return id;
      },
      onCommitFiberRoot(_rendererID: number, root: unknown) {
        (this.fiberRoots as unknown[]).push(root);
      },
      onCommitFiberUnmount()   {},
      onPostCommitFiberRoot()  {},
    };
  }

  // GPU presence layer — must run BEFORE document.write so that page scripts
  // executing during HTML parsing never see the unpatched APIs.
  try {
    const hostname = new URL(url).hostname;
    applyGPUPresenceLayer(window, { hostname });
  } catch {
    // Malformed URL — skip GPU patching gracefully
  }

  // Inject session cookies before document.write so inline scripts that
  // read document.cookie during parsing see them, as in a browser.
  if (options.cookies && options.cookies.length > 0) {
    for (const assignment of documentCookieStrings(options.cookies, url)) {
      try {
        window.document.cookie = assignment;
      } catch { /* a rejected assignment must not break the pipeline */ }
    }
  }

  // Profile settings (v2): navigator identity, locale, and timezone
  // formatting, applied before document.write so page scripts see the
  // profile the agent is browsing as. Date timezone offsets still follow
  // the host process; Intl formatting and resolvedOptions follow the
  // profile. Invalid timezones are ignored, never thrown.
  if (options.settings) {
    const { userAgent, locale, timezone } = options.settings;
    try {
      if (userAgent) Object.defineProperty(window.navigator, 'userAgent', { value: userAgent, configurable: true });
      if (locale) {
        Object.defineProperty(window.navigator, 'language', { value: locale, configurable: true });
        const base = locale.split('-')[0];
        Object.defineProperty(window.navigator, 'languages', {
          value: base && base !== locale ? [locale, base] : [locale],
          configurable: true,
        });
      }
      if (timezone) {
        const OrigDTF = Intl.DateTimeFormat;
        // Throws RangeError on an unknown zone: validate before patching.
        new OrigDTF('en-US', { timeZone: timezone });
        const PatchedDTF = function (locales?: string | string[], opts?: Intl.DateTimeFormatOptions) {
          return new OrigDTF(locales, { timeZone: timezone, ...(opts ?? {}) });
        } as unknown as typeof Intl.DateTimeFormat;
        (PatchedDTF as { prototype: unknown }).prototype = OrigDTF.prototype;
        PatchedDTF.supportedLocalesOf = OrigDTF.supportedLocalesOf;
        Object.defineProperty(window, 'Intl', {
          value: { ...Intl, DateTimeFormat: PatchedDTF },
          configurable: true,
        });
      }
    } catch { /* a rejected settings patch must not break the pipeline */ }
  }


  // ── Pop-ups and live connections (phase 3) ─────────────────────────────
  // window.open must not spawn a real Happy DOM browser window that
  // loads behind the agent's back. Record the pop-up; v2 turns it into
  // a tab in the same profile with an opener relationship. The fake
  // window returned keeps page scripts that check `closed` or call
  // focus()/close() from crashing.
  const popups: PopupRecord[] = [];
  const liveConnections: LiveConnectionRecord[] = [];
  try {
    win.open = (openUrl?: string, name?: string) => {
      let resolved = 'about:blank';
      try { resolved = new URL(openUrl || 'about:blank', url).toString(); } catch { /* keep blank */ }
      popups.push({ url: resolved, name: name || undefined, via: 'window.open' });
      const fake: Record<string, unknown> = {
        closed: false,
        name: name ?? '',
        location: { href: resolved, assign: () => undefined, replace: () => undefined },
        document: { write: () => undefined, close: () => undefined },
        focus: () => undefined,
        blur: () => undefined,
        close: () => { fake.closed = true; },
        postMessage: () => undefined,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      };
      return fake;
    };
  } catch { /* interception is best effort, never break the pipeline */ }
  // Happy DOM has no WebSocket/EventSource: page scripts that open a
  // live wire currently throw and can abort bundle execution. Install
  // recording stubs so the attempt is registered for the tab's live
  // connection registry instead. The stub never connects: page
  // execution is ephemeral, the keeper tier holds real wires for tabs
  // that register a connection explicitly.
  try {
    if (!win.WebSocket) {
      win.WebSocket = class HollowWebSocketStub {
        static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
        readyState = 0;
        url: string;
        protocol = '';
        onopen: unknown = null; onmessage: unknown = null;
        onerror: unknown = null; onclose: unknown = null;
        private listeners = new Map<string, Set<(ev: unknown) => void>>();
        constructor(wsUrl: string, protocols?: string | string[]) {
          this.url = String(wsUrl);
          liveConnections.push({
            id: randomUUID(), kind: 'websocket', url: this.url,
            protocols: protocols ? (Array.isArray(protocols) ? protocols : [protocols]) : undefined,
            status: 'observed', createdAt: Date.now(), updatedAt: Date.now(),
          });
        }
        send(): void { /* queued intent dies with page execution; keeper replays subscriptions */ }
        close(): void { this.readyState = 3; }
        addEventListener(type: string, fn: (ev: unknown) => void): void {
          if (!this.listeners.has(type)) this.listeners.set(type, new Set());
          this.listeners.get(type)!.add(fn);
        }
        removeEventListener(type: string, fn: (ev: unknown) => void): void {
          this.listeners.get(type)?.delete(fn);
        }
      };
    }
    if (!win.EventSource) {
      win.EventSource = class HollowEventSourceStub {
        static CONNECTING = 0; static OPEN = 1; static CLOSED = 2;
        readyState = 0;
        url: string;
        withCredentials = false;
        onopen: unknown = null; onmessage: unknown = null; onerror: unknown = null;
        constructor(esUrl: string) {
          this.url = String(esUrl);
          liveConnections.push({
            id: randomUUID(), kind: 'eventsource', url: this.url,
            status: 'observed', createdAt: Date.now(), updatedAt: Date.now(),
          });
        }
        close(): void { this.readyState = 2; }
        addEventListener(): void { /* recorded only */ }
        removeEventListener(): void { /* recorded only */ }
      };
    }
  } catch { /* stubs are best effort */ }


  // ── Network engine interception + file chooser (phase 3 uploads) ──────
  // Page JS uploads through fetch FormData, XHR, presigned PUT, and
  // chunked Blob.slice requests. Wrap fetch and XHR so every request
  // is SSRF-guarded, carries the session jar, and is recorded with
  // route classification and upload session ID for outcome
  // verification. Delegation is to Happy DOM's own fetch/XHR so page
  // semantics (CORS, FormData encoding) stay browser-like.
  const networkRequests: NetworkRequestRecord[] = [];
  const fileChoosers: FileChooserRecord[] = [];
  // Classic external scripts a loader inserts after a manifest fetch
  // are pending work settle must wait for, like module entries.
  // Fetch/XHR records do not cover script loads.
  const pendingClassicScripts = new Set<object>();
  // File chooser interception. A click that activates a file input
  // opens a chooser in a real browser; hollow records it instead of
  // blocking, and the tab layer turns it into a pending chooser the
  // agent resolves or cancels. Two activation paths must both be
  // caught: programmatic input.click() (custom buttons creating
  // hidden inputs, possibly detached) and label activation, which
  // dispatches a click event on the input without calling click().
  // Disabled inputs never open a chooser. A timestamp mark dedupes
  // the two paths for one activation.
  const recordChooser = (el: ChooserInput) => {
    if ((el.type ?? '').toLowerCase() !== 'file' || el.disabled) return;
    const now = Date.now();
    if (el.__hollowChooserAt && now - el.__hollowChooserAt < 100) return;
    el.__hollowChooserAt = now;
    fileChoosers.push({
      accept: el.accept || undefined,
      multiple: el.multiple === true,
      capture: el.getAttribute?.('capture') ?? undefined,
      element: el,
    });
  };
  try {
    const jar = sanitizeJar(options.cookies);
    const describeBody = (body: unknown): { bytes: number; fileNames: string[]; contentType?: string } => {
      const fileNames: string[] = [];
      let bytes = 0;
      let contentType: string | undefined;
      try {
        if (body && typeof body === 'object') {
          const b = body as { entries?: () => Iterable<[string, unknown]>; size?: number; name?: string; type?: string };
          if (typeof b.entries === 'function') {
            contentType = 'multipart/form-data';
            for (const [, v] of b.entries()) {
              const part = v as { name?: string; size?: number };
              if (part && typeof part === 'object' && typeof part.size === 'number') {
                bytes += part.size;
                if (part.name) fileNames.push(part.name);
              } else if (typeof v === 'string') bytes += v.length;
            }
          } else if (typeof b.size === 'number') {
            bytes = b.size;
            contentType = b.type;
            if (b.name) fileNames.push(b.name);
          }
        } else if (typeof body === 'string') bytes = body.length;
      } catch { /* body description is best effort */ }
      return { bytes, fileNames, contentType };
    };
    const headersToRecord = (headers: unknown): Record<string, string> => {
      const out: Record<string, string> = {};
      try {
        if (!headers) return out;
        if (typeof (headers as { forEach?: unknown }).forEach === 'function') {
          (headers as { forEach: (fn: (v: string, k: string) => void) => void })
            .forEach((v, k) => { out[k] = v; });
        } else if (Array.isArray(headers)) {
          for (const pair of headers as [string, string][]) out[pair[0]] = pair[1];
        } else if (typeof headers === 'object') {
          for (const [k, v] of Object.entries(headers as Record<string, unknown>)) {
            if (typeof v === 'string') out[k] = v;
          }
        }
      } catch { /* best effort */ }
      return out;
    };

    const originalFetch = win.fetch?.bind(win);
    if (originalFetch) {
      win.fetch = async (input: unknown, init?: Record<string, unknown>) => {
        const req = input as { url?: string; method?: string; headers?: unknown; body?: unknown };
        const rawUrl = typeof input === 'string' ? input : req.url ?? '';
        let absolute = rawUrl;
        try { absolute = new URL(rawUrl, url).toString(); } catch { /* keep raw */ }
        const method = String(init?.method ?? req.method ?? 'GET').toUpperCase();
        const headers = headersToRecord(init?.headers ?? req.headers);
        const bodyInfo = describeBody(init?.body ?? req.body);
        const contentType = headers['content-type'] ?? headers['Content-Type'] ?? bodyInfo.contentType;
        const record: NetworkRequestRecord = {
          method, url: absolute, via: 'fetch',
          route: classifyUploadRoute(method, absolute, contentType, headers, bodyInfo.fileNames.length > 0),
          bytesSent: bodyInfo.bytes || undefined,
          fileNames: bodyInfo.fileNames.length ? bodyInfo.fileNames : undefined,
          uploadSessionId: extractUploadSessionId(absolute, headers),
          at: Date.now(),
        };
        networkRequests.push(record);
        const block = await urlBlockReason(absolute);
        if (block) {
          record.error = block === 'Invalid URL' ? block : 'URL not allowed';
          throw new TypeError(record.error);
        }
        const cookieHeader = cookieHeaderForUrl(jar, absolute);
        const nextInit = { ...(init ?? {}) } as Record<string, unknown>;
        if (cookieHeader) {
          const existing = headersToRecord(nextInit.headers);
          if (!Object.keys(existing).some(k => k.toLowerCase() === 'cookie')) {
            nextInit.headers = { ...existing, Cookie: cookieHeader };
          }
        }
        try {
          const response = await originalFetch(input as never, nextInit as never);
          try {
            // Happy DOM clone() shares the body stream: reading a
            // clone starves page JS. Buffer once and hand the page a
            // reconstructed response with the same bytes. The record
            // stays pending (no status) until the body is buffered:
            // settle reads pending network work from these records,
            // and headers alone do not mean the page has its data.
            const buffer = await response.arrayBuffer();
            record.status = response.status;
            record.ok = response.status >= 200 && response.status < 300;
            const preview = new TextDecoder().decode(buffer.slice(0, 500));
            record.responsePreview = preview;
            record.uploadSessionId ??= extractUploadSessionId(absolute, headers, preview);
            const ResponseCtor = win.Response as unknown as typeof Response;
            return new ResponseCtor(buffer, {
              status: response.status,
              statusText: response.statusText,
              headers: response.headers as never,
            });
          } catch {
            record.status = response.status;
            record.ok = response.status >= 200 && response.status < 300;
            return response;
          }
        } catch (err) {
          record.error = err instanceof Error ? err.message : 'Fetch failed';
          throw err;
        }
      };
    }

    const OriginalXHR = win.XMLHttpRequest;
    if (OriginalXHR) {
      win.XMLHttpRequest = class HollowXHR extends OriginalXHR {
        private hollowMethod = 'GET';
        private hollowUrl = '';
        private hollowHeaders: Record<string, string> = {};
        private hollowRecord: NetworkRequestRecord | null = null;
        open(method: string, xhrUrl: string, ...rest: unknown[]): void {
          this.hollowMethod = String(method).toUpperCase();
          try { this.hollowUrl = new URL(xhrUrl, url).toString(); }
          catch { this.hollowUrl = String(xhrUrl); }
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          (super.open as any)(method, xhrUrl, ...rest);
        }
        setRequestHeader(name: string, value: string): void {
          this.hollowHeaders[name] = value;
          super.setRequestHeader(name, value);
        }
        send(body?: unknown): void {
          const bodyInfo = describeBody(body);
          const contentType = this.hollowHeaders['Content-Type'] ??
            this.hollowHeaders['content-type'] ?? bodyInfo.contentType;
          const record: NetworkRequestRecord = {
            method: this.hollowMethod, url: this.hollowUrl, via: 'xhr',
            route: classifyUploadRoute(this.hollowMethod, this.hollowUrl, contentType,
              this.hollowHeaders, bodyInfo.fileNames.length > 0),
            bytesSent: bodyInfo.bytes || undefined,
            fileNames: bodyInfo.fileNames.length ? bodyInfo.fileNames : undefined,
            uploadSessionId: extractUploadSessionId(this.hollowUrl, this.hollowHeaders),
            at: Date.now(),
          };
          this.hollowRecord = record;
          networkRequests.push(record);
          const finish = () => {
            record.status = this.status || undefined;
            record.ok = this.status >= 200 && this.status < 300;
            try {
              const text = typeof this.responseText === 'string' ? this.responseText : '';
              if (text) {
                record.responsePreview = text.slice(0, 500);
                record.uploadSessionId ??=
                  extractUploadSessionId(this.hollowUrl, this.hollowHeaders, text);
              }
            } catch { /* best effort */ }
          };
          this.addEventListener('load', finish);
          this.addEventListener('error', () => {
            record.error = record.error ?? 'XHR network error';
            finish();
          });
          void (async () => {
            const block = await urlBlockReason(this.hollowUrl);
            if (block) {
              record.error = block === 'Invalid URL' ? block : 'URL not allowed';
              try { this.abort(); } catch { /* ignore */ }
              return;
            }
            const cookieHeader = cookieHeaderForUrl(jar, this.hollowUrl);
            if (cookieHeader &&
                !Object.keys(this.hollowHeaders).some(k => k.toLowerCase() === 'cookie')) {
              try { super.setRequestHeader('Cookie', cookieHeader); } catch { /* headers may be locked */ }
            }
            super.send(body as never);
          })();
        }
      };
    }

    const InputCtor = win.HTMLInputElement;
    if (InputCtor?.prototype?.click) {
      getChooserHandlers(InputCtor.prototype).set(window.document, recordChooser);
    }
  } catch { /* interception is best effort, never break the pipeline */ }

  // Inject origin storage before document.write (level C restore).
  if (options.storage) {
    injectStorage(window, options.storage);
  }
  // IndexedDB: Happy DOM has none, so the shim always installs.
  // With a storage snapshot it restores the origin partition;
  // without one (v1) it is ephemeral for this execution only.
  const indexedDB = installIndexedDB(window, options.storage?.indexedDB);

  // ES module layer: Happy DOM's regex module compiler breaks on
  // large bundles and falls back to classic evaluation, where
  // import.meta is a syntax error. Intercept module scripts and
  // execute them through hollow's parser-based transform instead.
  const jsEnabled = !options.disableJavaScriptEvaluation;
  // Classic scripts run through hollow's runtime too: the DOM
  // runtime evaluates each classic script in an isolated scope,
  // so top-level var/function globals do not persist across
  // scripts and handler-registering bundles never wire up.
  let lastClassicActivityAt = 0;
  const trackClassicPending = (work: Promise<void>) => {
    const marker = {};
    pendingClassicScripts.add(marker);
    lastClassicActivityAt = Date.now();
    void work.finally(() => {
      pendingClassicScripts.delete(marker);
      lastClassicActivityAt = Date.now();
    });
  };
  // Iframe runtime: frame documents load through hollow's guarded
  // stack with caps and origin rules (see iframes.ts). Pending
  // frame loads are settle work with their own budget below.
  const pendingFrames = new Set<object>();
  const trackFramePending = (work: Promise<void>) => {
    const marker = {};
    pendingFrames.add(marker);
    void work.finally(() => pendingFrames.delete(marker));
  };
  const frameBudget = options.frameBudget ?? newFrameBudget();
  const iframeRuntime = new IframeRuntime(win, {
    pageUrl: url,
    topWindow: options.frameTopWindow ?? win,
    cookies: options.cookies,
    loadExternal,
    jsEnabled,
    depth: options.frameDepth ?? 0,
    budget: frameBudget,
    createWindow: (winUrl: string, jsEnabled: boolean) => createWindow(winUrl, jsEnabled),
    buildChild: async (childHtml, childUrl, childOpts, precreated) => {
      let sameOriginAsPage = false;
      try {
        sameOriginAsPage = new URL(childUrl).origin === new URL(url).origin;
      } catch { /* srcdoc and blank inherit through cookies option */ }
      const result = await buildDOM(childHtml, childUrl, {
        externalResources: loadExternal ? mode : 'none',
        externalCss: options.externalCss,
        settleProfile: options.settleProfile,
        cookies: childOpts.cookies,
        // Storage partitions belong to the top origin; only a
        // same-origin frame shares them, as in a browser.
        storage: sameOriginAsPage ? options.storage : undefined,
        settings: options.settings,
        disableJavaScriptEvaluation: childOpts.disableJavaScriptEvaluation,
        frameDepth: (options.frameDepth ?? 0) + 1,
        frameBudget,
        frameTopWindow: options.frameTopWindow ?? win,
        precreatedWindow: precreated as Window,
        onWindowReady: childOpts.onWindowReady as (w: Window) => void,
      });
      return { window: result.window, document: result.document };
    },
    onError: (message, source) => vitality.capture(message, source),
    trackPending: trackFramePending,
  });
  installFrameHooks(win);
  const classicRuntime = jsEnabled ? new ClassicScriptRuntime(win, {
    pageUrl: url,
    cookies: options.cookies,
    loadExternal,
    userAgent: options.settings?.userAgent,
    onError: (message, source) => vitality.capture(message, source),
    trackPending: trackClassicPending,
  }) : null;
  const moduleRuntime = jsEnabled ? new ModuleRuntime(win, {
    pageUrl: url,
    cookies: options.cookies,
    loadExternal,
    userAgent: options.settings?.userAgent,
    onError: (message, source) => vitality.capture(message, source),
  }) : null;
  if (moduleRuntime) {
    registerModuleRuntime(win, moduleRuntime);
    // Honor the page's own modulepreload hints: fetch the declared
    // graph concurrently into the code cache while parsing runs,
    // instead of depth-first during execution.
    const preloadUrls: string[] = [];
    for (const m of html.matchAll(/<link\b[^>]*rel=["']modulepreload["'][^>]*>/gi)) {
      const href = m[0].match(/href=["']([^"']+)["']/i)?.[1];
      if (href) {
        try { preloadUrls.push(new URL(href, url).toString()); } catch { /* skip */ }
      }
    }
    if (preloadUrls.length) moduleRuntime.prefetch(preloadUrls);
    const scheduleScript = (script: {
      getAttribute: (n: string) => string | null;
      setAttribute: (n: string, v: string) => void;
      textContent: string | null;
    }) => {
      const kind = script.getAttribute('data-hollow-module');
      if (kind === 'importmap') {
        moduleRuntime.setImportMap(script.textContent ?? '');
        return;
      }
      if (kind !== 'module') return;
      // Defer a tick: some loaders append the element, then set src.
      moduleRuntime.trackPromise(new Promise<void>(resolve => {
        setTimeout(() => {
          const src = script.getAttribute('data-hollow-src') ??
            script.getAttribute('src');
          void moduleRuntime.runEntry({
            src,
            inlineCode: src ? undefined : (script.textContent ?? ''),
            integrity: script.getAttribute('integrity'),
          }).then(resolve, resolve);
        }, 0);
      }));
    };
    installModuleInsertionHooks(win, (node) => {
      iframeRuntime.handleInsertion(node as never);
      const el = node as {
        tagName?: string;
        getAttribute?: (n: string) => string | null;
        setAttribute?: (n: string, v: string) => void;
        querySelectorAll?: (s: string) => ArrayLike<unknown>;
        textContent?: string | null;
      };
      const scripts: typeof el[] = [];
      if (el?.tagName?.toLowerCase() === 'script') scripts.push(el);
      if (el?.querySelectorAll) {
        for (const found of Array.from(el.querySelectorAll('script'))) {
          scripts.push(found as typeof el);
        }
      }
      // Modulepreload hints would make the DOM runtime compile the
      // bundle itself; the module runtime fetches what it needs.
      const links: typeof el[] = [];
      if (el?.tagName?.toLowerCase() === 'link') links.push(el);
      if (el?.querySelectorAll) {
        for (const found of Array.from(el.querySelectorAll('link'))) {
          links.push(found as typeof el);
        }
      }
      for (const link of links) {
        if ((link.getAttribute?.('rel') ?? '').trim().toLowerCase() === 'modulepreload') {
          link.setAttribute?.('rel', 'hollow-modulepreload');
        }
      }
      for (const script of scripts) {
        const type = (script.getAttribute?.('type') ?? '').trim().toLowerCase();
        const existing = script.getAttribute?.('data-hollow-module');
        const kind = existing ?? (type === 'module' ? 'module'
          : type === 'importmap' ? 'importmap' : null);
        if (!kind) {
          // Classic script inserted directly (the loader pattern
          // with a classic bundle): inertify before insertion so
          // the DOM runtime never loads it in an isolated scope,
          // then execute through the classic runtime, tracked as
          // pending work so settle does not serialize the shell
          // while the bundle is still in flight. Scripts nested
          // in an inserted subtree are left alone: innerHTML
          // scripts do not execute in browsers either.
          if (script === el && classicRuntime &&
              !script.getAttribute?.('data-hollow-scheduled')) {
            const type = (script.getAttribute?.('type') ?? '').trim().toLowerCase();
            const classicTypes = ['', 'text/javascript', 'application/javascript',
              'text/ecmascript', 'application/ecmascript'];
            if (classicTypes.includes(type)) {
              script.setAttribute?.('data-hollow-scheduled', '1');
              script.setAttribute?.('data-hollow-classic', '1');
              script.setAttribute?.('type', 'text/hollow-inert');
              const src = script.getAttribute?.('src');
              if (src) {
                script.setAttribute?.('data-hollow-src', src);
                (script as { removeAttribute?: (n: string) => void })
                  .removeAttribute?.('src');
              }
              // Defer a tick: some loaders append the element,
              // then set src or textContent.
              const elRef = script;
              trackClassicPending(new Promise<void>(resolve => {
                setTimeout(() => {
                  classicRuntime.runDynamic(elRef);
                  resolve();
                }, 0);
              }));
            }
          }
          continue;
        }
        if (!script.setAttribute) continue;
        // One element can reach this handler twice (append() routes
        // through appendChild in some DOMs): schedule it once.
        if (script.getAttribute?.('data-hollow-scheduled')) continue;
        script.setAttribute('data-hollow-scheduled', '1');
        script.setAttribute('data-hollow-module', kind);
        script.setAttribute('type', 'text/hollow-inert');
        // Move src aside: the DOM runtime may still try to load a
        // connected script element even with an inert type, which
        // would execute the module a second time through its own
        // compiler.
        const src = script.getAttribute?.('src');
        if (src) {
          script.setAttribute('data-hollow-src', src);
          (script as { removeAttribute?: (n: string) => void })
            .removeAttribute?.('src');
        }
        scheduleScript(script as never);
      }
    });
    html = inertifyModuleScripts(html);
  } else {
    installModuleInsertionHooks(win, (node) => {
      iframeRuntime.handleInsertion(node as never);
    });
  }
  html = inertifyIframes(html);

  // Write the HTML into the document. With JS enabled, classic
  // scripts execute through hollow's runtime interleaved with
  // parsing (segmented writes), preserving parse-time ordering;
  // defer scripts run after the last segment, before close, so
  // DOMContentLoaded handlers they register still fire.
  const parseStart = Date.now();
  // Document lifecycle: the DOM runtime starts every document at
  // readyState interactive and never fires DOMContentLoaded, so
  // parse-time scripts see the wrong state and handlers waiting
  // for DOMContentLoaded (a large share of framework boot code)
  // never run, while load fires ahead of them. Synthesize the
  // spec sequence: loading during parsing, interactive plus
  // readystatechange and DOMContentLoaded after deferred work,
  // then close, which drives complete and load.
  const setReadyState = (state: string) => {
    try {
      Object.defineProperty(window.document, 'readyState', {
        configurable: true, enumerable: true, get: () => state,
      });
    } catch { /* best effort */ }
  };
  setReadyState('loading');
  // The DOM runtime fires readystatechange-complete and load as
  // soon as its tracked tasks drain, which can be mid-parse
  // during an async script fetch, long before deferred work or
  // DOMContentLoaded. Drop its unmarked lifecycle dispatches and
  // fire marked ones in spec order below.
  try {
    const w = window as unknown as Record<string, unknown>;
    if (!w.__hollowLifecycleHooked) {
      w.__hollowLifecycleHooked = true;
      const winDispatch = window.dispatchEvent.bind(window);
      window.dispatchEvent = ((event: { type?: string }) => {
        if (event?.type === 'load' &&
            !(event as unknown as Record<string, unknown>).__hollowLifecycle) {
          return true;
        }
        return winDispatch(event as never);
      }) as unknown as typeof window.dispatchEvent;
      const doc = window.document;
      const docDispatch = doc.dispatchEvent.bind(doc);
      doc.dispatchEvent = ((event: { type?: string }) => {
        if (event?.type === 'readystatechange' &&
            !(event as unknown as Record<string, unknown>).__hollowLifecycle) {
          return true;
        }
        return docDispatch(event as never);
      }) as unknown as typeof doc.dispatchEvent;
    }
  } catch { /* lifecycle suppression is best effort */ }
  // Bounded wait shared by async classic scripts, module entries,
  // and frame loads before the lifecycle advances, so a hung
  // bundle cannot stall the pipeline.
  const lifecycleDeadline = Date.now() +
    (options.settleProfile === 'act' ? 8_000 : 3_000);
  const waitFor = async (pending: () => boolean) => {
    while (pending() && Date.now() < lifecycleDeadline) {
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  };
  if (classicRuntime) {
    const parts = splitClassicScripts(html);
    let scriptIndex = 0;
    // Segmented writes auto-create html/body elements before
    // their start tags arrive, and the DOM runtime then ignores
    // those tags entirely, losing id/class/controller attributes
    // page code later looks up. Browsers merge attributes from
    // a repeated html/body start tag onto the existing element;
    // do the same as each segment lands.
    const mergedRootTags = new Set<string>();
    const mergeRootTagAttrs = (segment: string) => {
      for (const tag of ['html', 'body'] as const) {
        if (mergedRootTags.has(tag)) continue;
        const match = segment.match(
          new RegExp(`<${tag}\\b((?:[^>"']|"[^"]*"|'[^']*')*)>`, 'i'));
        if (!match) continue;
        mergedRootTags.add(tag);
        const target = tag === 'html'
          ? window.document.documentElement
          : window.document.body;
        if (!target) continue;
        for (const attr of match[1].matchAll(
          /([\w:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) {
          const name = attr[1].toLowerCase();
          if (!target.hasAttribute(name)) {
            target.setAttribute(name, attr[2] ?? attr[3] ?? attr[4] ?? '');
          }
        }
      }
    };
    for (const part of parts) {
      window.document.write(part.html);
      mergeRootTagAttrs(part.html);
      if (part.kind !== 'script') continue;
      const elements = window.document
        .querySelectorAll('script[data-hollow-classic]');
      const element = elements[scriptIndex++];
      await classicRuntime.runStatic(part, element);
    }
    await classicRuntime.runDeferred();
    // Async classic scripts block the load event in browsers, and
    // one fetched during parsing usually executes before
    // DOMContentLoaded. Hold the lifecycle until pending classic
    // work settles, bounded by the shared deadline.
    // Quiescence, not just emptiness: module loaders insert the
    // next chunk a tick after the previous one executes, so the
    // pending set drains momentarily mid-chain. Advancing the
    // lifecycle in that gap fires DOMContentLoaded/load before
    // the registering chunk lands, and frameworks that stop
    // scanning after load never wire their controllers.
    await waitFor(() => pendingClassicScripts.size > 0 ||
      (lastClassicActivityAt > 0 &&
        Date.now() - lastClassicActivityAt < 200));
  } else {
    window.document.write(html);
  }
  // Restore checkpoint overlay state (indeterminate, scroll, focus)
  // that attributes cannot express. No-op on fresh fetched HTML.
  restoreSerializedState(window.document);
  // Selectedness restore: the DOM runtime's parser can ignore the
  // `selected` attribute when an empty-value placeholder option
  // precedes it, and serialization would then sync the attribute to
  // the wrong property. The attribute is author/checkpoint truth:
  // apply it to the property after parsing (last selected wins,
  // matching browser parse behavior).
  try {
    for (const sel of Array.from(window.document.querySelectorAll('select')) as unknown as Array<{
      options?: ArrayLike<{ hasAttribute: (n: string) => boolean; selected: boolean }>;
      selectedIndex: number;
    }>) {
      const opts = sel.options ? Array.from(sel.options) : [];
      let idx = -1;
      opts.forEach((o, i) => { if (o.hasAttribute('selected')) idx = i; });
      if (idx >= 0 && sel.selectedIndex !== idx) sel.selectedIndex = idx;
    }
  } catch { /* best effort */ }
  if (moduleRuntime) {
    // Static module entries are deferred: execute after parsing, in
    // document order. Import maps register before any module runs.
    const inert = Array.from(
      window.document.querySelectorAll('script[data-hollow-module]')
    ) as unknown as Array<{
      getAttribute: (n: string) => string | null; textContent: string | null;
    }>;
    for (const script of inert) {
      if (script.getAttribute('data-hollow-module') === 'importmap') {
        moduleRuntime.setImportMap(script.textContent ?? '');
      }
    }
    let chain: Promise<void> = Promise.resolve();
    for (const script of inert) {
      if (script.getAttribute('data-hollow-module') !== 'module') continue;
      const src = script.getAttribute('src');
      const inlineCode = src ? undefined : (script.textContent ?? '');
      const integrity = script.getAttribute('integrity');
      chain = chain.then(() => moduleRuntime.runEntry({ src, inlineCode, integrity }));
    }
    moduleRuntime.trackPromise(chain);
    // Module scripts are deferred by spec: they execute before
    // DOMContentLoaded. Wait for the entry chain inside the
    // shared deadline; settle keeps waiting past it if needed.
    let moduleDone = false;
    void chain.finally(() => { moduleDone = true; });
    await waitFor(() => !moduleDone);
  }
  // Adopt static iframes now that parsing finished; dynamic ones
  // were adopted at insertion or on first contentWindow access.
  iframeRuntime.scan();
  try {
    // Registered after document.write: listeners added before the
    // write do not survive it. Capture phase so label activation,
    // which dispatches click on the input, is recorded even when
    // page handlers stop propagation.
    window.document.addEventListener('click', (ev: { target?: unknown }) => {
      const target = ev.target as Parameters<typeof recordChooser>[0] | undefined;
      if (target && typeof target === 'object') recordChooser(target);
    }, true);
  } catch { /* chooser capture is best effort */ }
  // Advance the lifecycle: interactive, readystatechange,
  // DOMContentLoaded (bubbles to window), then, once frame loads
  // settle inside the deadline, restore the runtime's own
  // readyState and close so it drives complete and load in
  // order. Handlers registered during parsing, by deferred or
  // async classic scripts, or by module entries all observe the
  // same sequence a browser would deliver.
  const fireLifecycle = (target: 'document' | 'window', type: string,
    bubbles = false) => {
    try {
      const EventCtor = (window as unknown as { Event: typeof Event }).Event;
      const event = new EventCtor(type, { bubbles });
      (event as unknown as Record<string, unknown>).__hollowLifecycle = true;
      (target === 'document' ? window.document : window)
        .dispatchEvent(event as never);
    } catch { /* lifecycle dispatch is best effort */ }
  };
  setReadyState('interactive');
  fireLifecycle('document', 'readystatechange');
  fireLifecycle('document', 'DOMContentLoaded', true);
  await waitFor(() => pendingFrames.size > 0 ||
    pendingClassicScripts.size > 0);
  try { window.document.close(); } catch { /* already closed */ }
  setReadyState('complete');
  fireLifecycle('document', 'readystatechange');
  // Load targets the document and propagates to window in
  // browsers; this DOM runtime does not propagate it, so fire
  // on both. Neither dispatch reaches the other target here.
  fireLifecycle('document', 'load', true);
  fireLifecycle('window', 'load');
  // body onload is the window load handler in browsers; the DOM
  // runtime keeps it separate and never fires it.
  try {
    const bodyOnload = (window.document.body as unknown as
      { onload?: unknown } | null)?.onload;
    if (typeof bodyOnload === 'function') {
      (bodyOnload as () => void).call(window);
    }
  } catch { /* best effort */ }
  const parseMs = Date.now() - parseStart;

  // Wait for microtasks, timers, and pending scripts to settle, but stop
  // as soon as waiting stops buying content. The poll below is the only
  // authority: it used to race waitUntilComplete, which resolves when
  // the DOM runtime has no tasks it tracks even while a page fetch or
  // a loader-inserted bundle is still in flight, serializing shells.
  // - cap: 1.5s on SSR-rich pages (structure already present), 3s
  //   otherwise, 12s when module work is pending or a sparse shell
  //   still has boot work in flight (loader pattern: an inline script
  //   fetches a manifest, then inserts the bundle that renders).
  // - quiet: DOM signature (actionable, element count, text length)
  //   unchanged for 300ms, plus 400ms since tracked work last
  //   finished, so a render scheduled just after its data lands is
  //   not cut off.
  // - pending work blocks settling: module entries and dynamic
  //   imports, loader-inserted classic scripts, and fetch/XHR that
  //   could still be carrying page data (same-origin always; any
  //   origin while the DOM is sparse or not yet rich). Cross-origin
  //   beacons on a rich page do not hold the map hostage.
  // - sparse shell: near-empty DOM with DOM-runtime tasks (timers)
  //   still pending gets a grace window for delayed renders.
  // - wipe: hydration destroying SSR content (BBC) is detected early
  //   so the pipeline can fall back to text extraction, but only when
  //   no tracked work could still remount the page.
  const hasModuleScripts = /data-hollow-module="module"/.test(html);
  // A module script on an SSR-rich page does not earn the long cap:
  // structure is already present and external bundles are skipped,
  // so an inline module or text churn must not hold the map.
  const actProfile = options.settleProfile === 'act';
  let JS_EXECUTION_TIMEOUT = hasModuleScripts && !(ssrRich && mode !== 'full')
    ? (actProfile ? 8_000 : 12_000)
    : ssrRich && mode !== 'full' ? 1_500 : 3_000;
  const MIN_SETTLE_MS = actProfile ? 250
    : ssrRich && mode !== 'full' ? 300 : 600;
  const QUIET_MS = actProfile ? 150 : 300;
  const SINCE_WORK_MS = actProfile ? 200 : 400;
  const LONG_CAP_MS = actProfile ? 8_000 : 12_000;
  const SPARSE_TIMER_GRACE_MS = 2_500;
  let jsExecutionTimedOut = false;
  const waitStart = Date.now();
  let pageOrigin = '';
  try { pageOrigin = new URL(url).origin; } catch { /* keep empty */ }

  // DOM-runtime task completion is one signal among several, never
  // a race winner.
  let happyDone = false;
  window.happyDOM.waitUntilComplete().then(
    () => { happyDone = true; },
    (err: unknown) => {
      happyDone = true;
      vitality.capture(err instanceof Error ? err.message : String(err));
    },
  );

  const domSignature = (): { actionable: number; signature: string; sparse: boolean } => {
    try {
      const doc = window.document;
      const actionable =
        doc.querySelectorAll('a, button, input, select, textarea').length;
      const elements = doc.querySelectorAll('*').length;
      const body = doc.body as unknown as {
        innerText?: string; textContent?: string | null;
      } | null;
      const visibleText = body?.textContent ?? '';
      return {
        actionable,
        signature: `${actionable}|${elements}|${visibleText.length}`,
        sparse: actionable < 5 && visibleText.length < 200,
      };
    } catch {
      return { actionable: 0, signature: '0|0|0', sparse: true };
    }
  };

  let pollTimer: ReturnType<typeof setTimeout> | undefined;
  const settlePromise = new Promise<void>((resolve) => {
    let lastSignature = '';
    let lastSignatureChangeAt = waitStart;
    let lastActionable = -1;
    let lastActionableChangeAt = waitStart;
    let lastWorkEndAt = waitStart;
    let workSeen = false;
    let wasPending = false;
    const poll = () => {
      const now = Date.now();
      const elapsed = now - waitStart;
      const { actionable: count, signature, sparse } = domSignature();
      if (signature !== lastSignature) {
        lastSignature = signature;
        lastSignatureChangeAt = now;
      }
      if (count !== lastActionable) {
        lastActionable = count;
        lastActionableChangeAt = now;
      }
      const modulePending = (moduleRuntime?.pendingCount ?? 0) > 0;
      const classicPending = pendingClassicScripts.size > 0;
      // Frame loads block settling only inside their budget, so an
      // ad-frame pile cannot hold the map hostage; frames still
      // loading after it report status loading honestly.
      const framePending = pendingFrames.size > 0 &&
        elapsed < (actProfile ? 8_000 : 3_000);
      const pendingNetwork = networkRequests.filter(
        r => r.status === undefined && !r.error);
      const isSameOrigin = (r: NetworkRequestRecord): boolean => {
        try { return new URL(r.url).origin === pageOrigin; }
        catch { return false; }
      };
      const isBootOrSameOrigin = (r: NetworkRequestRecord): boolean =>
        r.at - waitStart < 1_000 || isSameOrigin(r);
      const blockingNetwork = pendingNetwork.some(r =>
        actProfile
          ? isSameOrigin(r) && (r.method === 'GET' || sparse)
          : sparse || count < SSR_RICH_ACTIONABLE || isSameOrigin(r));
      const pendingWork = modulePending || classicPending || framePending || blockingNetwork;
      if (pendingWork) workSeen = true;
      if (wasPending && !pendingWork) lastWorkEndAt = now;
      wasPending = pendingWork;

      // Loader pattern and sparse shells earn the long cap while
      // boot work is in flight; the initial HTML may carry no module
      // script at all, so the short cap would cut the boot off.
      // SSR-rich pages keep their short cap (see above).
      if (!ssrRich && count < SSR_RICH_ACTIONABLE && (modulePending ||
          (sparse && (classicPending ||
            pendingNetwork.some(isBootOrSameOrigin))))) {
        JS_EXECUTION_TIMEOUT = Math.max(JS_EXECUTION_TIMEOUT, LONG_CAP_MS);
      }
      // Act rebuild on a rich page: a classic bundle still in
      // flight may be the code that registers the target handler,
      // so it earns the long cap too instead of dispatching dead.
      if (actProfile && classicPending) {
        JS_EXECUTION_TIMEOUT = Math.max(JS_EXECUTION_TIMEOUT, LONG_CAP_MS);
      }

      if (ssrRich && elapsed >= 300 &&
          count < Math.max(2, ssrActionable * 0.1) &&
          !modulePending && !classicPending &&
          !pendingNetwork.some(isBootOrSameOrigin)) {
        console.log(`[hollow/dom] hydration wipe detected at ${elapsed}ms (SSR ${ssrActionable} actionable, DOM ${count}), stopping JS wait`);
        resolve();
        return;
      }

      // Rich pages churn text and ad slots constantly; only the
      // actionable structure has to quiet down there. Sparse shells
      // track the full signature so a text-only render counts.
      const quietMs = sparse
        ? now - lastSignatureChangeAt
        : now - lastActionableChangeAt;
      if (process.env.HOLLOW_DEBUG_SETTLE === '1' &&
          (elapsed < 200 || elapsed % 1_000 < 100)) {
        console.log(`[hollow/dom] settle t=${elapsed}ms count=${count} sparse=${sparse} ` +
          `module=${modulePending} classic=${classicPending} net=${pendingNetwork.length} ` +
          `blockingNet=${blockingNetwork} quiet=${quietMs} happyDone=${happyDone} cap=${JS_EXECUTION_TIMEOUT}`);
      }
      const sinceWorkMs = workSeen ? now - lastWorkEndAt : Number.POSITIVE_INFINITY;
      // Act rebuild: once the DOM is actionable-rich and quiet
      // and no code is still loading, handlers the agent can
      // target are registered. Pending beacons and long-poll
      // GETs must not hold dispatch hostage to the cap, but
      // module/classic scripts still in flight may be the very
      // code that registers the target handler: dispatching
      // before they land clicks a dead element. Sparse shells
      // still wait for boot work below.
      if (actProfile && count >= SSR_RICH_ACTIONABLE &&
          !modulePending && !classicPending &&
          elapsed >= MIN_SETTLE_MS && quietMs >= QUIET_MS) {
        resolve();
        return;
      }
      // A boot fetch that already errored means the app is dead, not
      // delayed: do not burn the grace window on it.
      const timerGracePending = sparse && !happyDone &&
        elapsed < SPARSE_TIMER_GRACE_MS &&
        !networkRequests.some(r => r.error);
      if (!pendingWork && !timerGracePending &&
          elapsed >= MIN_SETTLE_MS && quietMs >= QUIET_MS && sinceWorkMs >= SINCE_WORK_MS) {
        resolve();
        return;
      }
      if (elapsed >= JS_EXECUTION_TIMEOUT && !timerGracePending) {
        jsExecutionTimedOut = true;
        console.log(`[hollow/dom] JS settle cap ${JS_EXECUTION_TIMEOUT}ms reached, proceeding with current DOM`);
        resolve();
        return;
      }
      pollTimer = setTimeout(poll, 100);
    };
    pollTimer = setTimeout(poll, 100);
  });

  if (!jsEnabled) {
    // Checkpoint re-read: no scripts ran, nothing can settle. The
    // poll would only burn its minimum quiet window (about 400ms)
    // on every act, twice: fingerprinting and post-act perception.
    if (pollTimer !== undefined) clearTimeout(pollTimer);
  } else {
    try {
      await settlePromise;
    } finally {
      if (pollTimer !== undefined) clearTimeout(pollTimer);
    }
  }
  if (process.env.HOLLOW_DEBUG_SETTLE === '1') {
    console.log(`[hollow/dom] settle resolved at ${Date.now() - waitStart}ms`);
  }
  // IndexedDB callbacks run on host timers Happy DOM cannot see;
  // drain them (bounded, no-op when unused) so DOM updates driven
  // by database reads land before serialization.
  if (jsEnabled) await indexedDB.drain(1500);
  const jsWaitMs = Date.now() - waitStart;

  const finalHtml = serializeDocument(window.document, html);

  // Detect whether React registered itself on the hook
  const hook = win.__REACT_DEVTOOLS_GLOBAL_HOOK__;
  const reactDetected = !!(hook?.renderers?.size > 0 || (Array.isArray(hook?.fiberRoots) && hook.fiberRoots.length > 0));

  // Closing the page window tears frame windows down with it, so
  // keeper expiry and pipeline cleanup reclaim the whole tree.
  try {
    const happy = win.happyDOM as { close?: () => void; __hollowFrameClose?: boolean };
    if (happy && !happy.__hollowFrameClose && typeof happy.close === 'function') {
      const origClose = happy.close.bind(happy);
      happy.__hollowFrameClose = true;
      happy.close = () => {
        iframeRuntime.closeAll();
        origClose();
      };
    }
  } catch { /* teardown wiring is best effort */ }

  return {
    window,
    document: window.document,
    frames: iframeRuntime.publicFrames(),
    vitality,
    html: finalHtml,
    jsExecutionTimedOut,
    reactDetected,
    ssrActionable,
    popups,
    liveConnections,
    networkRequests,
    fileChoosers,
    indexedDB,
    externalResourcesLoaded: loadExternal,
    skippedExternalCss,
    timings: { parseMs, jsWaitMs },
  };
}

// ─── Element utilities ────────────────────────────────────────────────────────

const SKIP_TAGS = new Set([
  'script', 'style', 'head', 'meta', 'link', 'noscript',
  'template', 'svg', 'path', 'defs', 'symbol',
]);

export function isLayoutElement(el: Element): boolean {
  return !SKIP_TAGS.has(el.tagName.toLowerCase());
}

export function getActionType(el: Element): 'click' | 'fill' | 'select' | 'hover' {
  const tag = el.tagName.toLowerCase();
  if (tag === 'input') {
    const type = (el.getAttribute('type') ?? 'text').toLowerCase();
    const fillTypes = ['text', 'email', 'password', 'number', 'tel', 'url', 'search', 'date', 'time', 'datetime-local', 'month', 'week'];
    if (fillTypes.includes(type)) return 'fill';
    return 'click';
  }
  if (tag === 'textarea') return 'fill';
  const editable = el.getAttribute('contenteditable');
  if (editable !== null && editable.toLowerCase() !== 'false') return 'fill';
  if (tag === 'select') return 'select';
  return 'click';
}

export function getVisibleText(el: Element, includeDescendants = false): string {
  // Actionable elements often wrap their label in inline markup
  // (<a><strong>Travel</strong></a>, <button><span>Save</span></button>),
  // so for those the full descendant text is the label. Containers keep
  // direct text only: their subtree text is huge and never rendered.
  if (includeDescendants) {
    return (el.textContent ?? '').trim().replace(/\s+/g, ' ').slice(0, 240);
  }
  // Walk text nodes directly inside this element (not children)
  let text = '';
  for (const node of Array.from(el.childNodes)) {
    if (node.nodeType === 3 /* TEXT_NODE */) {
      text += (node as Text).textContent ?? '';
    }
  }
  return text.trim().replace(/\s+/g, ' ').slice(0, 240);
}

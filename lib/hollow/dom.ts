/**
 * Happy DOM setup — parses HTML, executes JS, and captures the live DOM.
 *
 * Returns the window + document for CSS resolution and layout.
 * All JS errors are forwarded to the VitalityMonitor.
 */

import { Window } from 'happy-dom';
import { createVitalityMonitor, type VitalityMonitor } from './vitality';
import { applyGPUPresenceLayer } from './gpu-presence';
import { documentCookieStrings } from './cookies';
import { installSubresourceGuard } from './ssrf';

// Page scripts fetch subresources through raw http/https; guard that
// path against private targets before any window exists.
installSubresourceGuard();
import type { StoredCookie, ExecutionSettings, StorageSnapshot } from './types';
import { injectStorage } from './storage';
import { serializeDocument, restoreSerializedState } from './serialize';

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
  externalResourcesLoaded: boolean;
  /** True when the page had external stylesheet links that were not loaded. */
  skippedExternalCss: boolean;
  timings: { parseMs: number; jsWaitMs: number };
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
}

/** Count actionable elements in raw HTML without parsing it. */
export function countSsrActionable(html: string): number {
  return (html.match(/<(a|button|input|select|textarea)[\s>]/gi) ?? []).length;
}

/** SSR structure rich enough that external bundles add risk, not content. */
export const SSR_RICH_ACTIONABLE = 15;

const VIEWPORT_WIDTH = parseInt(process.env.HOLLOW_VIEWPORT_WIDTH ?? '1280', 10);
const VIEWPORT_HEIGHT = parseInt(process.env.HOLLOW_VIEWPORT_HEIGHT ?? '800', 10);

export async function buildDOM(html: string, url: string, options: BuildDOMOptions = {}): Promise<DOMResult> {
  const vitality = createVitalityMonitor();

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

  const window = new Window({
    url,
    width: options.settings?.viewport?.width ?? VIEWPORT_WIDTH,
    height: options.settings?.viewport?.height ?? VIEWPORT_HEIGHT,
    settings: {
      disableJavaScriptFileLoading: !loadExternal,
      disableJavaScriptEvaluation: false,
      disableCSSFileLoading: !loadExternal,
      handleDisabledFileLoadingAsSuccess: true,
      enableFileSystemHttpRequests: false,
      // Iframes only add load time; their content is not mapped anyway.
      disableIframePageLoading: true,
    },
  });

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

  // Inject origin storage before document.write (level C restore).
  if (options.storage) {
    injectStorage(window, options.storage);
  }

  // Write the HTML into the document
  const parseStart = Date.now();
  window.document.write(html);
  window.document.close();
  // Restore checkpoint overlay state (indeterminate, scroll, focus)
  // that attributes cannot express. No-op on fresh fetched HTML.
  restoreSerializedState(window.document);
  const parseMs = Date.now() - parseStart;

  // Wait for microtasks, timers, and pending scripts to settle, but stop
  // as soon as waiting stops buying content:
  // - cap: 1.5s on SSR-rich pages (structure already present), 3s otherwise
  //   (a JS-rendered shell may still be building its DOM).
  // - quiet: actionable count stable across 3 polls (300ms) after a minimum
  //   settle window means rendering has finished or stalled.
  // - wipe: hydration destroying SSR content (BBC) is detected early so the
  //   pipeline can fall back to text extraction without burning the cap.
  const JS_EXECUTION_TIMEOUT = ssrRich && mode !== 'full' ? 1_500 : 3_000;
  const MIN_SETTLE_MS = ssrRich && mode !== 'full' ? 300 : 600;
  let jsExecutionTimedOut = false;
  const waitStart = Date.now();

  const countDomActionable = (): number => {
    try {
      return window.document.querySelectorAll('a, button, input, select, textarea').length;
    } catch {
      return 0;
    }
  };

  const settlePromise = new Promise<void>((resolve) => {
    let lastCount = -1;
    let stablePolls = 0;
    const poll = () => {
      const elapsed = Date.now() - waitStart;
      const count = countDomActionable();
      if (ssrRich && elapsed >= 300 && count < Math.max(2, ssrActionable * 0.1)) {
        console.log(`[hollow/dom] hydration wipe detected at ${elapsed}ms (SSR ${ssrActionable} actionable, DOM ${count}), stopping JS wait`);
        resolve();
        return;
      }
      if (count === lastCount) stablePolls++;
      else { stablePolls = 0; lastCount = count; }
      if (elapsed >= MIN_SETTLE_MS && stablePolls >= 3) {
        resolve();
        return;
      }
      if (elapsed >= JS_EXECUTION_TIMEOUT) {
        jsExecutionTimedOut = true;
        console.log(`[hollow/dom] JS settle cap ${JS_EXECUTION_TIMEOUT}ms reached, proceeding with current DOM`);
        resolve();
        return;
      }
      setTimeout(poll, 100);
    };
    setTimeout(poll, 100);
  });

  try {
    await Promise.race([window.happyDOM.waitUntilComplete(), settlePromise]);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    vitality.capture(message);
  }
  const jsWaitMs = Date.now() - waitStart;

  const finalHtml = serializeDocument(window.document, html);

  // Detect whether React registered itself on the hook
  const hook = win.__REACT_DEVTOOLS_GLOBAL_HOOK__;
  const reactDetected = !!(hook?.renderers?.size > 0 || (Array.isArray(hook?.fiberRoots) && hook.fiberRoots.length > 0));

  return {
    window,
    document: window.document,
    vitality,
    html: finalHtml,
    jsExecutionTimedOut,
    reactDetected,
    ssrActionable,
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

const ACTIONABLE_TAGS = new Set(['a', 'button', 'input', 'select', 'textarea']);
const INTERACTIVE_ROLES = new Set([
  'button', 'link', 'checkbox', 'radio', 'textbox',
  'combobox', 'listbox', 'menuitem', 'tab', 'switch',
]);

export function isActionable(el: Element): boolean {
  const tag = el.tagName.toLowerCase();
  if (ACTIONABLE_TAGS.has(tag)) return true;

  const role = el.getAttribute('role');
  if (role && INTERACTIVE_ROLES.has(role)) return true;

  if (el.hasAttribute('onclick')) return true;

  const tabindex = el.getAttribute('tabindex');
  if (tabindex !== null && tabindex !== '-1') return true;

  return false;
}

export function getActionType(el: Element): 'click' | 'fill' | 'select' | 'hover' {
  const tag = el.tagName.toLowerCase();
  if (tag === 'input') {
    const type = (el.getAttribute('type') ?? 'text').toLowerCase();
    const fillTypes = ['text', 'email', 'password', 'number', 'tel', 'url', 'search', 'date', 'time'];
    if (fillTypes.includes(type)) return 'fill';
    return 'click';
  }
  if (tag === 'textarea') return 'fill';
  if (tag === 'select') return 'select';
  return 'click';
}

export function getVisibleText(el: Element, includeDescendants = false): string {
  // Actionable elements often wrap their label in inline markup
  // (<a><strong>Travel</strong></a>, <button><span>Save</span></button>),
  // so for those the full descendant text is the label. Containers keep
  // direct text only: their subtree text is huge and never rendered.
  if (includeDescendants) {
    return (el.textContent ?? '').trim().replace(/\s+/g, ' ').slice(0, 80);
  }
  // Walk text nodes directly inside this element (not children)
  let text = '';
  for (const node of Array.from(el.childNodes)) {
    if (node.nodeType === 3 /* TEXT_NODE */) {
      text += (node as Text).textContent ?? '';
    }
  }
  return text.trim().replace(/\s+/g, ' ').slice(0, 80);
}

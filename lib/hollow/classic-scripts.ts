/**
 * Classic script execution layer.
 *
 * The DOM runtime evaluates each classic script in an isolated
 * scope: top-level var/function declarations from one script do
 * not persist as globals for later scripts, so pages whose inline
 * scripts hand state to later inline or external scripts (data
 * queues, exception reporters, controller registries) silently
 * lose that state and their handlers never wire up. Evaluating
 * the same code with window.eval persists globals correctly.
 *
 * Hollow therefore intercepts classic scripts the same way it
 * intercepts modules: script tags are made inert before parsing,
 * the HTML is written in segments between scripts, and each
 * script is evaluated in place so parse-time ordering and
 * lifecycle events match a browser:
 * - inline and parser-blocking external scripts run in document
 *   order at their parse position;
 * - async external scripts fetch immediately and run on arrival,
 *   tracked as pending work so settle does not dispatch actions
 *   before handler-registering code lands;
 * - defer external scripts fetch immediately and run in document
 *   order after parsing, before document.close(), so
 *   DOMContentLoaded handlers they register still fire.
 * External code is fetched through hollow's SSRF-guarded,
 * cookie-carrying network path with a shared code cache, never
 * through the DOM runtime's own sockets.
 */

import { createHash } from 'crypto';
import { urlBlockReason } from './ssrf';
import { cookieHeaderForUrl, sanitizeJar } from './cookies';
import type { StoredCookie } from './types';

const SCRIPT_TAG_RE = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
const MAX_SCRIPT_BYTES = 8 * 1024 * 1024;

const CLASSIC_TYPES = new Set([
  '', 'text/javascript', 'application/javascript',
  'text/ecmascript', 'application/ecmascript',
  'text/jscript', 'text/livescript',
]);

function attrValue(attrs: string, name: string): string | null {
  const match = attrs.match(new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i'));
  if (!match) return null;
  return match[1] ?? match[2] ?? match[3] ?? '';
}

function hasAttr(attrs: string, name: string): boolean {
  return new RegExp(`\\b${name}(\\s|=|$)`, 'i').test(attrs);
}

export interface ClassicScriptPart {
  kind: 'html' | 'script';
  /** HTML segment, or the inert script tag to write at this position. */
  html: string;
  src?: string | null;
  code?: string;
  async?: boolean;
  defer?: boolean;
  integrity?: string | null;
}

/**
 * Split HTML into segments around classic scripts. Each classic
 * script becomes an inert tag (original attributes preserved,
 * type replaced, marker added so checkpoint rebuilds recognize
 * it again) plus the metadata the runtime needs to execute it.
 * Non-classic scripts (modules already inertified, JSON data
 * blocks, templates) stay inside the HTML segments untouched.
 */
export function splitClassicScripts(html: string): ClassicScriptPart[] {
  const parts: ClassicScriptPart[] = [];
  let lastIndex = 0;
  for (const match of html.matchAll(SCRIPT_TAG_RE)) {
    const [whole, attrs, body] = match;
    const type = (attrValue(attrs, 'type') ?? '').trim().toLowerCase();
    const already = attrValue(attrs, 'data-hollow-classic');
    const isModule = attrValue(attrs, 'data-hollow-module') !== null;
    if (isModule || (!already && !CLASSIC_TYPES.has(type))) continue;
    const index = match.index ?? 0;
    if (index > lastIndex) {
      parts.push({ kind: 'html', html: html.slice(lastIndex, index) });
    }
    const cleaned = attrs
      .replace(/\btype\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/i, '')
      .replace(/\bdata-hollow-classic\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/i, '');
    parts.push({
      kind: 'script',
      html: `<script${cleaned} type="text/hollow-inert" data-hollow-classic="1">${body}</script>`,
      src: attrValue(attrs, 'src'),
      code: body,
      async: hasAttr(attrs, 'async'),
      defer: hasAttr(attrs, 'defer'),
      integrity: attrValue(attrs, 'integrity'),
    });
    lastIndex = index + whole.length;
  }
  if (lastIndex < html.length) {
    parts.push({ kind: 'html', html: html.slice(lastIndex) });
  }
  return parts;
}

// Shared code cache: checkpoint rebuilds re-execute the same
// bundles on every act; fetching them again each time would
// dominate act latency. Cookie-carrying fetches bypass the cache
// because the response may be personalized.
const codeCache = new Map<string, { code: string; finalUrl: string; at: number }>();
const codeInFlight = new Map<string, Promise<{ code: string; finalUrl: string }>>();
const CODE_CACHE_TTL_MS = 5 * 60_000;
const CODE_CACHE_MAX = 64;

function cachedCode(url: string): { code: string; finalUrl: string } | null {
  const hit = codeCache.get(url);
  if (!hit) return null;
  if (Date.now() - hit.at > CODE_CACHE_TTL_MS) {
    codeCache.delete(url);
    return null;
  }
  return hit;
}

function storeCode(url: string, code: string, finalUrl: string): void {
  if (codeCache.size >= CODE_CACHE_MAX) {
    const oldest = codeCache.keys().next().value;
    if (oldest) codeCache.delete(oldest);
  }
  codeCache.set(url, { code, finalUrl, at: Date.now() });
}

export interface ClassicRuntimeOptions {
  pageUrl: string;
  cookies?: StoredCookie[];
  loadExternal: boolean;
  userAgent?: string;
  onError: (message: string, source?: string) => void;
  /** Track pending async/defer work so settle waits for it. */
  trackPending: (work: Promise<void>) => void;
}

export class ClassicScriptRuntime {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private win: any;
  private opts: ClassicRuntimeOptions;
  private jar: StoredCookie[];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private currentScript: any = null;
  private deferred: Array<() => Promise<void>> = [];
  // Dynamically inserted scripts with async=false execute in
  // insertion order in browsers; module loaders rely on it to
  // register dependencies before dependents retrieve them.
  // Fetching stays parallel, evaluation is queued.
  private orderedQueue: Promise<void> = Promise.resolve();
  private asyncQueued: Array<() => Promise<void>> = [];

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  constructor(win: any, opts: ClassicRuntimeOptions) {
    this.win = win;
    this.opts = opts;
    this.jar = sanitizeJar(opts.cookies);
    try {
      Object.defineProperty(win.document, 'currentScript', {
        get: () => this.currentScript,
        configurable: true,
      });
    } catch { /* currentScript emulation is best effort */ }
  }

  /**
   * Execute one static classic script at its parse position. The
   * inert element is already in the document. Parser-blocking
   * scripts resolve only after execution; async scripts return
   * immediately with the work tracked; defer scripts queue for
   * runDeferred() after parsing.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async runStatic(part: ClassicScriptPart, element: any): Promise<void> {
    if (!part.src) {
      this.evaluate(part.code ?? '', this.opts.pageUrl, element);
      return;
    }
    const absolute = this.resolve(part.src);
    if (!absolute) return;
    if (part.async) {
      // Fetch immediately, but evaluate after parsing completes:
      // bundles commonly read data globals that later inline
      // scripts register, and a fast fetch would otherwise race
      // ahead of them. Browsers may run async scripts at any
      // point after download; after-parse is within spec and
      // still before DOMContentLoaded/load here.
      const fetched = this.fetchCode(absolute, part.integrity).then(
        result => ({ result }),
        (err: unknown) => ({ err }),
      );
      this.asyncQueued.push(async () => {
        const outcome = await fetched;
        if ('err' in outcome) {
          this.fail(element, outcome.err, absolute);
        } else {
          this.evaluate(outcome.result.code, outcome.result.finalUrl, element);
          this.fire(element, 'load');
        }
      });
      return;
    }
    if (part.defer) {
      const fetched = this.fetchCode(absolute, part.integrity).then(
        result => ({ result }),
        (err: unknown) => ({ err }),
      );
      this.deferred.push(async () => {
        const outcome = await fetched;
        if ('err' in outcome) {
          this.fail(element, outcome.err, absolute);
        } else {
          this.evaluate(outcome.result.code, outcome.result.finalUrl, element);
          this.fire(element, 'load');
        }
      });
      return;
    }
    await this.fetchAndRun(absolute, part.integrity, element);
  }

  /** Run queued defer scripts in document order, before close. */
  async runDeferred(): Promise<void> {
    const asyncQueue = this.asyncQueued;
    this.asyncQueued = [];
    // Async scripts execute on arrival, in fetch-completion
    // order, not document order.
    await Promise.all(asyncQueue.map(run => run()));
    const queue = this.deferred;
    this.deferred = [];
    for (const run of queue) {
      await run();
    }
  }

  /**
   * Execute a classic script inserted dynamically by page code.
   * Browsers run inserted scripts asynchronously (force-async
   * unless async=false); the element is inertified by the caller
   * before insertion so the DOM runtime never loads it itself.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  runDynamic(element: any): void {
    const src = element.getAttribute?.('data-hollow-src') ??
      element.getAttribute?.('src');
    const integrity = element.getAttribute?.('integrity');
    if (!src) {
      const code = element.textContent ?? '';
      if (code.trim()) this.evaluate(code, this.opts.pageUrl, element);
      return;
    }
    const absolute = this.resolve(src);
    if (!absolute) return;
    if (process.env.HOLLOW_DEBUG_SCRIPTS==='1') console.log('[dyn-script]',Date.now(),'async=',element.async,'defer=',element.defer,'src=',String(src).slice(-80));
    if (element.async === false) {
      const fetched = this.fetchCode(absolute, integrity).then(
        result => ({ result }),
        (err: unknown) => ({ err }),
      );
      const work = this.orderedQueue.then(async () => {
        const outcome = await fetched;
        if ('err' in outcome) {
          this.fail(element, outcome.err, absolute);
        } else {
          this.evaluate(outcome.result.code, outcome.result.finalUrl, element);
          this.fire(element, 'load');
        }
      });
      this.orderedQueue = work.catch(() => undefined);
      this.opts.trackPending(work);
      return;
    }
    this.opts.trackPending(this.fetchAndRun(absolute, integrity, element));
  }

  private resolve(src: string): string | null {
    try {
      return new URL(src, this.opts.pageUrl).toString();
    } catch {
      return null;
    }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private async fetchAndRun(url: string, integrity: string | null | undefined, element: any): Promise<void> {
    try {
      const { code, finalUrl } = await this.fetchCode(url, integrity);
      this.evaluate(code, finalUrl, element);
      this.fire(element, 'load');
    } catch (err) {
      this.fail(element, err, url);
    }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private fail(element: any, err: unknown, url: string): void {
    const message = err instanceof Error ? err.message : String(err);
    // External files skipped by policy report as loaded, matching
    // the DOM runtime's disabled-loading-as-success behavior, so
    // loader callbacks still run on SSR-rich perceives.
    if (message.startsWith('External script not loaded')) {
      this.fire(element, 'load');
      return;
    }
    this.opts.onError(message, url);
    this.fire(element, 'error');
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private fire(element: any, type: string): void {
    try {
      const EventCtor = this.win.Event;
      element?.dispatchEvent?.(new EventCtor(type));
    } catch { /* load/error delivery is best effort */ }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private evaluate(code: string, sourceUrl: string, element: any): void {
    if (!code.trim()) return;
    const previous = this.currentScript;
    this.currentScript = element ?? null;
    try {
      this.win.eval(`${code}\n//# sourceURL=${sourceUrl}`);
    } catch (err) {
      this.opts.onError(
        err instanceof Error ? err.message : String(err), sourceUrl);
    } finally {
      this.currentScript = previous;
    }
  }

  private async fetchCode(
    url: string,
    integrity?: string | null,
  ): Promise<{ code: string; finalUrl: string }> {
    if (url.startsWith('data:')) {
      const comma = url.indexOf(',');
      const meta = url.slice(5, comma);
      const data = url.slice(comma + 1);
      const code = /;base64$/i.test(meta)
        ? Buffer.from(data, 'base64').toString('utf8')
        : decodeURIComponent(data);
      return { code, finalUrl: url };
    }
    if (!this.opts.loadExternal) {
      throw new Error(`External script not loaded (external resources skipped): ${url}`);
    }
    const cookieForUrl = cookieHeaderForUrl(this.jar, url);
    if (!cookieForUrl) {
      const hit = cachedCode(url);
      if (hit) return hit;
      const inFlight = codeInFlight.get(url);
      if (inFlight) return inFlight;
      const promise = this.fetchCodeInner(url, integrity)
        .finally(() => codeInFlight.delete(url));
      codeInFlight.set(url, promise);
      return promise;
    }
    return this.fetchCodeInner(url, integrity);
  }

  private async fetchCodeInner(
    url: string,
    integrity?: string | null,
  ): Promise<{ code: string; finalUrl: string }> {
    let current = url;
    for (let hop = 0; hop <= 5; hop++) {
      const block = await urlBlockReason(current);
      if (block) throw new Error(block === 'Invalid URL' ? block : 'URL not allowed');
      const headers: Record<string, string> = { Accept: '*/*' };
      if (this.opts.userAgent) headers['User-Agent'] = this.opts.userAgent;
      const cookie = cookieHeaderForUrl(this.jar, current);
      if (cookie) headers.Cookie = cookie;
      const response = await fetch(current, {
        headers,
        redirect: 'manual',
        signal: typeof AbortSignal !== 'undefined' &&
          typeof AbortSignal.timeout === 'function'
          ? AbortSignal.timeout(10_000) : undefined,
      });
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get('location');
        if (!location) throw new Error(`Script redirect without Location: ${current}`);
        current = new URL(location, current).toString();
        continue;
      }
      if (!response.ok) {
        throw new Error(`Failed to fetch script ${current}: HTTP ${response.status}`);
      }
      const buffer = Buffer.from(await response.arrayBuffer());
      if (buffer.length > MAX_SCRIPT_BYTES) {
        throw new Error(`Script exceeds ${MAX_SCRIPT_BYTES} byte cap: ${current}`);
      }
      const code = buffer.toString('utf8');
      if (integrity) this.verifyIntegrity(code, integrity, current);
      if (!cookieHeaderForUrl(this.jar, url)) storeCode(url, code, current);
      return { code, finalUrl: current };
    }
    throw new Error(`Too many redirects fetching script: ${url}`);
  }

  private verifyIntegrity(code: string, integrity: string, url: string): void {
    const entries = integrity.trim().split(/\s+/).filter(Boolean);
    if (!entries.length) return;
    const ok = entries.some(entry => {
      const [algo, expected] = entry.split('-', 2);
      if (!['sha256', 'sha384', 'sha512'].includes(algo) || !expected) return false;
      const actual = createHash(algo).update(code, 'utf8').digest('base64');
      return actual === expected.split('?')[0];
    });
    if (!ok) throw new Error(`Integrity check failed for script: ${url}`);
  }
}

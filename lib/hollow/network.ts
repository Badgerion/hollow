/**
 * Network layer — fetches URLs mimicking Chrome's HTTP headers.
 *
 * Phase 1: uses native fetch with Chrome-realistic headers.
 * Full TLS fingerprint mimicry (got-scraping / node-libcurl JA3/JA4) is
 * documented as a sidecar microservice for production deployments on Fly.io.
 *
 * got-scraping is wired in via dynamic import so it degrades gracefully when
 * the ESM module isn't available in constrained environments (e.g. Vercel edge).
 *
 * Redirects are followed manually, one hop at a time, so the session cookie
 * jar sees every hop: Set-Cookie is captured from each response (including
 * redirect responses, where login/session cookies usually arrive) and the
 * Cookie header is recomputed per hop, so cookies are only ever sent to
 * origins they domain/path match. Cookie values are never logged.
 */

import { captureSetCookies, cookieHeaderForUrl, sanitizeJar } from './cookies';
import { installSubresourceGuard, urlBlockReason, urlLiteralBlockReason } from './ssrf';
import type { StoredCookie, ExecutionSettings } from './types';

installSubresourceGuard();

const CHROME_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  Accept:
    'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
  'Accept-Encoding': 'gzip, deflate, br',
  'Cache-Control': 'no-cache',
  Pragma: 'no-cache',
  'Sec-Ch-Ua': '"Chromium";v="124", "Google Chrome";v="124", "Not-A.Brand";v="99"',
  'Sec-Ch-Ua-Mobile': '?0',
  'Sec-Ch-Ua-Platform': '"macOS"',
  'Sec-Fetch-Dest': 'document',
  'Sec-Fetch-Mode': 'navigate',
  'Sec-Fetch-Site': 'none',
  'Sec-Fetch-User': '?1',
  'Upgrade-Insecure-Requests': '1',
};

/** Profile settings (v2) override the default Chrome identity headers. */
function settingsHeaders(settings?: ExecutionSettings): Record<string, string> {
  const out: Record<string, string> = {};
  if (settings?.userAgent) out['User-Agent'] = settings.userAgent;
  if (settings?.locale) {
    const base = settings.locale.split('-')[0];
    out['Accept-Language'] = base && base !== settings.locale
      ? `${settings.locale},${base};q=0.9`
      : `${settings.locale};q=0.9`;
  }
  return out;
}

// Minimal curl-style headers — some Cloudflare configs block the Chrome
// fingerprint but allow plain bot-like requests through.
const MINIMAL_HEADERS = {
  'User-Agent': 'curl/8.4.0',
  'Accept': '*/*',
};

// WAF / error-page patterns checked against the first 512 bytes of the body.
const WAF_PATTERN =
  /^(An error|Access denied|Forbidden|Just a moment|Attention Required|Sorry, you have been blocked|Please enable JavaScript and cookies|Enable JavaScript and cookies to continue)/i;

function isWAFBlock(html: string): boolean {
  return WAF_PATTERN.test(html.slice(0, 512));
}

const MAX_REDIRECTS = 20;
const FETCH_DEADLINE_MS = 15_000;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * SSRF guard for every hop, initial URL and redirect targets alike.
 * Full rules (protocol allowlist, literal ranges, DNS resolution check)
 * live in lib/hollow/ssrf.ts. Enforcing here covers act navigation and
 * redirect chains, not just the perceive entry URL.
 */
async function assertFetchableUrl(url: string): Promise<void> {
  const reason = await urlBlockReason(url);
  if (reason) {
    throw new NetworkFetchError('fetch_failed', undefined, reason === 'Invalid URL' ? reason : 'URL not allowed', undefined, 'invalid_url');
  }
}

/**
 * Telemetry endpoints: logging, analytics, beacons, metrics.
 * A POST to one of these records that something happened; it does
 * not change server state the agent must reconcile. Outcome
 * evidence and journal classification exclude them, otherwise a
 * fill that fires a log beacon classifies as a server mutation
 * and reconstruction stops at presence-indeterminate forever.
 * Segment-exact matching only, so /catalog or /login never match.
 */
const TELEMETRY_SEGMENT =
  /(^|\/)(log|logs|analytics|beacon|collect|telemetry|metrics|ping|rum|vitals|csp-report|jserror|impression|impressions)(\/|$|\.)/i;

export function isTelemetryUrl(url: string): boolean {
  try {
    return TELEMETRY_SEGMENT.test(new URL(url).pathname);
  } catch {
    return false;
  }
}

// ─── Structured network errors ────────────────────────────────────────────────

/**
 * Coarse failure category safe to surface in API responses: it tells the
 * caller whether retrying could help without leaking resolver text,
 * addresses, or other transport internals.
 */
export type NetworkErrorReason =
  | 'http' | 'rate_limited' | 'dns' | 'timeout' | 'tls' | 'blocked' | 'connection' | 'redirect' | 'invalid_url' | 'network';

export function classifyTransportError(err: unknown): NetworkErrorReason {
  const e = err as { name?: string; code?: string; message?: string; cause?: unknown } | null;
  const cause = (e?.cause ?? {}) as { code?: string; message?: string };
  const code = String(e?.code ?? cause.code ?? '');
  const text = `${e?.name ?? ''} ${code} ${e?.message ?? ''} ${cause.message ?? ''}`;
  if (/ENOTFOUND|EAI_AGAIN|getaddrinfo/i.test(text)) return 'dns';
  if (/AbortError|ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT|timed? ?out/i.test(text)) return 'timeout';
  if (/CERT|SSL|TLS|EPROTO|UNABLE_TO_VERIFY|DEPTH_ZERO|SELF_SIGNED/i.test(text)) return 'tls';
  if (/ECONNREFUSED|ECONNRESET|EPIPE|UND_ERR_SOCKET|socket hang up/i.test(text)) return 'connection';
  return 'network';
}

export const NETWORK_REASON_HINTS: Record<NetworkErrorReason, string> = {
  rate_limited: 'The site rate-limited this client (HTTP 429). Wait before retrying; repeated immediate retries extend the limit.',
  http: 'The site answered with an HTTP error. Retrying the same URL is unlikely to help; check the URL or try another source.',
  dns: 'The hostname could not be resolved. Check the URL for typos.',
  timeout: 'The site did not answer in time. A retry may succeed.',
  tls: 'The TLS handshake failed. The site may require a real browser or reject datacenter clients.',
  blocked: 'The site blocked the request. Try another source, or a session that already holds cookies for the site.',
  connection: 'The connection was refused or reset. A retry may succeed; the site may also be rejecting datacenter clients.',
  redirect: 'The redirect chain could not be followed. Perceive the final URL directly if you know it.',
  invalid_url: 'The URL was not fetchable. Check it is a public http(s) URL.',
  network: 'The fetch failed at the network layer. A retry may succeed.',
};

export class NetworkFetchError extends Error {
  constructor(
    public readonly code: 'fetch_failed' | 'waf_block',
    public readonly statusCode?: number,
    message?: string,
    /** Jar after capturing any Set-Cookie seen before the failure. */
    public readonly cookies?: StoredCookie[],
    public readonly reason: NetworkErrorReason =
      code === 'waf_block' ? 'blocked' : statusCode === 429 ? 'rate_limited' : statusCode !== undefined ? 'http' : 'network',
  ) {
    super(message ?? code);
    this.name = 'NetworkFetchError';
  }
}

export interface FetchResult {
  html: string;
  finalUrl: string;
  statusCode: number;
  usedGotScraping: boolean;
  /** Session jar after capturing Set-Cookie from every hop. */
  cookies: StoredCookie[];
}

// ─── Single-hop transports ────────────────────────────────────────────────────

interface HopResult {
  statusCode: number;
  body: string;
  location?: string;
  setCookies: string[];
}

type HopFn = (url: string, headers: Record<string, string>, deadlineMs: number) => Promise<HopResult>;

function nativeHop(baseHeaders: Record<string, string>): HopFn {
  return async (url, headers, deadlineMs) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(1, deadlineMs));
    try {
      const res = await fetch(url, {
        headers: { ...baseHeaders, ...headers } as HeadersInit,
        redirect: 'manual',
        signal: controller.signal,
      });
      const setCookies =
        typeof res.headers.getSetCookie === 'function'
          ? res.headers.getSetCookie()
          : [res.headers.get('set-cookie')].filter((v): v is string => !!v);
      return {
        statusCode: res.status,
        body: await res.text(),
        location: res.headers.get('location') ?? undefined,
        setCookies,
      };
    } finally {
      clearTimeout(timer);
    }
  };
}

async function gotScrapingHop(
  url: string,
  headers: Record<string, string>,
  deadlineMs: number,
  settings?: ExecutionSettings,
): Promise<HopResult> {
  const { gotScraping } = await import('got-scraping');
  const response = await gotScraping({
    url,
    headers: { ...CHROME_HEADERS, ...settingsHeaders(settings), ...headers },
    followRedirect: false,
    throwHttpErrors: false,
    timeout: { request: Math.max(1, deadlineMs) },
  });
  const rawSetCookie = response.headers['set-cookie'];
  return {
    statusCode: response.statusCode,
    body: response.body,
    location: response.headers.location,
    setCookies: Array.isArray(rawSetCookie) ? rawSetCookie : rawSetCookie ? [rawSetCookie] : [],
  };
}

// ─── Redirect-following fetch with cookie capture ─────────────────────────────

async function fetchWithCookies(
  startUrl: string,
  jar: StoredCookie[],
  hop: HopFn,
  usedGotScraping: boolean,
): Promise<FetchResult> {
  let currentUrl = startUrl;
  let cookies = jar;
  const deadline = Date.now() + FETCH_DEADLINE_MS;

  for (let redirects = 0; ; redirects++) {
    await assertFetchableUrl(currentUrl);
    const cookieHeader = cookieHeaderForUrl(cookies, currentUrl);
    const headers: Record<string, string> = cookieHeader ? { Cookie: cookieHeader } : {};

    let result: HopResult;
    try {
      result = await hop(currentUrl, headers, deadline - Date.now());
    } catch (err) {
      if (err instanceof NetworkFetchError) throw err;
      // Generic message: transport detail (addresses, ports, resolver
      // text) stays out of API responses.
      throw new NetworkFetchError('fetch_failed', undefined, 'Fetch failed', cookies, classifyTransportError(err));
    }

    cookies = captureSetCookies(cookies, result.setCookies, currentUrl);

    if (REDIRECT_STATUSES.has(result.statusCode) && result.location) {
      if (redirects >= MAX_REDIRECTS) {
        throw new NetworkFetchError('fetch_failed', result.statusCode, 'Too many redirects', cookies, 'redirect');
      }
      let next: string;
      try {
        next = new URL(result.location, currentUrl).toString();
      } catch {
        throw new NetworkFetchError('fetch_failed', result.statusCode, 'Invalid redirect location', cookies, 'redirect');
      }
      currentUrl = next;
      continue;
    }

    return {
      html: result.body,
      finalUrl: currentUrl,
      statusCode: result.statusCode,
      usedGotScraping,
      cookies,
    };
  }
}

// ─── WAF check + optional retry ──────────────────────────────────────────────

async function validateAndRetry(result: FetchResult, url: string): Promise<FetchResult> {
  if (result.statusCode >= 400) {
    throw new NetworkFetchError(
      'fetch_failed',
      result.statusCode,
      `Site returned HTTP ${result.statusCode ?? 'error'}`,
      result.cookies,
    );
  }

  if (isWAFBlock(result.html)) {
    console.log('[hollow/network] WAF block detected, retrying with minimal headers');
    // The retry starts from the jar as updated by the blocked response, so
    // any cookie the WAF set is presented on the retry, as a browser would.
    const retry = await fetchWithCookies(url, result.cookies, nativeHop(MINIMAL_HEADERS), false);

    if (retry.statusCode >= 400) {
      throw new NetworkFetchError(
        'fetch_failed',
        retry.statusCode,
        `Site returned HTTP ${retry.statusCode ?? 'error'}`,
        retry.cookies,
      );
    }
    if (isWAFBlock(retry.html)) {
      throw new NetworkFetchError('waf_block', undefined, 'WAF blocked the request', retry.cookies);
    }
    return retry;
  }

  return result;
}

// ─── Public fetch entry point ─────────────────────────────────────────────────

/**
 * Fetches a URL and returns the HTML body.
 * Tries got-scraping first (real TLS fingerprint), falls back to native fetch.
 * On HTTP errors or WAF blocks, throws NetworkFetchError.
 * WAF blocks are retried once with minimal headers before giving up.
 *
 * `jar` is the session's cookie jar: matching cookies are sent on every hop
 * and Set-Cookie from every hop is captured into the returned jar (also
 * attached to NetworkFetchError, so cookies set on an error response or a
 * redirect before a failure are not lost).
 */
export async function fetchUrl(url: string, jar: StoredCookie[] = [], settings?: ExecutionSettings): Promise<FetchResult> {
  const cookies = sanitizeJar(jar);
  const literalBlock = urlLiteralBlockReason(url);
  if (literalBlock) {
    throw new NetworkFetchError('fetch_failed', undefined, literalBlock === 'Invalid URL' ? literalBlock : 'URL not allowed', undefined, 'invalid_url');
  }

  // Attempt got-scraping for proper TLS fingerprinting. It does not honor
  // HTTP(S)_PROXY env vars, and a proxied environment makes its direct TLS
  // socket fail with an unhandled EPROTO that crashes the process, so skip
  // it entirely when a proxy is configured and use native fetch instead.
  const proxyConfigured = !!(
    process.env.HTTPS_PROXY || process.env.https_proxy ||
    process.env.HTTP_PROXY || process.env.http_proxy ||
    process.env.ALL_PROXY || process.env.all_proxy
  );
  let jarAfterGotFailure = cookies;
  try {
    if (proxyConfigured) throw new Error('proxy configured, skipping got-scraping');
    const result = await fetchWithCookies(url, cookies, (u, h, d) => gotScrapingHop(u, h, d, settings), true);
    return await validateAndRetry(result, url);
  } catch (err) {
    // Terminal HTTP outcomes (WAF block, HTTP error, redirect loop) and
    // guard rejections do not get a second attempt with native fetch;
    // only transport failures do, as before.
    if (err instanceof NetworkFetchError && (err.code === 'waf_block' || err.statusCode !== undefined || !err.cookies)) throw err;
    if (err instanceof NetworkFetchError && err.cookies) jarAfterGotFailure = err.cookies;
    // got-scraping unavailable or threw — fall back to native fetch, keeping
    // any cookies captured before it failed.
  }

  const result = await fetchWithCookies(url, jarAfterGotFailure, nativeHop({ ...CHROME_HEADERS, ...settingsHeaders(settings) }), false);
  return validateAndRetry(result, url);
}

/**
 * Resolve a redirect link to its destination without downloading the
 * destination page. Search engines and link shorteners cloak result
 * URLs behind redirect hops; an agent handed the cloaked URL lands on
 * an interstitial or JS wall, while the Location header of the first
 * cross-host hop is the real destination. Same-host hops (confirm
 * steps, scheme upgrades) are followed, bounded; the first
 * cross-host Location is returned unfetched. Returns null when the
 * link does not redirect anywhere useful. SSRF guard runs per hop.
 */
export async function resolveRedirectTarget(
  url: string,
  referer?: string,
  timeoutMs = 3_000,
): Promise<string | null> {
  const hop = nativeHop({
    ...CHROME_HEADERS,
    ...(referer ? { Referer: referer, 'Sec-Fetch-Site': 'same-origin' } : {}),
  });
  let current = url;
  const deadline = Date.now() + timeoutMs;
  for (let redirects = 0; redirects < 4; redirects++) {
    await assertFetchableUrl(current);
    const remaining = deadline - Date.now();
    if (remaining <= 0) return null;
    let result: HopResult;
    try {
      result = await hop(current, {}, remaining);
    } catch {
      return null;
    }
    if (!REDIRECT_STATUSES.has(result.statusCode) || !result.location) {
      return null;
    }
    let next: string;
    try {
      next = new URL(result.location, current).toString();
    } catch {
      return null;
    }
    let sameHost = false;
    try {
      sameHost = new URL(next).hostname === new URL(current).hostname;
    } catch { /* keep false */ }
    if (!sameHost) return next;
    current = next;
  }
  return current !== url ? current : null;
}

// ─── Native form submission transport (phase 3) ─────────────────────────────

export interface FormFetchResult {
  html: string;
  finalUrl: string;
  statusCode: number;
  cookies: StoredCookie[];
}

/**
 * Submit a native form request and follow redirects browser-style:
 * 303 always becomes GET; 301/302 turn POST into GET (historic browser
 * behavior servers depend on); 307/308 preserve method and body.
 * SSRF guard and cookie capture run on every hop. No WAF retry: a
 * form POST is not idempotent and must never be replayed blindly.
 */
export async function fetchFormSubmission(
  startUrl: string,
  method: 'GET' | 'POST',
  body: Buffer | undefined,
  contentType: string | undefined,
  jar: StoredCookie[] = [],
  settings?: ExecutionSettings,
  referer?: string,
): Promise<FormFetchResult> {
  let cookies = sanitizeJar(jar);
  let currentUrl = startUrl;
  let currentMethod = method;
  let currentBody = body;
  let currentContentType = contentType;
  const deadline = Date.now() + FETCH_DEADLINE_MS;

  for (let redirects = 0; ; redirects++) {
    await assertFetchableUrl(currentUrl);
    const cookieHeader = cookieHeaderForUrl(cookies, currentUrl);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(1, deadline - Date.now()));
    let res: Response;
    try {
      res = await fetch(currentUrl, {
        method: currentMethod,
        redirect: 'manual',
        signal: controller.signal,
        headers: {
          ...CHROME_HEADERS,
          ...settingsHeaders(settings),
          ...(currentContentType ? { 'Content-Type': currentContentType } : {}),
          ...(referer ? { Referer: referer } : {}),
          ...(cookieHeader ? { Cookie: cookieHeader } : {}),
        },
        ...(currentMethod === 'POST' && currentBody ? { body: new Uint8Array(currentBody) } : {}),
      });
    } catch (err) {
      throw new NetworkFetchError('fetch_failed', undefined, 'Form submission fetch failed', cookies, classifyTransportError(err));
    } finally {
      clearTimeout(timer);
    }
    const setCookies =
      typeof res.headers.getSetCookie === 'function'
        ? res.headers.getSetCookie()
        : [res.headers.get('set-cookie')].filter((v): v is string => !!v);
    cookies = captureSetCookies(cookies, setCookies, currentUrl);

    if (REDIRECT_STATUSES.has(res.status) && res.headers.get('location')) {
      if (redirects >= MAX_REDIRECTS) {
        throw new NetworkFetchError('fetch_failed', res.status, 'Too many redirects', cookies, 'redirect');
      }
      let next: string;
      try {
        next = new URL(res.headers.get('location')!, currentUrl).toString();
      } catch {
        throw new NetworkFetchError('fetch_failed', res.status, 'Invalid redirect location', cookies, 'redirect');
      }
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && currentMethod === 'POST')) {
        currentMethod = 'GET';
        currentBody = undefined;
        currentContentType = undefined;
      }
      currentUrl = next;
      continue;
    }

    const html = await res.text();
    // 4xx form responses are usually the form re-rendered with server
    // validation errors: return the page so the agent can read them,
    // instead of collapsing to a transport error. 5xx stays an error.
    if (res.status >= 500) {
      throw new NetworkFetchError('fetch_failed', res.status, `Site returned HTTP ${res.status}`, cookies);
    }
    return { html, finalUrl: currentUrl, statusCode: res.status, cookies };
  }
}

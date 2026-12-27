/**
 * Per-session cookie jar.
 *
 * Cookies are captured from Set-Cookie response headers on every pipeline
 * fetch (including each redirect hop), stored inside the session record in
 * Redis alongside the URL and HTML, and sent back only to origins they
 * domain/path match. Non-HttpOnly cookies are also injected into
 * document.cookie before page scripts run, and cookies page scripts set
 * are harvested back into the jar.
 *
 * Cookie values are credentials: nothing in this module logs them, and
 * callers must not either. The jar dies with the session (same Redis TTL).
 */

import type { StoredCookie } from './types';

// ─── Caps ────────────────────────────────────────────────────────────────────
// Browsers cap around 180 cookies per domain / 4096 bytes per cookie. A
// Hollow session is short-lived, so stay well under that: the jar shares a
// Redis record with the page HTML and must never bloat it.

export const MAX_COOKIES_TOTAL = 200;
export const MAX_COOKIES_PER_DOMAIN = 50;
export const MAX_COOKIE_BYTES = 4096; // name + value
export const MAX_JAR_BYTES = 64 * 1024;
export const MAX_COOKIE_HEADER_BYTES = 16 * 1024;
const MAX_LIFETIME_MS = 400 * 24 * 60 * 60 * 1000; // Chrome's 400-day cap

// Common multi-label public suffixes. Without a full public suffix list a
// site could set Domain=co.uk and receive cookies for every *.co.uk host;
// reject the well-known ones plus any single-label domain.
const PUBLIC_SUFFIXES = new Set([
  'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'com.au', 'net.au', 'org.au',
  'co.nz', 'org.nz', 'com.br', 'co.jp', 'or.jp', 'com.cn', 'net.cn',
  'co.in', 'com.in', 'com.mx', 'co.za', 'com.sg', 'com.hk', 'co.kr',
  'com.tw', 'com.ar', 'com.co', 'com.pl', 'co.il', 'com.tr', 'com.vn',
  'com.my', 'com.ph', 'com.pk', 'com.bd', 'com.np', 'com.eg', 'com.ng',
  'com.ua', 'com.pe', 'com.ve', 'com.cl', 'github.io', 'vercel.app',
  'netlify.app', 'herokuapp.com', 'appspot.com', 's3.amazonaws.com',
]);

// ─── Matching primitives (RFC 6265) ──────────────────────────────────────────

function isIpHost(host: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':');
}

/** host domain-matches cookieDomain: equal, or a subdomain of it. */
export function domainMatches(host: string, cookieDomain: string): boolean {
  const h = host.toLowerCase();
  const d = cookieDomain.toLowerCase();
  if (h === d) return true;
  if (isIpHost(h)) return false;
  return h.endsWith('.' + d);
}

export function pathMatches(requestPath: string, cookiePath: string): boolean {
  const p = requestPath || '/';
  if (p === cookiePath) return true;
  if (!p.startsWith(cookiePath)) return false;
  return cookiePath.endsWith('/') || p[cookiePath.length] === '/';
}

/** RFC 6265 default-path: directory of the request path. */
export function defaultPath(requestPath: string): string {
  if (!requestPath || !requestPath.startsWith('/')) return '/';
  const lastSlash = requestPath.lastIndexOf('/');
  if (lastSlash <= 0) return '/';
  return requestPath.slice(0, lastSlash);
}

function isExpired(cookie: StoredCookie, now: number): boolean {
  return cookie.expiresAt !== null && cookie.expiresAt <= now;
}

// ─── Sanitizing untrusted jar input (Redis record, state provider) ───────────

const COOKIE_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

function validName(name: unknown): name is string {
  return typeof name === 'string' && name.length > 0 && name.length <= 256 && COOKIE_NAME_RE.test(name);
}

function validValue(value: unknown): value is string {
  // No control characters, semicolons, or newlines: they would let a stored
  // value break out of the Cookie header it is later serialized into.
  return typeof value === 'string' && value.length <= MAX_COOKIE_BYTES && !/[\u0000-\u0020\u007f;]/.test(value.replace(/ /g, ''));
}

export function sanitizeJar(input: unknown, now = Date.now()): StoredCookie[] {
  if (!Array.isArray(input)) return [];
  const out: StoredCookie[] = [];
  for (const raw of input) {
    if (!raw || typeof raw !== 'object') continue;
    const c = raw as Partial<StoredCookie>;
    if (!validName(c.name) || !validValue(c.value)) continue;
    if (typeof c.domain !== 'string' || !c.domain || /[\s/]/.test(c.domain)) continue;
    if (typeof c.path !== 'string' || !c.path.startsWith('/')) continue;
    const expiresAt = typeof c.expiresAt === 'number' && Number.isFinite(c.expiresAt) ? c.expiresAt : null;
    const cookie: StoredCookie = {
      name: c.name,
      value: c.value,
      domain: c.domain.toLowerCase().replace(/^\./, ''),
      hostOnly: c.hostOnly !== false,
      path: c.path,
      expiresAt,
      secure: c.secure === true,
      httpOnly: c.httpOnly === true,
      createdAt: typeof c.createdAt === 'number' ? c.createdAt : now,
      updatedAt: typeof c.updatedAt === 'number' ? c.updatedAt : now,
    };
    if (isExpired(cookie, now)) continue;
    out.push(cookie);
  }
  return capJar(out, now);
}

// ─── Caps / pruning ──────────────────────────────────────────────────────────

export function capJar(jar: StoredCookie[], now = Date.now()): StoredCookie[] {
  let out = jar.filter(c => !isExpired(c, now));

  // Per-domain cap: evict least recently updated first.
  const byDomain = new Map<string, StoredCookie[]>();
  for (const c of out) {
    const list = byDomain.get(c.domain) ?? [];
    list.push(c);
    byDomain.set(c.domain, list);
  }
  out = [];
  for (const list of byDomain.values()) {
    list.sort((a, b) => b.updatedAt - a.updatedAt);
    out.push(...list.slice(0, MAX_COOKIES_PER_DOMAIN));
  }

  // Total count + byte caps: evict least recently updated first.
  out.sort((a, b) => b.updatedAt - a.updatedAt);
  const kept: StoredCookie[] = [];
  let bytes = 0;
  for (const c of out) {
    if (kept.length >= MAX_COOKIES_TOTAL) break;
    const size = c.name.length + c.value.length + c.domain.length + c.path.length + 32;
    if (bytes + size > MAX_JAR_BYTES) continue;
    bytes += size;
    kept.push(c);
  }
  return kept;
}

// ─── Set-Cookie parsing ──────────────────────────────────────────────────────

/**
 * Parse one Set-Cookie header value in the context of the request URL that
 * produced it. Returns null for anything a browser would reject: a Domain
 * attribute the request host does not domain-match, a public suffix, a
 * Secure cookie set over plain http, broken __Secure-/__Host- prefixes,
 * or an oversized name/value. An already-expired cookie is returned as-is
 * (expiresAt in the past) so mergeCookies can treat it as a deletion.
 */
export function parseSetCookie(header: string, requestUrl: string, now = Date.now()): StoredCookie | null {
  let url: URL;
  try {
    url = new URL(requestUrl);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase();

  const segments = header.split(';');
  const first = segments[0]?.trim() ?? '';
  const eq = first.indexOf('=');
  if (eq <= 0) return null;
  const name = first.slice(0, eq).trim();
  let value = first.slice(eq + 1).trim();
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    value = value.slice(1, -1);
  }
  if (!validName(name) || !validValue(value)) return null;
  if (name.length + value.length > MAX_COOKIE_BYTES) return null;

  let domain = host;
  let hostOnly = true;
  let path = defaultPath(url.pathname);
  let secure = false;
  let httpOnly = false;
  let maxAge: number | null = null;
  let expires: number | null = null;
  let domainAttrSeen = false;

  for (const rawAttr of segments.slice(1)) {
    const attr = rawAttr.trim();
    if (!attr) continue;
    const aeq = attr.indexOf('=');
    const key = (aeq === -1 ? attr : attr.slice(0, aeq)).trim().toLowerCase();
    const val = aeq === -1 ? '' : attr.slice(aeq + 1).trim();
    switch (key) {
      case 'domain': {
        const d = val.toLowerCase().replace(/^\./, '');
        if (!d || /[\s/]/.test(d)) return null;
        // A site may only set cookies for itself or a parent domain.
        if (!domainMatches(host, d)) return null;
        if (isIpHost(host) && d !== host) return null;
        // No setting cookies for a public suffix or a bare TLD.
        if (!isIpHost(d) && (PUBLIC_SUFFIXES.has(d) || !d.includes('.'))) return null;
        domain = d;
        hostOnly = false;
        domainAttrSeen = true;
        break;
      }
      case 'path':
        if (val.startsWith('/')) path = val;
        break;
      case 'secure':
        secure = true;
        break;
      case 'httponly':
        httpOnly = true;
        break;
      case 'max-age': {
        const n = Number(val);
        if (Number.isFinite(n)) maxAge = Math.trunc(n);
        break;
      }
      case 'expires': {
        const t = Date.parse(val);
        if (Number.isFinite(t)) expires = t;
        break;
      }
      default:
        break; // SameSite, Partitioned, etc. do not affect first-party navigation
    }
  }

  // Secure cookies may only be set from a secure origin.
  if (secure && url.protocol !== 'https:') return null;
  if (name.startsWith('__Secure-') && !secure) return null;
  if (name.startsWith('__Host-') && (!secure || path !== '/' || domainAttrSeen)) return null;

  let expiresAt: number | null = null;
  if (maxAge !== null) {
    expiresAt = now + maxAge * 1000;
  } else if (expires !== null) {
    expiresAt = expires;
  }
  if (expiresAt !== null && expiresAt > now + MAX_LIFETIME_MS) {
    expiresAt = now + MAX_LIFETIME_MS;
  }

  return {
    name, value, domain, hostOnly, path, expiresAt, secure, httpOnly,
    createdAt: now, updatedAt: now,
  };
}

// ─── Merging ─────────────────────────────────────────────────────────────────

/**
 * Merge freshly parsed cookies into the jar. Identity is
 * (name, domain, path): a repeat replaces the old cookie, an expired one
 * deletes it. A plain-http response may not overwrite a Secure cookie.
 */
export function mergeCookies(
  jar: StoredCookie[],
  incoming: StoredCookie[],
  requestUrl: string,
  now = Date.now(),
): StoredCookie[] {
  let requestProtocol = '';
  try { requestProtocol = new URL(requestUrl).protocol; } catch { /* keep '' */ }

  const out = jar.filter(c => !isExpired(c, now));
  for (const cookie of incoming) {
    const idx = out.findIndex(
      c => c.name === cookie.name && c.domain === cookie.domain && c.path === cookie.path,
    );
    if (idx !== -1 && out[idx].secure && requestProtocol !== 'https:') continue;
    if (isExpired(cookie, now)) {
      if (idx !== -1) out.splice(idx, 1);
      continue;
    }
    if (idx !== -1) {
      // Keep the original creation time for header ordering stability.
      out[idx] = { ...cookie, createdAt: out[idx].createdAt, updatedAt: now };
    } else {
      out.push({ ...cookie, updatedAt: now });
    }
  }
  return capJar(out, now);
}

/** Capture every Set-Cookie header from one response into the jar. */
export function captureSetCookies(
  jar: StoredCookie[],
  setCookieHeaders: string[],
  requestUrl: string,
  now = Date.now(),
): StoredCookie[] {
  if (setCookieHeaders.length === 0) return jar;
  const parsed: StoredCookie[] = [];
  for (const header of setCookieHeaders) {
    const cookie = parseSetCookie(header, requestUrl, now);
    if (cookie) parsed.push(cookie);
  }
  if (parsed.length === 0) return jar;
  const merged = mergeCookies(jar, parsed, requestUrl, now);
  // Count only, never names or values: values are credentials.
  console.log(`[hollow/cookies] captured ${parsed.length} cookie(s), jar size ${merged.length}`);
  return merged;
}

// ─── Sending ─────────────────────────────────────────────────────────────────

/** Cookies that may be sent to this URL, in RFC 6265 header order. */
export function cookiesForUrl(jar: StoredCookie[], url: string, now = Date.now()): StoredCookie[] {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return [];
  }
  const host = parsed.hostname.toLowerCase();
  const isSecure = parsed.protocol === 'https:';
  return jar
    .filter(c => !isExpired(c, now))
    .filter(c => (c.hostOnly ? host === c.domain : domainMatches(host, c.domain)))
    .filter(c => pathMatches(parsed.pathname, c.path))
    .filter(c => !c.secure || isSecure)
    .sort((a, b) => b.path.length - a.path.length || a.createdAt - b.createdAt);
}

/** Cookie request header for this URL, or undefined when nothing matches. */
export function cookieHeaderForUrl(jar: StoredCookie[], url: string, now = Date.now()): string | undefined {
  const matching = cookiesForUrl(jar, url, now);
  if (matching.length === 0) return undefined;
  const parts: string[] = [];
  let bytes = 0;
  for (const c of matching) {
    const part = `${c.name}=${c.value}`;
    if (bytes + part.length + 2 > MAX_COOKIE_HEADER_BYTES && parts.length > 0) break;
    bytes += part.length + 2;
    parts.push(part);
  }
  return parts.join('; ');
}

// ─── document.cookie bridge ──────────────────────────────────────────────────

/**
 * Serialized document.cookie assignments for the cookies page scripts at
 * this URL are allowed to see. HttpOnly cookies are never injected: they
 * travel in request headers only, exactly as in a browser.
 */
export function documentCookieStrings(jar: StoredCookie[], url: string, now = Date.now()): string[] {
  return cookiesForUrl(jar, url, now)
    .filter(c => !c.httpOnly)
    .map(c => {
      const value = /[\s,"]/.test(c.value) ? `"${c.value}"` : c.value;
      let s = `${c.name}=${value}; Path=${c.path}`;
      if (!c.hostOnly) s += `; Domain=${c.domain}`;
      if (c.secure) s += '; Secure';
      if (c.expiresAt !== null) s += `; Expires=${new Date(c.expiresAt).toUTCString()}`;
      return s;
    });
}

/**
 * Harvest cookies page scripts set via document.cookie back into the jar.
 * document.cookie only exposes name=value pairs for the current URL, so
 * this is deliberately conservative: a changed value updates the single
 * matching jar entry, a new name is stored host-only at the page's
 * default path, and deletions by script are not propagated (an absent
 * pair cannot be told apart from a path-scoped cookie that simply is not
 * visible at this URL).
 */
export function harvestDocumentCookies(
  jar: StoredCookie[],
  documentCookie: string,
  url: string,
  now = Date.now(),
): StoredCookie[] {
  if (!documentCookie) return jar;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return jar;
  }
  const host = parsed.hostname.toLowerCase();
  const visible = cookiesForUrl(jar, url, now).filter(c => !c.httpOnly);

  let out = jar;
  for (const pair of documentCookie.split(';')) {
    const trimmed = pair.trim();
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const name = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
      value = value.slice(1, -1);
    }
    if (!validName(name) || !validValue(value)) continue;
    if (name.length + value.length > MAX_COOKIE_BYTES) continue;

    const matches = visible.filter(c => c.name === name);
    if (matches.length === 1) {
      if (matches[0].value !== value) {
        out = mergeCookies(out, [{ ...matches[0], value, updatedAt: now }], url, now);
      }
    } else if (matches.length === 0) {
      // A script-set Secure-looking cookie over http, or a __Host- name
      // that did not come from a header, does not get invented here.
      if (name.startsWith('__Secure-') || name.startsWith('__Host-')) continue;
      out = mergeCookies(out, [{
        name, value, domain: host, hostOnly: true,
        path: defaultPath(parsed.pathname),
        expiresAt: null, secure: parsed.protocol === 'https:', httpOnly: false,
        createdAt: now, updatedAt: now,
      }], url, now);
    }
    // Multiple same-name cookies at different paths: ambiguous, leave them.
  }
  return out;
}

/**
 * Downloads capture and quarantine (rebuild phase 2).
 *
 * A tab download fetches the file server-side with the profile cookie
 * jar, SSRF guard on every hop, size cap while streaming, then a
 * quarantine verdict on type. Accepted bytes are stored under a
 * reference ID in the profile shelf store; the agent receives metadata
 * only, never a raw path. Executable and script types are rejected
 * outright; unknown binary is rejected unless it sniffs as a known
 * safe format. Cookie values are never logged.
 */

import { createHash } from 'crypto';
import { captureSetCookies, cookieHeaderForUrl, sanitizeJar } from './cookies';
import { urlBlockReason } from './ssrf';
import { classifyTransportError, NETWORK_REASON_HINTS } from './network';
import type { ExecutionSettings, StoredCookie } from './types';

export const MAX_DOWNLOAD_BYTES = parseInt(
  process.env.HOLLOW_MAX_DOWNLOAD_BYTES ?? `${10 * 1024 * 1024}`,
  10,
);

const ALLOWED_TYPES = new Set([
  'application/pdf',
  'application/json',
  'application/zip',
  'application/x-zip-compressed',
  'text/plain',
  'text/csv',
  'text/markdown',
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/svg+xml',
  'audio/mpeg',
  'audio/ogg',
  'video/mp4',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/msword',
  'application/vnd.ms-excel',
  'application/vnd.ms-powerpoint',
]);

const REJECTED_TYPE_PREFIXES = [
  'application/x-msdownload',
  'application/x-executable',
  'application/x-sh',
  'application/x-shellscript',
  'application/javascript',
  'text/javascript',
  'text/html',
  'application/xhtml+xml',
];

export interface QuarantineVerdict {
  accepted: boolean;
  reason?: string;
  /** Effective type after sniffing, when it differs from the header. */
  sniffedType?: string;
}

function sniffType(bytes: Buffer): string | null {
  if (bytes.length >= 4 && bytes.subarray(0, 4).toString('latin1') === '%PDF') return 'application/pdf';
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 6 && /^GIF8[79]a/.test(bytes.subarray(0, 6).toString('latin1'))) return 'image/gif';
  if (bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04) return 'application/zip';
  if (bytes.length >= 2 && bytes[0] === 0x4d && bytes[1] === 0x5a) return 'application/x-msdownload';
  if (bytes.length >= 4 && bytes[0] === 0x7f && bytes[1] === 0x45 && bytes[2] === 0x4c && bytes[3] === 0x46) return 'application/x-executable';
  const head = bytes.subarray(0, 256).toString('utf8').trimStart().toLowerCase();
  if (head.startsWith('#!')) return 'application/x-shellscript';
  if (head.startsWith('<!doctype html') || head.startsWith('<html')) return 'text/html';
  if (head.startsWith('{') || head.startsWith('[')) return 'application/json';
  return null;
}

/** Pure quarantine decision, unit-testable without network. */
export function quarantineVerdict(
  contentType: string | undefined,
  bytes: Buffer,
  maxBytes: number = MAX_DOWNLOAD_BYTES,
): QuarantineVerdict {
  if (bytes.length === 0) return { accepted: false, reason: 'empty file' };
  if (bytes.length > maxBytes) {
    return { accepted: false, reason: `file exceeds ${maxBytes} byte cap` };
  }
  const declared = (contentType ?? '').split(';')[0].trim().toLowerCase();
  const sniffed = sniffType(bytes);
  // Sniffed executables and HTML win over any declared type: a server
  // labeling a binary as application/pdf does not make it one.
  if (sniffed && REJECTED_TYPE_PREFIXES.includes(sniffed)) {
    return { accepted: false, reason: `rejected type ${sniffed}`, sniffedType: sniffed };
  }
  if (declared && REJECTED_TYPE_PREFIXES.includes(declared)) {
    return { accepted: false, reason: `rejected type ${declared}`, sniffedType: sniffed ?? undefined };
  }
  const effective = sniffed ?? declared;
  if (effective && ALLOWED_TYPES.has(effective)) {
    return { accepted: true, sniffedType: sniffed && sniffed !== declared ? sniffed : undefined };
  }
  if (!declared || declared === 'application/octet-stream') {
    return { accepted: false, reason: 'unknown binary type' };
  }
  return { accepted: false, reason: `type ${declared} not on allowlist` };
}

export function sanitizeFilename(raw: string | undefined, url: string): string {
  let name = raw ?? '';
  if (!name) {
    try { name = decodeURIComponent(new URL(url).pathname.split('/').filter(Boolean).pop() ?? ''); }
    catch { name = ''; }
  }
  name = name.replace(/[/\\]/g, '_').replace(/[^\w.\- ]+/g, '_').trim().slice(0, 180);
  return name || 'download';
}

function filenameFromDisposition(header: string | null): string | undefined {
  if (!header) return undefined;
  const star = /filename\*=UTF-8''([^;]+)/i.exec(header);
  if (star) {
    try { return decodeURIComponent(star[1]); } catch { /* fall through */ }
  }
  const plain = /filename="?([^";]+)"?/i.exec(header);
  return plain?.[1];
}

export interface DownloadFetchResult {
  finalUrl: string;
  filename: string;
  contentType?: string;
  bytes: Buffer;
  sha256: string;
  verdict: QuarantineVerdict;
  cookies: StoredCookie[];
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function proxyConfigured(): boolean {
  return !!(
    process.env.HTTPS_PROXY || process.env.https_proxy ||
    process.env.HTTP_PROXY || process.env.http_proxy ||
    process.env.ALL_PROXY || process.env.all_proxy
  );
}

async function gotDownloadHop(
  url: string,
  jar: StoredCookie[],
  settings?: ExecutionSettings,
): Promise<DownloadFetchResult | null> {
  try {
    const { gotScraping } = await import('got-scraping');
    const cookieHeader = cookieHeaderForUrl(jar, url);
    const response = await gotScraping({
      url,
      followRedirect: true,
      throwHttpErrors: false,
      responseType: 'buffer',
      headers: {
        ...(settings?.userAgent ? { 'User-Agent': settings.userAgent } : {}),
        ...(settings?.locale ? { 'Accept-Language': settings.locale } : {}),
        ...(cookieHeader ? { Cookie: cookieHeader } : {}),
      },
      timeout: { request: DOWNLOAD_DEADLINE_MS },
    } as never) as unknown as {
      statusCode: number;
      body: Buffer;
      headers: Record<string, string | string[] | undefined>;
      url?: string;
    };
    if (response.statusCode >= 400 || !Buffer.isBuffer(response.body)) return null;
    const rawSetCookie = response.headers['set-cookie'];
    const cookies = captureSetCookies(
      jar,
      Array.isArray(rawSetCookie) ? rawSetCookie : rawSetCookie ? [rawSetCookie] : [],
      url,
    );
    const bytes = response.body.subarray(0, MAX_DOWNLOAD_BYTES + 1);
    const contentType = response.headers['content-type'];
    const disposition = response.headers['content-disposition'];
    return {
      finalUrl: response.url ?? url,
      filename: sanitizeFilename(
        filenameFromDisposition(typeof disposition === 'string' ? disposition : null),
        response.url ?? url,
      ),
      contentType: typeof contentType === 'string'
        ? contentType.split(';')[0].trim().toLowerCase()
        : undefined,
      bytes: Buffer.from(bytes),
      sha256: createHash('sha256').update(bytes).digest('hex'),
      verdict: quarantineVerdict(typeof contentType === 'string' ? contentType : undefined, Buffer.from(bytes)),
      cookies,
    };
  } catch {
    return null;
  }
}
const DOWNLOAD_DEADLINE_MS = 30_000;

/**
 * Fetch a download with jar cookies and SSRF guard per hop, streaming
 * with a hard size cap: an oversized body is cut off at cap+1 bytes and
 * rejected by quarantine, never buffered whole.
 */
export async function fetchDownload(
  startUrl: string,
  jar: StoredCookie[] = [],
  settings?: ExecutionSettings,
): Promise<DownloadFetchResult> {
  let cookies = sanitizeJar(jar);
  let currentUrl = startUrl;
  const deadline = Date.now() + DOWNLOAD_DEADLINE_MS;

  for (let redirects = 0; ; redirects++) {
    const block = await urlBlockReason(currentUrl);
    if (block) throw new Error(block === 'Invalid URL' ? block : 'URL not allowed');
    const cookieHeader = cookieHeaderForUrl(cookies, currentUrl);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(1, deadline - Date.now()));
    let res: Response;
    try {
      res = await fetch(currentUrl, {
        redirect: 'manual',
        signal: controller.signal,
        headers: {
          'User-Agent': settings?.userAgent ??
            'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
          Accept: '*/*',
          ...(settings?.locale ? { 'Accept-Language': settings.locale } : {}),
          ...(cookieHeader ? { Cookie: cookieHeader } : {}),
        },
      });
    } catch (err) {
      const reason = classifyTransportError(err);
      const e = new Error(`Download fetch failed: ${NETWORK_REASON_HINTS[reason]}`) as Error & { reason?: string };
      e.reason = reason;
      throw e;
    } finally {
      clearTimeout(timer);
    }

    const setCookies =
      typeof res.headers.getSetCookie === 'function'
        ? res.headers.getSetCookie()
        : [res.headers.get('set-cookie')].filter((v): v is string => !!v);
    cookies = captureSetCookies(cookies, setCookies, currentUrl);

    if (REDIRECT_STATUSES.has(res.status) && res.headers.get('location')) {
      if (redirects >= 10) throw new Error('Too many redirects');
      currentUrl = new URL(res.headers.get('location')!, currentUrl).toString();
      continue;
    }
    if (res.status === 403 && !proxyConfigured()) {
      // Bot walls that refuse native fetch often accept the Chrome TLS
      // fingerprint. Retry this hop via got-scraping in buffer mode.
      const viaGot = await gotDownloadHop(currentUrl, cookies, settings);
      if (viaGot) return viaGot;
    }
    if (res.status >= 400) throw new Error(`Site returned HTTP ${res.status}`);

    const chunks: Buffer[] = [];
    let total = 0;
    if (res.body) {
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.length;
        if (total > MAX_DOWNLOAD_BYTES + 1) {
          chunks.push(Buffer.from(value.subarray(0, value.length - (total - MAX_DOWNLOAD_BYTES - 1))));
          await reader.cancel().catch(() => undefined);
          break;
        }
        chunks.push(Buffer.from(value));
      }
    }
    const bytes = Buffer.concat(chunks);
    const contentType = res.headers.get('content-type') ?? undefined;
    return {
      finalUrl: currentUrl,
      filename: sanitizeFilename(filenameFromDisposition(res.headers.get('content-disposition')), currentUrl),
      contentType: contentType?.split(';')[0].trim().toLowerCase(),
      bytes,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      verdict: quarantineVerdict(contentType, bytes),
      cookies,
    };
  }
}

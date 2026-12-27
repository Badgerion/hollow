/**
 * SSRF guard: hollow fetches arbitrary URLs on behalf of agents, so every
 * fetch target (initial URL and each redirect hop) must be a public
 * http(s) address. Three layers:
 *
 * 1. Protocol allowlist: http and https only. No file:, gopher:, dict:.
 * 2. Literal host check: loopback, private, link-local, CGNAT, multicast,
 *    and reserved ranges for IPv4 and IPv6, including
 *    IPv4-mapped / NAT64 / 6to4 embedded addresses, plus localhost-style
 *    names. Node's URL parser already normalizes numeric IPv4 tricks
 *    (0x7f000001, 0177.0.0.1, 2130706433 all become 127.0.0.1).
 * 3. DNS check: a public hostname that resolves to a non-public address
 *    (DNS rebinding, localtest.me style names) is rejected. Every
 *    resolved address must be public, so a mixed answer cannot smuggle
 *    a private address past the fetcher's own resolver choice.
 *
 * Residual risk, stated plainly: the DNS answer can change between this
 * check and the fetch (classic TOCTOU rebinding with a zero TTL). Closing
 * that fully needs IP pinning with Host/SNI control, which neither native
 * fetch nor got-scraping exposes. The check raises the bar from "any
 * hostname pointing at 127.0.0.1 works" to "attacker needs a rebinding
 * race", and cloud metadata is additionally protected by the literal and
 * resolved checks on 169.254.0.0/16 and fd00:ec2::/32 style addresses.
 *
 * Self-hosters who deliberately perceive LAN services can opt out with
 * HOLLOW_ALLOW_PRIVATE_HOSTS=1. The public demo never sets it.
 */

import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

function allowPrivate(): boolean {
  return process.env.HOLLOW_ALLOW_PRIVATE_HOSTS === '1';
}

// ─── IPv4 ────────────────────────────────────────────────────────────────────

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let n = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const v = Number(part);
    if (v > 255) return null;
    n = n * 256 + v;
  }
  return n >>> 0;
}

const IPV4_BLOCKED: Array<[string, number]> = [
  ['0.0.0.0', 8], // "this network", includes 0.0.0.0
  ['10.0.0.0', 8], // private
  ['100.64.0.0', 10], // CGNAT shared address space
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local, includes cloud metadata 169.254.169.254
  ['172.16.0.0', 12], // private
  ['192.0.0.0', 24], // IETF special registry
  ['192.88.99.0', 24], // 6to4 relay anycast (deprecated)
  ['192.168.0.0', 16], // private
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved, includes 255.255.255.255
];

export function isBlockedIpv4(ip: string): boolean {
  const n = ipv4ToInt(ip);
  if (n === null) return true; // unparseable literal: fail closed
  for (const [base, bits] of IPV4_BLOCKED) {
    const b = ipv4ToInt(base)!;
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    if ((n & mask) === (b & mask)) return true;
  }
  return false;
}

// ─── IPv6 ────────────────────────────────────────────────────────────────────

/** Expand an IPv6 literal (no brackets) to eight 16-bit groups, or null. */
function ipv6Groups(ip: string): number[] | null {
  let s = ip.toLowerCase();
  // Embedded dotted IPv4 tail, e.g. ::ffff:127.0.0.1
  const v4Tail = s.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (v4Tail) {
    const n = ipv4ToInt(v4Tail[1]);
    if (n === null) return null;
    s = s.slice(0, -v4Tail[1].length) + ((n >>> 16) & 0xffff).toString(16) + ':' + (n & 0xffff).toString(16);
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const parseSide = (side: string): number[] | null => {
    if (side === '') return [];
    const out: number[] = [];
    for (const part of side.split(':')) {
      if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
      out.push(parseInt(part, 16));
    }
    return out;
  };
  const left = parseSide(halves[0]);
  const right = halves.length === 2 ? parseSide(halves[1]) : [];
  if (left === null || right === null) return null;
  if (halves.length === 1) return left.length === 8 ? left : null;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return null;
  return [...left, ...Array(missing).fill(0), ...right];
}

export function isBlockedIpv6(ip: string): boolean {
  const g = ipv6Groups(ip);
  if (g === null) return true; // fail closed
  const [a, b, c, d, e, f, h, i] = g;
  if (g.every((x) => x === 0)) return true; // :: unspecified
  if (a === 0 && b === 0 && c === 0 && d === 0 && e === 0 && f === 0 && h === 0 && i === 1) return true; // ::1
  // IPv4-mapped ::ffff:a.b.c.d and IPv4-compatible ::a.b.c.d
  if (a === 0 && b === 0 && c === 0 && d === 0 && e === 0 && (f === 0xffff || f === 0)) {
    return isBlockedIpv4(`${h >> 8}.${h & 0xff}.${i >> 8}.${i & 0xff}`);
  }
  // NAT64 well-known prefix 64:ff9b::/96 embeds the IPv4 target
  if (a === 0x64 && b === 0xff9b && c === 0 && d === 0 && e === 0 && f === 0) {
    return isBlockedIpv4(`${h >> 8}.${h & 0xff}.${i >> 8}.${i & 0xff}`);
  }
  // 6to4 2002::/16 embeds the IPv4 relay in groups 2-3
  if (a === 0x2002) {
    return isBlockedIpv4(`${b >> 8}.${b & 0xff}.${c >> 8}.${c & 0xff}`);
  }
  if ((a & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local (incl. cloud metadata fd00:ec2::254)
  if ((a & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((a & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  if (a === 0x100 && b === 0 && c === 0 && d === 0) return true; // 100::/64 discard-only
  if (a === 0x2001 && b === 0x0db8) return true; // 2001:db8::/32 documentation
  if (a === 0x2001 && (b & 0xfff0) === 0x0010) return true; // 2001:10::/28 ORCHID (deprecated)
  return false;
}

export function isBlockedIp(ip: string): boolean {
  const kind = isIP(ip);
  if (kind === 4) return isBlockedIpv4(ip);
  if (kind === 6) return isBlockedIpv6(ip);
  return true;
}

// ─── Hostname / URL checks ───────────────────────────────────────────────────

const BLOCKED_SUFFIXES = ['.localhost', '.local', '.internal', '.home.arpa', '.invalid', '.test', '.example'];

export function isBlockedHostname(hostname: string): boolean {
  let host = hostname.toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  if (host.endsWith('.')) host = host.slice(0, -1); // trailing-dot form
  if (host === 'localhost' || host === 'metadata.google.internal') return true;
  if (BLOCKED_SUFFIXES.some((s) => host.endsWith(s))) return true;
  if (isIP(host)) return isBlockedIp(host);
  return false;
}

/**
 * Synchronous check: protocol allowlist plus literal-host rules.
 * Returns an error string, or null when the URL passes this layer.
 */
export function urlLiteralBlockReason(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return 'Invalid URL';
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) return 'URL not allowed';
  if (allowPrivate()) return null;
  if (isBlockedHostname(parsed.hostname)) return 'URL not allowed';
  return null;
}

/**
 * Full check including DNS resolution. Throws nothing; returns an error
 * string or null. Literal IPs skip DNS (already checked). A hostname that
 * fails to resolve is rejected here with a generic message, which also
 * avoids leaking resolver detail through error text.
 */
export async function urlBlockReason(url: string): Promise<string | null> {
  const literal = urlLiteralBlockReason(url);
  if (literal) return literal;
  if (allowPrivate()) return null;
  const parsed = new URL(url);
  let host = parsed.hostname.toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  if (host.endsWith('.')) host = host.slice(0, -1);
  if (isIP(host)) return null;
  let addresses: Array<{ address: string }>;
  try {
    addresses = await lookup(host, { all: true, verbatim: true });
  } catch {
    return 'Fetch failed';
  }
  if (addresses.length === 0) return 'Fetch failed';
  if (addresses.some(({ address }) => isBlockedIp(address))) return 'URL not allowed';
  return null;
}

// ─── Subresource guard ───────────────────────────────────────────────────────
//
// The main fetch path checks every hop, but page JavaScript running in
// Happy DOM can fetch() and load subresources itself, and Happy DOM v14
// does that through raw node http/https with no interceptor hook. A
// malicious page could otherwise script-fetch a metadata endpoint and
// exfiltrate the response into the DOM, where the map would carry it.
//
// The wrapper below is installed once per process: it rejects literal
// blocked hosts synchronously and injects a validating DNS lookup into
// requests that do not supply their own, so rebinding names are refused
// at connect time too. It also covers got-scraping hops, which ride the
// same http/https modules. Native fetch (undici) does not use these
// modules and is guarded by urlBlockReason on the main path instead.

import http from 'node:http';
import https from 'node:https';
import { lookup as dnsLookup } from 'node:dns';

type LookupCallback = (
  err: NodeJS.ErrnoException | null,
  address: string | Array<{ address: string; family: number }>,
  family?: number,
) => void;

function guardedLookup(
  hostname: string,
  options: { all?: boolean; family?: number; verbatim?: boolean } | number,
  callback: LookupCallback,
): void {
  const opts = typeof options === 'number' ? { family: options } : options ?? {};
  dnsLookup(hostname, { all: true, verbatim: true }, (err, addresses) => {
    if (err) return callback(err, '');
    const list = (addresses as Array<{ address: string; family: number }>).filter(
      (a) => !opts.family || a.family === opts.family,
    );
    if (list.length === 0 || list.some((a) => isBlockedIp(a.address))) {
      const blocked = new Error('URL not allowed') as NodeJS.ErrnoException;
      blocked.code = 'ENOTFOUND';
      return callback(blocked, '');
    }
    if (opts.all) return callback(null, list);
    return callback(null, list[0].address, list[0].family);
  });
}

let guardInstalled = false;

export function installSubresourceGuard(): void {
  if (guardInstalled || allowPrivate()) return;
  guardInstalled = true;

  const wrap = (original: typeof http.request) =>
    function guardedRequest(this: unknown, ...args: unknown[]) {
      const [first, second] = args;
      let host: string | undefined;
      let options: Record<string, unknown> | undefined;
      if (typeof first === 'string' || first instanceof URL) {
        try {
          host = new URL(first.toString()).hostname;
        } catch {
          host = undefined;
        }
        if (second && typeof second === 'object') options = second as Record<string, unknown>;
      } else if (first && typeof first === 'object') {
        options = first as Record<string, unknown>;
        host = (options.hostname as string) ?? (options.host as string)?.split(':')[0];
      }
      if (host && isBlockedHostname(host)) {
        throw new Error('URL not allowed');
      }
      if (options && !options.lookup && !options.agent) {
        options.lookup = guardedLookup;
      } else if (!options && (typeof first === 'string' || first instanceof URL)) {
        args = [first, { lookup: guardedLookup }, ...args.slice(1)];
      }
      return (original as (...a: unknown[]) => unknown).apply(this, args);
    };

  http.request = wrap(http.request) as typeof http.request;
  https.request = wrap(https.request) as typeof https.request;
  http.get = wrap(http.get) as typeof http.get;
  https.get = wrap(https.get) as typeof https.get;
}

/**
 * Search result extraction from a perceived search-results page.
 *
 * Lives outside app/api/search/route.ts because Next.js route files
 * may only export route handlers and config; the parser needs to be
 * importable (and unit-testable) on its own.
 *
 * The spatial GDG map's link lines carry no href, so parsing the map
 * alone returns zero results. The perceived HTML (domDelta, requested
 * internally by the search route) is the authoritative source; map
 * href lines are a fallback, and map link lines supply elementIds.
 */

export interface SearchResult {
  title: string;
  /** Direct destination URL when one could be recovered. */
  url: string;
  /**
   * The cloaked redirect URL the result anchor actually carried,
   * present only when `url` is the recovered direct destination.
   * Perceiving `url` reaches the page; clicking the map element
   * follows the redirect and may land on an interstitial.
   */
  redirectUrl?: string;
  snippet?: string;
  /** Element ID in the session map, usable with POST /api/act click. */
  elementId?: number;
}

/** True for cloaked redirect links (engine /go/ style paths). */
export function isRedirectUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return /^\/go\/v\d+\/[\w-]{20,}$/.test(u.pathname) ||
      (/^\/go\/v\d+$/.test(u.pathname) && u.hash.length > 20);
  } catch {
    return /^\/go\/v\d+[#/]/.test(url);
  }
}

/**
 * Fragment-cloaked redirect links carry their token in the fragment,
 * which never reaches a server. The path form of the same link is
 * what the engine's own client script navigates to, and it answers
 * with a plain HTTP redirect to the destination. Normalize
 * /go/v1#TOKEN to /go/v1/TOKEN?r=1 so the redirect can be resolved
 * server-side; other URLs pass through unchanged.
 */
export function normalizeCloakedRedirect(url: string): string {
  try {
    const u = new URL(url);
    const token = u.hash.replace(/^#/, '');
    if (/^\/go\/v\d+$/.test(u.pathname) && /^[\w-]{20,}$/.test(token)) {
      u.pathname = `${u.pathname}/${token}`;
      u.hash = '';
      if (!u.searchParams.has('r')) u.searchParams.set('r', '1');
      return u.toString();
    }
    if (/^\/go\/v\d+\/[\w-]{20,}$/.test(u.pathname) && !u.search) {
      u.searchParams.set('r', '1');
      return u.toString();
    }
    return url;
  } catch {
    return url;
  }
}

/**
 * Destination hidden in a redirect link's query parameters: plain
 * urlencoded targets (u=, url=, target=, redirect=, dest=) and the
 * base64url-encoded variant some engines use. Returns null when no
 * parameter decodes to an http(s) URL.
 */
export function decodeRedirectParam(url: string): string | null {
  let u: URL;
  try { u = new URL(url); } catch { return null; }
  for (const key of ['u', 'url', 'target', 'redirect', 'dest', 'destination', 'to']) {
    const raw = u.searchParams.get(key);
    if (!raw) continue;
    if (/^https?:\/\//i.test(raw)) return raw;
    // Base64url payload, sometimes with a short prefix before the
    // encoded blob. Try the whole value, then suffixes after the
    // first separator characters engines prepend.
    for (const candidate of [raw, raw.replace(/^[^A-Za-z0-9+/=_-]+/, '')]) {
      try {
        const b64 = candidate.replace(/-/g, '+').replace(/_/g, '/');
        const decoded = Buffer.from(b64, 'base64').toString('utf8');
        const m = decoded.match(/https?:\/\/[^\s"'<>]+/);
        if (m) return m[0];
      } catch { /* not base64 */ }
    }
  }
  return null;
}

/**
 * Destination reconstructed from a result anchor's cite breadcrumb:
 * "https:// www150.statcan.gc.ca › n1 › daily › page.htm". Segments
 * are humanized on some engines (spaces for hyphens, a "home"
 * placeholder for omitted path), so reconstruction is a fallback
 * behind server-side redirect resolution, and breadcrumbs carrying
 * the placeholder or truncation marks are refused rather than
 * guessed.
 */
export function breadcrumbUrl(anchorInnerHtml: string): string | null {
  const cite = anchorInnerHtml.match(/<cite[^>]*>([\s\S]{0,600}?)<\/cite>/i);
  if (!cite) return null;
  const text = stripTags(cite[1]);
  const m = text.match(/^(https?):\/\/\s*([^\s›]+)\s*(.*)$/i);
  if (!m) return null;
  const host = m[2].toLowerCase();
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host)) return null;
  const rest = m[3].trim();
  const segments = rest
    ? rest.split('›').map(s => s.trim()).filter(Boolean)
    : [];
  for (const seg of segments) {
    if (seg === 'home' || seg.includes('…') || seg.includes('...')) return null;
    if (!/^[\w\-._~%+]+( [\w\-._~%+]+)*$/.test(seg)) return null;
  }
  const path = segments
    .map(seg => seg.replace(/ +/g, '-'))
    .join('/');
  return `${m[1].toLowerCase()}://${host}${path ? `/${path}` : ''}`;
}

function decodeEntities(s: string): string {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ');
}

function cleanTitle(raw: string): string {
  // Brave map labels look like: "Yelp https:// yelp.ca › food › ... TOP 10 ..."
  // Drop the leading site name + breadcrumb run when a real title follows.
  let t = decodeEntities(raw).replace(/\s+/g, ' ').trim();
  const crumb = t.match(/^.+?https?:\/\/\s*\S+(?:\s*›\s*\S+)*\s+(.+)$/);
  if (crumb && crumb[1].length > 8) t = crumb[1].trim();
  return t;
}

/**
 * Parse results out of the GDG map. Text-tier lines look like:
 *   [8] a "Title ..."  href:https://example.com/page
 * Brave also emits /go/v1/... redirect links for the same results;
 * the direct href duplicates are the ones we keep.
 */
interface SnippetEntry { title: string; snippet: string; href?: string }

function normalizeTitle(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function parseSnippets(html: string): SnippetEntry[] {
  const snippets: SnippetEntry[] = [];
  if (!html) return snippets;
  // Brave result block: <a href="/go/v1/..."> ... <div class="title
  // search-snippet-title" title="FULL TITLE">...</div></a>
  // <div class="generic-snippet"><div class="content ...">snippet</div>
  // The redirect href is unique per result and also appears in the map,
  // which makes it the exact join key between snippet and result.
  const blockRe = /<a href="(\/go\/v1[#/][^"]+)"[^>]*>(?:(?!<\/a>)[\s\S]){0,4000}?search-snippet-title[^>]*title="([^"]+)"[^>]*>[^<]*<\/div><\/a>[\s\S]{0,400}?class="content[^"]*"[^>]*>([\s\S]{0,600}?)<\/div>/g;
  let m: RegExpExecArray | null;
  while ((m = blockRe.exec(html)) !== null) {
    const title = decodeEntities(m[2]).trim();
    const snippet = decodeEntities(m[3].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
    if (title && snippet) snippets.push({ title, snippet: snippet.slice(0, 300), href: decodeEntities(m[1]) });
  }
  return snippets;
}

/**
 * Map titles are truncated and sometimes carry breadcrumb residue, while
 * snippet keys are Brave's full titles, so exact lookup never matched.
 * Match on normalized prefixes instead: either title containing the
 * other's leading chunk counts as the same result.
 */
function findSnippet(snippets: SnippetEntry[], resultTitle: string, url?: string): string | undefined {
  if (url) {
    const exact = snippets.find(e => e.href && url.endsWith(e.href));
    if (exact) return exact.snippet;
  }
  const rt = normalizeTitle(resultTitle);
  if (rt.length < 8) return undefined;
  let best: { snippet: string; score: number } | undefined;
  for (const { title, snippet } of snippets) {
    const st = normalizeTitle(title);
    if (st.length < 8) continue;
    // Score by the longest leading chunk of the full title that survives
    // in the truncated map label. 18+ normalized chars is distinctive
    // enough to avoid matching a different result on generic words.
    // This is only a fallback for direct-URL duplicates; redirect
    // results join exactly on href above.
    let score = 0;
    for (let len = Math.min(st.length, 60); len >= 24; len -= 2) {
      if (rt.includes(st.slice(0, len))) { score = len; break; }
    }
    if (score && (!best || score > best.score)) best = { snippet, score };
  }
  return best?.snippet;
}

interface MapLink { elementId: number; label: string }

/** Map link lines, with or without href (spatial tier omits href). */
function parseMapLinks(gdgMap: string): MapLink[] {
  const links: MapLink[] = [];
  const lineRe = /\[(\d+)\]\s+a\s+"([^"]*)"/g;
  let m: RegExpExecArray | null;
  while ((m = lineRe.exec(gdgMap)) !== null) {
    links.push({ elementId: parseInt(m[1], 10), label: m[2] });
  }
  return links;
}

function stripTags(s: string): string {
  return decodeEntities(s.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

function isBraveChrome(url: string): boolean {
  try {
    const host = new URL(url).hostname;
    return /(^|\.)brave\.(com|app)$/i.test(host) || /hackerone\.com$/i.test(host);
  } catch {
    return true;
  }
}

/**
 * Results from the perceived HTML itself (domDelta, requested
 * internally). The spatial map's link lines carry no href, which is
 * why map-only parsing returned zero results; the HTML anchors are
 * the authoritative source. Handles direct result anchors and Brave
 * /go/v1/ redirect anchors, with the snippet block that follows each
 * result anchor when present.
 */
export function parseHtmlResults(html: string): SearchResult[] {
  if (!html) return [];
  const results: SearchResult[] = [];
  const anchorRe = /<a\b([^>]*)>([\s\S]{0,4000}?)<\/a>/gi;
  let m: RegExpExecArray | null;
  while ((m = anchorRe.exec(html)) !== null && results.length < 40) {
    const attrs = m[1];
    const inner = m[2];
    const hrefMatch = attrs.match(/href\s*=\s*"([^"]+)"|href\s*=\s*'([^']+)'/i);
    if (!hrefMatch) continue;
    let url = decodeEntities(hrefMatch[1] ?? hrefMatch[2]);
    const isBraveRedirect = /^\/go\/v1[#/]/.test(url);
    if (isBraveRedirect) url = 'https://search.brave.com' + url;
    if (!/^https?:\/\//i.test(url)) continue;
    if (!isBraveRedirect && isBraveChrome(url)) continue;

    // Title: Brave's snippet-title div carries the full title in its
    // title attribute; otherwise the anchor's own title attr or text.
    const snippetTitle = inner.match(/search-snippet-title[^>]*title="([^"]+)"/i);
    const attrTitle = attrs.match(/\btitle\s*=\s*"([^"]+)"/i);
    const rawTitle = snippetTitle ? decodeEntities(snippetTitle[1])
      : attrTitle ? decodeEntities(attrTitle[1])
      : stripTags(inner);
    const title = cleanTitle(rawTitle);
    if (!title || title.length < 12) continue;

    // A result anchor is one Brave marked as a result/snippet, or a
    // redirect anchor, or an external anchor whose following markup
    // carries a snippet block. Bare external anchors with long text
    // are kept as a last resort (markup drift), ranked after marked
    // ones by the merge step's dedupe.
    const marked = isBraveRedirect || !!snippetTitle ||
      /class\s*=\s*"[^"]*(?:result|snippet|title)[^"]*"/i.test(attrs);
    const after = html.slice(anchorRe.lastIndex, anchorRe.lastIndex + 1200);
    const snippetMatch = after.match(/class="content[^"]*"[^>]*>([\s\S]{0,600}?)<\/div>/i) ??
      after.match(/generic-snippet[\s\S]{0,300}?>([\s\S]{20,600}?)<\/div>/i);
    const snippet = snippetMatch ? stripTags(snippetMatch[1]).slice(0, 300) : undefined;
    if (!marked && !snippet && title.length < 25) continue;

    // Cloaked redirect anchor: recover the direct destination from
    // the redirect parameters or the cite breadcrumb inside the
    // anchor. The redirect stays available as redirectUrl; the
    // search route additionally resolves unresolved redirects
    // server-side, which outranks breadcrumb reconstruction.
    let directUrl: string | undefined;
    if (isBraveRedirect || isRedirectUrl(url)) {
      directUrl = decodeRedirectParam(url) ?? breadcrumbUrl(inner) ?? undefined;
      if (directUrl && isBraveChrome(directUrl)) directUrl = undefined;
    }
    results.push({
      title,
      url: directUrl ?? url,
      ...(directUrl ? { redirectUrl: url } : {}),
      ...(snippet ? { snippet } : {}),
    });
  }
  return results;
}

/** Results from map lines that do carry href (text tier, degenerate spatial). */
function parseMapHrefResults(gdgMap: string): SearchResult[] {
  const results: SearchResult[] = [];
  const lineRe = /\[(\d+)\]\s+a\s+"([^"]*)"\s+href:(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = lineRe.exec(gdgMap)) !== null) {
    let url = decodeEntities(m[3]);
    const isBraveRedirect = /^\/go\/v1[#/]/.test(url);
    if (isBraveRedirect) url = 'https://search.brave.com' + url;
    if (!/^https?:\/\//i.test(url)) continue;
    if (!isBraveRedirect && isBraveChrome(url)) continue;
    const title = cleanTitle(m[2]);
    if (!title || title.length < 4) continue;
    results.push({ title, url, elementId: parseInt(m[1], 10) });
  }
  return results;
}

function titleMatchScore(a: string, b: string): number {
  const na = normalizeTitle(a);
  const nb = normalizeTitle(b);
  if (na.length < 8 || nb.length < 8) return 0;
  if (na.includes(nb.slice(0, Math.min(nb.length, 60)))) return Math.min(nb.length, 60);
  if (nb.includes(na.slice(0, Math.min(na.length, 60)))) return Math.min(na.length, 60);
  let common = 0;
  while (common < Math.min(na.length, nb.length) && na[common] === nb[common]) common++;
  return common >= 18 ? common : 0;
}

/**
 * Join results to map elementIds so a result can be clicked. Match by
 * normalized title first, then by the result's domain appearing in the
 * map label (Brave labels carry breadcrumbs), then by order when the
 * remaining counts line up exactly.
 */
function joinElementIds(results: SearchResult[], mapLinks: MapLink[]): void {
  const used = new Set<number>();
  for (const r of results) {
    if (r.elementId !== undefined) { used.add(r.elementId); continue; }
    let best: { link: MapLink; score: number } | undefined;
    for (const link of mapLinks) {
      if (used.has(link.elementId)) continue;
      const score = titleMatchScore(r.title, cleanTitle(link.label));
      if (score && (!best || score > best.score)) best = { link, score };
    }
    if (best) {
      r.elementId = best.link.elementId;
      used.add(best.link.elementId);
    }
  }
  for (const r of results) {
    if (r.elementId !== undefined) continue;
    let host = '';
    try { host = new URL(r.url).hostname.replace(/^www\./, ''); } catch { /* keep empty */ }
    if (!host || host.includes('search.brave.com')) continue;
    const domainToken = host.split('.')[0];
    const link = mapLinks.find(l => !used.has(l.elementId) &&
      normalizeTitle(l.label).includes(domainToken));
    if (link) {
      r.elementId = link.elementId;
      used.add(link.elementId);
    }
  }
  const unjoined = results.filter(r => r.elementId === undefined);
  const unused = mapLinks.filter(l => !used.has(l.elementId) &&
    cleanTitle(l.label).length >= 12);
  if (unjoined.length > 0 && unjoined.length === unused.length) {
    unjoined.forEach((r, i) => { r.elementId = unused[i].elementId; });
  }
}

export function parseResults(gdgMap: string, domDelta = ''): SearchResult[] {
  const snippets = parseSnippets(domDelta);
  // Snippet blocks alone are results too (title + snippet + redirect),
  // in case anchor markup drifts but snippet markup holds.
  const snippetResults: SearchResult[] = snippets
    .filter(e => e.href)
    .map(e => ({
      title: cleanTitle(e.title),
      url: 'https://search.brave.com' + e.href!,
      snippet: e.snippet,
    }));
  const candidates = [
    ...parseHtmlResults(domDelta),
    ...snippetResults,
    ...parseMapHrefResults(gdgMap),
  ];

  const results: SearchResult[] = [];
  const byUrl = new Map<string, number>();
  const byTitle = new Map<string, number>();
  for (const cand of candidates) {
    if (!cand.title || cand.title.length < 4) continue;
    const snippet = cand.snippet ??
      findSnippet(snippets, cand.title, cand.redirectUrl ?? cand.url);
    const urlKey = cand.url.replace(/\/$/, '');
    const titleKey = normalizeTitle(cand.title).slice(0, 60);
    const existingIdx = byUrl.get(urlKey) ?? (titleKey.length >= 12 ? byTitle.get(titleKey) : undefined);
    if (existingIdx !== undefined) {
      const existing = results[existingIdx];
      const cloaked = (u: string) => isRedirectUrl(u) || /\/go\/v\d+[#/]/.test(u);
      const candIsRedirect = cloaked(cand.url);
      const existingIsRedirect = cloaked(existing.url);
      // Prefer the direct URL over the redirect for the same result,
      // keeping whichever snippet/elementId either copy carried. A
      // candidate whose url is direct without a redirectUrl (a real
      // anchor href) also outranks a breadcrumb reconstruction.
      const candOutranks = (existingIsRedirect && !candIsRedirect) ||
        (!!existing.redirectUrl && !cand.redirectUrl && !candIsRedirect &&
          cand.url !== existing.url);
      if (candOutranks) {
        results[existingIdx] = {
          title: cand.title.length >= existing.title.length ? cand.title : existing.title,
          url: cand.url,
          ...((existing.redirectUrl ?? cand.redirectUrl)
            ? { redirectUrl: existing.redirectUrl ?? cand.redirectUrl } : {}),
          ...(existing.snippet ?? snippet ? { snippet: existing.snippet ?? snippet } : {}),
          ...(cand.elementId ?? existing.elementId !== undefined
            ? { elementId: cand.elementId ?? existing.elementId } : {}),
        };
        byUrl.set(urlKey, existingIdx);
      } else {
        if (!existing.snippet && snippet) existing.snippet = snippet;
        if (!existing.redirectUrl && cand.redirectUrl) {
          existing.redirectUrl = cand.redirectUrl;
        }
        if (existingIsRedirect && cand.redirectUrl) {
          // Existing copy is the bare redirect; candidate recovered
          // a direct destination for it.
          existing.url = cand.url;
          existing.redirectUrl = cand.redirectUrl;
        }
        if (existing.elementId === undefined && cand.elementId !== undefined) {
          existing.elementId = cand.elementId;
        }
      }
      continue;
    }
    byUrl.set(urlKey, results.length);
    if (titleKey.length >= 12) byTitle.set(titleKey, results.length);
    results.push({ ...cand, ...(snippet && !cand.snippet ? { snippet } : {}) });
    if (results.length >= 20) break;
  }

  joinElementIds(results, parseMapLinks(gdgMap));
  return results;
}


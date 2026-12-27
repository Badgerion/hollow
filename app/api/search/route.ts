/**
 * GET /api/search?q=...
 *
 * Search the web through Hollow. Perceives Brave Search results (the
 * engine that serves real results to a serverless fetch; Google serves
 * a JS wall and DuckDuckGo serves a bot challenge from datacenter IPs)
 * and returns clean structured results plus the sessionId, so the
 * agent can act on a result link by elementId or navigate directly.
 */

export const runtime = 'nodejs';
export const maxDuration = 60;

import { NextRequest, NextResponse } from 'next/server';
import { perceive } from '@/lib/hollow/pipeline';
import { checkRateLimit, rateLimitResponse } from '@/lib/hollow/rate-limit';

interface SearchResult {
  title: string;
  url: string;
  snippet?: string;
  /** Element ID in the session map, usable with POST /api/act click. */
  elementId?: number;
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
  const blockRe = /<a href="(\/go\/v1\/[^"]+)"[^>]*>(?:(?!<\/a>)[\s\S]){0,4000}?search-snippet-title[^>]*title="([^"]+)"[^>]*>[^<]*<\/div><\/a>[\s\S]{0,400}?class="content[^"]*"[^>]*>([\s\S]{0,600}?)<\/div>/g;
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

function parseResults(gdgMap: string, domDelta = ''): SearchResult[] {
  const snippets = parseSnippets(domDelta);
  const results: SearchResult[] = [];
  const seen = new Set<string>();
  const seenTitles = new Map<string, number>();
  const lineRe = /\[(\d+)\]\s+a\s+"([^"]*)"\s+href:(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = lineRe.exec(gdgMap)) !== null) {
    const elementId = parseInt(m[1], 10);
    const rawTitle = m[2];
    let url = decodeEntities(m[3]);
    const isBraveRedirect = url.startsWith('/go/v1/');
    if (isBraveRedirect) url = 'https://search.brave.com' + url;
    if (!/^https?:\/\//i.test(url)) continue;
    let host: string;
    try {
      host = new URL(url).hostname;
    } catch {
      continue;
    }
    // Skip Brave's own chrome and other search engines' internal pages.
    if (!isBraveRedirect && /(^|\.)brave\.(com|app)$/i.test(host)) continue;
    if (/hackerone\.com$/i.test(host)) continue;
    const key = url.replace(/\/$/, '');
    if (seen.has(key)) continue;
    seen.add(key);
    const title = cleanTitle(rawTitle);
    if (!title || title.length < 4) continue;
    const snippet = findSnippet(snippets, rawTitle, url) ?? findSnippet(snippets, title, url);
    const titleKey = title.toLowerCase().slice(0, 60);
    const existingIdx = seenTitles.get(titleKey);
    if (existingIdx !== undefined) {
      // Prefer the direct URL over Brave's redirect for the same result.
      if (!isBraveRedirect && results[existingIdx].url.includes('search.brave.com/go/')) {
        const kept = results[existingIdx].snippet ?? snippet;
        results[existingIdx] = { title, url, ...(kept ? { snippet: kept } : {}), elementId };
      }
      continue;
    }
    seenTitles.set(titleKey, results.length);
    results.push({ title, url, ...(snippet ? { snippet } : {}), elementId });
    if (results.length >= 20) break;
  }
  return results;
}

export async function GET(req: NextRequest): Promise<NextResponse> {
  const verdict = await checkRateLimit(req, 'perceive');
  if (!verdict.allowed) return rateLimitResponse('perceive', verdict);

  const q = req.nextUrl.searchParams.get('q')?.trim();
  if (!q) {
    return NextResponse.json({ error: '`q` query parameter is required' }, { status: 400 });
  }
  if (q.length > 300) {
    return NextResponse.json({ error: '`q` is too long (max 300 chars)' }, { status: 400 });
  }

  const searchUrl = `https://search.brave.com/search?q=${encodeURIComponent(q)}&source=web`;
  // Optional: continue an existing session so its cookie jar is presented
  // to the search engine and updated by the response, like any perceive.
  const sessionId = req.nextUrl.searchParams.get('sessionId')?.trim() || undefined;

  try {
    const result = await perceive({ url: searchUrl, includeDomDelta: true, sessionId });
    const results = parseResults(result.gdgMap, result.domDelta);

    return NextResponse.json(
      {
        query: q,
        engine: 'brave',
        sessionId: result.sessionId,
        stateVersion: result.stateVersion,
        confidence: result.confidence,
        tier: result.tier,
        challenge: result.challenge,
        contentTrust: 'untrusted-page-content',
        results,
        resultCount: results.length,
        hint: 'Click a result with POST /api/act { sessionId, action: { type: "click", elementId } }, or perceive the result url directly.',
        timings: result.timings,
      },
      { status: 200, headers: { 'Timing-Allow-Origin': '*', ...verdict.headers } }
    );
  } catch (err) {
    const networkPayload = (err as { hollowNetworkPayload?: unknown }).hollowNetworkPayload;
    if (networkPayload) return NextResponse.json(networkPayload, { status: 200 });
    console.error('[hollow/search]', err);
    // Generic message: internal error detail stays in server logs.
    return NextResponse.json({ error: 'Search failed' }, { status: 500 });
  }
}

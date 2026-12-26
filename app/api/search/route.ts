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
function parseResults(gdgMap: string): SearchResult[] {
  const results: SearchResult[] = [];
  const seen = new Set<string>();
  const lineRe = /\[(\d+)\]\s+a\s+"([^"]*)"\s+href:(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = lineRe.exec(gdgMap)) !== null) {
    const elementId = parseInt(m[1], 10);
    const rawTitle = m[2];
    let url = decodeEntities(m[3]);
    if (!/^https?:\/\//i.test(url)) continue;
    let host: string;
    try {
      host = new URL(url).hostname;
    } catch {
      continue;
    }
    // Skip Brave's own chrome and other search engines' internal pages.
    if (/(^|\.)brave\.com$/i.test(host)) continue;
    const key = url.replace(/\/$/, '');
    if (seen.has(key)) continue;
    seen.add(key);
    const title = cleanTitle(rawTitle);
    if (!title || title.length < 4) continue;
    results.push({ title, url, elementId });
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

  try {
    const result = await perceive({ url: searchUrl, includeDomDelta: false });
    const results = parseResults(result.gdgMap);

    return NextResponse.json(
      {
        query: q,
        engine: 'brave',
        sessionId: result.sessionId,
        confidence: result.confidence,
        tier: result.tier,
        challenge: result.challenge,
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
    const message = err instanceof Error ? err.message : 'Search failed';
    console.error('[hollow/search]', err);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

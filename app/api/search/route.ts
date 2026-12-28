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
import {
  parseResults, isRedirectUrl, normalizeCloakedRedirect, type SearchResult,
} from '@/lib/hollow/search-parse';
import { resolveRedirectTarget } from '@/lib/hollow/network';
import { checkRateLimit, rateLimitResponse } from '@/lib/hollow/rate-limit';

/**
 * Resolve cloaked redirect results to direct destinations
 * server-side. Breadcrumb reconstruction in the parser is a guess
 * (humanized segments); the redirect's own Location header is the
 * truth, so a resolved destination outranks the breadcrumb. Bounded
 * concurrency and per-link timeout: search latency must not become
 * the sum of twenty redirect hops. Failures keep the parsed URL.
 */
async function resolveResultUrls(
  results: SearchResult[], referer: string,
): Promise<void> {
  const queue = results.filter(r => r.redirectUrl || isRedirectUrl(r.url));
  let next = 0;
  const workers = Array.from({ length: Math.min(6, queue.length) }, async () => {
    while (next < queue.length) {
      const r = queue[next++];
      const cloaked = r.redirectUrl ?? r.url;
      const direct = await resolveRedirectTarget(
        normalizeCloakedRedirect(cloaked), referer,
      ).catch(() => null);
      if (direct && !isRedirectUrl(direct)) {
        r.redirectUrl = cloaked;
        r.url = direct;
      }
    }
  });
  await Promise.all(workers);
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
    await resolveResultUrls(results, searchUrl);
    const noResults = results.length === 0;

    return NextResponse.json(
      {
        query: q,
        engine: 'brave',
        sessionId: result.sessionId,
        stateVersion: result.stateVersion,
        // Zero extracted results is a failed search whatever the page
        // score says; confidence must not claim otherwise.
        confidence: noResults ? Math.min(result.confidence, 0.4) : result.confidence,
        tier: result.tier,
        challenge: result.challenge,
        contentTrust: 'untrusted-page-content',
        results,
        resultCount: results.length,
        ...(noResults
          ? {
              warning: result.challenge
                ? 'No results extracted: the search engine served a challenge page instead of results.'
                : 'No results could be extracted from the search results page.',
              hint: 'Retry the query, rephrase it, or perceive a known source URL directly. The session holds the results page as perceived.',
            }
          : {
              hint: 'Perceive a result url directly: url is the direct destination, redirectUrl is the cloaked link the map element follows. Clicking elementId also works but may land on a redirect interstitial.',
            }),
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

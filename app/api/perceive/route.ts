/**
 * POST /api/perceive
 *
 * Entry point for the Hollow perception pipeline.
 * Fetches a URL, runs it through Happy DOM + Yoga + Grid + GDG Spatial,
 * and returns the structured perception map.
 */

export const runtime = 'nodejs';
export const maxDuration = 60;

import { NextRequest, NextResponse } from 'next/server';
import { perceive } from '@/lib/hollow/pipeline';
import { getStateProvider } from '@/lib/hollow/state-provider';
import type { PerceiveRequest } from '@/lib/hollow/types';
import { checkRateLimit, rateLimitResponse } from '@/lib/hollow/rate-limit';

export async function POST(req: NextRequest): Promise<NextResponse> {
  // Rate limiting: per-IP burst + sustained refill, per-IP hourly cap,
  // and a global daily ceiling protecting the free-tier quotas.
  // See lib/hollow/rate-limit.ts for the design and env knobs.
  const verdict = await checkRateLimit(req, 'perceive');
  if (!verdict.allowed) return rateLimitResponse('perceive', verdict);

  let body: Partial<PerceiveRequest>;

  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  if (!body.url && !body.html) {
    return NextResponse.json({ error: '`url` or `html` is required' }, { status: 400 });
  }

  // Validate URL format only when a URL was supplied
  if (body.url) {
    let parsed: URL;
    try {
      parsed = new URL(body.url);
    } catch {
      return NextResponse.json({ error: 'Invalid URL' }, { status: 400 });
    }
    // SSRF guard: only http(s), and never loopback / private / link-local
    // literal hosts. (DNS rebinding is out of scope for this check.)
    const host = parsed.hostname.toLowerCase();
    const privateHost =
      host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal') ||
      /^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host) ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(host) || /^169\.254\./.test(host) ||
      host === '::1' || host === '0.0.0.0';
    if (!['http:', 'https:'].includes(parsed.protocol) || privateHost) {
      return NextResponse.json({ error: 'URL not allowed' }, { status: 400 });
    }
  }

  try {
    const result = await perceive({
      url: body.url,
      sessionId: body.sessionId,
      html: body.html,
      stateId: body.stateId,
      includeDomDelta: body.includeDomDelta,
    });

    // Hydra dehydrate — fire after pipeline completes, non-blocking for response
    if (body.stateId) {
      const provider = getStateProvider();
      provider.dehydrate(result.sessionId, body.stateId, {}).catch(err => {
        console.error('[hollow/hydra] dehydrate error:', err);
      });
    }

    return NextResponse.json(result, {
      status: 200,
      headers: {
        'Timing-Allow-Origin': '*',
        ...verdict.headers,
      },
    });
  } catch (err) {
    // Structured network errors (WAF block, HTTP error) — return as clean JSON
    const networkPayload = (err as { hollowNetworkPayload?: unknown }).hollowNetworkPayload;
    if (networkPayload) {
      return NextResponse.json(networkPayload, { status: 200 });
    }
    const message = err instanceof Error ? err.message : 'Internal pipeline error';
    console.error('[hollow/perceive]', err);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

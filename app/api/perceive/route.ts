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
import { reconstructSession } from '@/lib/hollow/act';
import type { PerceiveRequest } from '@/lib/hollow/types';
import { checkRateLimit, rateLimitResponse } from '@/lib/hollow/rate-limit';
import { urlLiteralBlockReason } from '@/lib/hollow/ssrf';
import { SessionVersionConflictError } from '@/lib/hollow/session';
import { assertSessionCapabilities, CapabilityDeniedError, getTab } from '@/lib/hollow/browser';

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

  if (!body.url && !body.html && !(body.reconstruct === true && body.sessionId)) {
    return NextResponse.json({ error: '`url` or `html` is required' }, { status: 400 });
  }

  // Validate URL format only when a URL was supplied. Literal SSRF
  // check here for a fast 400; the network layer re-checks every hop
  // including DNS resolution (lib/hollow/ssrf.ts).
  if (body.url) {
    const block = urlLiteralBlockReason(body.url);
    if (block) {
      return NextResponse.json({ error: block }, { status: 400 });
    }
  }

  try {
    if (body.sessionId && body.url) {
      const tab = await getTab(body.sessionId.replace(/^sess:/, ''));
      if (tab && tab.currentUrl && tab.currentUrl !== body.url) {
        await assertSessionCapabilities(body.sessionId, ['navigate']);
      }
    }
    if (body.reconstruct === true && body.sessionId && !body.html && !body.url) {
      const outcome = await reconstructSession(body.sessionId, body.expectedVersion, { includeDomDelta: body.includeDomDelta === true });
      return NextResponse.json(outcome.payload, {
        status: outcome.status,
        headers: { 'Timing-Allow-Origin': '*', ...verdict.headers },
      });
    }
    const result = await perceive({
      url: body.url,
      sessionId: body.sessionId,
      html: body.html,
      stateId: body.stateId,
      includeDomDelta: body.includeDomDelta,
      expectedVersion: body.expectedVersion,
      refresh: body.refresh === true,
      runtime: body.runtime === 'stasis' ? 'stasis' as const : undefined,
    });

    // Hydra dehydrate happens inside the pipeline, which hands the
    // updated cookie jar back to the state provider on every exit path.

    const { domDelta, ...rest } = result;
    return NextResponse.json({ ...rest, ...(domDelta ? { domDelta } : {}), contentTrust: 'untrusted-page-content' }, {
      status: 200,
      headers: {
        'Timing-Allow-Origin': '*',
        ...verdict.headers,
      },
    });
  } catch (err) {
    if (err instanceof CapabilityDeniedError) {
      return NextResponse.json({ error: err.message, code: err.code, capability: err.capability }, { status: 403 });
    }
    if (err instanceof SessionVersionConflictError) {
      return NextResponse.json(
        { error: err.message, code: err.code, currentVersion: err.currentVersion, expectedVersion: err.expectedVersion },
        { status: 409 }
      );
    }
    // Structured network errors (WAF block, HTTP error) — return as clean JSON
    const networkPayload = (err as { hollowNetworkPayload?: unknown }).hollowNetworkPayload;
    if (networkPayload) {
      return NextResponse.json(networkPayload, { status: 200 });
    }
    console.error('[hollow/perceive]', err);
    // Generic message: internal error detail stays in server logs.
    return NextResponse.json({ error: 'Perceive failed' }, { status: 500 });
  }
}

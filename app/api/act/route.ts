/**
 * POST /api/act
 *
 * Performs an action (click, fill, navigate, scroll, select, hover) against
 * the session DOM state, then re-runs the full perception pipeline.
 * Implementation lives in lib/hollow/act.ts, shared with v2 tab act.
 */

export const runtime = 'nodejs';
export const maxDuration = 60;

import { NextRequest, NextResponse } from 'next/server';
import { performAct, performActSequence } from '@/lib/hollow/act';
import { SessionVersionConflictError } from '@/lib/hollow/session';
import type { ActRequest } from '@/lib/hollow/types';
import { checkRateLimit, rateLimitResponse } from '@/lib/hollow/rate-limit';
import { assertSessionCapabilities, CapabilityDeniedError } from '@/lib/hollow/browser';

export async function POST(req: NextRequest): Promise<NextResponse> {
  // Act was previously unlimited. Same three-layer design as perceive,
  // with a little more headroom for fill-click pairs in an agent loop.
  const verdict = await checkRateLimit(req, 'act');
  if (!verdict.allowed) return rateLimitResponse('act', verdict);
  let body: Partial<ActRequest>;

  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  if (!body.sessionId) {
    return NextResponse.json({ error: '`sessionId` is required' }, { status: 400 });
  }

  const hasSequence = Array.isArray(body.actions) && body.actions.length > 0;
  if (!hasSequence && (!body.action || !body.action.type)) {
    return NextResponse.json({ error: '`action.type` or `actions` is required' }, { status: 400 });
  }

  try {
    await assertSessionCapabilities(body.sessionId,
      hasSequence ? body.actions!.map(a => a.type) : [body.action!.type]);
    const opts = {
      reconstruct: typeof body.reconstruct === 'boolean' ? body.reconstruct : undefined,
      includeDomDelta: body.includeDomDelta === true,
      runtime: body.runtime === 'stasis' ? 'stasis' as const : undefined,
      idempotencyKey: typeof body.idempotencyKey === 'string' && body.idempotencyKey.length <= 128 ? body.idempotencyKey : undefined,
    };
    const outcome = hasSequence
      ? await performActSequence(body.sessionId, body.actions!, body.expectedVersion, body.intervention, opts)
      : await performAct(body.sessionId, body.action!, body.expectedVersion, body.intervention, opts);
    return NextResponse.json(outcome.payload, { status: outcome.status, headers: verdict.headers });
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
    console.error('[hollow/act]', err);
    // Generic message: internal error detail stays in server logs.
    return NextResponse.json({ error: 'Action failed' }, { status: 500 });
  }
}

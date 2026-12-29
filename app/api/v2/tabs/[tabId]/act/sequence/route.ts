/**
 * POST /api/v2/tabs/:tabId/act/sequence
 * { actions, expectedVersion?, idempotencyKey? }
 *
 * Atomic act sequence (continuity level E): actions run in one page
 * execution so JS state survives between them, e.g. reselect a seat
 * then submit. `reselect` clicks the tab's last chosen element ID.
 * A repeated idempotencyKey replays the recorded outcome instead of
 * executing again, so a retry after a blip never double-submits.
 */
export const runtime = 'nodejs';
export const maxDuration = 60;

import { NextRequest, NextResponse } from 'next/server';
import { publicTab } from '@/lib/hollow/browser';
import { tabActSequence } from '@/lib/hollow/tab-runtime';
import { requireTab, v2Error } from '@/lib/hollow/v2-http';
import { checkRateLimit, rateLimitResponse } from '@/lib/hollow/rate-limit';
import { urlLiteralBlockReason } from '@/lib/hollow/ssrf';

export async function POST(req: NextRequest, { params }: { params: { tabId: string } }): Promise<NextResponse> {
  const verdict = await checkRateLimit(req, 'act');
  if (!verdict.allowed) return rateLimitResponse('act', verdict);
  let body: {
    actions?: { type: string; elementId?: number; value?: string; url?: string; useChosenId?: boolean; replayClass?: string }[];
    expectedVersion?: number;
    idempotencyKey?: string;
    reconstruct?: boolean;
  };
  try { body = await req.json(); } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }
  if (!Array.isArray(body.actions) || body.actions.length === 0) {
    return NextResponse.json({ error: '`actions` must be a non-empty array' }, { status: 400 });
  }
  for (const action of body.actions) {
    if (action.type === 'navigate' && action.url) {
      const block = urlLiteralBlockReason(action.url);
      if (block) return NextResponse.json({ error: block }, { status: 400 });
    }
  }
  const found = await requireTab(params.tabId);
  if (found instanceof NextResponse) return found;
  try {
    const outcome = await tabActSequence(
      found.profile, found.tab, body.actions as never, body.expectedVersion, body.idempotencyKey,
      typeof body.reconstruct === 'boolean' ? body.reconstruct : undefined,
    );
    return NextResponse.json(
      { ...outcome.payload, tab: publicTab(found.tab) },
      { status: outcome.status, headers: verdict.headers },
    );
  } catch (err) {
    return v2Error(err, 'tab-act-sequence');
  }
}

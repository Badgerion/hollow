/**
 * POST /api/v2/tabs/:tabId/act { action, expectedVersion? }
 * Capability-checked act in the tab. Actions: v1 set plus back/forward.
 * script/evaluate and download are denied unless granted on the tab.
 */
export const runtime = 'nodejs';
export const maxDuration = 60;

import { NextRequest, NextResponse } from 'next/server';
import { publicTab } from '@/lib/hollow/browser';
import { tabAct } from '@/lib/hollow/tab-runtime';
import { requireTab, v2Error } from '@/lib/hollow/v2-http';
import { checkRateLimit, rateLimitResponse } from '@/lib/hollow/rate-limit';
import { urlLiteralBlockReason } from '@/lib/hollow/ssrf';
import type { ActAction } from '@/lib/hollow/types';

export async function POST(req: NextRequest, { params }: { params: { tabId: string } }): Promise<NextResponse> {
  const verdict = await checkRateLimit(req, 'act');
  if (!verdict.allowed) return rateLimitResponse('act', verdict);
  let body: { action?: Omit<ActAction, 'type'> & { type: string }; expectedVersion?: number; reconstruct?: boolean; idempotencyKey?: string };
  try { body = await req.json(); } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }
  if (!body.action || !body.action.type) {
    return NextResponse.json({ error: '`action.type` is required' }, { status: 400 });
  }
  if (body.action.type === 'navigate' && body.action.url) {
    const block = urlLiteralBlockReason(body.action.url);
    if (block) return NextResponse.json({ error: block }, { status: 400 });
  }
  const found = await requireTab(params.tabId);
  if (found instanceof NextResponse) return found;
  try {
    const outcome = await tabAct(found.profile, found.tab, body.action, body.expectedVersion,
      typeof body.reconstruct === 'boolean' ? body.reconstruct : undefined,
      typeof body.idempotencyKey === 'string' ? body.idempotencyKey : undefined);
    return NextResponse.json(
      { ...outcome.payload, tab: publicTab(found.tab) },
      { status: outcome.status, headers: verdict.headers },
    );
  } catch (err) {
    return v2Error(err, 'tab-act');
  }
}

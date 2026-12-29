/**
 * POST /api/v2/tabs/:tabId/perceive { url?, expectedVersion?, includeDomDelta? }
 * Perceives in the tab: profile jar in, session jar back to profile,
 * navigation stack and history updated. Same rate limits as v1 perceive.
 */
export const runtime = 'nodejs';
export const maxDuration = 60;

import { NextRequest, NextResponse } from 'next/server';
import { publicTab } from '@/lib/hollow/browser';
import { tabPerceive } from '@/lib/hollow/tab-runtime';
import { requireTab, v2Error } from '@/lib/hollow/v2-http';
import { checkRateLimit, rateLimitResponse } from '@/lib/hollow/rate-limit';
import { urlLiteralBlockReason } from '@/lib/hollow/ssrf';

export async function POST(req: NextRequest, { params }: { params: { tabId: string } }): Promise<NextResponse> {
  const verdict = await checkRateLimit(req, 'perceive');
  if (!verdict.allowed) return rateLimitResponse('perceive', verdict);
  let body: { url?: string; expectedVersion?: number; includeDomDelta?: boolean; reconstruct?: boolean } = {};
  try { body = await req.json(); } catch { /* url optional */ }
  if (body.url) {
    const block = urlLiteralBlockReason(body.url);
    if (block) return NextResponse.json({ error: block }, { status: 400 });
  }
  const found = await requireTab(params.tabId);
  if (found instanceof NextResponse) return found;
  try {
    const result = await tabPerceive(found.profile, found.tab, body);
    return NextResponse.json(
      { ...result, contentTrust: 'untrusted-page-content', tab: publicTab(found.tab) },
      { status: 200, headers: verdict.headers },
    );
  } catch (err) {
    return v2Error(err, 'tab-perceive');
  }
}

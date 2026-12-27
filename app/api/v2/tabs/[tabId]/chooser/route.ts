/**
 * POST /api/v2/tabs/:tabId/chooser { fileIds? | fileId? | cancel?, expectedVersion? }
 * Resolve or cancel the tab pending file chooser, opened by clicking
 * a file input, its label, or a custom upload button. Resolve
 * attaches vault files (upload capability required, multiple
 * enforced, empty array clears); cancel fires the cancel event on
 * the input. No pending chooser is a structured 409.
 * GET returns the pending chooser descriptor, or null.
 */
export const runtime = 'nodejs';
export const maxDuration = 60;

import { NextRequest, NextResponse } from 'next/server';
import { publicTab } from '@/lib/hollow/browser';
import { resolveTabChooser } from '@/lib/hollow/tab-runtime';
import { requireTab, v2Error } from '@/lib/hollow/v2-http';
import { checkRateLimit, rateLimitResponse } from '@/lib/hollow/rate-limit';

export async function GET(_req: NextRequest, { params }: { params: { tabId: string } }): Promise<NextResponse> {
  const found = await requireTab(params.tabId);
  if (found instanceof NextResponse) return found;
  return NextResponse.json({ fileChooser: found.tab.pendingChooser ?? null });
}

export async function POST(req: NextRequest, { params }: { params: { tabId: string } }): Promise<NextResponse> {
  const verdict = await checkRateLimit(req, 'act');
  if (!verdict.allowed) return rateLimitResponse('act', verdict);
  let body: { fileIds?: string[]; fileId?: string; cancel?: boolean; expectedVersion?: number };
  try { body = await req.json(); } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }
  const found = await requireTab(params.tabId);
  if (found instanceof NextResponse) return found;
  try {
    const outcome = await resolveTabChooser(found.profile, found.tab, body, body.expectedVersion);
    return NextResponse.json(
      { ...outcome.payload, tab: publicTab(found.tab) },
      { status: outcome.status, headers: verdict.headers },
    );
  } catch (err) {
    return v2Error(err, 'tab-chooser');
  }
}

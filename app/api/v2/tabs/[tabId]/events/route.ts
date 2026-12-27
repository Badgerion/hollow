/** GET /api/v2/tabs/:tabId/events — tab event log (status, navigate, denials). */
export const runtime = 'nodejs';
export const maxDuration = 60;

import { NextRequest, NextResponse } from 'next/server';
import { requireTab } from '@/lib/hollow/v2-http';

export async function GET(_req: NextRequest, { params }: { params: { tabId: string } }): Promise<NextResponse> {
  const found = await requireTab(params.tabId);
  if (found instanceof NextResponse) return found;
  return NextResponse.json({ status: found.tab.status, events: found.tab.events, pendingChooser: found.tab.pendingChooser ?? null });
}

/** GET /api/v2/tabs/:tabId/history — this tab's history, newest first. */
export const runtime = 'nodejs';
export const maxDuration = 60;

import { NextRequest, NextResponse } from 'next/server';
import { requireTab } from '@/lib/hollow/v2-http';

export async function GET(_req: NextRequest, { params }: { params: { tabId: string } }): Promise<NextResponse> {
  const found = await requireTab(params.tabId);
  if (found instanceof NextResponse) return found;
  const entries = found.profile.history.filter(e => e.tabId === params.tabId).reverse();
  return NextResponse.json({ history: entries, stack: found.tab.stack, stackIndex: found.tab.stackIndex });
}

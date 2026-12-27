/** GET /api/v2/profiles/:profileId/history — navigation history, newest first. */
export const runtime = 'nodejs';
export const maxDuration = 60;

import { NextRequest, NextResponse } from 'next/server';
import { requireProfile } from '@/lib/hollow/v2-http';

export async function GET(req: NextRequest, { params }: { params: { profileId: string } }): Promise<NextResponse> {
  const profile = await requireProfile(params.profileId);
  if (profile instanceof NextResponse) return profile;
  const limit = Math.min(Math.max(parseInt(req.nextUrl.searchParams.get('limit') ?? '100', 10) || 100, 1), 500);
  const tabId = req.nextUrl.searchParams.get('tabId');
  const entries = profile.history
    .filter(e => !tabId || e.tabId === tabId)
    .slice(-limit)
    .reverse();
  return NextResponse.json({ history: entries });
}

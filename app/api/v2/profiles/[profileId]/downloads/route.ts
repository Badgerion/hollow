/**
 * GET /api/v2/profiles/:profileId/downloads — downloads shelf.
 * Phase 1 design: files a tab downloads land here quarantined, type and
 * size checked, agent receives a reference, never raw path access.
 * Capture is phase 2; the shelf is empty until then.
 */
export const runtime = 'nodejs';
export const maxDuration = 60;

import { NextRequest, NextResponse } from 'next/server';
import { requireProfile } from '@/lib/hollow/v2-http';

export async function GET(_req: NextRequest, { params }: { params: { profileId: string } }): Promise<NextResponse> {
  const profile = await requireProfile(params.profileId);
  if (profile instanceof NextResponse) return profile;
  return NextResponse.json({ downloads: profile.downloads });
}

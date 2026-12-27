/**
 * GET /api/v2/profiles/:profileId/downloads — downloads shelf.
 * Files a tab downloads land here quarantined, type and size checked,
 * agent receives reference metadata, never raw path access. Capture:
 * tab act { type: "download", url | elementId } with the download
 * capability granted, or clicking an anchor with a download attribute.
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

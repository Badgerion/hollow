/**
 * Origin-partitioned browser storage snapshots (continuity level C store).
 * GET ?origin=https://example.com — read one partition.
 * PUT { origin, local, session } — store a snapshot under its origin.
 * Tab perceive/act injects the partition before page scripts run and
 * harvests it back after (level C). Values are never logged.
 */
export const runtime = 'nodejs';
export const maxDuration = 60;

import { NextRequest, NextResponse } from 'next/server';
import { getStoragePartition, setStoragePartition, normalizeOrigin } from '@/lib/hollow/browser';
import { requireProfile, v2Error } from '@/lib/hollow/v2-http';

export async function GET(req: NextRequest, { params }: { params: { profileId: string } }): Promise<NextResponse> {
  const profile = await requireProfile(params.profileId);
  if (profile instanceof NextResponse) return profile;
  const origin = req.nextUrl.searchParams.get('origin');
  if (!origin || !normalizeOrigin(origin)) {
    return NextResponse.json({ error: '`origin` query parameter must be an http(s) origin' }, { status: 400 });
  }
  return NextResponse.json({ origin: normalizeOrigin(origin), partition: getStoragePartition(profile, origin) });
}

export async function PUT(req: NextRequest, { params }: { params: { profileId: string } }): Promise<NextResponse> {
  const profile = await requireProfile(params.profileId);
  if (profile instanceof NextResponse) return profile;
  let body: { origin?: string; local?: unknown; session?: unknown };
  try { body = await req.json(); } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }
  if (!body.origin) {
    return NextResponse.json({ error: '`origin` is required' }, { status: 400 });
  }
  try {
    const partition = await setStoragePartition(profile, body.origin, body.local, body.session);
    if (!partition) {
      return NextResponse.json(
        { error: 'Invalid origin or storage snapshot (caps: 200 keys per store, 8KB per value)' },
        { status: 400 },
      );
    }
    return NextResponse.json({ origin: normalizeOrigin(body.origin), partition });
  } catch (err) {
    return v2Error(err, 'storage');
  }
}

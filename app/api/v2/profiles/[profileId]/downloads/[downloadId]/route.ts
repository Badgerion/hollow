/**
 * GET /api/v2/profiles/:profileId/downloads/:downloadId (phase 3).
 * Retrieve quarantined download bytes by reference. Ownership is the
 * profile: a download ID under another profile is a 404, never a
 * leak. Only ready records serve bytes; rejected stay metadata only.
 * Safe disposition: attachment, sanitized filename, nosniff, no-store.
 */
export const runtime = 'nodejs';
export const maxDuration = 60;

import { NextRequest, NextResponse } from 'next/server';
import { getDownloadBytes } from '@/lib/hollow/browser';
import { sanitizeFilename } from '@/lib/hollow/downloads';
import { requireProfile } from '@/lib/hollow/v2-http';

export async function GET(
  _req: NextRequest,
  { params }: { params: { profileId: string; downloadId: string } },
): Promise<NextResponse> {
  const profile = await requireProfile(params.profileId);
  if (profile instanceof NextResponse) return profile;
  const record = profile.downloads.find(d => d.id === params.downloadId);
  if (!record) {
    return NextResponse.json({ error: 'Download not found in this profile' }, { status: 404 });
  }
  if (record.status !== 'ready') {
    return NextResponse.json(
      { error: `Download is ${record.status}${record.reason ? `: ${record.reason}` : ''}`, code: 'download_not_ready' },
      { status: 409 });
  }
  const bytes = await getDownloadBytes(params.profileId, params.downloadId);
  if (!bytes) {
    return NextResponse.json({ error: 'Download bytes expired or unavailable' }, { status: 410 });
  }
  const filename = sanitizeFilename(record.filename, record.url);
  return new NextResponse(new Uint8Array(bytes), {
    status: 200,
    headers: {
      'Content-Type': record.contentType ?? 'application/octet-stream',
      'Content-Disposition': `attachment; filename="${filename.replace(/"/g, '')}"`,
      'Content-Length': String(bytes.length),
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, no-store',
    },
  });
}

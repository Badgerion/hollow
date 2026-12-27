/**
 * GET /api/v2/tabs/:tabId/screenshot?fullPage=&width=&labels=&expectedVersion=
 *
 * Representation render of the tab checkpoint as PNG: layout boxes,
 * page colors, text, and element ID badges matching the GDG map.
 * This is not a browser screenshot; hollow runs no browser and has
 * no pixels. The render is labeled in the image header, PNG tEXt
 * metadata, and X-Hollow-Render. Read-only: no fetch, no page JS,
 * no stateVersion bump. Cached by tab + stateVersion + options;
 * ETag revalidation returns 304. Same rate limit as perceive.
 */
export const runtime = 'nodejs';
export const maxDuration = 60;

import { createHash } from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import { tabScreenshot } from '@/lib/hollow/screenshot';
import { requireTab, v2Error } from '@/lib/hollow/v2-http';
import { checkRateLimit, rateLimitResponse } from '@/lib/hollow/rate-limit';

function boolParam(value: string | null, fallback: boolean): boolean {
  if (value === null) return fallback;
  return !['0', 'false', 'no'].includes(value.toLowerCase());
}

export async function GET(
  req: NextRequest,
  { params }: { params: { tabId: string } },
): Promise<NextResponse> {
  const verdict = await checkRateLimit(req, 'perceive');
  if (!verdict.allowed) return rateLimitResponse('perceive', verdict);
  const found = await requireTab(params.tabId);
  if (found instanceof NextResponse) return found;

  const q = req.nextUrl.searchParams;
  const widthRaw = q.get('width');
  const width = widthRaw === null ? undefined : Number.parseInt(widthRaw, 10);
  if (width !== undefined && (!Number.isFinite(width) || width < 320 || width > 1600)) {
    return NextResponse.json(
      { error: 'width must be an integer between 320 and 1600' }, { status: 400 });
  }
  const expectedRaw = q.get('expectedVersion');
  const expectedVersion = expectedRaw === null
    ? undefined
    : Number.parseInt(expectedRaw, 10);
  if (expectedVersion !== undefined &&
      (!Number.isFinite(expectedVersion) || expectedVersion < 0)) {
    return NextResponse.json(
      { error: 'expectedVersion must be a non-negative integer' }, { status: 400 });
  }

  try {
    const shot = await tabScreenshot(found.profile, found.tab, {
      fullPage: boolParam(q.get('fullPage'), false),
      labels: boolParam(q.get('labels'), true),
      width,
      expectedVersion,
    });
    const etag = `"${createHash('sha256').update(shot.png).digest('hex').slice(0, 32)}"`;
    const headers: Record<string, string> = {
      ...verdict.headers,
      'Content-Type': 'image/png',
      'Cache-Control': 'private, no-cache',
      ETag: etag,
      'X-Hollow-Render': 'representation, not browser pixels',
      'X-Hollow-State-Version': String(shot.stateVersion),
      'X-Hollow-Render-Kind': shot.renderKind,
      'X-Hollow-Tier': shot.tier,
      'X-Hollow-Actionable-Count': String(shot.actionableCount),
      'X-Hollow-Badges-Drawn': String(shot.badgesDrawn),
      'X-Hollow-Estimated-Boxes': String(shot.estimatedBoxes),
      'X-Hollow-Cache': shot.cacheHit ? 'hit' : 'miss',
      'X-Content-Type-Options': 'nosniff',
    };
    if (shot.truncated) headers['X-Hollow-Truncated'] = 'full-page height cap';
    if (shot.idWarning) headers['X-Hollow-Id-Warning'] = shot.idWarning;
    if (req.headers.get('if-none-match') === etag) {
      return new NextResponse(null, { status: 304, headers });
    }
    return new NextResponse(new Uint8Array(shot.png), {
      status: 200,
      headers: { ...headers, 'Content-Length': String(shot.png.length) },
    });
  } catch (err) {
    const coded = err as { status?: number; code?: string };
    if (coded.status === 409 && coded.code === 'no_checkpoint') {
      return NextResponse.json(
        { error: err instanceof Error ? err.message : 'No checkpoint', code: coded.code },
        { status: 409 },
      );
    }
    return v2Error(err, 'tab-screenshot');
  }
}

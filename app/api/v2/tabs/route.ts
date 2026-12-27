/**
 * POST /api/v2/tabs { profileId, url?, capabilities? } — open a tab.
 * GET /api/v2/tabs?profileId=... — list a profile's tabs.
 * Creating a tab does not fetch; perceive does.
 */
export const runtime = 'nodejs';
export const maxDuration = 60;

import { NextRequest, NextResponse } from 'next/server';
import { createTab, listTabs, publicTab } from '@/lib/hollow/browser';
import { requireProfile, v2Error } from '@/lib/hollow/v2-http';
import { urlLiteralBlockReason } from '@/lib/hollow/ssrf';

export async function POST(req: NextRequest): Promise<NextResponse> {
  let body: { profileId?: string; url?: string; capabilities?: unknown };
  try { body = await req.json(); } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }
  if (!body.profileId) {
    return NextResponse.json({ error: '`profileId` is required' }, { status: 400 });
  }
  if (body.url) {
    const block = urlLiteralBlockReason(body.url);
    if (block) return NextResponse.json({ error: block }, { status: 400 });
  }
  const profile = await requireProfile(body.profileId);
  if (profile instanceof NextResponse) return profile;
  try {
    const tab = await createTab(body.profileId, { url: body.url, capabilities: body.capabilities });
    return NextResponse.json({ tab: publicTab(tab) }, { status: 201 });
  } catch (err) {
    return v2Error(err, 'tabs');
  }
}

export async function GET(req: NextRequest): Promise<NextResponse> {
  const profileId = req.nextUrl.searchParams.get('profileId');
  if (!profileId) {
    return NextResponse.json({ error: '`profileId` query parameter is required' }, { status: 400 });
  }
  const profile = await requireProfile(profileId);
  if (profile instanceof NextResponse) return profile;
  const tabs = await listTabs(profileId);
  return NextResponse.json({ tabs: tabs.map(publicTab) });
}

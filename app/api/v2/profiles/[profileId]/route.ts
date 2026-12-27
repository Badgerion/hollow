/**
 * GET /api/v2/profiles/:profileId — public profile view (no cookie values).
 * PATCH — update settings and per-origin permissions.
 * Body: { settings?: {...}, permissions?: { [origin]: { download, submit, clipboard, notifications } } }
 */
export const runtime = 'nodejs';
export const maxDuration = 60;

import { NextRequest, NextResponse } from 'next/server';
import { publicProfile, saveProfile, validateSettings, normalizeOrigin } from '@/lib/hollow/browser';
import { requireProfile, v2Error } from '@/lib/hollow/v2-http';

export async function GET(_req: NextRequest, { params }: { params: { profileId: string } }): Promise<NextResponse> {
  const profile = await requireProfile(params.profileId);
  if (profile instanceof NextResponse) return profile;
  return NextResponse.json({ profile: publicProfile(profile) });
}

export async function PATCH(req: NextRequest, { params }: { params: { profileId: string } }): Promise<NextResponse> {
  const profile = await requireProfile(params.profileId);
  if (profile instanceof NextResponse) return profile;
  let body: { settings?: unknown; permissions?: Record<string, Record<string, unknown>> };
  try { body = await req.json(); } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }
  try {
    if (body.settings !== undefined) {
      profile.settings = { ...profile.settings, ...validateSettings(body.settings) };
    }
    if (body.permissions && typeof body.permissions === 'object') {
      for (const [originInput, grants] of Object.entries(body.permissions)) {
        const origin = normalizeOrigin(originInput);
        if (!origin || !grants || typeof grants !== 'object') continue;
        const current = profile.permissions[origin] ?? {};
        for (const k of ['download', 'submit', 'clipboard', 'notifications'] as const) {
          if (typeof grants[k] === 'boolean') current[k] = grants[k] as boolean;
        }
        profile.permissions[origin] = current;
      }
    }
    await saveProfile(profile);
    return NextResponse.json({ profile: publicProfile(profile) });
  } catch (err) {
    return v2Error(err, 'profiles');
  }
}

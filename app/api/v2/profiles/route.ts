/**
 * POST /api/v2/profiles — create a browser profile.
 * Body: { settings?: { userAgent, locale, timezone, viewport } }
 * The returned profileId is a bearer capability, like a session ID.
 */
export const runtime = 'nodejs';
export const maxDuration = 60;

import { NextRequest, NextResponse } from 'next/server';
import { createProfile, publicProfile } from '@/lib/hollow/browser';

export async function POST(req: NextRequest): Promise<NextResponse> {
  let body: { settings?: unknown } = {};
  try { body = await req.json(); } catch { /* settings optional */ }
  const profile = await createProfile(body.settings);
  return NextResponse.json({ profile: publicProfile(profile) }, { status: 201 });
}

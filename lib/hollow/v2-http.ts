/** Shared HTTP helpers for v2 profile/tab routes. */

import { NextResponse } from 'next/server';
import { getProfile, getTab, type Profile, type Tab, CapabilityDeniedError } from './browser';
import { SessionVersionConflictError } from './session';

export function notFound(what: string): NextResponse {
  return NextResponse.json({ error: `${what} not found or expired` }, { status: 404 });
}

export async function requireProfile(profileId: string): Promise<Profile | NextResponse> {
  const profile = await getProfile(profileId);
  return profile ?? notFound('Profile');
}

export async function requireTab(tabId: string): Promise<{ tab: Tab; profile: Profile } | NextResponse> {
  const tab = await getTab(tabId);
  if (!tab) return notFound('Tab');
  const profile = await getProfile(tab.profileId);
  if (!profile) return notFound('Profile');
  return { tab, profile };
}

export function v2Error(err: unknown, label: string): NextResponse {
  if (err instanceof SessionVersionConflictError) {
    return NextResponse.json(
      { error: err.message, code: err.code, currentVersion: err.currentVersion, expectedVersion: err.expectedVersion },
      { status: 409 },
    );
  }
  if (err instanceof CapabilityDeniedError) {
    return NextResponse.json(
      { error: err.message, code: err.code, capability: err.capability },
      { status: 403 },
    );
  }
  const status = (err as { status?: number }).status;
  if (status === 400) {
    return NextResponse.json({ error: err instanceof Error ? err.message : 'Bad request' }, { status: 400 });
  }
  const networkPayload = (err as { hollowNetworkPayload?: unknown }).hollowNetworkPayload;
  if (networkPayload) return NextResponse.json(networkPayload, { status: 200 });
  console.error(`[hollow/v2/${label}]`, err);
  return NextResponse.json({ error: 'Request failed' }, { status: 500 });
}

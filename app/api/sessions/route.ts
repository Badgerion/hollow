/**
 * GET /api/sessions
 *
 * Returns lightweight, redacted metadata for active sessions, used by the
 * Matrix Mirror tab bar as an ambient view of concurrent activity.
 *
 * Security: session IDs are bearer capabilities (whoever holds one can
 * read the session, act in it with its cookies, and delete it), so this
 * public list must never include them. URLs are reduced to origins for
 * the same reason: full URLs can carry tokens and secret paths. The
 * Mirror knows its own session ID from its URL; other tabs are display
 * only.
 */

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

import { NextResponse } from 'next/server';
import { listSessions } from '@/lib/hollow/session';

function originOf(url: string | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

export async function GET(): Promise<NextResponse> {
  try {
    const sessions = await listSessions();

    const list = sessions
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map(s => ({
        origin: originOf(s.url),
        tier: s.tier ?? null,
        confidence: s.confidence ?? null,
        updatedAt: s.updatedAt,
      }));

    return NextResponse.json({ sessions: list });
  } catch (err) {
    console.error('[hollow/sessions]', err);
    return NextResponse.json({ error: 'Failed to list sessions' }, { status: 500 });
  }
}

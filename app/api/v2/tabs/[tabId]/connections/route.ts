/**
 * Tab live connections (phase 3, continuity level F).
 * GET lists the tab registry: page-observed wires plus keeper-held.
 * POST { url, kind?, protocols?, subscriptions?, lastEventId? }
 * registers a WebSocket (ws:/wss:) or EventSource (http:/https:)
 * wire and hands it to the keeper, which holds it, drives blip
 * status on the tab, and reconnects with resume data (resume payload
 * for WebSocket, Last-Event-ID header for EventSource). Kind is
 * inferred from the URL scheme when omitted. EventSource requests
 * carry the profile cookie jar; Set-Cookie responses merge back.
 * On serverless the keeper lives inside a warm instance only; the
 * registry persists on the tab and re-registration reconnects with
 * resume data. A long-lived keeper process holds wires indefinitely.
 */
export const runtime = 'nodejs';
export const maxDuration = 60;

import { randomUUID } from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import { saveTab, getTab, getProfile, saveProfile, transitionStatus, type Tab } from '@/lib/hollow/browser';
import { getKeeper, ConnectionKeeper } from '@/lib/hollow/keeper';
import { cookieHeaderForUrl, captureSetCookies } from '@/lib/hollow/cookies';
import { requireTab, v2Error } from '@/lib/hollow/v2-http';
import { waitUntil } from '@vercel/functions';
import type { LiveConnectionRecord } from '@/lib/hollow/types';

async function persistConnection(tabId: string, record: LiveConnectionRecord, detail: string): Promise<void> {
  const tab: Tab | null = await getTab(tabId);
  if (!tab) return;
  tab.liveConnections ??= [];
  const idx = tab.liveConnections.findIndex(c => c.id === record.id);
  if (idx >= 0) tab.liveConnections[idx] = { ...record };
  else tab.liveConnections.push({ ...record });
  // Drive the tab blip lifecycle from real socket state.
  if (record.status === 'blipping') transitionStatus(tab, 'blipping');
  else if (record.status === 'reconciling' && tab.status === 'blipping') transitionStatus(tab, 'reconciling');
  else if (record.status === 'live' && tab.status !== 'live') {
    if (tab.status === 'blipping') transitionStatus(tab, 'reconciling');
    transitionStatus(tab, 'live');
  }
  tab.events.push({ type: 'connection', detail, at: Date.now() });
  await saveTab(tab);
}

export async function GET(_req: NextRequest, { params }: { params: { tabId: string } }): Promise<NextResponse> {
  const found = await requireTab(params.tabId);
  if (found instanceof NextResponse) return found;
  const keeper = getKeeper();
  return NextResponse.json({
    connections: (found.tab.liveConnections ?? []).map(c => ({
      ...c,
      heldByKeeper: keeper.isHeld(c.id),
    })),
    tabStatus: found.tab.status,
  });
}

export async function POST(req: NextRequest, { params }: { params: { tabId: string } }): Promise<NextResponse> {
  const found = await requireTab(params.tabId);
  if (found instanceof NextResponse) return found;
  let body: {
    url?: string; kind?: string; protocols?: string[]; subscriptions?: string[];
    lastEventId?: string; maxReconnects?: number;
  };
  try { body = await req.json(); } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }
  if (!body.url) {
    return NextResponse.json({ error: '`url` is required' }, { status: 400 });
  }
  try {
    const { tab } = found;
    // Page-observed wires may carry a relative URL; resolve against
    // the tab's current page like a browser would.
    let url = body.url;
    try { url = new URL(url, tab.currentUrl ?? undefined).toString(); } catch { /* validation below reports it */ }
    const scheme = url.split(':', 1)[0]?.toLowerCase();
    const kind: LiveConnectionRecord['kind'] =
      body.kind === 'eventsource' || body.kind === 'websocket'
        ? body.kind
        : (scheme === 'http' || scheme === 'https') ? 'eventsource' : 'websocket';
    const block = await ConnectionKeeper.validateUrl(url, kind);
    if (block) return NextResponse.json({ error: block }, { status: 400 });
    tab.liveConnections ??= [];
    let record = tab.liveConnections.find(c => c.url === url && c.kind === kind);
    if (!record) {
      record = {
        id: randomUUID(), kind, url,
        status: 'observed', createdAt: Date.now(), updatedAt: Date.now(),
      };
      tab.liveConnections.push(record);
    }
    if (body.protocols) record.protocols = body.protocols.slice(0, 8);
    if (body.subscriptions) record.subscriptions = body.subscriptions.slice(0, 32);
    if (body.lastEventId) record.lastEventId = body.lastEventId;
    await saveTab(tab);
    const profile = kind === 'eventsource' ? await getProfile(tab.profileId) : null;
    // Busy streams emit many messages a second; persisting each one
    // would hammer the store and race itself. Status changes persist
    // immediately, message progress at most every two seconds.
    let lastMessagePersist = 0;
    const held = getKeeper().connect(record, {
      onStatus: (rec, detail) => persistConnection(tab.tabId, rec, detail),
      onMessage: (rec) => {
        const now = Date.now();
        if (now - lastMessagePersist < 2000) return;
        lastMessagePersist = now;
        return persistConnection(tab.tabId, rec, `message on ${rec.url}`);
      },
      onSetCookie: async (_rec, setCookies, cookieUrl) => {
        const p = await getProfile(tab.profileId);
        if (!p) return;
        p.cookies = captureSetCookies(p.cookies, setCookies, cookieUrl);
        await saveProfile(p);
      },
    }, Math.min(Math.max(body.maxReconnects ?? 10, 0), 100), {
      cookieHeader: profile ? cookieHeaderForUrl(profile.cookies, url) : undefined,
    });
    // Persist the connecting state before responding: on serverless
    // the instance may freeze right after the response, and the
    // registry must not keep claiming the wire was only observed.
    await persistConnection(tab.tabId, held, `connecting to ${held.url}`);
    // Keep this instance alive holding the wire past the response,
    // up to maxDuration. Without it the platform freezes the
    // instance and the wire never progresses. Self-hosted, the
    // keeper simply holds the wire in process and this is a no-op.
    try { waitUntil(getKeeper().whenSettled(held.id)); } catch { /* not on a waitUntil host */ }
    return NextResponse.json({
      connection: { ...held, heldByKeeper: true },
      note: 'Keeper holds the wire in this process. On serverless the hold lasts up to the function maxDuration; re-register to reconnect with resume data.',
    }, { status: 201 });
  } catch (err) {
    return v2Error(err, 'connections');
  }
}

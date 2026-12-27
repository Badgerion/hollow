/**
 * Tab live connections (phase 3, continuity level F).
 * GET lists the tab registry: page-observed wires plus keeper-held.
 * POST { url, protocols?, subscriptions?, lastEventId? } registers a
 * WebSocket and hands it to the keeper, which holds the wire, drives
 * blip status on the tab, and reconnects with resume data.
 * On serverless the keeper lives inside a warm instance only; the
 * registry persists on the tab and re-registration reconnects with
 * resume data. A long-lived keeper process holds wires indefinitely.
 */
export const runtime = 'nodejs';
export const maxDuration = 60;

import { randomUUID } from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import { saveTab, getTab, transitionStatus, type Tab } from '@/lib/hollow/browser';
import { getKeeper, ConnectionKeeper } from '@/lib/hollow/keeper';
import { requireTab, v2Error } from '@/lib/hollow/v2-http';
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
    url?: string; protocols?: string[]; subscriptions?: string[];
    lastEventId?: string; maxReconnects?: number;
  };
  try { body = await req.json(); } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }
  if (!body.url) {
    return NextResponse.json({ error: '`url` is required' }, { status: 400 });
  }
  try {
    const block = await ConnectionKeeper.validateUrl(body.url);
    if (block) return NextResponse.json({ error: block }, { status: 400 });
    const { tab } = found;
    tab.liveConnections ??= [];
    let record = tab.liveConnections.find(c => c.url === body.url && c.kind === 'websocket');
    if (!record) {
      record = {
        id: randomUUID(), kind: 'websocket', url: body.url,
        status: 'observed', createdAt: Date.now(), updatedAt: Date.now(),
      };
      tab.liveConnections.push(record);
    }
    if (body.protocols) record.protocols = body.protocols.slice(0, 8);
    if (body.subscriptions) record.subscriptions = body.subscriptions.slice(0, 32);
    if (body.lastEventId) record.lastEventId = body.lastEventId;
    await saveTab(tab);
    const held = getKeeper().connect(record, {
      onStatus: (rec, detail) => persistConnection(tab.tabId, rec, detail),
      onMessage: (rec) => persistConnection(tab.tabId, rec, `message on ${rec.url}`),
    }, Math.min(Math.max(body.maxReconnects ?? 10, 0), 100));
    return NextResponse.json({
      connection: { ...held, heldByKeeper: true },
      note: 'Keeper holds the wire in this process. On serverless it dies with the warm instance; re-register to reconnect with resume data.',
    }, { status: 201 });
  } catch (err) {
    return v2Error(err, 'connections');
  }
}

/**
 * DELETE /api/v2/tabs/:tabId/connections/:connectionId — close a held
 * wire and mark the registry record closed. The record stays on the
 * tab with its resume data, so re-registering picks up where it left.
 */
export const runtime = 'nodejs';
export const maxDuration = 60;

import { NextRequest, NextResponse } from 'next/server';
import { saveTab } from '@/lib/hollow/browser';
import { getKeeper } from '@/lib/hollow/keeper';
import { requireTab } from '@/lib/hollow/v2-http';

export async function DELETE(
  _req: NextRequest,
  { params }: { params: { tabId: string; connectionId: string } },
): Promise<NextResponse> {
  const found = await requireTab(params.tabId);
  if (found instanceof NextResponse) return found;
  const { tab } = found;
  const record = (tab.liveConnections ?? []).find(c => c.id === params.connectionId);
  if (!record) {
    return NextResponse.json({ error: 'Connection not found on this tab' }, { status: 404 });
  }
  getKeeper().disconnect(params.connectionId);
  record.status = 'closed';
  record.updatedAt = Date.now();
  tab.events.push({ type: 'connection', detail: `closed ${record.url}`, at: Date.now() });
  await saveTab(tab);
  return NextResponse.json({ connection: record });
}

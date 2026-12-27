/**
 * GET /api/v2/tabs/:tabId — tab state.
 * PATCH { capabilities?, status? } — update grants or drive the blip
 * status machine (live -> blipping -> reconciling -> live).
 * DELETE — close the tab and its backing session.
 */
export const runtime = 'nodejs';
export const maxDuration = 60;

import { NextRequest, NextResponse } from 'next/server';
import { publicTab, saveTab, deleteTab, sanitizeCapabilities, transitionStatus, type TabStatus } from '@/lib/hollow/browser';
import { deleteSession } from '@/lib/hollow/session';
import { requireTab, v2Error } from '@/lib/hollow/v2-http';

export async function GET(_req: NextRequest, { params }: { params: { tabId: string } }): Promise<NextResponse> {
  const found = await requireTab(params.tabId);
  if (found instanceof NextResponse) return found;
  return NextResponse.json({ tab: publicTab(found.tab) });
}

export async function PATCH(req: NextRequest, { params }: { params: { tabId: string } }): Promise<NextResponse> {
  const found = await requireTab(params.tabId);
  if (found instanceof NextResponse) return found;
  let body: { capabilities?: unknown; status?: string };
  try { body = await req.json(); } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }
  try {
    if (body.capabilities !== undefined) {
      found.tab.capabilities = sanitizeCapabilities({ ...found.tab.capabilities, ...(body.capabilities as object) });
    }
    if (body.status !== undefined) {
      const to = body.status as TabStatus;
      if (!['live', 'blipping', 'reconciling'].includes(to) || !transitionStatus(found.tab, to)) {
        return NextResponse.json(
          { error: `Invalid status transition ${found.tab.status} -> ${body.status}` },
          { status: 400 },
        );
      }
    }
    await saveTab(found.tab);
    return NextResponse.json({ tab: publicTab(found.tab) });
  } catch (err) {
    return v2Error(err, 'tabs');
  }
}

export async function DELETE(_req: NextRequest, { params }: { params: { tabId: string } }): Promise<NextResponse> {
  const found = await requireTab(params.tabId);
  if (found instanceof NextResponse) return found;
  await deleteTab(params.tabId);
  await deleteSession(found.tab.sessionId);
  return NextResponse.json({ closed: true, tabId: params.tabId });
}

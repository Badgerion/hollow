/* Pure tab-state helpers for the Matrix Mirror.
   Each Mirror tab owns a hollow session plus a snapshot of what the
   Mirror was showing for it (URL, history, ghost DOM, confidence, tier),
   so switching tabs restores that tab exactly and navigating in one
   tab never touches another. Kept separate from the component so the
   rules are unit-testable. */

import { emptyHistory, type NavHistory } from './nav';

export interface MirrorTab {
  id: string;
  sessionId: string;
  url: string;
  history: NavHistory;
  domHtml: string | null;
  confidence: number | null;
  tier: string | null;
}

export function makeTab(id: string, sessionId: string, url = ''): MirrorTab {
  return { id, sessionId, url, history: emptyHistory, domHtml: null, confidence: null, tier: null };
}

/** Short tab-bar label for a URL (host + path, no scheme/www). */
export function tabLabel(url: string): string {
  if (!url || url === '—') return 'New tab';
  return url.replace(/^https?:\/\/(www\.)?/, '').slice(0, 28) || 'New tab';
}

/** Add a tab, or replace the existing tab for the same session in place
    (a session must never appear as two tabs). */
export function upsertTab(tabs: MirrorTab[], tab: MirrorTab): MirrorTab[] {
  const i = tabs.findIndex(t => t.sessionId === tab.sessionId);
  if (i === -1) return [...tabs, tab];
  const next = [...tabs];
  next[i] = { ...next[i], ...tab, id: next[i].id };
  return next;
}

/** Merge a snapshot patch into one tab only; other tabs are untouched
    (same object identity, so React can skip re-rendering them). */
export function updateTab(tabs: MirrorTab[], id: string, patch: Partial<MirrorTab>): MirrorTab[] {
  let changed = false;
  const next = tabs.map(t => {
    if (t.id !== id) return t;
    const merged = { ...t, ...patch, id: t.id };
    if (Object.keys(patch).every(k => (merged as unknown as Record<string, unknown>)[k] === (t as unknown as Record<string, unknown>)[k])) return t;
    changed = true;
    return merged;
  });
  return changed ? next : tabs;
}

export interface CloseResult {
  tabs: MirrorTab[];
  activeId: string | null;
}

/** Close a tab. Closing the active tab activates its right neighbour,
    else its left; closing an inactive tab keeps the active tab.
    Closing the last tab leaves no active tab (caller opens a fresh one). */
export function closeTab(tabs: MirrorTab[], activeId: string | null, closeId: string): CloseResult {
  const i = tabs.findIndex(t => t.id === closeId);
  if (i === -1) return { tabs, activeId };
  const next = tabs.filter(t => t.id !== closeId);
  if (closeId !== activeId) return { tabs: next, activeId };
  const neighbour = next[i] ?? next[i - 1] ?? null;
  return { tabs: next, activeId: neighbour ? neighbour.id : null };
}

/** Serialisable form for sessionStorage: everything except the ghost
    DOM, which is already stashed per session and can be re-perceived. */
export interface StoredTab {
  id: string;
  sessionId: string;
  url: string;
  history: NavHistory;
  confidence: number | null;
  tier: string | null;
}

export function storeTabs(tabs: MirrorTab[]): StoredTab[] {
  return tabs.map(({ domHtml: _domHtml, ...rest }) => rest);
}

/** Parse stored tabs defensively: anything malformed is dropped rather
    than breaking the Mirror on load. */
export function parseStoredTabs(raw: string | null): MirrorTab[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const tabs: MirrorTab[] = [];
    for (const entry of parsed) {
      if (!entry || typeof entry !== 'object') continue;
      const e = entry as Partial<StoredTab>;
      if (typeof e.id !== 'string' || typeof e.sessionId !== 'string' || !e.sessionId) continue;
      if (seen.has(e.sessionId)) continue;
      seen.add(e.sessionId);
      const entries = Array.isArray(e.history?.entries)
        ? e.history.entries.filter((x): x is string => typeof x === 'string')
        : [];
      const index = typeof e.history?.index === 'number'
        ? Math.min(Math.max(e.history.index, -1), entries.length - 1)
        : entries.length - 1;
      tabs.push({
        id: e.id,
        sessionId: e.sessionId,
        url: typeof e.url === 'string' ? e.url : '',
        history: { entries, index },
        domHtml: null,
        confidence: typeof e.confidence === 'number' ? e.confidence : null,
        tier: typeof e.tier === 'string' ? e.tier : null,
      });
    }
    return tabs;
  } catch {
    return [];
  }
}

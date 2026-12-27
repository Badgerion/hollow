/* Pure navigation helpers for the Matrix Mirror address bar and history.
   Kept separate from the component so the rules are unit-testable. */

export const SEARCH_URL = 'https://search.brave.com/search?q=';

/** Turn address-bar text into a navigable URL: full URLs pass through,
    bare domains get https, localhost gets http, anything else is a
    Brave search query. Returns null for empty input. */
export function normalizeNavInput(raw: string): string | null {
  const v = raw.trim();
  if (!v) return null;
  if (/^https?:\/\//i.test(v)) return v;
  if (v.startsWith('//')) return `https:${v}`;
  if (/^localhost(:\d+)?(\/\S*)?$/i.test(v)) return `http://${v}`;
  // Bare domain: no spaces, a dot, and a plausible TLD before any
  // path/query/port. "example.com", "news.ycombinator.com/item?id=1".
  if (!/\s/.test(v) && /^[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}(:\d+)?([/?#]\S*)?$/i.test(v)) {
    return `https://${v}`;
  }
  return SEARCH_URL + encodeURIComponent(v);
}

/** Resolve a clicked href against the current page. Only http(s)
    navigations are returned; fragments, javascript:, mailto: and
    friends return null so the caller can handle them in-page. */
export function resolveHref(href: string | null, base: string | null): string | null {
  if (!href) return null;
  const trimmed = href.trim();
  if (!trimmed || trimmed.startsWith('#')) return null;
  try {
    const url = base ? new URL(trimmed, base) : new URL(trimmed);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url.toString();
  } catch {
    return null;
  }
}

export interface NavHistory {
  entries: string[];
  index: number;
}

export const emptyHistory: NavHistory = { entries: [], index: -1 };

/** Push a URL, truncating any forward entries. Consecutive duplicates
    (own navigation echoed back over SSE) collapse into one entry. */
export function pushHistory(h: NavHistory, url: string): NavHistory {
  if (!url || h.entries[h.index] === url) return h;
  const entries = [...h.entries.slice(0, h.index + 1), url];
  return { entries, index: entries.length - 1 };
}

export function backTarget(h: NavHistory): string | null {
  return h.index > 0 ? h.entries[h.index - 1] : null;
}

export function forwardTarget(h: NavHistory): string | null {
  return h.index >= 0 && h.index < h.entries.length - 1
    ? h.entries[h.index + 1]
    : null;
}

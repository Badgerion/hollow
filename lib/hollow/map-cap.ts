/**
 * Hard cap for GDG maps. Huge pages (Pinterest: 52k fiber nodes, 19.5MB
 * map, mostly indentation) crash consumers: agents blow context, the
 * Mirror freezes rendering a 19MB <pre> and stringifying it into
 * sessionStorage. Cap every map at generation, keeping the lines that
 * matter: headers, actionable [id] lines, and text-bearing lines first,
 * in original order, with an explicit truncation note. Element IDs in
 * kept lines stay valid against the checkpoint.
 */
export const MAX_MAP_CHARS = 150_000;

export function capGdgMap(map: string, maxChars = MAX_MAP_CHARS): string {
  if (map.length <= maxChars) return map;
  const lines = map.split('\n');
  const note = (kept: number) =>
    `[Map truncated: ${lines.length - kept} of ${lines.length} lines omitted ` +
    `(${map.length} chars over ${maxChars} cap). Actionable and text lines kept first; ` +
    `scroll or act to reveal more.]`;
  const budget = maxChars - 220;
  const keep = new Set<number>();
  let used = 0;
  const collapsed = (l: string) => {
    const indent = l.length - l.trimStart().length;
    return indent > 48 ? ' '.repeat(48) + '…' + l.trimStart() : l;
  };
  const take = (i: number) => {
    const cost = collapsed(lines[i]).length + 1;
    if (used + cost > budget) return false;
    keep.add(i); used += cost; return true;
  };
  // Pass 1: header/bracket notes and actionable lines.
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i].trimStart();
    if (l.startsWith('[') && !/^\[\d+\]/.test(l)) take(i);
    else if (/\[\d+\]/.test(l)) take(i);
  }
  // Pass 2: text-bearing lines (quoted text or bare text).
  for (let i = 0; i < lines.length; i++) {
    if (keep.has(i)) continue;
    const l = lines[i].trim();
    if (l.includes('"') || (l && !l.startsWith('[') && !/^[a-z][\w-]*(\s|$)/.test(l))) take(i);
  }
  // Pass 3: fill remaining budget with structure, in order.
  for (let i = 0; i < lines.length && used < budget; i++) {
    if (!keep.has(i)) take(i);
  }
  const kept = [...keep].sort((a, b) => a - b);
  // Collapse runaway indentation on kept lines: depth beyond 24 adds
  // bytes, not information.
  const out = kept.map(i => collapsed(lines[i]));
  return [note(kept.length), ...out].join('\n');
}

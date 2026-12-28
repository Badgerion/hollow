/**
 * Error-state page detection.
 *
 * Some pages serve an error instead of the requested content: a
 * submission form that is unavailable, a closed posting, a 404, a
 * service outage, an access denial. Those pages are small and parse
 * cleanly, so they used to score confidence 0.85 with a handful of
 * actionable elements, and an agent could not tell "the form is
 * gone" from "the form loaded". Confidence is capped and the state
 * is named, the same honesty treatment challenge pages get.
 *
 * Detection combines three generic signals, never one site string:
 * an error phrase from the common vocabulary below, the phrase
 * being primary content (title or heading, or a short page), and
 * actionable poverty. A news article or docs page that merely
 * mentions an outage is long and link-rich, so it never matches.
 */

export interface ErrorStateVerdict {
  errorState: boolean;
  /** unavailable | closed | not-found | denied | server-error */
  kind?: string;
  /** Named reason, used as the confidence deduction reason. */
  reason?: string;
  /** The error copy found on the page, clipped. */
  message?: string;
}

export interface ErrorStateSignals {
  title?: string;
  /** Visible page text (rendered when available). */
  text: string;
  actionableCount?: number;
  /** Form fields present; a working form argues against error state. */
  formFieldCount?: number;
}

const PATTERNS: Array<{ re: RegExp; kind: string; label: string }> = [
  {
    re: /\b(?:submission|applications?|form|service|page|site|system|feature|checkout|booking|registration|sign[-\s]?up|login|portal)\s+(?:is\s+)?(?:currently\s+)?(?:unavailable|temporarily unavailable|not available|down for maintenance|under maintenance)\b/i,
    kind: 'unavailable', label: 'unavailable',
  },
  {
    re: /\b(?:temporarily unavailable|service unavailable|currently unavailable|unavailable at this time|try again later)\b/i,
    kind: 'unavailable', label: 'unavailable',
  },
  {
    re: /\b(?:applications?|submissions?|registrations?|posting|position|role|job|listing|event)\s+(?:is\s+|are\s+)?(?:now\s+)?(?:closed|no longer (?:available|accepting|open))\b/i,
    kind: 'closed', label: 'closed',
  },
  {
    re: /\bno longer accepting (?:applications|submissions|registrations|responses)\b/i,
    kind: 'closed', label: 'closed',
  },
  {
    re: /\b(?:page|post|listing|job|role|content|file|document)\s+(?:not found|could not be found|cannot be found|does(?:n'?t| not) exist|no longer exists)\b/i,
    kind: 'not-found', label: 'not found',
  },
  {
    re: /\b404\b[^\n]{0,40}\b(?:not found|error)\b|\bnot found\b[^\n]{0,40}\b404\b/i,
    kind: 'not-found', label: 'not found',
  },
  {
    re: /\b(?:access denied|permission denied|you (?:do not|don't) have (?:access|permission)|not authorized to (?:view|access)|403 forbidden)\b/i,
    kind: 'denied', label: 'access denied',
  },
  {
    re: /\b(?:something went wrong|an (?:unexpected )?error (?:occurred|has occurred)|internal server error|500 error|bad gateway|gateway timeout)\b/i,
    kind: 'server-error', label: 'server error',
  },
  {
    re: /\bthis (?:page|content|listing|posting) (?:isn'?t|is not) available\b/i,
    kind: 'unavailable', label: 'unavailable',
  },
];

/** Confidence ceiling for an error-state page. */
export const ERROR_STATE_CAP = 0.4;

function clip(s: string, max = 120): string {
  const clean = s.replace(/\s+/g, ' ').trim();
  return clean.length > max ? clean.slice(0, max - 1) + '…' : clean;
}

/** Strip markup to visible-ish text for fetched-HTML detection. */
export function htmlToText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

export function detectErrorState(signals: ErrorStateSignals): ErrorStateVerdict {
  const text = (signals.text ?? '').replace(/\s+/g, ' ').trim();
  const title = (signals.title ?? '').trim();
  if (!text && !title) return { errorState: false };

  const actionable = signals.actionableCount;
  const fields = signals.formFieldCount ?? 0;
  // A working form with several fields is not an error page, even if
  // it carries an error banner for one field.
  if (fields >= 3) return { errorState: false };

  // Primary-content guard: the error must be what the page is, not a
  // mention inside real content. Short pages qualify; longer pages
  // only when the title itself names the error and the page is
  // still link-poor.
  const shortPage = text.length < 2500;
  const linkPoor = actionable === undefined || actionable <= 15;
  const titleNamesError = PATTERNS.some(p => p.re.test(title));
  if (!shortPage && !(titleNamesError && linkPoor && text.length < 6000)) {
    return { errorState: false };
  }
  if (!linkPoor && !titleNamesError) return { errorState: false };

  // Search the title plus the head of the body text: error copy is
  // the headline on these pages, not buried in a footer.
  const haystack = `${title} ${text.slice(0, 1500)}`;
  for (const pattern of PATTERNS) {
    const m = haystack.match(pattern.re);
    if (!m) continue;
    // Sentence around the match, for the agent-facing message.
    const at = haystack.indexOf(m[0]);
    const start = Math.max(0, haystack.lastIndexOf('. ', at) + 1);
    const endDot = haystack.indexOf('.', at + m[0].length);
    const sentence = haystack.slice(start, endDot === -1 ? at + m[0].length + 60 : endDot + 1);
    return {
      errorState: true,
      kind: pattern.kind,
      reason: `error state page (${pattern.label}), requested content not served`,
      message: clip(sentence),
    };
  }
  return { errorState: false };
}

/**
 * Apply the error-state cap to a score from any tier, appending a
 * named deduction when the cap binds (same shape as the content cap
 * and the challenge deduction).
 */
export function applyErrorStateCap(
  score: number,
  deductions: Array<{ reason: string; amount: number }>,
  verdict: ErrorStateVerdict,
): { score: number; deductions: Array<{ reason: string; amount: number }>; capReason?: string } {
  if (!verdict.errorState || score <= ERROR_STATE_CAP) {
    return { score, deductions };
  }
  const priorTotal = deductions.reduce((s, d) => s + d.amount, 0);
  const amount = Math.max(0, Math.round(((1 - ERROR_STATE_CAP) - priorTotal) * 100) / 100);
  const reason = `confidence capped at ${ERROR_STATE_CAP}: ${verdict.reason}`;
  return {
    score: ERROR_STATE_CAP,
    deductions: [...deductions, { reason, amount }],
    capReason: verdict.reason,
  };
}

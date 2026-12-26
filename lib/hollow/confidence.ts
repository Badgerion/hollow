/**
 * Confidence scorer — computes a 0.0–1.0 score indicating how much Hollow
 * trusts its own layout output for this page.
 *
 * Below 0.8: return a partial map (no external browser vendor).
 */

import type { ConfidenceDeduction, JSError } from './types';

const FLOOR = 0.0;
const BAAS_THRESHOLD = 0.8;

// Per-deduction amounts (from spec)
const DEDUCTION = {
  ABSOLUTE_FIXED: 0.05,
  JS_ERROR: 0.10,
  TRANSFORM: 0.05,
  CSS_VARIABLE: 0.03,
  JS_DRIVEN_RESIZE: 0.05,
} as const;

export interface ScoreResult {
  score: number;
  deductions: ConfidenceDeduction[];
  tier: 'hollow' | 'partial';
}

// Max total deduction from absolute/fixed positioning signals.
// Real-world SPAs commonly have hundreds of overlays, dropdowns, and sticky
// elements. Each one is a genuine uncertainty signal, but penalising all of
// them floors the score for any Tailwind site to 0. Cap at 6 elements worth.
const ABSOLUTE_FIXED_CAP = 0.30; // 6 × 0.05

/**
 * Merge deductions from layout pass + JS errors + any additional signals.
 * Returns a normalised score and the tier to use.
 */
export function scoreConfidence(
  layoutDeductions: ConfidenceDeduction[],
  jsErrors: JSError[]
): ScoreResult {
  // Split absolute/fixed deductions from everything else so we can cap them.
  const absoluteFixed = layoutDeductions.filter(
    d => /^(absolute|fixed) element/.test(d.reason)
  );
  const other = layoutDeductions.filter(
    d => !/^(absolute|fixed) element/.test(d.reason)
  );

  const absoluteFixedTotal = Math.min(
    absoluteFixed.reduce((s, d) => s + d.amount, 0),
    ABSOLUTE_FIXED_CAP
  );

  const cappedOther: ConfidenceDeduction[] = [];
  let transformTotal = 0;
  let cssVarTotal = 0;
  for (const d of other) {
    if (d.reason.startsWith('transform on')) transformTotal += d.amount;
    else if (d.reason.startsWith('unresolved CSS variable')) cssVarTotal += d.amount;
    else cappedOther.push(d);
  }
  if (transformTotal > 0) cappedOther.push({ reason: 'transform elements (capped at 0.15)', amount: Math.min(transformTotal, 0.15) });
  if (cssVarTotal > 0) cappedOther.push({ reason: 'unresolved CSS variables (capped at 0.15)', amount: Math.min(cssVarTotal, 0.15) });
  const deductions: ConfidenceDeduction[] = cappedOther;

  if (absoluteFixedTotal > 0) {
    deductions.push({
      reason: `absolute/fixed elements (${absoluteFixed.length}, capped at ${ABSOLUTE_FIXED_CAP})`,
      amount: absoluteFixedTotal,
    });
  }

  // JS errors: -0.10 each, capped so a noisy bundle cannot floor the score
  // for an otherwise usable map (same treatment as absolute/fixed above).
  if (jsErrors.length > 0) {
    deductions.push({
      reason: `JS errors (${jsErrors.length}, capped at 0.30)`,
      amount: Math.min(jsErrors.length * DEDUCTION.JS_ERROR, 0.30),
    });
  }

  const total = deductions.reduce((sum, d) => sum + d.amount, 0);
  const score = Math.max(FLOOR, 1.0 - total);
  const tier = score >= BAAS_THRESHOLD ? 'hollow' : 'partial';

  return { score, deductions, tier };
}

/**
 * Format deductions for the Matrix Mirror log.
 */
export function formatDeductions(deductions: ConfidenceDeduction[]): string {
  if (deductions.length === 0) return 'No deductions.';
  return deductions
    .map((d) => `  -${d.amount.toFixed(2)} ${d.reason}`)
    .join('\n');
}

export { BAAS_THRESHOLD, DEDUCTION };

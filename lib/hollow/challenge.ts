/**
 * Bot-challenge / JS-wall detection.
 *
 * Some sites answer a serverless fetch with a challenge page instead of
 * content: DuckDuckGo's anomaly image-check form, Google's enable-JS
 * wall, Cloudflare interstitials, captcha forms. Those pages are small,
 * structured, and parse cleanly, so the pipeline used to score them
 * confidence 0.95. They are not the page the agent asked for, and the
 * score should say so.
 *
 * Detection is marker-based and conservative: each pattern is specific
 * to a known challenge mechanism, not generic words like "captcha"
 * appearing in article text. A page must also be small or have very
 * few outbound content links for the weaker markers to count.
 */

export interface ChallengeVerdict {
  challenge: boolean;
  /** Named reason, used as the confidence deduction reason. */
  reason?: string;
  /** Provider label: duckduckgo, google, cloudflare, captcha, js-wall. */
  provider?: string;
}

const STRONG_MARKERS: Array<{ re: RegExp; provider: string; reason: string }> = [
  {
    // DuckDuckGo anomaly challenge: image selection checkboxes.
    re: /name=["']image-check_[a-f0-9]+["']/i,
    provider: 'duckduckgo',
    reason: 'bot challenge page (DuckDuckGo anomaly image check), content not served',
  },
  {
    re: /\/httpservice\/retry\/enablejs/i,
    provider: 'google',
    reason: 'JS wall page (Google enable-JS interstitial), content not served',
  },
  {
    re: /challenges\.cloudflare\.com|cf-turnstile|__cf_chl_|cf_chl_opt|Attention Required! \| Cloudflare/i,
    provider: 'cloudflare',
    reason: 'bot challenge page (Cloudflare interstitial), content not served',
  },
  {
    re: /g-recaptcha|h-captcha|hcaptcha\.com|recaptcha\/api\.js|google\.com\/recaptcha|arkoselabs|funcaptcha|geetest|captcha-delivery\.com|perimeterx|px-captcha/i,
    provider: 'captcha',
    reason: 'captcha challenge page, content not served',
  },
  {
    // Captcha widget iframes (hCaptcha/reCAPTCHA/Turnstile embeds).
    re: /<iframe[^>]+src=["'][^"']*(?:hcaptcha\.com|recaptcha|challenges\.cloudflare\.com|captcha)[^"']*["']/i,
    provider: 'captcha',
    reason: 'captcha challenge page (captcha iframe), content not served',
  },
  {
    re: /please enable javascript and cookies to continue|enable javascript to (?:view|use|continue)|javascript is (?:required|disabled)/i,
    provider: 'js-wall',
    reason: 'JS wall page (JavaScript required interstitial), content not served',
  },
];

// Definitive markers: a captcha URL segment or a challenge page title
// is the site naming the interstitial itself, no size guard needed.
const URL_MARKER = /\/(?:captcha|bot-check|botcheck|challenge|verify-human|human-verification)(?:\/|$|\?)/i;
const TITLE_MARKER = /<title[^>]*>\s*(?:captcha\b|captcha (?:verification|check|challenge)|verify you are (?:a )?human|are you (?:a )?(?:human|robot)|attention required|just a moment|security check)[^<]*<\/title>/i;

// Weaker text markers: real challenge copy, but only trusted on pages
// that are small or link-poor, so an article about captchas is safe.
const TEXT_MARKERS: Array<{ re: RegExp; provider: string; reason: string }> = [
  {
    re: /verify you(?:'re| are) (?:a )?human|are you (?:a )?(?:human|robot)|prove you(?:'re| are) (?:a )?human/i,
    provider: 'captcha',
    reason: 'captcha challenge page (verify you are human), content not served',
  },
  {
    re: /(?:complete|solve|enter) the (?:captcha|security check)|please complete the security check|checking your browser before/i,
    provider: 'captcha',
    reason: 'captcha challenge page, content not served',
  },
];

export function detectChallenge(html: string, url: string): ChallengeVerdict {
  // URL marker first: a redirect to /captcha/ is a challenge even when
  // the body is empty or a JS shell with no readable markers.
  try {
    const { pathname, search } = new URL(url);
    if (URL_MARKER.test(pathname + search)) {
      return { challenge: true, provider: 'captcha', reason: 'captcha challenge page (captcha URL), content not served' };
    }
  } catch { /* unparseable URL: fall through to body markers */ }

  if (!html) return { challenge: false };

  if (TITLE_MARKER.test(html.slice(0, 20_000))) {
    return { challenge: true, provider: 'captcha', reason: 'captcha challenge page (challenge page title), content not served' };
  }

  // Only scan the head of the document plus a bounded body slice.
  // Challenge markers live in the form/script tags near the top, and
  // bounding the scan keeps article pages that merely mention these
  // mechanisms deep in the text from matching.
  const scan = html.slice(0, 120_000);

  for (const marker of STRONG_MARKERS) {
    if (!marker.re.test(scan)) continue;

    // Guard against false positives on real content pages that embed a
    // captcha widget in a comment form or mention a JS requirement in
    // a noscript tag: a genuine challenge page has almost no content
    // links and is usually small.
    const linkCount = (scan.match(/<a\s[^>]*href=/gi) ?? []).length;
    const isSmall = html.length < 60_000;
    const isGoogleWall = marker.provider === 'google';
    const isDuckChallenge = marker.provider === 'duckduckgo';
    if (isGoogleWall || isDuckChallenge || isSmall || linkCount < 15) {
      return { challenge: true, provider: marker.provider, reason: marker.reason };
    }
  }

  const linkCount = (scan.match(/<a\s[^>]*href=/gi) ?? []).length;
  if (html.length < 60_000 || linkCount < 15) {
    for (const marker of TEXT_MARKERS) {
      if (marker.re.test(scan)) {
        return { challenge: true, provider: marker.provider, reason: marker.reason };
      }
    }
  }

  return { challenge: false };
}

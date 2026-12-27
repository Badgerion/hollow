/**
 * Rate limiting for the public demo instance.
 *
 * Threat model: there is no connected wallet. The demo runs on Vercel's
 * free plan plus Upstash's free tier, so abuse cannot create a bill. What
 * it can do is exhaust free quotas (function invocations, Upstash's
 * 500K commands/month) and ruin the demo for everyone else. The limits
 * below are shaped for that:
 *
 * 1. Per-IP token bucket (burst + sustained refill). A real agent loop
 *    perceives, acts, perceives again, so short bursts are legitimate.
 *    The bucket allows a generous burst, then refills at a sustained rate
 *    a single agent loop can live on but a hammer cannot exceed.
 * 2. Per-IP hourly cap. Stops one IP from sitting at the sustained rate
 *    for hours and draining the shared quota.
 * 3. Global daily ceiling across perceive + act. A circuit breaker that
 *    protects the free quotas on a viral day. When it trips, the demo
 *    returns 429 with a pointer to self-hosting instead of dying quietly
 *    when Upstash starts rejecting commands.
 *
 * All numbers are env-configurable. Set HOLLOW_RL_DISABLED=1 to turn
 * limiting off entirely (self-hosted instances usually should).
 *
 * Credentials: accepts KV_REST_API_URL/TOKEN (Vercel marketplace names) or
 * UPSTASH_REDIS_REST_URL/TOKEN (standalone Upstash). The previous limiter
 * only checked the UPSTASH_* names, so on the Vercel-provisioned database
 * it silently never ran.
 *
 * Failure mode: fail open. If Redis is unreachable, requests pass and the
 * error is logged. A broken limiter must not take the demo down.
 */

import { Ratelimit } from '@upstash/ratelimit';
import { Redis } from '@upstash/redis';
import { NextRequest, NextResponse } from 'next/server';

export type RateLimitKind = 'perceive' | 'act';

interface KindConfig {
  burst: number;
  perMinute: number;
  perHour: number;
}

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

const CONFIG: Record<RateLimitKind, KindConfig> = {
  // Perceive is the expensive call (fetch + DOM + layout). Burst 30 covers
  // a demo user clicking around the Mirror or an agent fanning out; refill
  // 20/min sustains a perceive-act loop cycling every ~3s indefinitely.
  perceive: {
    burst: envInt('HOLLOW_RL_PERCEIVE_BURST', 30),
    perMinute: envInt('HOLLOW_RL_PERCEIVE_PER_MIN', 20),
    perHour: envInt('HOLLOW_RL_PERCEIVE_PER_HOUR', 300),
  },
  // Act is part of the same loop and often comes in fill-click pairs, so
  // it gets a little more headroom. It was previously unlimited.
  act: {
    burst: envInt('HOLLOW_RL_ACT_BURST', 40),
    perMinute: envInt('HOLLOW_RL_ACT_PER_MIN', 30),
    perHour: envInt('HOLLOW_RL_ACT_PER_HOUR', 450),
  },
};

const GLOBAL_PER_DAY = envInt('HOLLOW_RL_GLOBAL_PER_DAY', 8000);

interface Limiters {
  bucket: Record<RateLimitKind, Ratelimit>;
  hourly: Record<RateLimitKind, Ratelimit>;
  global: Ratelimit;
}

let _limiters: Limiters | null | undefined;

function getLimiters(): Limiters | null {
  if (_limiters !== undefined) return _limiters;
  if (process.env.HOLLOW_RL_DISABLED === '1') {
    _limiters = null;
    return null;
  }
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) {
    _limiters = null;
    return null;
  }
  const redis = new Redis({ url, token });
  const make = (limiter: ReturnType<typeof Ratelimit.tokenBucket>, prefix: string) =>
    new Ratelimit({ redis, limiter, prefix, analytics: false, timeout: 1000 });
  _limiters = {
    bucket: {
      perceive: make(
        Ratelimit.tokenBucket(CONFIG.perceive.perMinute, '1 m', CONFIG.perceive.burst),
        'hollow:rl:perceive:bucket',
      ),
      act: make(
        Ratelimit.tokenBucket(CONFIG.act.perMinute, '1 m', CONFIG.act.burst),
        'hollow:rl:act:bucket',
      ),
    },
    hourly: {
      perceive: make(
        Ratelimit.slidingWindow(CONFIG.perceive.perHour, '1 h'),
        'hollow:rl:perceive:hour',
      ),
      act: make(
        Ratelimit.slidingWindow(CONFIG.act.perHour, '1 h'),
        'hollow:rl:act:hour',
      ),
    },
    global: make(Ratelimit.fixedWindow(GLOBAL_PER_DAY, '1 d'), 'hollow:rl:global:day'),
  };
  return _limiters;
}

export interface RateLimitVerdict {
  allowed: boolean;
  /** Headers to attach to the eventual response (success or 429). */
  headers: Record<string, string>;
  /** Which limit tripped, when allowed is false. */
  scope?: 'burst' | 'hourly' | 'global';
  retryAfterSeconds?: number;
}

function clientIp(req: NextRequest): string {
  // x-real-ip is set by the platform (Vercel) and cannot be spoofed by the
  // client. x-forwarded-for can carry client-supplied entries at the front
  // of the chain, so taking the first entry would let a caller rotate
  // fake IPs and bypass per-IP limits; the last entry is the one the
  // platform appended.
  const realIp = req.headers.get('x-real-ip')?.trim();
  if (realIp) return realIp;
  const forwarded = req.headers.get('x-forwarded-for')?.split(',').map((v) => v.trim()).filter(Boolean);
  return forwarded?.[forwarded.length - 1] ?? '127.0.0.1';
}

/**
 * Check (and consume) rate limit tokens for one request.
 * Per-IP limits run first so a hammering IP is rejected before it can
 * burn tokens from the shared global ceiling.
 */
export async function checkRateLimit(
  req: NextRequest,
  kind: RateLimitKind,
): Promise<RateLimitVerdict> {
  const limiters = getLimiters();
  if (!limiters) return { allowed: true, headers: {} };

  const ip = clientIp(req);
  try {
    const bucket = await limiters.bucket[kind].limit(ip);
    const headers: Record<string, string> = {
      'X-RateLimit-Limit': String(bucket.limit),
      'X-RateLimit-Remaining': String(bucket.remaining),
      'X-RateLimit-Reset': String(bucket.reset),
    };
    if (!bucket.success) {
      return {
        allowed: false,
        headers,
        scope: 'burst',
        retryAfterSeconds: Math.max(1, Math.ceil((bucket.reset - Date.now()) / 1000)),
      };
    }

    const hourly = await limiters.hourly[kind].limit(ip);
    if (!hourly.success) {
      return {
        allowed: false,
        headers: {
          ...headers,
          'X-RateLimit-Limit': String(hourly.limit),
          'X-RateLimit-Remaining': String(hourly.remaining),
          'X-RateLimit-Reset': String(hourly.reset),
        },
        scope: 'hourly',
        retryAfterSeconds: Math.max(1, Math.ceil((hourly.reset - Date.now()) / 1000)),
      };
    }

    const global = await limiters.global.limit('global');
    if (!global.success) {
      return {
        allowed: false,
        headers,
        scope: 'global',
        retryAfterSeconds: Math.max(1, Math.ceil((global.reset - Date.now()) / 1000)),
      };
    }

    return { allowed: true, headers };
  } catch (err) {
    // Fail open: a limiter outage must not become a demo outage.
    console.error('[hollow/rate-limit] check failed, allowing request:', err);
    return { allowed: true, headers: {} };
  }
}

/** Build the 429 response for a rejected verdict. */
export function rateLimitResponse(kind: RateLimitKind, verdict: RateLimitVerdict): NextResponse {
  const cfg = CONFIG[kind];
  const messages: Record<NonNullable<RateLimitVerdict['scope']>, string> = {
    burst: `Slow down: ${kind} allows a burst of ${cfg.burst} and refills at ${cfg.perMinute}/min per IP on the public demo. Deploy your own instance for unlimited use: github.com/Badgerion/hollow`,
    hourly: `Hourly demo limit reached for ${kind} (${cfg.perHour}/hour per IP). Deploy your own instance for unlimited use: github.com/Badgerion/hollow`,
    global:
      'The public hollow demo hit its daily ceiling (it runs on free tiers). Deploy your own instance for unlimited use: github.com/Badgerion/hollow',
  };
  return NextResponse.json(
    {
      error: 'rate_limited',
      scope: verdict.scope,
      message: messages[verdict.scope ?? 'burst'],
    },
    {
      status: 429,
      headers: {
        ...verdict.headers,
        'Retry-After': String(verdict.retryAfterSeconds ?? 60),
      },
    },
  );
}

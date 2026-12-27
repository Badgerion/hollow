/**
 * Unified Redis client factory.
 *
 * Supports two connection modes detected from environment variables:
 *
 * 1. Upstash REST (HTTPS) — preferred for Vercel serverless:
 *    KV_REST_API_URL + KV_REST_API_TOKEN  (Vercel KV names)
 *    UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN  (standalone Upstash)
 *
 * 2. Raw Redis TCP — for Redis Labs / self-hosted:
 *    REDIS_URL = redis://[:password@]host:port[/db]
 *    Uses ioredis under the hood.
 *
 * Both modes expose the same minimal interface (get/set/del) used by session.ts.
 */

import { Redis as UpstashRedis } from '@upstash/redis';
import IORedisCtor from 'ioredis';

// ─── Unified interface ────────────────────────────────────────────────────────

export interface RedisClient {
  get<T = string>(key: string): Promise<T | null>;
  set(key: string, value: string, opts?: { ex: number }): Promise<unknown>;
  del(key: string): Promise<unknown>;
  rpush(key: string, ...values: (string | object)[]): Promise<unknown>;
  expire(key: string, seconds: number): Promise<unknown>;
  lrange<T = string>(key: string, start: number, stop: number): Promise<T[]>;
  /** Glob-pattern key scan. Only supports trailing-wildcard patterns (e.g. "prefix:*"). */
  keys(pattern: string): Promise<string[]>;
  /** Run a Lua script (conditional writes). */
  eval(script: string, keys: string[], args: (string | number)[]): Promise<unknown>;
}

// ─── Upstash REST adapter ─────────────────────────────────────────────────────

function makeUpstashClient(): RedisClient {
  const url =
    process.env.KV_REST_API_URL ||
    process.env.UPSTASH_REDIS_REST_URL ||
    '';
  const token =
    process.env.KV_REST_API_TOKEN ||
    process.env.UPSTASH_REDIS_REST_TOKEN ||
    '';
  const client = new UpstashRedis({ url, token });
  return {
    get: <T>(key: string) => client.get<T>(key),
    set: (key: string, value: string, opts?: { ex: number }) =>
      opts ? client.set(key, value, { ex: opts.ex }) : client.set(key, value),
    del: (key: string) => client.del(key),
    rpush: (key: string, ...values: (string | object)[]) => client.rpush(key, ...values as string[]),
    expire: (key: string, seconds: number) => client.expire(key, seconds),
    lrange: <T>(key: string, start: number, stop: number) => client.lrange<T>(key, start, stop),
    keys: (pattern: string) => client.keys(pattern),
    eval: (script: string, keys: string[], args: (string | number)[]) =>
      client.eval(script, keys, args as string[]),
  };
}

// ─── ioredis TCP adapter ──────────────────────────────────────────────────────

// Cache the ioredis connection on globalThis so it persists across hot-reloads
// without opening new TCP connections each time.
const g = global as typeof globalThis & { __hollowIORedis?: Record<string, IORedisCtor>; __hollowRedisLastError?: string; __hollowRedisDownUntil?: number };

function makeIORedisClient(role: string): RedisClient {
  // One connection per role. SSE event publishes are fire-and-forget and
  // numerous (about 15 emits per perceive, including a full-HTML dom_delta);
  // on a shared connection they queue ahead of session saves, and the queue
  // grows by roughly 300ms per request on a warm instance because Vercel
  // freezes the function between requests with publishes still pending.
  if (!g.__hollowIORedis) g.__hollowIORedis = {};
  if (!g.__hollowIORedis[role]) {
    const redisUrl = process.env.REDIS_URL!;
    let needsTls = redisUrl.startsWith('rediss://');
    try {
      const host = new URL(redisUrl).hostname;
      // Managed Redis endpoints (Redis Cloud, Upstash) require TLS even
      // when the copied connection string says redis://.
      if (host.includes('redislabs.com') || host.includes('upstash.io')) needsTls = true;
    } catch { /* malformed URL, let ioredis surface the error */ }
    g.__hollowIORedis[role] = new IORedisCtor(redisUrl, {
      maxRetriesPerRequest: 2,
      enableReadyCheck: false,
      connectTimeout: 5_000,
      commandTimeout: 3_000,
      family: 4,
      ...(needsTls ? { tls: {} } : {}),
      retryStrategy: (times: number) => (times > 3 ? null : Math.min(times * 200, 1000)),
    });
    g.__hollowIORedis[role].on('error', (err: Error) => {
      g.__hollowRedisLastError = err.message;
      // Circuit breaker: a dead Redis (measured live: Redis Cloud host
      // ENOTFOUND, instance deleted) must not add retry latency to every
      // request. Fall back to in-memory for a minute, then retest.
      g.__hollowRedisDownUntil = Date.now() + 60_000;
      console.error(`[hollow/redis] ioredis (${role}) error:`, err.message);
    });
  }
  const redis = g.__hollowIORedis[role];
  return {
    get: async <T>(key: string) => {
      const val = await redis.get(key);
      if (val === null) return null;
      // ioredis returns strings; upstash returns parsed JSON — normalise
      try { return JSON.parse(val) as T; } catch { return val as unknown as T; }
    },
    set: async (key: string, value: string, opts?: { ex: number }) => {
      if (opts?.ex) return redis.set(key, value, 'EX', opts.ex);
      return redis.set(key, value);
    },
    del: (key: string) => redis.del(key),
    rpush: (key: string, ...values: (string | object)[]) =>
      redis.rpush(key, ...values.map(v => typeof v === 'string' ? v : JSON.stringify(v))),
    expire: (key: string, seconds: number) => redis.expire(key, seconds),
    lrange: async <T>(key: string, start: number, stop: number): Promise<T[]> => {
      const items = await redis.lrange(key, start, stop);
      return items.map(item => {
        try { return JSON.parse(item) as T; } catch { return item as unknown as T; }
      });
    },
    keys: (pattern: string) => redis.keys(pattern),
    eval: (script: string, keys: string[], args: (string | number)[]) =>
      redis.eval(script, keys.length, ...keys, ...args.map(String)),
  };
}

// ─── Public API ───────────────────────────────────────────────────────────────

/** True when any Redis configuration is present in the environment. */
export function redisUsable(): boolean {
  return hasRedis() && Date.now() > (g.__hollowRedisDownUntil ?? 0);
}

export function lastRedisError(): string | null {
  return g.__hollowRedisLastError ?? null;
}

export function hasRedis(): boolean {
  return !!(
    ((process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL) &&
     (process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN)) ||
    process.env.REDIS_URL
  );
}

/** Returns a unified Redis client using the best available credentials. */
export function getRedis(role: 'session' | 'events' = 'session'): RedisClient {
  const hasUpstash =
    (process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL) &&
    (process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN);

  if (hasUpstash) {
    console.log('[hollow/redis] getRedis → Upstash REST client');
    return makeUpstashClient();
  }

  if (process.env.REDIS_URL) {
    console.log('[hollow/redis] getRedis → ioredis TCP client');
    return makeIORedisClient(role);
  }

  throw new Error('[hollow/redis] getRedis called but hasRedis() is false — no credentials');
}

export const runtime = 'nodejs';
import { NextResponse } from 'next/server';
import { getRedis, hasRedis, lastRedisError } from '@/lib/hollow/redis';

export async function GET(): Promise<NextResponse> {
  const mode = (process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL)
    ? 'upstash-rest'
    : process.env.REDIS_URL ? 'ioredis-tcp' : 'none';
  const envPresent = {
    KV_REST_API_URL: !!process.env.KV_REST_API_URL,
    KV_REST_API_TOKEN: !!process.env.KV_REST_API_TOKEN,
    UPSTASH_REDIS_REST_URL: !!process.env.UPSTASH_REDIS_REST_URL,
    UPSTASH_REDIS_REST_TOKEN: !!process.env.UPSTASH_REDIS_REST_TOKEN,
    REDIS_URL: !!process.env.REDIS_URL,
  };
  let redisUrlShape: unknown = null;
  if (process.env.REDIS_URL) {
    try {
      const u = new URL(process.env.REDIS_URL);
      redisUrlShape = { protocol: u.protocol, host: u.hostname, port: u.port, hasPassword: !!u.password, hasUsername: !!u.username };
    } catch { redisUrlShape = 'unparseable'; }
  }
  if (!hasRedis()) return NextResponse.json({ mode, envPresent, redisUrlShape, redis: 'not configured' });
  const t = Date.now();
  try {
    const redis = getRedis();
    await redis.set('hollow:health-probe', JSON.stringify({ at: Date.now() }), { ex: 60 });
    const setMs = Date.now() - t;
    const t2 = Date.now();
    const value = await redis.get('hollow:health-probe');
    return NextResponse.json({ mode, envPresent, redisUrlShape, redis: 'ok', setMs, getMs: Date.now() - t2, valueFound: value != null });
  } catch (err) {
    return NextResponse.json({ mode, envPresent, redisUrlShape, redis: 'error', ms: Date.now() - t, error: err instanceof Error ? err.message : String(err), lastConnectionError: lastRedisError() });
  }
}

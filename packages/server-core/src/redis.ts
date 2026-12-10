import { Redis } from 'ioredis';
import type { Logger } from './logger.js';

export type { Redis };

/**
 * Creates and connects a Redis client. `maxRetriesPerRequest: null` is required by BullMQ workers
 * (Phase 7). Fails fast if Redis is unreachable at startup; afterwards ioredis reconnects with
 * capped backoff and /readyz reports the outage.
 */
export async function connectRedis(url: string, logger: Logger): Promise<Redis> {
  const redis = new Redis(url, {
    lazyConnect: true,
    maxRetriesPerRequest: null,
    retryStrategy: (attempt) => Math.min(attempt * 200, 5000),
  });
  redis.on('error', (err) => logger.error({ err: err.message }, 'redis error'));
  redis.on('reconnecting', () => logger.warn('redis reconnecting'));
  try {
    await redis.connect();
  } catch (err) {
    redis.disconnect();
    throw err;
  }
  logger.info('redis connected');
  return redis;
}

export async function pingRedis(redis: Redis): Promise<void> {
  if (redis.status !== 'ready') throw new Error(`not ready (${redis.status})`);
  await redis.ping();
}

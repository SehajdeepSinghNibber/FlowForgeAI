import { Redis } from 'ioredis';
import type { Logger } from './logger.js';

export type { Redis };

export interface RedisOptions {
  /**
   * - `patient` (default): commands wait until Redis is back. Required by BullMQ workers.
   * - `producer`: commands fail at once during an outage, so the caller can keep its work
   *   somewhere durable (the outbox) instead of buffering it in memory.
   */
  mode?: 'patient' | 'producer';
  /** Shown by `CLIENT LIST`. */
  connectionName?: string;
}

/**
 * Creates and connects a Redis client. Fails fast if Redis is unreachable at startup; afterwards
 * ioredis reconnects with capped backoff and /readyz reports the outage.
 */
export async function connectRedis(
  url: string,
  logger: Logger,
  { mode = 'patient', connectionName }: RedisOptions = {},
): Promise<Redis> {
  const redis = new Redis(url, {
    lazyConnect: true,
    ...(connectionName && { connectionName }),
    maxRetriesPerRequest: null,
    ...(mode === 'producer' && {
      maxRetriesPerRequest: 0,
      enableOfflineQueue: false,
      commandTimeout: 10_000,
    }),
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

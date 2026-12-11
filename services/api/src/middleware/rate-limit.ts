import type { Request, RequestHandler } from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { RedisStore, type RedisReply } from 'rate-limit-redis';
import { AppError, type Redis } from '@flowforge/server-core';
import type { RateLimitRule } from '../config.js';

export interface RateLimiterFactory {
  (
    name: string,
    rule: RateLimitRule,
    key?: (ip: string, body: unknown, req: Request) => string,
  ): RequestHandler;
}

/**
 * Builds rate limiters backed by Redis so limits hold across API replicas. Without Redis
 * (unit tests) the in-memory store is used. Exceeding a limit yields the standard 429 envelope.
 */
export function createRateLimiterFactory(
  redis: Redis | null,
  prefix = 'ff:rl:',
): RateLimiterFactory {
  return (name, rule, key) =>
    rateLimit({
      windowMs: rule.windowMs,
      limit: rule.limit,
      standardHeaders: 'draft-8',
      legacyHeaders: false,
      keyGenerator: (req) => {
        const ip = ipKeyGenerator(req.ip ?? 'unknown');
        return key ? key(ip, req.body, req) : ip;
      },
      handler: (_req, _res, next) =>
        next(new AppError('RATE_LIMITED', 'Too many requests, please try again later')),
      ...(redis && {
        store: new RedisStore({
          prefix: `${prefix}${name}:`,
          sendCommand: (command: string, ...args: string[]) =>
            redis.call(command, ...args) as Promise<RedisReply>,
        }),
      }),
    });
}

/** Login limiter key: per IP and per submitted email, so one attacker can't lock out a user globally. */
export function ipAndEmailKey(ip: string, body: unknown): string {
  const email = (body as { email?: unknown } | undefined)?.email;
  return `${ip}:${typeof email === 'string' ? email.trim().toLowerCase().slice(0, 254) : ''}`;
}

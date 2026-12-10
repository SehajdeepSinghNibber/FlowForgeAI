import { describe, expect, it } from 'vitest';
import { errorResponseSchema } from './errors.js';
import { readinessResponseSchema } from './health.js';

describe('errorResponseSchema', () => {
  it('accepts a well-formed error envelope', () => {
    const parsed = errorResponseSchema.parse({
      error: { code: 'NOT_FOUND', message: 'Route not found', requestId: 'abc' },
    });
    expect(parsed.error.code).toBe('NOT_FOUND');
  });

  it('rejects unknown error codes', () => {
    const result = errorResponseSchema.safeParse({
      error: { code: 'TEAPOT', message: 'x', requestId: 'abc' },
    });
    expect(result.success).toBe(false);
  });
});

describe('readinessResponseSchema', () => {
  it('accepts per-dependency checks', () => {
    const parsed = readinessResponseSchema.parse({
      status: 'not_ready',
      service: 'api',
      checks: {
        mongo: { status: 'up', latencyMs: 3 },
        redis: { status: 'down', latencyMs: 2000, error: 'timeout' },
      },
    });
    expect(parsed.checks.redis?.status).toBe('down');
  });
});

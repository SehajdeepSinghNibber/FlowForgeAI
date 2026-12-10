import { describe, expect, it } from 'vitest';
import { errorResponseSchema } from './errors.js';
import { readinessResponseSchema } from './health.js';
import { roleAtLeast } from './roles.js';
import { registerBodySchema } from './auth.js';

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

describe('roleAtLeast', () => {
  it('orders viewer < developer < admin', () => {
    expect(roleAtLeast('admin', 'developer')).toBe(true);
    expect(roleAtLeast('developer', 'developer')).toBe(true);
    expect(roleAtLeast('viewer', 'developer')).toBe(false);
    expect(roleAtLeast('developer', 'admin')).toBe(false);
  });
});

describe('auth schemas', () => {
  it('normalizes email and enforces password length', () => {
    const ok = registerBodySchema.parse({
      email: '  Ada@Example.COM ',
      password: 'x'.repeat(12),
      name: 'Ada',
    });
    expect(ok.email).toBe('ada@example.com');
    expect(
      registerBodySchema.safeParse({ email: 'a@b.co', password: 'short', name: 'A' }).success,
    ).toBe(false);
    expect(
      registerBodySchema.safeParse({
        email: 'a@b.co',
        password: 'x'.repeat(12),
        name: 'A',
        role: 'admin',
      }).success,
    ).toBe(false);
  });
});

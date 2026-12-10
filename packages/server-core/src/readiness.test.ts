import { describe, expect, it } from 'vitest';
import { runReadinessChecks } from './readiness.js';

describe('runReadinessChecks', () => {
  it('is ready when every check resolves', async () => {
    const result = await runReadinessChecks('api', { a: async () => {}, b: async () => {} });
    expect(result.status).toBe('ready');
    expect(result.checks.a?.status).toBe('up');
  });

  it('reports the failing dependency and its error', async () => {
    const result = await runReadinessChecks('api', {
      mongo: async () => {},
      redis: async () => {
        throw new Error('connection refused');
      },
    });
    expect(result.status).toBe('not_ready');
    expect(result.checks.mongo?.status).toBe('up');
    expect(result.checks.redis).toMatchObject({ status: 'down', error: 'connection refused' });
  });

  it('times out hanging checks', async () => {
    const result = await runReadinessChecks('api', { slow: () => new Promise(() => {}) }, 50);
    expect(result.checks.slow).toMatchObject({ status: 'down', error: 'timed out after 50ms' });
  });
});

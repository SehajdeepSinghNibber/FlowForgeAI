import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { healthResponseSchema, readinessResponseSchema } from '@flowforge/shared';
import { createHealthServer } from './health-server.js';

let server: Server | undefined;

async function start(checks: Parameters<typeof createHealthServer>[1]) {
  server = createHealthServer('execution-worker', checks);
  await new Promise<void>((resolve) => server!.listen(0, resolve));
  return `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
}

afterEach(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = undefined;
});

describe('worker health server', () => {
  it('serves liveness', async () => {
    const base = await start({});
    const res = await fetch(`${base}/healthz`);
    expect(res.status).toBe(200);
    expect(healthResponseSchema.parse(await res.json()).service).toBe('execution-worker');
  });

  it('serves readiness as 200 / 503', async () => {
    let redisUp = true;
    const base = await start({
      redis: async () => {
        if (!redisUp) throw new Error('down');
      },
    });
    expect((await fetch(`${base}/readyz`)).status).toBe(200);
    redisUp = false;
    const res = await fetch(`${base}/readyz`);
    expect(res.status).toBe(503);
    expect(readinessResponseSchema.parse(await res.json()).checks.redis?.status).toBe('down');
  });

  it('serves statistics only when provided', async () => {
    const base = await start({});
    expect((await fetch(`${base}/stats`)).status).toBe(404);
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = createHealthServer('execution-worker', {}, async () => ({ queues: {} }));
    await new Promise<void>((resolve) => server!.listen(0, resolve));
    const { port } = server.address() as AddressInfo;
    expect(await (await fetch(`http://127.0.0.1:${port}/stats`)).json()).toEqual({ queues: {} });
  });

  it('rejects unknown paths and non-GET methods', async () => {
    const base = await start({});
    expect((await fetch(`${base}/nope`)).status).toBe(404);
    expect((await fetch(`${base}/healthz`, { method: 'POST' })).status).toBe(405);
  });
});

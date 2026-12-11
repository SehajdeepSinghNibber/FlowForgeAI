import { createServer, type Server } from 'node:http';
import type { HealthResponse } from '@flowforge/shared';
import { runReadinessChecks, type ReadinessCheck } from '@flowforge/server-core';

/**
 * Minimal probe server for a worker process (workers have no Express app). Serves the same
 * `/healthz` and `/readyz` contracts as the API.
 */
export function createHealthServer(
  service: string,
  checks: Record<string, ReadinessCheck>,
  /** Served at `/stats` for monitoring. */
  stats?: () => Promise<unknown>,
): Server {
  return createServer((req, res) => {
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(body));
    };
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;

    if (req.method !== 'GET') return send(405, { status: 'method_not_allowed' });
    if (path === '/healthz') {
      const body: HealthResponse = {
        status: 'ok',
        service,
        uptimeSeconds: Math.round(process.uptime()),
      };
      return send(200, body);
    }
    if (path === '/readyz') {
      void runReadinessChecks(service, checks).then((result) =>
        send(result.status === 'ready' ? 200 : 503, result),
      );
      return;
    }
    if (path === '/stats' && stats) {
      stats().then(
        (body) => send(200, body),
        () => send(503, { status: 'unavailable' }),
      );
      return;
    }
    send(404, { status: 'not_found' });
  });
}

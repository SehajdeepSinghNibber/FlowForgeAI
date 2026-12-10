import { Router } from 'express';
import type { HealthResponse } from '@flowforge/shared';
import { runReadinessChecks, type ReadinessCheck } from '@flowforge/server-core';

/** Liveness (`/healthz`, no dependency calls) and readiness (`/readyz`, pings every dependency). */
export function healthRouter(service: string, checks: Record<string, ReadinessCheck>): Router {
  const router = Router();

  router.get('/healthz', (_req, res) => {
    const body: HealthResponse = {
      status: 'ok',
      service,
      uptimeSeconds: Math.round(process.uptime()),
    };
    res.set('Cache-Control', 'no-store').json(body);
  });

  router.get('/readyz', async (_req, res) => {
    const result = await runReadinessChecks(service, checks);
    res
      .status(result.status === 'ready' ? 200 : 503)
      .set('Cache-Control', 'no-store')
      .json(result);
  });

  return router;
}

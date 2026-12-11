import { z } from 'zod';
import { baseEnvSchema } from '@flowforge/server-core';

const concurrency = (fallback: number) => z.coerce.number().int().min(1).max(500).default(fallback);

export const workerEnvSchema = baseEnvSchema.extend({
  /** Port for /healthz, /readyz and /stats. Not exposed outside the cluster. */
  EXECUTION_WORKER_HEALTH_PORT: z.coerce.number().int().min(1).max(65535).default(9101),
  /** Namespace of the queue keys in Redis; every worker of an environment must use the same. */
  QUEUE_PREFIX: z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,40}$/, 'must be 1-40 letters, digits, "_" or "-"')
    .default('ff'),
  /** Jobs handled at once per process. */
  ORCHESTRATION_CONCURRENCY: concurrency(20),
  NODE_CONCURRENCY: concurrency(50),
  /**
   * Time running nodes get to finish on SIGTERM. The orchestrator's own grace period must be at
   * least 15 s longer.
   */
  WORKER_SHUTDOWN_GRACE_MS: z.coerce.number().int().min(0).max(600_000).default(45_000),
});
export type WorkerEnv = z.infer<typeof workerEnvSchema>;

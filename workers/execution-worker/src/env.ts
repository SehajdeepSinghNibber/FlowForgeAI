import { z } from 'zod';
import { baseEnvSchema } from '@flowforge/server-core';

export const workerEnvSchema = baseEnvSchema.extend({
  /** Port for /healthz and /readyz (Kubernetes probes). Not exposed outside the cluster. */
  EXECUTION_WORKER_HEALTH_PORT: z.coerce.number().int().min(1).max(65535).default(9101),
});
export type WorkerEnv = z.infer<typeof workerEnvSchema>;

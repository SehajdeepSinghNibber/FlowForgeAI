import { z } from 'zod';
import { baseEnvSchema } from '@flowforge/server-core';

export const apiEnvSchema = baseEnvSchema.extend({
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  /** Exact origin of the web app, used for CORS (credentials are allowed only for this origin). */
  WEB_ORIGIN: z.url(),
});
export type ApiEnv = z.infer<typeof apiEnvSchema>;

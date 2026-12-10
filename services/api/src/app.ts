import express, { type Express } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import type { Logger, ReadinessCheck } from '@flowforge/server-core';
import { errorHandler, notFoundHandler } from './middleware/error-handler.js';
import { requestContext } from './middleware/request-context.js';
import { healthRouter } from './routes/health.js';

export interface AppDependencies {
  logger: Logger;
  webOrigin: string;
  readinessChecks: Record<string, ReadinessCheck>;
}

/**
 * Builds the Express app without opening sockets or connections, so tests can inject dependencies.
 * Domain routers are mounted under API_BASE_PATH (`/api/v1`) from Phase 3 onward.
 */
export function createApp({ logger, webOrigin, readinessChecks }: AppDependencies): Express {
  const app = express();

  app.use(requestContext(logger));
  app.use(helmet());
  app.use(cors({ origin: webOrigin, credentials: true }));
  app.use(express.json({ limit: '1mb' }));

  app.use(healthRouter('api', readinessChecks));

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}

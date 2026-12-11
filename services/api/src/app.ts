import express, { type Express } from 'express';
import cookieParser from 'cookie-parser';
import cors from 'cors';
import helmet from 'helmet';
import { API_BASE_PATH } from '@flowforge/shared';
import {
  createCredentialCipher,
  type Logger,
  type ReadinessCheck,
  type Redis,
} from '@flowforge/server-core';
import type { AppConfig } from './config.js';
import type { Mailer } from './lib/mailer.js';
import { errorHandler, notFoundHandler } from './middleware/error-handler.js';
import { createRateLimiterFactory } from './middleware/rate-limit.js';
import { requestContext } from './middleware/request-context.js';
import { createOAuth, type OAuthSetup } from './modules/auth/oauth.js';
import { createAuthRouter, createMeRouter } from './modules/auth/routes.js';
import { createTokenService } from './modules/auth/tokens.js';
import { createExecutionRouter } from './modules/executions/routes.js';
import { createHookRouter } from './modules/hooks/routes.js';
import { createOrgRouter } from './modules/orgs/routes.js';
import { createWorkflowRouter } from './modules/workflows/routes.js';
import { noReferences, type WorkflowReferences } from './modules/workflows/validation.js';
import { healthRouter } from './routes/health.js';

export interface AppDependencies {
  logger: Logger;
  config: AppConfig;
  mailer: Mailer;
  readinessChecks: Record<string, ReadinessCheck>;
  /** Backs rate limiting across replicas; null falls back to per-process memory (unit tests). */
  redis: Redis | null;
  /** Override for tests that stub provider HTTP calls; built from config otherwise. */
  oauth?: OAuthSetup;
  /** Resolves agents and integrations used by workflows; by default none are available. */
  workflowReferences?: WorkflowReferences;
  /** Rate-limit key prefix; tests use a unique one per app instance. */
  rateLimitPrefix?: string;
}

/**
 * Builds the Express app without opening sockets or connections, so tests can inject
 * dependencies. Middleware order: request context → security headers → CORS → cookies → inbound
 * webhooks (raw body, own rate limit) → body → probes → global rate limit → routers → 404 → error
 * envelope.
 */
export function createApp(deps: AppDependencies): Express {
  const { logger, config } = deps;
  const app = express();
  app.set('trust proxy', config.trustProxy);

  const tokens = createTokenService(config.jwtAccessSecret);
  const oauth = deps.oauth ?? createOAuth(config);
  const limiter = createRateLimiterFactory(deps.redis, deps.rateLimitPrefix);
  const cipher = createCredentialCipher(config.credentials);
  const { rateLimits } = config;

  app.use(requestContext(logger));
  app.use(helmet());
  app.use(cors({ origin: config.webOrigin, credentials: true }));
  app.use(cookieParser(config.cookieSecret));
  app.use(API_BASE_PATH, createHookRouter({ cipher, limiter, rateLimits }));
  app.use(express.json({ limit: '1mb' }));

  app.use(healthRouter('api', deps.readinessChecks));

  if (config.rateLimits) app.use(API_BASE_PATH, limiter('global', config.rateLimits.global));
  app.use(
    `${API_BASE_PATH}/auth`,
    createAuthRouter({ config, tokens, oauth, mailer: deps.mailer, logger, limiter }),
  );
  app.use(`${API_BASE_PATH}/me`, createMeRouter({ tokens }));
  app.use(
    API_BASE_PATH,
    createWorkflowRouter({
      tokens,
      references: deps.workflowReferences ?? noReferences,
      cipher,
      apiPublicUrl: config.apiPublicUrl,
    }),
  );
  app.use(API_BASE_PATH, createExecutionRouter({ tokens, limiter, rateLimits }));
  app.use(
    API_BASE_PATH,
    createOrgRouter({ tokens, mailer: deps.mailer, logger, webOrigin: config.webOrigin }),
  );

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}

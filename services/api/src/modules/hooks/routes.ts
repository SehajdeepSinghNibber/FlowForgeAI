import { createHmac } from 'node:crypto';
import express, { Router, type Request, type Response } from 'express';
import {
  EXECUTION_PRIORITY,
  WORKFLOW_LIMITS,
  exceedsDepth,
  idempotencyKeySchema,
} from '@flowforge/shared';
import {
  AppError,
  WebhookTriggerModel,
  WorkflowModel,
  startExecution,
  type CredentialCipher,
} from '@flowforge/server-core';
import type { AppConfig } from '../../config.js';
import { safeEqual, sha256 } from '../../lib/crypto.js';
import type { RateLimiterFactory } from '../../middleware/rate-limit.js';
import { webhookSecretContext } from '../workflows/webhooks.js';

export interface HookRouterDeps {
  cipher: CredentialCipher;
  limiter: RateLimiterFactory;
  rateLimits: AppConfig['rateLimits'];
}

const MAX_CLOCK_SKEW_SECONDS = 5 * 60;

/** Credentials and signatures; they have no business in execution records. */
const PRIVATE_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'x-api-key',
  'x-flowforge-signature',
]);

/**
 * `sha256=` + hex HMAC-SHA256 over `<timestamp>.<delivery id>.<raw body>`. The delivery id is
 * signed because it identifies duplicates: unsigned, a captured request could be replayed under a
 * new id.
 */
export function signWebhook(
  secret: string,
  timestamp: string,
  deliveryId: string,
  body: Buffer,
): string {
  const mac = createHmac('sha256', secret).update(`${timestamp}.${deliveryId}.`).update(body);
  return `sha256=${mac.digest('hex')}`;
}

function parseBody(req: Request, raw: Buffer): unknown {
  if (raw.length === 0) return null;
  const text = raw.toString('utf8');
  if (!req.is(['json', '+json'])) return text;
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new AppError('BAD_REQUEST', 'Malformed JSON body');
  }
  if (exceedsDepth(body, WORKFLOW_LIMITS.depth)) {
    throw new AppError('BAD_REQUEST', 'The JSON body is nested too deeply');
  }
  return body;
}

const flatten = (entries: [string, unknown][]) =>
  Object.fromEntries(
    entries
      .filter(([, value]) => typeof value === 'string' || Array.isArray(value))
      .map(([name, value]) => [name, Array.isArray(value) ? value.join(', ') : String(value)]),
  );

/**
 * Public endpoints of webhook-triggered workflows. Mounted before the JSON parser, because the
 * signature covers the exact bytes of the body.
 */
export function createHookRouter({ cipher, limiter, rateLimits }: HookRouterDeps): Router {
  const router = Router();
  const limit = rateLimits
    ? [limiter('webhook', rateLimits.webhook, (_ip, _body, req) => String(req.params.publicId))]
    : [];
  const rawBody = express.raw({ type: () => true, limit: '1mb' });

  router.post(
    '/hooks/workflows/:publicId',
    [...limit, rawBody],
    async (req: Request, res: Response) => {
      const publicId = String(req.params.publicId);
      const hook = await WebhookTriggerModel.findOne({ publicId, isEnabled: true })
        .select('+secret')
        .lean();
      if (!hook) throw new AppError('NOT_FOUND', 'Webhook not found');

      const timestamp = req.get('x-flowforge-timestamp') ?? '';
      const deliveryId = req.get('x-flowforge-delivery') ?? '';
      const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      const orgId = hook.orgId.toString();
      const workflowId = hook.workflowId.toString();
      const secret = cipher.decrypt(hook.secret, webhookSecretContext(workflowId));
      const authentic =
        /^\d{1,12}$/.test(timestamp) &&
        Math.abs(Date.now() / 1000 - Number(timestamp)) <= MAX_CLOCK_SKEW_SECONDS &&
        safeEqual(
          req.get('x-flowforge-signature') ?? '',
          signWebhook(secret, timestamp, deliveryId, raw),
        );
      if (!authentic) {
        throw new AppError('UNAUTHENTICATED', 'Invalid webhook signature or timestamp');
      }
      if (!idempotencyKeySchema.safeParse(deliveryId).success) {
        const message = 'X-FlowForge-Delivery must be 8-128 letters, digits or "_.:-"';
        throw new AppError('BAD_REQUEST', message);
      }
      const body = parseBody(req, raw);

      const started = await startExecution(
        {
          orgId,
          idempotencyKey: `webhook:${workflowId}:${deliveryId}`,
          requestHash: sha256(raw.toString('base64')),
          traceId: req.id,
        },
        async (session) => {
          const workflow = await WorkflowModel.findOne(
            {
              _id: hook.workflowId,
              orgId: hook.orgId,
              deletedAt: null,
              isActive: true,
              'activeTrigger.type': 'trigger.webhook',
            },
            { draft: 0 },
            { session },
          ).lean();
          if (!workflow?.activeVersionId || !workflow.activeVersion) {
            throw new AppError('NOT_FOUND', 'Webhook not found');
          }
          const headers = Object.entries(req.headers).filter(
            ([name]) => !PRIVATE_HEADERS.has(name),
          );
          return {
            workspaceId: workflow.workspaceId,
            workflowId: workflow._id,
            workflowVersionId: workflow.activeVersionId,
            workflowVersion: workflow.activeVersion,
            priority: EXECUTION_PRIORITY.webhook,
            trigger: {
              type: 'trigger.webhook',
              actorUserId: null,
              payload: {
                firedAt: new Date().toISOString(),
                deliveryId,
                headers: flatten(headers),
                query: flatten(Object.entries(req.query)),
                body,
              },
            },
          };
        },
      );
      req.log.info({ orgId, workflowId, deliveryId, ...started }, 'webhook accepted');
      res.status(202).json(started);
    },
  );

  return router;
}

import { Router, type Request, type Response } from 'express';
import {
  approvalDecisionBodySchema,
  idempotencyKeySchema,
  listApprovalsQuerySchema,
  listExecutionsQuerySchema,
  retryExecutionBodySchema,
  runWorkflowBodySchema,
} from '@flowforge/shared';
import { AppError } from '@flowforge/server-core';
import type { AppConfig } from '../../config.js';
import { requireAuth } from '../../middleware/authenticate.js';
import type { RateLimiterFactory } from '../../middleware/rate-limit.js';
import { requireOrgMember, requireRole } from '../../middleware/tenant.js';
import { auditContext } from '../audit/service.js';
import type { TokenService } from '../auth/tokens.js';
import * as executions from './service.js';

export interface ExecutionRouterDeps {
  tokens: TokenService;
  limiter: RateLimiterFactory;
  rateLimits: AppConfig['rateLimits'];
}

function idempotencyKey(req: Request): string {
  const parsed = idempotencyKeySchema.safeParse(req.get('idempotency-key'));
  if (parsed.success) return parsed.data;
  const message = 'header is required: 8-128 letters, digits or "_.:-"';
  throw new AppError('VALIDATION_FAILED', 'Request validation failed', {
    details: [{ path: 'Idempotency-Key', message }],
  });
}

/**
 * `/api/v1/orgs/:orgId/{executions,approvals}` and starting a workflow, behind the same
 * auth → tenant → role pipeline as the other org routes.
 */
export function createExecutionRouter(deps: ExecutionRouterDeps): Router {
  const router = Router();
  const tenant = [requireAuth(deps.tokens), requireOrgMember];
  const viewer = [...tenant, requireRole('viewer')];
  const developer = [...tenant, requireRole('developer')];
  const orgId = (req: Request) => req.tenant!.orgId;
  const id = (req: Request) => String(req.params.id);
  const startContext = (req: Request): executions.StartContext => ({
    userId: req.auth!.userId,
    idempotencyKey: idempotencyKey(req),
    traceId: req.id,
  });
  // One organization must not flood the queues that all organizations share.
  const start = deps.rateLimits
    ? [
        ...developer,
        deps.limiter('execution', deps.rateLimits.execution, (_ip, _body, req) => orgId(req)),
      ]
    : developer;
  const org = '/orgs/:orgId';

  router.post(`${org}/workflows/:id/executions`, start, async (req: Request, res: Response) => {
    const context = startContext(req);
    const body = runWorkflowBodySchema.parse(req.body ?? {});
    res.status(202).json(await executions.runWorkflow(orgId(req), id(req), body, context));
  });

  router.get(`${org}/executions`, viewer, async (req: Request, res: Response) => {
    const query = listExecutionsQuerySchema.parse(req.query);
    res.json(await executions.listExecutions(orgId(req), query));
  });
  router.get(`${org}/executions/stats`, viewer, async (req: Request, res: Response) => {
    res.json(await executions.executionStats(orgId(req)));
  });
  router.get(`${org}/executions/:id`, viewer, async (req: Request, res: Response) => {
    res.json(await executions.getExecution(orgId(req), id(req)));
  });
  router.post(`${org}/executions/:id/cancel`, developer, async (req: Request, res: Response) => {
    const { userId } = req.auth!;
    const execution = await executions.cancelExecution(
      orgId(req),
      id(req),
      userId,
      auditContext(req),
    );
    res.status(202).json(execution);
  });
  router.post(`${org}/executions/:id/retry`, start, async (req: Request, res: Response) => {
    const context = startContext(req);
    const { fromFailedNode } = retryExecutionBodySchema.parse(req.body ?? {});
    res
      .status(202)
      .json(await executions.retryExecution(orgId(req), id(req), fromFailedNode, context));
  });

  router.get(`${org}/approvals`, viewer, async (req: Request, res: Response) => {
    const query = listApprovalsQuerySchema.parse(req.query);
    res.json(await executions.listApprovals(orgId(req), query));
  });
  router.post(`${org}/approvals/:id/decision`, developer, async (req: Request, res: Response) => {
    const body = approvalDecisionBodySchema.parse(req.body);
    const { userId } = req.auth!;
    res.json(await executions.decideApproval(orgId(req), id(req), body, userId, auditContext(req)));
  });

  return router;
}

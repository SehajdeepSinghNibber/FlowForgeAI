import { Router, type Request } from 'express';
import {
  activateWorkflowBodySchema,
  createWorkflowBodySchema,
  listWorkflowsQuerySchema,
  paginationQuerySchema,
  publishWorkflowBodySchema,
  saveDraftBodySchema,
  updateWorkflowBodySchema,
  validateWorkflowBodySchema,
} from '@flowforge/shared';
import { AppError } from '@flowforge/server-core';
import { requireAuth } from '../../middleware/authenticate.js';
import { requireOrgMember, requireRole } from '../../middleware/tenant.js';
import { auditContext } from '../audit/service.js';
import type { TokenService } from '../auth/tokens.js';
import * as workflows from './service.js';
import type { WorkflowReferences } from './validation.js';
import * as webhooks from './webhooks.js';

export interface WorkflowRouterDeps extends webhooks.WebhookDeps {
  tokens: TokenService;
  references: WorkflowReferences;
}

/** `/api/v1/orgs/:orgId/workflows`, behind the same auth → tenant → role pipeline as org routes. */
export function createWorkflowRouter(deps: WorkflowRouterDeps): Router {
  const router = Router();
  const scoped = Router({ mergeParams: true });
  router.use('/orgs/:orgId/workflows', requireAuth(deps.tokens), requireOrgMember, scoped);

  const viewer = requireRole('viewer');
  const developer = requireRole('developer');
  const admin = requireRole('admin');
  const orgId = (req: Request) => req.tenant!.orgId;
  const id = (req: Request) => String(req.params.workflowId);
  const actor = (req: Request) => ({ userId: req.auth!.userId, role: req.tenant!.role });

  scoped.get('/', viewer, async (req, res) => {
    res.json(await workflows.listWorkflows(orgId(req), listWorkflowsQuerySchema.parse(req.query)));
  });
  scoped.post('/', developer, async (req, res) => {
    const body = createWorkflowBodySchema.parse(req.body);
    const workflow = await workflows.createWorkflow(
      orgId(req),
      body,
      actor(req),
      auditContext(req),
    );
    res.status(201).json(workflow);
  });
  scoped.get('/:workflowId', viewer, async (req, res) => {
    res.json(await workflows.getWorkflow(orgId(req), id(req)));
  });
  scoped.patch('/:workflowId', developer, async (req, res) => {
    const body = updateWorkflowBodySchema.parse(req.body);
    res.json(
      await workflows.updateWorkflow(orgId(req), id(req), body, actor(req), auditContext(req)),
    );
  });
  scoped.delete('/:workflowId', admin, async (req, res) => {
    await workflows.deleteWorkflow(orgId(req), id(req), auditContext(req));
    res.status(204).end();
  });

  scoped.put('/:workflowId/draft', developer, async (req, res) => {
    const body = saveDraftBodySchema.parse(req.body);
    res.json(await workflows.saveDraft(orgId(req), id(req), body, actor(req)));
  });
  scoped.post('/:workflowId/validate', viewer, async (req, res) => {
    const { draft } = validateWorkflowBodySchema.parse(req.body ?? {});
    res.json(await workflows.checkWorkflow(orgId(req), id(req), draft, deps.references));
  });
  scoped.post('/:workflowId/publish', developer, async (req, res) => {
    const { expectedRevision } = publishWorkflowBodySchema.parse(req.body);
    const { created, version } = await workflows.publishWorkflow(
      orgId(req),
      id(req),
      expectedRevision,
      actor(req),
      deps.references,
      auditContext(req),
    );
    res.status(created ? 201 : 200).json(version);
  });

  scoped.get('/:workflowId/versions', viewer, async (req, res) => {
    const query = paginationQuerySchema.parse(req.query);
    res.json(await workflows.listVersions(orgId(req), id(req), query));
  });
  scoped.get('/:workflowId/versions/:version', viewer, async (req, res) => {
    const version = String(req.params.version);
    if (!/^[1-9]\d{0,8}$/.test(version)) {
      throw new AppError('NOT_FOUND', 'Workflow version not found');
    }
    res.json(await workflows.getVersion(orgId(req), id(req), Number(version)));
  });

  scoped.post('/:workflowId/activate', developer, async (req, res) => {
    const { version } = activateWorkflowBodySchema.parse(req.body ?? {});
    res.json(
      await workflows.activateWorkflow(
        orgId(req),
        id(req),
        version,
        deps.references,
        auditContext(req),
      ),
    );
  });
  scoped.post('/:workflowId/deactivate', developer, async (req, res) => {
    res.json(await workflows.deactivateWorkflow(orgId(req), id(req), auditContext(req)));
  });

  scoped.get('/:workflowId/webhook', developer, async (req, res) => {
    res.json(await webhooks.getWebhook(orgId(req), id(req), deps));
  });
  scoped.post('/:workflowId/webhook', developer, async (req, res) => {
    const webhook = await webhooks.createWebhook(orgId(req), id(req), deps, auditContext(req));
    res.status(201).set('Cache-Control', 'no-store').json(webhook);
  });
  scoped.post('/:workflowId/webhook/rotate-secret', admin, async (req, res) => {
    const webhook = await webhooks.rotateWebhookSecret(
      orgId(req),
      id(req),
      deps,
      auditContext(req),
    );
    res.set('Cache-Control', 'no-store').json(webhook);
  });

  return router;
}

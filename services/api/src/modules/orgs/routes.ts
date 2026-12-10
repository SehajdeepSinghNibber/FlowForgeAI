import { Router } from 'express';
import {
  acceptInvitationBodySchema,
  createInvitationBodySchema,
  createOrgBodySchema,
  createWorkspaceBodySchema,
  paginationQuerySchema,
  updateMemberBodySchema,
  updateOrgBodySchema,
  updateWorkspaceBodySchema,
} from '@flowforge/shared';
import type { Logger } from '@flowforge/server-core';
import type { Mailer } from '../../lib/mailer.js';
import { requireAuth, requireVerifiedEmail } from '../../middleware/authenticate.js';
import { requireOrgMember, requireRole } from '../../middleware/tenant.js';
import { auditContext, listOrgAuditLogs } from '../audit/service.js';
import type { TokenService } from '../auth/tokens.js';
import * as invitations from './invitations.js';
import * as orgs from './service.js';

export interface OrgRouterDeps {
  tokens: TokenService;
  mailer: Mailer;
  logger: Logger;
  webOrigin: string;
}

/**
 * `/api/v1/orgs` and `/api/v1/invitations`. Every `/orgs/:orgId/*` route passes through
 * requireAuth → requireOrgMember (tenant boundary) → requireRole (RBAC) before any handler runs.
 */
export function createOrgRouter(deps: OrgRouterDeps): Router {
  const router = Router();
  const authenticated = requireAuth(deps.tokens);
  const invitationDeps = { mailer: deps.mailer, logger: deps.logger, webOrigin: deps.webOrigin };

  router.post('/orgs', authenticated, requireVerifiedEmail, async (req, res) => {
    const { name } = createOrgBodySchema.parse(req.body);
    res.status(201).json(await orgs.createOrganization(req.auth!.userId, name, auditContext(req)));
  });

  router.post('/invitations/accept', authenticated, async (req, res) => {
    const { token } = acceptInvitationBodySchema.parse(req.body);
    res.json(await invitations.acceptInvitation(token, req.auth!.userId, auditContext(req)));
  });

  const org = Router({ mergeParams: true });
  router.use('/orgs/:orgId', authenticated, requireOrgMember, org);
  const admin = requireRole('admin');
  const viewer = requireRole('viewer');
  const orgId = (req: { tenant?: { orgId: string } }) => req.tenant!.orgId;

  org.get('/', viewer, async (req, res) => {
    res.json(await orgs.getOrganization(orgId(req)));
  });
  org.patch('/', admin, async (req, res) => {
    const { name } = updateOrgBodySchema.parse(req.body);
    res.json(await orgs.renameOrganization(orgId(req), name, auditContext(req)));
  });

  org.get('/workspaces', viewer, async (req, res) => {
    res.json({ items: await orgs.listWorkspaces(orgId(req)) });
  });
  org.post('/workspaces', admin, async (req, res) => {
    const { name } = createWorkspaceBodySchema.parse(req.body);
    res.status(201).json(await orgs.createWorkspace(orgId(req), name, auditContext(req)));
  });
  org.patch('/workspaces/:workspaceId', admin, async (req, res) => {
    const { name } = updateWorkspaceBodySchema.parse(req.body);
    res.json(
      await orgs.renameWorkspace(
        orgId(req),
        String(req.params.workspaceId),
        name,
        auditContext(req),
      ),
    );
  });
  org.delete('/workspaces/:workspaceId', admin, async (req, res) => {
    await orgs.deleteWorkspace(orgId(req), String(req.params.workspaceId), auditContext(req));
    res.status(204).end();
  });

  org.get('/members', viewer, async (req, res) => {
    res.json({ items: await orgs.listMembers(orgId(req)) });
  });
  org.patch('/members/:userId', admin, async (req, res) => {
    const { role } = updateMemberBodySchema.parse(req.body);
    await orgs.changeMemberRole(orgId(req), String(req.params.userId), role, auditContext(req));
    res.status(204).end();
  });
  org.delete('/members/:userId', viewer, async (req, res) => {
    const actor = { userId: req.auth!.userId, role: req.tenant!.role };
    await orgs.removeMember(orgId(req), String(req.params.userId), actor, auditContext(req));
    res.status(204).end();
  });

  org.get('/invitations', admin, async (req, res) => {
    res.json({ items: await invitations.listPendingInvitations(orgId(req)) });
  });
  org.post('/invitations', admin, requireVerifiedEmail, async (req, res) => {
    const body = createInvitationBodySchema.parse(req.body);
    const invitation = await invitations.createInvitation(
      orgId(req),
      req.auth!.userId,
      body,
      auditContext(req),
      invitationDeps,
    );
    res.status(201).json(invitation);
  });
  org.delete('/invitations/:invitationId', admin, async (req, res) => {
    await invitations.revokeInvitation(
      orgId(req),
      String(req.params.invitationId),
      auditContext(req),
    );
    res.status(204).end();
  });

  org.get('/audit-logs', admin, async (req, res) => {
    res.json(await listOrgAuditLogs(orgId(req), paginationQuerySchema.parse(req.query)));
  });

  return router;
}

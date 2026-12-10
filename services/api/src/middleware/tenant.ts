import type { RequestHandler } from 'express';
import { Types } from 'mongoose';
import { objectIdSchema, roleAtLeast, type OrgRole } from '@flowforge/shared';
import { AppError, MembershipModel } from '@flowforge/server-core';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      /** Set by requireOrgMember: the org from the URL and the caller's role in it. */
      tenant?: { orgId: string; role: OrgRole };
    }
  }
}

/**
 * Tenant boundary for every `/orgs/:orgId/...` route. Non-members get 404 (not 403) so the
 * existence of other organizations is never revealed. Services must still filter every query by
 * `req.tenant.orgId`; this middleware only establishes it.
 */
export const requireOrgMember: RequestHandler = async (req, _res, next) => {
  const orgId = String(req.params.orgId);
  if (!req.auth || !objectIdSchema.safeParse(orgId).success) {
    throw new AppError('NOT_FOUND', 'Organization not found');
  }
  const membership = await MembershipModel.findOne(
    { orgId: new Types.ObjectId(orgId), userId: new Types.ObjectId(req.auth.userId) },
    { role: 1 },
  ).lean();
  if (!membership) throw new AppError('NOT_FOUND', 'Organization not found');
  req.tenant = { orgId, role: membership.role };
  req.log = req.log.child({ orgId });
  next();
};

export function requireRole(minimum: OrgRole): RequestHandler {
  return (req, _res, next) => {
    if (!req.tenant || !roleAtLeast(req.tenant.role, minimum)) {
      throw new AppError('FORBIDDEN', `This action requires the ${minimum} role`);
    }
    next();
  };
}

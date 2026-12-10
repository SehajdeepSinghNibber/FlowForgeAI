import { Types, type ClientSession } from 'mongoose';
import type { OrgRole } from '@flowforge/shared';
import { AppError, MembershipModel, WorkspaceModel } from '@flowforge/server-core';

// Tenancy questions other modules ask. Separate from service.ts so that module can depend on
// feature modules (e.g. "does this workspace still contain workflows?") without an import cycle.

/**
 * Asserts that the workspace belongs to the org and writes to it, so creating something in a
 * workspace and deleting that workspace concurrently conflict instead of leaving an orphan.
 */
export async function lockWorkspace(
  orgId: string,
  workspaceId: string,
  session: ClientSession,
): Promise<void> {
  const result = await WorkspaceModel.updateOne(
    { _id: new Types.ObjectId(workspaceId), orgId: new Types.ObjectId(orgId) },
    { $set: { updatedAt: new Date() } },
    { session },
  );
  if (result.matchedCount === 0) throw new AppError('NOT_FOUND', 'Workspace not found');
}

/** The user's role in the org, or null if they are not a member. */
export async function findMemberRole(orgId: string, userId: string): Promise<OrgRole | null> {
  const membership = await MembershipModel.findOne(
    { orgId: new Types.ObjectId(orgId), userId: new Types.ObjectId(userId) },
    { role: 1 },
  ).lean();
  return membership?.role ?? null;
}

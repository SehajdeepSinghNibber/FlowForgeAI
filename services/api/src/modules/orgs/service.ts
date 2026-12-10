import mongoose, { Types, type ClientSession } from 'mongoose';
import type { MemberDto, OrgDto, OrgRole, WorkspaceDto } from '@flowforge/shared';
import {
  AppError,
  MembershipModel,
  OrganizationModel,
  UserModel,
  WorkspaceModel,
} from '@flowforge/server-core';
import { slugify, uniqueSlug } from '../../lib/slug.js';
import { recordAudit, type AuditContext } from '../audit/service.js';
import { workspaceHasWorkflows } from '../workflows/service.js';

// Every function takes `orgId` from the tenant middleware and includes it in every query filter,
// so an id belonging to another organization is indistinguishable from a missing one (404).

const oid = (id: string) => new Types.ObjectId(id);
const isObjectId = (id: string) => /^[a-f0-9]{24}$/.test(id);

type OrgDoc = { _id: Types.ObjectId; name: string; slug: string; createdAt: Date };
type WorkspaceDoc = OrgDoc & { orgId: Types.ObjectId };

const toOrgDto = (org: OrgDoc): OrgDto => ({
  id: org._id.toString(),
  name: org.name,
  slug: org.slug,
  createdAt: org.createdAt.toISOString(),
});

const toWorkspaceDto = (ws: WorkspaceDoc): WorkspaceDto => ({
  id: ws._id.toString(),
  orgId: ws.orgId.toString(),
  name: ws.name,
  slug: ws.slug,
  createdAt: ws.createdAt.toISOString(),
});

/** Creates the org, makes the creator its admin and adds a default workspace, atomically. */
export async function createOrganization(
  userId: string,
  name: string,
  ctx: AuditContext,
): Promise<OrgDto> {
  return mongoose.connection.transaction(async (session) => {
    const [org] = await OrganizationModel.create(
      [{ name, slug: uniqueSlug(name), createdBy: oid(userId) }],
      {
        session,
      },
    );
    await MembershipModel.create([{ orgId: org!._id, userId: oid(userId), role: 'admin' }], {
      session,
    });
    await WorkspaceModel.create([{ orgId: org!._id, name: 'Default', slug: 'default' }], {
      session,
    });
    await recordAudit(
      ctx,
      {
        action: 'org.created',
        orgId: org!._id.toString(),
        target: { type: 'organization', id: org!._id.toString() },
      },
      session,
    );
    return toOrgDto(org!);
  });
}

export async function getOrganization(orgId: string): Promise<OrgDto> {
  const org = await OrganizationModel.findById(orgId).lean();
  if (!org) throw new AppError('NOT_FOUND', 'Organization not found');
  return toOrgDto(org);
}

export async function renameOrganization(
  orgId: string,
  name: string,
  ctx: AuditContext,
): Promise<OrgDto> {
  const org = await OrganizationModel.findByIdAndUpdate(
    orgId,
    { $set: { name } },
    { returnDocument: 'after' },
  ).lean();
  if (!org) throw new AppError('NOT_FOUND', 'Organization not found');
  await recordAudit(ctx, { action: 'org.updated', orgId, metadata: { name } });
  return toOrgDto(org);
}

// ---------- Workspaces ----------

export async function listWorkspaces(orgId: string): Promise<WorkspaceDto[]> {
  const workspaces = await WorkspaceModel.find({ orgId: oid(orgId) })
    .sort({ createdAt: 1 })
    .lean();
  return workspaces.map(toWorkspaceDto);
}

export async function createWorkspace(
  orgId: string,
  name: string,
  ctx: AuditContext,
): Promise<WorkspaceDto> {
  try {
    const ws = await WorkspaceModel.create({ orgId: oid(orgId), name, slug: slugify(name) });
    await recordAudit(ctx, {
      action: 'workspace.created',
      orgId,
      target: { type: 'workspace', id: ws._id.toString() },
    });
    return toWorkspaceDto(ws);
  } catch (err) {
    if ((err as { code?: number }).code === 11000) {
      throw new AppError('CONFLICT', 'A workspace with this name already exists');
    }
    throw err;
  }
}

export async function renameWorkspace(
  orgId: string,
  workspaceId: string,
  name: string,
  ctx: AuditContext,
): Promise<WorkspaceDto> {
  if (!isObjectId(workspaceId)) throw new AppError('NOT_FOUND', 'Workspace not found');
  const ws = await WorkspaceModel.findOneAndUpdate(
    { _id: oid(workspaceId), orgId: oid(orgId) },
    { $set: { name } },
    { returnDocument: 'after' },
  ).lean();
  if (!ws) throw new AppError('NOT_FOUND', 'Workspace not found');
  await recordAudit(ctx, {
    action: 'workspace.updated',
    orgId,
    target: { type: 'workspace', id: workspaceId },
  });
  return toWorkspaceDto(ws);
}

export async function deleteWorkspace(
  orgId: string,
  workspaceId: string,
  ctx: AuditContext,
): Promise<void> {
  if (!isObjectId(workspaceId)) throw new AppError('NOT_FOUND', 'Workspace not found');
  await mongoose.connection.transaction(async (session) => {
    const ws = await WorkspaceModel.findOne({ _id: oid(workspaceId), orgId: oid(orgId) }, null, {
      session,
    });
    if (!ws) throw new AppError('NOT_FOUND', 'Workspace not found');
    if ((await WorkspaceModel.countDocuments({ orgId: oid(orgId) }, { session })) <= 1) {
      throw new AppError('CONFLICT', 'An organization must keep at least one workspace');
    }
    if (await workspaceHasWorkflows(orgId, workspaceId, session)) {
      throw new AppError('CONFLICT', 'Delete the workflows in this workspace first');
    }
    await ws.deleteOne({ session });
    await bumpOrgVersion(orgId, session);
    await recordAudit(
      ctx,
      { action: 'workspace.deleted', orgId, target: { type: 'workspace', id: workspaceId } },
      session,
    );
  });
}

// ---------- Members ----------

export async function listMembers(orgId: string): Promise<MemberDto[]> {
  const memberships = await MembershipModel.find({ orgId: oid(orgId) })
    .sort({ createdAt: 1 })
    .lean();
  const users = await UserModel.find(
    { _id: { $in: memberships.map((m) => m.userId) } },
    { email: 1, name: 1 },
  ).lean();
  const byId = new Map(users.map((u) => [u._id.toString(), u]));
  return memberships.flatMap((m) => {
    const user = byId.get(m.userId.toString());
    return user
      ? [
          {
            userId: user._id.toString(),
            email: user.email,
            name: user.name,
            role: m.role,
            joinedAt: m.createdAt.toISOString(),
          },
        ]
      : [];
  });
}

/**
 * Touching the org document inside the transaction makes two concurrent membership changes
 * write-conflict, so "at least one admin" cannot be broken by write skew (e.g. two admins
 * demoting each other at the same time).
 */
async function bumpOrgVersion(orgId: string, session: ClientSession) {
  await OrganizationModel.updateOne(
    { _id: oid(orgId) },
    { $inc: { membershipVersion: 1 } },
    { session },
  );
}

async function assertAnotherAdmin(orgId: string, excludingUserId: string, session: ClientSession) {
  const admins = await MembershipModel.countDocuments(
    { orgId: oid(orgId), role: 'admin', userId: { $ne: oid(excludingUserId) } },
    { session },
  );
  if (admins === 0) throw new AppError('CONFLICT', 'An organization must keep at least one admin');
}

export async function changeMemberRole(
  orgId: string,
  targetUserId: string,
  role: OrgRole,
  ctx: AuditContext,
): Promise<void> {
  if (!isObjectId(targetUserId)) throw new AppError('NOT_FOUND', 'Member not found');
  await mongoose.connection.transaction(async (session) => {
    const membership = await MembershipModel.findOne(
      { orgId: oid(orgId), userId: oid(targetUserId) },
      null,
      { session },
    );
    if (!membership) throw new AppError('NOT_FOUND', 'Member not found');
    if (membership.role === role) return;
    await bumpOrgVersion(orgId, session);
    if (membership.role === 'admin') await assertAnotherAdmin(orgId, targetUserId, session);
    const previousRole = membership.role;
    membership.role = role;
    await membership.save({ session });
    await recordAudit(
      ctx,
      {
        action: 'member.role_changed',
        orgId,
        target: { type: 'user', id: targetUserId },
        metadata: { from: previousRole, to: role },
      },
      session,
    );
  });
}

/** Admins may remove anyone; any member may remove themselves (leave). */
export async function removeMember(
  orgId: string,
  targetUserId: string,
  actor: { userId: string; role: OrgRole },
  ctx: AuditContext,
): Promise<void> {
  if (!isObjectId(targetUserId)) throw new AppError('NOT_FOUND', 'Member not found');
  const self = actor.userId === targetUserId;
  if (!self && actor.role !== 'admin')
    throw new AppError('FORBIDDEN', 'This action requires the admin role');
  await mongoose.connection.transaction(async (session) => {
    const membership = await MembershipModel.findOne(
      { orgId: oid(orgId), userId: oid(targetUserId) },
      null,
      { session },
    );
    if (!membership) throw new AppError('NOT_FOUND', 'Member not found');
    await bumpOrgVersion(orgId, session);
    if (membership.role === 'admin') await assertAnotherAdmin(orgId, targetUserId, session);
    await membership.deleteOne({ session });
    await recordAudit(
      ctx,
      {
        action: self ? 'member.left' : 'member.removed',
        orgId,
        target: { type: 'user', id: targetUserId },
      },
      session,
    );
  });
}

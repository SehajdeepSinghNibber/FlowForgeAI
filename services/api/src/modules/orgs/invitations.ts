import mongoose, { Types } from 'mongoose';
import type { InvitationDto, OrgRole } from '@flowforge/shared';
import {
  AppError,
  InvitationModel,
  MembershipModel,
  OrganizationModel,
  UserModel,
  type Logger,
} from '@flowforge/server-core';
import { randomToken, sha256 } from '../../lib/crypto.js';
import { deliver, emails, type Mailer } from '../../lib/mailer.js';
import { recordAudit, type AuditContext } from '../audit/service.js';

const INVITATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const oid = (id: string) => new Types.ObjectId(id);

export interface InvitationDeps {
  mailer: Mailer;
  logger: Logger;
  webOrigin: string;
}

type InvitationDoc = {
  _id: Types.ObjectId;
  email: string;
  role: OrgRole;
  invitedBy: Types.ObjectId;
  expiresAt: Date;
  createdAt: Date;
};

const toDto = (inv: InvitationDoc): InvitationDto => ({
  id: inv._id.toString(),
  email: inv.email,
  role: inv.role,
  invitedBy: inv.invitedBy.toString(),
  expiresAt: inv.expiresAt.toISOString(),
  createdAt: inv.createdAt.toISOString(),
});

const pendingFilter = () => ({ acceptedAt: null, revokedAt: null, expiresAt: { $gt: new Date() } });

/** Creates (or replaces) the pending invitation for an email and sends the single-use link. */
export async function createInvitation(
  orgId: string,
  inviterId: string,
  input: { email: string; role: OrgRole },
  ctx: AuditContext,
  deps: InvitationDeps,
): Promise<InvitationDto> {
  const existingUser = await UserModel.findOne({ email: input.email }, { _id: 1 }).lean();
  if (
    existingUser &&
    (await MembershipModel.exists({ orgId: oid(orgId), userId: existingUser._id }))
  ) {
    throw new AppError('CONFLICT', 'This person is already a member');
  }
  const org = await OrganizationModel.findById(orgId, { name: 1 }).lean();
  if (!org) throw new AppError('NOT_FOUND', 'Organization not found');

  await InvitationModel.updateMany(
    { orgId: oid(orgId), email: input.email, ...pendingFilter() },
    { $set: { revokedAt: new Date() } },
  );
  const token = randomToken();
  const invitation = await InvitationModel.create({
    orgId: oid(orgId),
    email: input.email,
    role: input.role,
    tokenHash: sha256(token),
    invitedBy: oid(inviterId),
    expiresAt: new Date(Date.now() + INVITATION_TTL_MS),
  });
  await recordAudit(ctx, {
    action: 'invitation.created',
    orgId,
    target: { type: 'invitation', id: invitation._id.toString() },
    metadata: { email: input.email, role: input.role },
  });
  void deliver(
    deps.mailer,
    deps.logger,
    emails.invitation(
      input.email,
      org.name,
      input.role,
      `${deps.webOrigin}/invitations/accept?token=${token}`,
    ),
  );
  return toDto(invitation);
}

export async function listPendingInvitations(orgId: string): Promise<InvitationDto[]> {
  const invitations = await InvitationModel.find({ orgId: oid(orgId), ...pendingFilter() })
    .sort({ createdAt: -1 })
    .lean();
  return invitations.map(toDto);
}

export async function revokeInvitation(
  orgId: string,
  invitationId: string,
  ctx: AuditContext,
): Promise<void> {
  if (!/^[a-f0-9]{24}$/.test(invitationId)) throw new AppError('NOT_FOUND', 'Invitation not found');
  const result = await InvitationModel.updateOne(
    { _id: oid(invitationId), orgId: oid(orgId), ...pendingFilter() },
    { $set: { revokedAt: new Date() } },
  );
  if (result.matchedCount === 0) throw new AppError('NOT_FOUND', 'Invitation not found');
  await recordAudit(ctx, {
    action: 'invitation.revoked',
    orgId,
    target: { type: 'invitation', id: invitationId },
  });
}

/**
 * Accepts an invitation for the signed-in user. The invitation email must equal the user's
 * verified email, so a leaked link cannot be used by someone else. Consuming the token and
 * creating the membership happen in one transaction.
 */
export async function acceptInvitation(
  token: string,
  userId: string,
  ctx: AuditContext,
): Promise<{ orgId: string; role: OrgRole }> {
  const user = await UserModel.findById(userId, { email: 1, emailVerifiedAt: 1 }).lean();
  if (!user?.emailVerifiedAt)
    throw new AppError('EMAIL_NOT_VERIFIED', 'Verify your email address to continue');

  return mongoose.connection.transaction(async (session) => {
    const invitation = await InvitationModel.findOne(
      { tokenHash: sha256(token), ...pendingFilter() },
      null,
      { session },
    );
    if (!invitation)
      throw new AppError('INVALID_OR_EXPIRED_TOKEN', 'This invitation is invalid or has expired');
    if (invitation.email !== user.email) {
      throw new AppError('FORBIDDEN', 'This invitation was sent to a different email address');
    }
    const orgId = invitation.orgId.toString();
    if (
      await MembershipModel.exists({ orgId: invitation.orgId, userId: user._id }).session(session)
    ) {
      throw new AppError('CONFLICT', 'You are already a member of this organization');
    }
    invitation.acceptedAt = new Date();
    invitation.acceptedBy = user._id;
    await invitation.save({ session });
    await MembershipModel.create(
      [
        {
          orgId: invitation.orgId,
          userId: user._id,
          role: invitation.role,
          invitedBy: invitation.invitedBy,
        },
      ],
      { session },
    );
    await recordAudit(
      ctx,
      {
        action: 'invitation.accepted',
        orgId,
        target: { type: 'invitation', id: invitation._id.toString() },
        metadata: { role: invitation.role },
      },
      session,
    );
    return { orgId, role: invitation.role };
  });
}

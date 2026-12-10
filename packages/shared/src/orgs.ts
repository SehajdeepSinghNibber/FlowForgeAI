import { z } from 'zod';
import { emailSchema } from './common.js';
import { orgRoleSchema, type OrgRole } from './roles.js';

const nameSchema = z.string().trim().min(2).max(80);

export const createOrgBodySchema = z.strictObject({ name: nameSchema });
export const updateOrgBodySchema = z.strictObject({ name: nameSchema });
export const createWorkspaceBodySchema = z.strictObject({ name: nameSchema });
export const updateWorkspaceBodySchema = z.strictObject({ name: nameSchema });
export const updateMemberBodySchema = z.strictObject({ role: orgRoleSchema });
export const createInvitationBodySchema = z.strictObject({
  email: emailSchema,
  role: orgRoleSchema,
});
export const acceptInvitationBodySchema = z.strictObject({ token: z.string().min(20).max(200) });

export interface OrgDto {
  id: string;
  name: string;
  slug: string;
  createdAt: string;
}
export interface WorkspaceDto {
  id: string;
  orgId: string;
  name: string;
  slug: string;
  createdAt: string;
}
export interface MemberDto {
  userId: string;
  email: string;
  name: string;
  role: OrgRole;
  joinedAt: string;
}
export interface InvitationDto {
  id: string;
  email: string;
  role: OrgRole;
  invitedBy: string;
  expiresAt: string;
  createdAt: string;
}
export interface AuditLogDto {
  id: string;
  action: string;
  actorUserId: string | null;
  target: { type: string; id: string } | null;
  metadata: Record<string, unknown>;
  ip: string | null;
  createdAt: string;
}

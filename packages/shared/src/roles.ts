import { z } from 'zod';

/** Organization roles, lowest privilege first. */
export const ORG_ROLES = ['viewer', 'developer', 'admin'] as const;
export const orgRoleSchema = z.enum(ORG_ROLES);
export type OrgRole = z.infer<typeof orgRoleSchema>;

/** True when `role` grants at least the privileges of `required`. */
export function roleAtLeast(role: OrgRole, required: OrgRole): boolean {
  return ORG_ROLES.indexOf(role) >= ORG_ROLES.indexOf(required);
}

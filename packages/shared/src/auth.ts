import { z } from 'zod';
import { emailSchema } from './common.js';
import type { OrgRole } from './roles.js';

export const PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MAX_LENGTH = 128;
export const passwordSchema = z
  .string()
  .min(PASSWORD_MIN_LENGTH, `must be at least ${PASSWORD_MIN_LENGTH} characters`)
  .max(PASSWORD_MAX_LENGTH, `must be at most ${PASSWORD_MAX_LENGTH} characters`);

export const OAUTH_PROVIDERS = ['google', 'github'] as const;
export const oauthProviderSchema = z.enum(OAUTH_PROVIDERS);
export type OAuthProvider = z.infer<typeof oauthProviderSchema>;

/** Error codes the API appends as `?error=` when redirecting back to the web app after OAuth. */
export const OAUTH_ERROR_CODES = [
  'oauth_cancelled',
  'oauth_failed',
  'oauth_state_invalid',
  'oauth_provider_unavailable',
  'oauth_email_unverified',
  'account_link_required',
  'identity_in_use',
  'account_disabled',
] as const;
export type OAuthErrorCode = (typeof OAUTH_ERROR_CODES)[number];

const tokenSchema = z.string().min(20).max(200);

export const registerBodySchema = z.strictObject({
  email: emailSchema,
  password: passwordSchema,
  name: z.string().trim().min(1).max(100),
});
export const loginBodySchema = z.strictObject({
  email: emailSchema,
  password: z.string().min(1).max(PASSWORD_MAX_LENGTH),
});
export const forgotPasswordBodySchema = z.strictObject({ email: emailSchema });
export const resetPasswordBodySchema = z.strictObject({
  token: tokenSchema,
  password: passwordSchema,
});
export const verifyEmailBodySchema = z.strictObject({ token: tokenSchema });
export const changePasswordBodySchema = z.strictObject({
  /** Required when the account already has a password; omitted to set a first password. */
  currentPassword: z.string().min(1).max(PASSWORD_MAX_LENGTH).optional(),
  newPassword: passwordSchema,
});
export const updateProfileBodySchema = z.strictObject({
  name: z.string().trim().min(1).max(100).optional(),
  avatarUrl: z
    .url({ protocol: /^https$/ })
    .max(2048)
    .nullable()
    .optional(),
});

export type RegisterBody = z.infer<typeof registerBodySchema>;
export type LoginBody = z.infer<typeof loginBodySchema>;
export type ChangePasswordBody = z.infer<typeof changePasswordBodySchema>;
export type UpdateProfileBody = z.infer<typeof updateProfileBodySchema>;

export interface UserDto {
  id: string;
  email: string;
  name: string;
  avatarUrl: string | null;
  emailVerified: boolean;
  hasPassword: boolean;
  createdAt: string;
}

export interface AuthTokenResponse {
  accessToken: string;
  /** Seconds until the access token expires. */
  expiresIn: number;
  user: UserDto;
}

export interface MeResponse {
  user: UserDto;
  identities: { provider: OAuthProvider; email: string | null; linkedAt: string }[];
  memberships: { orgId: string; orgName: string; orgSlug: string; role: OrgRole }[];
}

export interface OAuthProvidersResponse {
  providers: OAuthProvider[];
}

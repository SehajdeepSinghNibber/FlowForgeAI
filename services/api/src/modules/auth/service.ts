import { Types } from 'mongoose';
import type {
  ChangePasswordBody,
  LoginBody,
  MeResponse,
  OAuthProvider,
  RegisterBody,
  UpdateProfileBody,
  UserDto,
} from '@flowforge/shared';
import {
  AppError,
  AuthIdentityModel,
  EmailTokenModel,
  MembershipModel,
  OrganizationModel,
  UserModel,
  type Logger,
  type User,
} from '@flowforge/server-core';
import { randomToken, sha256 } from '../../lib/crypto.js';
import { deliver, emails, type Mailer } from '../../lib/mailer.js';
import { recordAudit, type AuditContext } from '../audit/service.js';
import { hashPassword, verifyPassword } from './passwords.js';
import { createSession, revokeAllSessions, type IssuedSession } from './sessions.js';

const VERIFY_EMAIL_TTL_MS = 24 * 60 * 60 * 1000;
const RESET_PASSWORD_TTL_MS = 30 * 60 * 1000;

export interface AuthServiceDeps {
  mailer: Mailer;
  logger: Logger;
  webOrigin: string;
}

type UserLike = Pick<User, 'email' | 'name' | 'avatarUrl' | 'emailVerifiedAt'> & {
  _id: Types.ObjectId;
  createdAt: Date;
  passwordHash?: string | null;
};

export function toUserDto(user: UserLike, hasPassword: boolean): UserDto {
  return {
    id: user._id.toString(),
    email: user.email,
    name: user.name,
    avatarUrl: user.avatarUrl ?? null,
    emailVerified: Boolean(user.emailVerifiedAt),
    hasPassword,
    createdAt: user.createdAt.toISOString(),
  };
}

async function issueEmailToken(
  userId: Types.ObjectId,
  purpose: 'verify_email' | 'reset_password',
  ttlMs: number,
) {
  // Only the newest link of each kind stays valid.
  await EmailTokenModel.deleteMany({ userId, purpose, usedAt: null });
  const token = randomToken();
  await EmailTokenModel.create({
    userId,
    purpose,
    tokenHash: sha256(token),
    expiresAt: new Date(Date.now() + ttlMs),
  });
  return token;
}

/** Consumes a single-use email token atomically; returns its user id. */
async function consumeEmailToken(token: string, purpose: 'verify_email' | 'reset_password') {
  const record = await EmailTokenModel.findOneAndUpdate(
    { tokenHash: sha256(token), purpose, usedAt: null, expiresAt: { $gt: new Date() } },
    { $set: { usedAt: new Date() } },
  ).lean();
  if (!record)
    throw new AppError('INVALID_OR_EXPIRED_TOKEN', 'This link is invalid or has expired');
  return record.userId;
}

export async function sendVerificationEmail(user: UserLike, deps: AuthServiceDeps): Promise<void> {
  const token = await issueEmailToken(user._id, 'verify_email', VERIFY_EMAIL_TTL_MS);
  const link = `${deps.webOrigin}/verify-email?token=${token}`;
  await deliver(deps.mailer, deps.logger, emails.verifyEmail(user.email, user.name, link));
}

/**
 * Registration never reveals whether an email is taken: the response is identical, and the
 * existing owner receives an "account exists" email instead. The password is hashed in both
 * branches so timing matches too.
 */
export async function register(
  body: RegisterBody,
  ctx: AuditContext,
  deps: AuthServiceDeps,
): Promise<void> {
  const passwordHash = await hashPassword(body.password);
  const existing = await UserModel.findOne({ email: body.email }, { _id: 1 }).lean();
  if (existing) {
    void deliver(
      deps.mailer,
      deps.logger,
      emails.accountExists(
        body.email,
        `${deps.webOrigin}/login`,
        `${deps.webOrigin}/forgot-password`,
      ),
    );
    await recordAudit(ctx, {
      action: 'auth.register_existing_email',
      actorUserId: existing._id.toString(),
    });
    return;
  }

  let user;
  try {
    user = await UserModel.create({ email: body.email, name: body.name, passwordHash });
  } catch (err) {
    if ((err as { code?: number }).code === 11000) return; // concurrent registration of the same email
    throw err;
  }
  await recordAudit(ctx, {
    action: 'user.registered',
    actorUserId: user._id.toString(),
    target: { type: 'user', id: user._id.toString() },
    metadata: { method: 'password' },
  });
  void sendVerificationEmail(user, deps);
}

export interface LoginResult {
  user: UserDto;
  session: IssuedSession;
}

export async function login(body: LoginBody, ctx: AuditContext): Promise<LoginResult> {
  const user = await UserModel.findOne({ email: body.email }).select('+passwordHash');
  const valid = await verifyPassword(user?.passwordHash, body.password);
  if (!user || !valid) {
    await recordAudit(ctx, {
      action: 'auth.login_failed',
      actorUserId: user?._id.toString() ?? null,
      metadata: { email: body.email },
    });
    throw new AppError('UNAUTHENTICATED', 'Invalid email or password');
  }
  if (user.status !== 'active') throw new AppError('FORBIDDEN', 'This account is disabled');

  const session = await createSession(user._id.toString(), ctx);
  user.lastLoginAt = new Date();
  await user.save();
  await recordAudit(ctx, {
    action: 'auth.login_succeeded',
    actorUserId: user._id.toString(),
    metadata: { method: 'password', sessionId: session.sessionId },
  });
  return { user: toUserDto(user, true), session };
}

export async function verifyEmail(token: string, ctx: AuditContext): Promise<void> {
  const userId = await consumeEmailToken(token, 'verify_email');
  await UserModel.updateOne(
    { _id: userId, emailVerifiedAt: null },
    { $set: { emailVerifiedAt: new Date() } },
  );
  await recordAudit(ctx, {
    action: 'user.email_verified',
    actorUserId: userId.toString(),
    target: { type: 'user', id: userId.toString() },
  });
}

export async function resendVerification(userId: string, deps: AuthServiceDeps): Promise<void> {
  const user = await UserModel.findById(userId).lean();
  if (!user || user.emailVerifiedAt) return;
  await sendVerificationEmail(user, deps);
}

/** Always succeeds from the caller's perspective (no account enumeration). */
export async function forgotPassword(
  email: string,
  ctx: AuditContext,
  deps: AuthServiceDeps,
): Promise<void> {
  const user = await UserModel.findOne({ email, status: 'active' }).lean();
  if (!user) return;
  const token = await issueEmailToken(user._id, 'reset_password', RESET_PASSWORD_TTL_MS);
  void deliver(
    deps.mailer,
    deps.logger,
    emails.resetPassword(user.email, `${deps.webOrigin}/reset-password?token=${token}`),
  );
  await recordAudit(ctx, {
    action: 'auth.password_reset_requested',
    actorUserId: user._id.toString(),
  });
}

/** Sets a new password, marks the email verified (the link proved ownership) and signs out everywhere. */
export async function resetPassword(
  token: string,
  password: string,
  ctx: AuditContext,
): Promise<void> {
  const passwordHash = await hashPassword(password);
  const userId = await consumeEmailToken(token, 'reset_password');
  const user = await UserModel.findById(userId);
  if (!user) throw new AppError('INVALID_OR_EXPIRED_TOKEN', 'This link is invalid or has expired');
  user.passwordHash = passwordHash;
  user.emailVerifiedAt ??= new Date();
  await user.save();
  await revokeAllSessions(userId.toString(), 'password_reset');
  await recordAudit(ctx, { action: 'auth.password_reset', actorUserId: userId.toString() });
}

export async function changePassword(
  userId: string,
  currentSessionId: string,
  body: ChangePasswordBody,
  ctx: AuditContext,
): Promise<void> {
  const user = await UserModel.findById(userId).select('+passwordHash');
  if (!user) throw new AppError('UNAUTHENTICATED', 'Authentication required');
  if (user.passwordHash) {
    if (!body.currentPassword || !(await verifyPassword(user.passwordHash, body.currentPassword))) {
      throw new AppError('FORBIDDEN', 'Current password is incorrect');
    }
  }
  const hadPassword = Boolean(user.passwordHash);
  user.passwordHash = await hashPassword(body.newPassword);
  await user.save();
  await revokeAllSessions(userId, 'password_changed', currentSessionId);
  await recordAudit(ctx, { action: hadPassword ? 'auth.password_changed' : 'auth.password_set' });
}

export async function getMe(userId: string): Promise<MeResponse> {
  const user = await UserModel.findById(userId).select('+passwordHash').lean();
  if (!user || user.status !== 'active')
    throw new AppError('UNAUTHENTICATED', 'Authentication required');
  const [identities, memberships] = await Promise.all([
    AuthIdentityModel.find({ userId: user._id }).lean(),
    MembershipModel.find({ userId: user._id }).lean(),
  ]);
  const orgs = await OrganizationModel.find({
    _id: { $in: memberships.map((m) => m.orgId) },
  }).lean();
  const orgById = new Map(orgs.map((org) => [org._id.toString(), org]));
  return {
    user: toUserDto(user, Boolean(user.passwordHash)),
    identities: identities.map((identity) => ({
      provider: identity.provider,
      email: identity.email ?? null,
      linkedAt: identity.createdAt.toISOString(),
    })),
    memberships: memberships.flatMap((m) => {
      const org = orgById.get(m.orgId.toString());
      return org
        ? [{ orgId: org._id.toString(), orgName: org.name, orgSlug: org.slug, role: m.role }]
        : [];
    }),
  };
}

export async function updateProfile(userId: string, body: UpdateProfileBody): Promise<UserDto> {
  const user = await UserModel.findByIdAndUpdate(
    userId,
    { $set: body },
    { returnDocument: 'after' },
  ).select('+passwordHash');
  if (!user) throw new AppError('UNAUTHENTICATED', 'Authentication required');
  return toUserDto(user, Boolean(user.passwordHash));
}

/** Unlinks an OAuth identity unless it is the account's only way to sign in. */
export async function unlinkIdentity(
  userId: string,
  provider: OAuthProvider,
  ctx: AuditContext,
): Promise<void> {
  const uid = new Types.ObjectId(userId);
  const [user, identities] = await Promise.all([
    UserModel.findById(uid).select('+passwordHash').lean(),
    AuthIdentityModel.find({ userId: uid }).lean(),
  ]);
  if (!identities.some((i) => i.provider === provider)) {
    throw new AppError('NOT_FOUND', `No ${provider} account is linked`);
  }
  if (!user?.passwordHash && identities.length <= 1) {
    throw new AppError(
      'CONFLICT',
      'Set a password or link another provider before removing your only sign-in method',
    );
  }
  await AuthIdentityModel.deleteOne({ userId: uid, provider });
  await recordAudit(ctx, { action: 'identity.unlinked', metadata: { provider } });
}

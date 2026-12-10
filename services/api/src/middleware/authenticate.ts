import type { RequestHandler } from 'express';
import { AppError, UserModel } from '@flowforge/server-core';
import type { TokenService } from '../modules/auth/tokens.js';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      /** Set by requireAuth from a valid access token. */
      auth?: { userId: string; sessionId: string };
    }
  }
}

/**
 * Requires `Authorization: Bearer <access JWT>`. Stateless: a revoked session's access token
 * stays valid until it expires (≤ 15 min); refresh is where revocation is enforced.
 */
export function requireAuth(tokens: TokenService): RequestHandler {
  return async (req, _res, next) => {
    const header = req.get('authorization');
    const match = header?.match(/^Bearer ([A-Za-z0-9._-]+)$/);
    if (!match?.[1]) throw new AppError('UNAUTHENTICATED', 'Authentication required');
    req.auth = await tokens.verifyAccess(match[1]);
    req.log = req.log.child({ userId: req.auth.userId });
    next();
  };
}

/** Requires a verified email (creating orgs, inviting, accepting invitations, billing). */
export const requireVerifiedEmail: RequestHandler = async (req, _res, next) => {
  const user = await UserModel.findById(req.auth?.userId, { emailVerifiedAt: 1, status: 1 }).lean();
  if (!user || user.status !== 'active')
    throw new AppError('UNAUTHENTICATED', 'Authentication required');
  if (!user.emailVerifiedAt) {
    throw new AppError('EMAIL_NOT_VERIFIED', 'Verify your email address to continue');
  }
  next();
};

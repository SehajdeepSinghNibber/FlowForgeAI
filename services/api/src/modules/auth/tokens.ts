import { errors, jwtVerify, SignJWT } from 'jose';
import { AppError } from '@flowforge/server-core';

export const ACCESS_TOKEN_TTL_SECONDS = 15 * 60;
const LINK_TOKEN_TTL_SECONDS = 5 * 60;
const ISSUER = 'flowforge-api';
/** Distinct audiences so a token minted for one purpose is rejected for every other. */
const AUDIENCE = { access: 'flowforge-web', link: 'flowforge-oauth-link' } as const;

export interface AccessClaims {
  userId: string;
  sessionId: string;
}

export interface TokenService {
  signAccess(claims: AccessClaims, ttlSeconds?: number): Promise<string>;
  verifyAccess(token: string): Promise<AccessClaims>;
  /** Short-lived token proving "this browser navigation is user X starting an OAuth link". */
  signLink(userId: string): Promise<string>;
  verifyLink(token: string): Promise<string | null>;
}

/** HS256 JWTs signed with JWT_ACCESS_SECRET. */
export function createTokenService(secret: string): TokenService {
  const key = new TextEncoder().encode(secret);

  const sign = (
    subject: string,
    audience: string,
    ttlSeconds: number,
    extra: Record<string, string> = {},
  ) =>
    new SignJWT(extra)
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setSubject(subject)
      .setIssuer(ISSUER)
      .setAudience(audience)
      .setIssuedAt()
      .setExpirationTime(Math.floor(Date.now() / 1000) + ttlSeconds)
      .sign(key);

  const verify = (token: string, audience: string) =>
    jwtVerify(token, key, { issuer: ISSUER, audience, algorithms: ['HS256'] });

  return {
    signAccess: ({ userId, sessionId }, ttlSeconds = ACCESS_TOKEN_TTL_SECONDS) =>
      sign(userId, AUDIENCE.access, ttlSeconds, { sid: sessionId }),

    async verifyAccess(token) {
      try {
        const { payload } = await verify(token, AUDIENCE.access);
        if (typeof payload.sub !== 'string' || typeof payload.sid !== 'string') {
          throw new AppError('UNAUTHENTICATED', 'Invalid access token');
        }
        return { userId: payload.sub, sessionId: payload.sid };
      } catch (err) {
        if (err instanceof errors.JWTExpired) {
          throw new AppError('TOKEN_EXPIRED', 'Access token expired');
        }
        if (err instanceof AppError) throw err;
        throw new AppError('UNAUTHENTICATED', 'Invalid access token');
      }
    },

    signLink: (userId) => sign(userId, AUDIENCE.link, LINK_TOKEN_TTL_SECONDS),

    async verifyLink(token) {
      try {
        const { payload } = await verify(token, AUDIENCE.link);
        return typeof payload.sub === 'string' ? payload.sub : null;
      } catch {
        return null;
      }
    },
  };
}

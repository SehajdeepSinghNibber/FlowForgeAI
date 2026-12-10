import type { CookieOptions, Response } from 'express';
import { Types } from 'mongoose';
import { API_BASE_PATH } from '@flowforge/shared';
import { SessionModel } from '@flowforge/server-core';
import { randomToken, sha256 } from '../../lib/crypto.js';

export const REFRESH_COOKIE = 'ff_refresh';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** Two tabs refreshing at once: the loser presents the just-rotated token within this window. */
const ROTATION_GRACE_MS = 10_000;
const MAX_PREVIOUS_HASHES = 50;

export interface SessionMeta {
  ip: string | null;
  userAgent: string | null;
}

export interface IssuedSession {
  sessionId: string;
  refreshToken: string;
  expiresAt: Date;
}

export async function createSession(userId: string, meta: SessionMeta): Promise<IssuedSession> {
  const refreshToken = randomToken();
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS);
  const session = await SessionModel.create({
    userId: new Types.ObjectId(userId),
    currentTokenHash: sha256(refreshToken),
    expiresAt,
    ip: meta.ip,
    userAgent: meta.userAgent,
  });
  return { sessionId: session._id.toString(), refreshToken, expiresAt };
}

export type RotationResult =
  | ({ status: 'rotated'; userId: string } & IssuedSession)
  /** Presented token is a previous one of a live family: likely theft. The family is revoked. */
  | { status: 'reused'; userId: string; sessionId: string }
  /** Concurrent refresh in another tab; the client already holds the newer cookie. */
  | { status: 'race' }
  | { status: 'invalid' };

/**
 * Atomically swaps the current refresh token for a new one. The conditional update on
 * `currentTokenHash` guarantees a token can be exchanged exactly once.
 */
export async function rotateSession(refreshToken: string): Promise<RotationResult> {
  const presentedHash = sha256(refreshToken);
  const nextToken = randomToken();
  const now = new Date();

  const rotated = await SessionModel.findOneAndUpdate(
    { currentTokenHash: presentedHash, revokedAt: null, expiresAt: { $gt: now } },
    {
      $set: { currentTokenHash: sha256(nextToken), rotatedAt: now },
      $push: { previousTokenHashes: { $each: [presentedHash], $slice: -MAX_PREVIOUS_HASHES } },
    },
    { returnDocument: 'after' },
  ).lean();
  if (rotated) {
    return {
      status: 'rotated',
      userId: rotated.userId.toString(),
      sessionId: rotated._id.toString(),
      refreshToken: nextToken,
      expiresAt: rotated.expiresAt,
    };
  }

  const family = await SessionModel.findOne({ previousTokenHashes: presentedHash }).lean();
  if (!family || family.revokedAt || family.expiresAt <= now) return { status: 'invalid' };

  const justRotated =
    family.previousTokenHashes.at(-1) === presentedHash &&
    family.rotatedAt != null &&
    now.getTime() - family.rotatedAt.getTime() < ROTATION_GRACE_MS;
  if (justRotated) return { status: 'race' };

  await SessionModel.updateOne(
    { _id: family._id },
    { $set: { revokedAt: now, revokedReason: 'refresh_token_reuse' } },
  );
  return { status: 'reused', userId: family.userId.toString(), sessionId: family._id.toString() };
}

/** Revokes the session owning this refresh token; returns its user id if one was revoked. */
export async function revokeSessionByToken(refreshToken: string): Promise<string | null> {
  const session = await SessionModel.findOneAndUpdate(
    { currentTokenHash: sha256(refreshToken), revokedAt: null },
    { $set: { revokedAt: new Date(), revokedReason: 'logout' } },
  ).lean();
  return session?.userId.toString() ?? null;
}

export async function revokeAllSessions(
  userId: string,
  reason: string,
  exceptSessionId?: string,
): Promise<void> {
  await SessionModel.updateMany(
    {
      userId: new Types.ObjectId(userId),
      revokedAt: null,
      ...(exceptSessionId && { _id: { $ne: new Types.ObjectId(exceptSessionId) } }),
    },
    { $set: { revokedAt: new Date(), revokedReason: reason } },
  );
}

export function refreshCookieOptions(secure: boolean, expires?: Date): CookieOptions {
  return {
    httpOnly: true,
    secure,
    sameSite: 'lax',
    path: `${API_BASE_PATH}/auth`,
    ...(expires && { expires }),
  };
}

export function setRefreshCookie(res: Response, secure: boolean, session: IssuedSession): void {
  res.cookie(REFRESH_COOKIE, session.refreshToken, refreshCookieOptions(secure, session.expiresAt));
}

export function clearRefreshCookie(res: Response, secure: boolean): void {
  res.clearCookie(REFRESH_COOKIE, refreshCookieOptions(secure));
}

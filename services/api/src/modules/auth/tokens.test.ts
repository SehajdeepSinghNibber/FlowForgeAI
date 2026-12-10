import { SignJWT } from 'jose';
import { describe, expect, it } from 'vitest';
import { AppError } from '@flowforge/server-core';
import { createTokenService } from './tokens.js';

const tokens = createTokenService('unit-test-secret-that-is-long-enough!!');
const claims = { userId: '64b7f0c2a1b2c3d4e5f60718', sessionId: '64b7f0c2a1b2c3d4e5f60719' };

describe('access tokens', () => {
  it('round-trips user and session ids', async () => {
    const token = await tokens.signAccess(claims);
    await expect(tokens.verifyAccess(token)).resolves.toEqual(claims);
  });

  it('reports expiry as TOKEN_EXPIRED so clients know to refresh', async () => {
    const token = await tokens.signAccess(claims, -10);
    await expect(tokens.verifyAccess(token)).rejects.toMatchObject({
      code: 'TOKEN_EXPIRED',
      status: 401,
    });
  });

  it('rejects tokens signed with another secret', async () => {
    const other = createTokenService('another-secret-that-is-also-long-enough');
    const token = await other.signAccess(claims);
    await expect(tokens.verifyAccess(token)).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
  });

  it('rejects alg=none and tampered payloads', async () => {
    const token = await tokens.signAccess(claims);
    const [header, , signature] = token.split('.');
    const forgedPayload = Buffer.from(JSON.stringify({ sub: 'attacker', sid: 'x' })).toString(
      'base64url',
    );
    await expect(
      tokens.verifyAccess(`${header}.${forgedPayload}.${signature}`),
    ).rejects.toBeInstanceOf(AppError);
    const none = `${Buffer.from('{"alg":"none"}').toString('base64url')}.${forgedPayload}.`;
    await expect(tokens.verifyAccess(none)).rejects.toBeInstanceOf(AppError);
  });

  it('does not accept a link token as an access token (audience separation)', async () => {
    const link = await tokens.signLink(claims.userId);
    await expect(tokens.verifyAccess(link)).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    await expect(tokens.verifyLink(link)).resolves.toBe(claims.userId);
    await expect(tokens.verifyLink(await tokens.signAccess(claims))).resolves.toBeNull();
  });

  it('rejects tokens from another issuer', async () => {
    const key = new TextEncoder().encode('unit-test-secret-that-is-long-enough!!');
    const foreign = await new SignJWT({ sid: claims.sessionId })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(claims.userId)
      .setIssuer('someone-else')
      .setAudience('flowforge-web')
      .setExpirationTime('5m')
      .sign(key);
    await expect(tokens.verifyAccess(foreign)).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
  });
});

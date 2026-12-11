// Email/password authentication against real MongoDB (replica set) and Redis.
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuditLogModel, SessionModel, UserModel } from '@flowforge/server-core';
import {
  TEST_CONFIG,
  buildApp,
  createUser,
  refreshCookieFrom,
  startIntegration,
  tokenFromMail,
  waitForMail,
  WEB_ORIGIN,
} from '../../test/helpers.js';
import { createTokenService } from './tokens.js';

let infra: Awaited<ReturnType<typeof startIntegration>>;
let app: ReturnType<typeof buildApp>['app'];
let mails: ReturnType<typeof buildApp>['mails'];

beforeAll(async () => {
  infra = await startIntegration('flowforge_test_auth');
  ({ app, mails } = buildApp({ redis: infra.redis }));
});
afterAll(async () => infra.stop());

describe('registration', () => {
  it('creates an unverified user with an Argon2id hash and emails a verification link', async () => {
    const res = await request(app)
      .post('/api/v1/auth/register')
      .send({ email: 'New.User@Example.com', password: 'a very long password', name: 'New User' });
    expect(res.status).toBe(202);
    expect(res.body).toEqual({ status: 'verification_sent' });

    const user = await UserModel.findOne({ email: 'new.user@example.com' })
      .select('+passwordHash')
      .lean();
    expect(user?.emailVerifiedAt).toBeNull();
    expect(user?.passwordHash).toMatch(/^\$argon2id\$/);
    const mail = await waitForMail(mails, 'new.user@example.com', 'Verify');
    expect(mail.text).toContain(`${WEB_ORIGIN}/verify-email?token=`);
  });

  it('does not reveal that an email is taken; the owner gets an "account exists" email', async () => {
    const res = await request(app)
      .post('/api/v1/auth/register')
      .send({ email: 'new.user@example.com', password: 'another long password', name: 'Imposter' });
    expect(res.status).toBe(202);
    expect(res.body).toEqual({ status: 'verification_sent' });
    await waitForMail(mails, 'new.user@example.com', 'tried to register');
    expect(await UserModel.countDocuments({ email: 'new.user@example.com' })).toBe(1);
  });

  it('validates input strictly', async () => {
    const res = await request(app)
      .post('/api/v1/auth/register')
      .send({ email: 'not-an-email', password: 'short', name: '', role: 'admin' });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_FAILED');
    const paths = res.body.error.details.map((d: { path: string }) => d.path);
    expect(paths).toEqual(expect.arrayContaining(['email', 'password', 'name']));
  });
});

describe('email verification', () => {
  it('verifies once; the link cannot be reused', async () => {
    await request(app)
      .post('/api/v1/auth/register')
      .send({ email: 'verify@example.com', password: 'a very long password', name: 'V' })
      .expect(202);
    const token = tokenFromMail(await waitForMail(mails, 'verify@example.com', 'Verify'));
    await request(app).post('/api/v1/auth/verify-email').send({ token }).expect(204);
    const user = await UserModel.findOne({ email: 'verify@example.com' }).lean();
    expect(user?.emailVerifiedAt).toBeInstanceOf(Date);

    const reuse = await request(app).post('/api/v1/auth/verify-email').send({ token });
    expect(reuse.status).toBe(400);
    expect(reuse.body.error.code).toBe('INVALID_OR_EXPIRED_TOKEN');
  });
});

describe('login', () => {
  it('returns an access token and sets a hardened refresh cookie', async () => {
    const user = await createUser(app, mails);
    const res = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: user.email, password: user.password });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      expiresIn: 900,
      user: { email: user.email, emailVerified: true, hasPassword: true },
    });
    expect(res.body.user.passwordHash).toBeUndefined();

    const cookie = refreshCookieFrom(res)!;
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=Lax/i);
    expect(cookie).toMatch(/Path=\/api\/v1\/auth/);
    expect(cookie).toMatch(/Expires=/);
  });

  it('gives the same generic error for a wrong password and an unknown email', async () => {
    const user = await createUser(app, mails);
    const wrong = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: user.email, password: 'wrong password!' });
    const unknown = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'nobody@example.com', password: 'wrong password!' });
    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(wrong.body.error.message).toBe(unknown.body.error.message);
    expect(
      await AuditLogModel.countDocuments({ action: 'auth.login_failed' }),
    ).toBeGreaterThanOrEqual(2);
  });

  it('allows login before email verification, but verified-only actions are refused', async () => {
    const user = await createUser(app, mails, { verify: false });
    const res = await request(app).post('/api/v1/orgs').set(user.auth).send({ name: 'Acme' });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('EMAIL_NOT_VERIFIED');
  });
});

describe('access tokens', () => {
  it('protects /me and distinguishes missing, invalid and expired tokens', async () => {
    const user = await createUser(app, mails);
    await request(app).get('/api/v1/me').expect(401);
    const invalid = await request(app).get('/api/v1/me').set('Authorization', 'Bearer not.a.jwt');
    expect(invalid.body.error.code).toBe('UNAUTHENTICATED');

    const session = await SessionModel.findOne({ userId: user.id }).lean();
    const expired = await createTokenService('test-access-secret-which-is-long-enough').signAccess(
      { userId: user.id, sessionId: session!._id.toString() },
      -5,
    );
    const res = await request(app).get('/api/v1/me').set('Authorization', `Bearer ${expired}`);
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('TOKEN_EXPIRED');

    const me = await request(app).get('/api/v1/me').set(user.auth).expect(200);
    expect(me.body.user.email).toBe(user.email);
  });
});

describe('refresh token rotation', () => {
  async function loginCookie(email: string, password: string) {
    const res = await request(app).post('/api/v1/auth/login').send({ email, password }).expect(200);
    return refreshCookieFrom(res)!.split(';')[0]!;
  }

  it('rotates on every use and detects reuse of an old token by revoking the session', async () => {
    const user = await createUser(app, mails);
    const first = await loginCookie(user.email, user.password);

    const rotated = await request(app)
      .post('/api/v1/auth/refresh')
      .set('Cookie', first)
      .set('Origin', WEB_ORIGIN);
    expect(rotated.status).toBe(200);
    expect(rotated.body.accessToken).toEqual(expect.any(String));
    const second = refreshCookieFrom(rotated)!.split(';')[0]!;
    expect(second).not.toBe(first);

    // Make the first rotation older than the concurrent-tab grace window.
    await SessionModel.updateMany(
      { userId: user.id },
      { $set: { rotatedAt: new Date(Date.now() - 60_000) } },
    );
    const replay = await request(app).post('/api/v1/auth/refresh').set('Cookie', first);
    expect(replay.status).toBe(401);
    expect(refreshCookieFrom(replay)).toMatch(/ff_refresh=;/);

    // The whole family is revoked: the legitimate newer token no longer works either.
    const afterTheft = await request(app).post('/api/v1/auth/refresh').set('Cookie', second);
    expect(afterTheft.status).toBe(401);
    expect(
      await AuditLogModel.exists({ action: 'auth.refresh_token_reuse', actorUserId: user.id }),
    ).toBeTruthy();
  });

  it('tolerates a concurrent refresh from another tab without revoking the session', async () => {
    const user = await createUser(app, mails);
    const first = await loginCookie(user.email, user.password);
    const ok = await request(app).post('/api/v1/auth/refresh').set('Cookie', first).expect(200);
    const second = refreshCookieFrom(ok)!.split(';')[0]!;

    const loser = await request(app).post('/api/v1/auth/refresh').set('Cookie', first);
    expect(loser.status).toBe(401);
    expect(refreshCookieFrom(loser)).toBeUndefined(); // the newer cookie in the browser is left alone
    await request(app).post('/api/v1/auth/refresh').set('Cookie', second).expect(200);
  });

  it('only one of many simultaneous refreshes with the same token succeeds', async () => {
    const user = await createUser(app, mails);
    const cookie = await loginCookie(user.email, user.password);
    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        request(app).post('/api/v1/auth/refresh').set('Cookie', cookie),
      ),
    );
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
  });

  it('rejects refresh from a foreign origin (CSRF) and without a cookie', async () => {
    const user = await createUser(app, mails);
    const cookie = await loginCookie(user.email, user.password);
    const csrf = await request(app)
      .post('/api/v1/auth/refresh')
      .set('Cookie', cookie)
      .set('Origin', 'https://evil.example');
    expect(csrf.status).toBe(403);
    await request(app).post('/api/v1/auth/refresh').expect(401);
  });
});

describe('logout', () => {
  it('revokes the current session and clears the cookie', async () => {
    const user = await createUser(app, mails);
    const login = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: user.email, password: user.password });
    const cookie = refreshCookieFrom(login)!.split(';')[0]!;
    const res = await request(app).post('/api/v1/auth/logout').set('Cookie', cookie).expect(204);
    expect(refreshCookieFrom(res)).toMatch(/ff_refresh=;/);
    await request(app).post('/api/v1/auth/refresh').set('Cookie', cookie).expect(401);
  });

  it('logout-all revokes every session of the user', async () => {
    const user = await createUser(app, mails);
    const a = refreshCookieFrom(
      await request(app)
        .post('/api/v1/auth/login')
        .send({ email: user.email, password: user.password }),
    )!.split(';')[0]!;
    await request(app).post('/api/v1/auth/logout-all').set(user.auth).expect(204);
    await request(app).post('/api/v1/auth/refresh').set('Cookie', a).expect(401);
    expect(await SessionModel.countDocuments({ userId: user.id, revokedAt: null })).toBe(0);
  });
});

describe('password reset', () => {
  it('answers 204 for unknown emails without sending anything', async () => {
    const before = mails.length;
    await request(app)
      .post('/api/v1/auth/password/forgot')
      .send({ email: 'ghost@example.com' })
      .expect(204);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(mails.length).toBe(before);
  });

  it('resets with a single-use link, signs out all sessions and invalidates the old password', async () => {
    const user = await createUser(app, mails);
    const cookie = refreshCookieFrom(
      await request(app)
        .post('/api/v1/auth/login')
        .send({ email: user.email, password: user.password }),
    )!.split(';')[0]!;

    await request(app).post('/api/v1/auth/password/forgot').send({ email: user.email }).expect(204);
    const token = tokenFromMail(await waitForMail(mails, user.email, 'Reset'));
    await request(app)
      .post('/api/v1/auth/password/reset')
      .send({ token, password: 'a brand new password' })
      .expect(204);

    await request(app)
      .post('/api/v1/auth/password/reset')
      .send({ token, password: 'yet another password' })
      .expect(400);
    await request(app).post('/api/v1/auth/refresh').set('Cookie', cookie).expect(401);
    await request(app)
      .post('/api/v1/auth/login')
      .send({ email: user.email, password: user.password })
      .expect(401);
    await request(app)
      .post('/api/v1/auth/login')
      .send({ email: user.email, password: 'a brand new password' })
      .expect(200);
  });
});

describe('change password', () => {
  it('requires the current password and keeps only the current session', async () => {
    const user = await createUser(app, mails);
    const other = refreshCookieFrom(
      await request(app)
        .post('/api/v1/auth/login')
        .send({ email: user.email, password: user.password }),
    )!.split(';')[0]!;

    await request(app)
      .post('/api/v1/me/password')
      .set(user.auth)
      .send({ currentPassword: 'wrong password', newPassword: 'a different long password' })
      .expect(403);
    await request(app)
      .post('/api/v1/me/password')
      .set(user.auth)
      .send({ currentPassword: user.password, newPassword: 'a different long password' })
      .expect(204);
    await request(app).post('/api/v1/auth/refresh').set('Cookie', other).expect(401);
  });
});

describe('rate limiting', () => {
  it('limits login attempts per IP and email with the standard 429 envelope', async () => {
    const limited = buildApp({
      redis: infra.redis,
      config: {
        rateLimits: {
          ...TEST_CONFIG.rateLimits!,
          global: { limit: 1000, windowMs: 60_000 },
          auth: { limit: 1000, windowMs: 60_000 },
          login: { limit: 3, windowMs: 60_000 },
          refresh: { limit: 1000, windowMs: 60_000 },
          oauth: { limit: 1000, windowMs: 60_000 },
        },
      },
    }).app;
    const attempt = (email: string) =>
      request(limited).post('/api/v1/auth/login').send({ email, password: 'wrong password!' });
    for (let i = 0; i < 3; i++) expect((await attempt('target@example.com')).status).toBe(401);
    const blocked = await attempt('target@example.com');
    expect(blocked.status).toBe(429);
    expect(blocked.body.error.code).toBe('RATE_LIMITED');
    expect(blocked.headers['ratelimit-policy']).toBeDefined();
    // Another email from the same IP is still allowed.
    expect((await attempt('other@example.com')).status).toBe(401);
  });
});

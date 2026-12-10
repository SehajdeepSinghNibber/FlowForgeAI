// OAuth login/linking through the real Passport strategies. Only the provider's HTTP calls
// (authorization-code exchange and profile fetch) are replaced; state, PKCE, callback handling,
// linking policy and sessions run for real against MongoDB and Redis.
import { createHash } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AuthIdentityModel, UserModel } from '@flowforge/server-core';
import type { OAuthProvider } from '@flowforge/shared';
import {
  buildApp,
  createUser,
  refreshCookieFrom,
  startIntegration,
  TEST_CONFIG,
  WEB_ORIGIN,
} from '../../test/helpers.js';
import { createOAuth } from './oauth.js';

let infra: Awaited<ReturnType<typeof startIntegration>>;
const oauth = createOAuth(TEST_CONFIG);
let app: ReturnType<typeof buildApp>['app'];
let mails: ReturnType<typeof buildApp>['mails'];

interface ProviderStub {
  exchangeCalls: { code: string; params: Record<string, string> }[];
}
const stubs: Record<OAuthProvider, ProviderStub> = {
  google: { exchangeCalls: [] },
  github: { exchangeCalls: [] },
};

type FakeProfile = { id: string; displayName?: string; username?: string; emails?: object[] };

/** Replaces the provider's network calls on the real strategy instance. */
function stubProvider(provider: OAuthProvider, profile: FakeProfile | 'exchange_error') {
  const strategy = oauth.strategies[provider] as unknown as {
    _oauth2: { getOAuthAccessToken: (...args: unknown[]) => void };
    userProfile: (token: string, done: (err: unknown, profile?: unknown) => void) => void;
  };
  strategy._oauth2.getOAuthAccessToken = (code, params, callback) => {
    stubs[provider].exchangeCalls.push({
      code: code as string,
      params: params as Record<string, string>,
    });
    const cb = callback as (
      err: unknown,
      access?: string,
      refresh?: string,
      results?: object,
    ) => void;
    if (profile === 'exchange_error')
      cb({ statusCode: 400, data: '{"error":"bad_verification_code"}' });
    else cb(null, 'provider-access-token', 'provider-refresh-token', {});
  };
  strategy.userProfile = (_token, done) =>
    done(null, { provider, photos: [], ...(profile as object) });
}

const googleProfile = (id: string, email: string, verified = true): FakeProfile => ({
  id,
  displayName: 'Grace Hopper',
  emails: [{ value: email, verified }],
});
const githubProfile = (id: string, email: string, verified = true): FakeProfile => ({
  id,
  username: 'octo',
  emails: [{ value: email, primary: true, verified }],
});

type Agent = ReturnType<typeof request.agent>;

async function start(agent: Agent, provider: OAuthProvider, query = '') {
  const res = await agent.get(`/api/v1/auth/oauth/${provider}/start${query}`);
  expect(res.status).toBe(302);
  const location = new URL(res.headers.location as string);
  return { res, location, state: location.searchParams.get('state')! };
}

function callback(agent: Agent, provider: OAuthProvider, state: string, extra = '') {
  return agent.get(
    `/api/v1/auth/oauth/${provider}/callback?code=auth-code&state=${encodeURIComponent(state)}${extra}`,
  );
}

function expectErrorRedirect(res: request.Response, code: string, page = '/login') {
  expect(res.status).toBe(303);
  expect(res.headers.location).toBe(`${WEB_ORIGIN}${page}?error=${code}`);
}

beforeAll(async () => {
  infra = await startIntegration('flowforge_test_oauth');
  ({ app, mails } = buildApp({ redis: infra.redis, oauth }));
});
afterAll(async () => infra.stop());
beforeEach(() => {
  stubs.google.exchangeCalls = [];
  stubs.github.exchangeCalls = [];
});

describe('starting the flow', () => {
  it('Google: redirects with state, PKCE S256 and the configured callback; state lives in a signed httpOnly cookie', async () => {
    const { res, location } = await start(request.agent(app), 'google');
    expect(location.origin).toBe('https://accounts.google.com');
    expect(location.searchParams.get('client_id')).toBe('google-client-id');
    expect(location.searchParams.get('redirect_uri')).toBe(
      `${WEB_ORIGIN}/api/v1/auth/oauth/google/callback`,
    );
    expect(location.searchParams.get('scope')).toBe('openid email profile');
    expect(location.searchParams.get('code_challenge_method')).toBe('S256');
    expect(location.searchParams.get('state')).toMatch(/^[A-Za-z0-9_-]{43}$/);

    const cookie = ([] as string[])
      .concat(res.headers['set-cookie'] ?? [])
      .find((c) => c.startsWith('ff_oauth='))!;
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=Lax/i);
    expect(cookie).toMatch(/Path=\/api\/v1\/auth\/oauth/);
    expect(decodeURIComponent(cookie)).toMatch(/^ff_oauth=s:/); // signed
  });

  it('GitHub: redirects with state and email scope', async () => {
    const { location } = await start(request.agent(app), 'github');
    expect(location.origin).toBe('https://github.com');
    expect(location.searchParams.get('scope')).toBe('read:user,user:email');
    expect(location.searchParams.get('state')).toBeTruthy();
  });

  it('lists and starts only configured providers', async () => {
    const { app: bare } = buildApp({ config: { oauth: {} } });
    expect((await request(bare).get('/api/v1/auth/oauth/providers')).body).toEqual({
      providers: [],
    });
    expectErrorRedirect(
      await request(bare).get('/api/v1/auth/oauth/google/start'),
      'oauth_provider_unavailable',
    );
    expect((await request(app).get('/api/v1/auth/oauth/providers')).body).toEqual({
      providers: ['google', 'github'],
    });
  });
});

describe('callback: sign-up and sign-in', () => {
  it('creates a verified user, sends the PKCE verifier, sets a session and returns to the web app', async () => {
    stubProvider('google', googleProfile('g-100', 'Grace@Example.com'));
    const agent = request.agent(app);
    const { location, state } = await start(agent, 'google', '?returnTo=%2Fworkflows');
    const res = await callback(agent, 'google', state);

    expect(res.status).toBe(303);
    expect(res.headers.location).toBe(`${WEB_ORIGIN}/auth/callback?returnTo=%2Fworkflows`);
    expect(refreshCookieFrom(res)).toMatch(/HttpOnly/i);

    const verifier = stubs.google.exchangeCalls[0]!.params.code_verifier!;
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    expect(challenge).toBe(location.searchParams.get('code_challenge'));

    const user = await UserModel.findOne({ email: 'grace@example.com' }).lean();
    expect(user?.emailVerifiedAt).toBeInstanceOf(Date);
    expect(await AuthIdentityModel.countDocuments({ userId: user!._id, provider: 'google' })).toBe(
      1,
    );

    // The SPA exchanges the refresh cookie for an access token.
    const refreshed = await agent
      .post('/api/v1/auth/refresh')
      .set('Origin', WEB_ORIGIN)
      .expect(200);
    expect(refreshed.body.user).toMatchObject({ email: 'grace@example.com', hasPassword: false });
  });

  it('signs a returning identity into the same account', async () => {
    stubProvider('google', googleProfile('g-100', 'grace@example.com'));
    const agent = request.agent(app);
    const { state } = await start(agent, 'google');
    expect((await callback(agent, 'google', state)).status).toBe(303);
    expect(await UserModel.countDocuments({ email: 'grace@example.com' })).toBe(1);
  });

  it('never follows an external returnTo (open redirect)', async () => {
    stubProvider('google', googleProfile('g-100', 'grace@example.com'));
    const agent = request.agent(app);
    const { state } = await start(agent, 'google', '?returnTo=https%3A%2F%2Fevil.example');
    const res = await callback(agent, 'google', state);
    expect(res.headers.location).toBe(`${WEB_ORIGIN}/auth/callback?returnTo=%2F`);
  });
});

describe('callback: state and CSRF protection', () => {
  it('rejects a mismatched state without contacting the provider', async () => {
    stubProvider('google', googleProfile('g-200', 'mallory@example.com'));
    const agent = request.agent(app);
    await start(agent, 'google');
    expectErrorRedirect(
      await callback(agent, 'google', 'attacker-chosen-state'),
      'oauth_state_invalid',
    );
    expect(stubs.google.exchangeCalls).toHaveLength(0);
    expect(await UserModel.exists({ email: 'mallory@example.com' })).toBeNull();
  });

  it('rejects a callback with no state cookie (login CSRF)', async () => {
    expectErrorRedirect(
      await callback(request.agent(app), 'google', 'some-state'),
      'oauth_state_invalid',
    );
  });

  it('rejects a tampered state cookie', async () => {
    const { res, state } = await start(request.agent(app), 'google');
    const cookie = ([] as string[])
      .concat(res.headers['set-cookie'] ?? [])
      .find((c) => c.startsWith('ff_oauth='))!;
    const tampered = cookie.split(';')[0]!.replace(/.$/, (ch) => (ch === 'A' ? 'B' : 'A'));
    const cb = await request(app)
      .get(`/api/v1/auth/oauth/google/callback?code=x&state=${encodeURIComponent(state)}`)
      .set('Cookie', tampered);
    expectErrorRedirect(cb, 'oauth_state_invalid');
  });

  it('state is single-use: replaying a completed callback fails', async () => {
    stubProvider('github', githubProfile('gh-1', 'replay@example.com'));
    const agent = request.agent(app);
    const { state } = await start(agent, 'github');
    expect((await callback(agent, 'github', state)).headers.location).toContain('/auth/callback');
    expectErrorRedirect(await callback(agent, 'github', state), 'oauth_state_invalid');
  });

  it('rejects state issued for a different provider', async () => {
    const agent = request.agent(app);
    const { state } = await start(agent, 'google');
    expectErrorRedirect(await callback(agent, 'github', state), 'oauth_state_invalid');
  });
});

describe('callback: provider outcomes', () => {
  it('maps a cancelled consent screen to oauth_cancelled and clears the state cookie', async () => {
    const agent = request.agent(app);
    const { state } = await start(agent, 'google');
    const res = await agent.get(
      `/api/v1/auth/oauth/google/callback?error=access_denied&state=${state}`,
    );
    expectErrorRedirect(res, 'oauth_cancelled');
    expect(([] as string[]).concat(res.headers['set-cookie'] ?? []).join()).toMatch(/ff_oauth=;/);
  });

  it('maps other provider errors and failed code exchange to oauth_failed', async () => {
    expectErrorRedirect(
      await request(app).get('/api/v1/auth/oauth/github/callback?error=server_error&state=x'),
      'oauth_failed',
    );
    stubProvider('github', 'exchange_error');
    const agent = request.agent(app);
    const { state } = await start(agent, 'github');
    expectErrorRedirect(await callback(agent, 'github', state), 'oauth_failed');
  });

  it('refuses sign-up when the provider email is not verified', async () => {
    stubProvider('github', githubProfile('gh-unverified', 'unverified@example.com', false));
    const agent = request.agent(app);
    const { state } = await start(agent, 'github');
    expectErrorRedirect(await callback(agent, 'github', state), 'oauth_email_unverified');
    expect(await UserModel.exists({ email: 'unverified@example.com' })).toBeNull();
  });
});

describe('account linking (takeover prevention)', () => {
  it('does NOT attach an OAuth identity to an existing account just because the email matches', async () => {
    const victim = await createUser(app, mails);
    stubProvider('google', googleProfile('g-attacker', victim.email));
    const agent = request.agent(app);
    const { state } = await start(agent, 'google');
    const res = await callback(agent, 'google', state);

    expectErrorRedirect(res, 'account_link_required');
    expect(refreshCookieFrom(res)).toBeUndefined();
    expect(await AuthIdentityModel.countDocuments({ userId: victim.id })).toBe(0);
  });

  it('links a provider only from an authenticated session, then that identity signs into the same account', async () => {
    const user = await createUser(app, mails);
    const link = await request(app)
      .post('/api/v1/auth/oauth/github/link')
      .set(user.auth)
      .expect(200);
    const startUrl = new URL(link.body.url as string);
    expect(startUrl.searchParams.get('intent')).toBe('link');

    stubProvider('github', githubProfile('gh-link-1', 'different-email@example.com'));
    const agent = request.agent(app);
    const { state } = await start(agent, 'github', startUrl.search);
    const res = await callback(agent, 'github', state);
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe(`${WEB_ORIGIN}/settings/account?linked=github`);
    expect(
      await AuthIdentityModel.exists({
        userId: user.id,
        provider: 'github',
        providerUserId: 'gh-link-1',
      }),
    ).toBeTruthy();

    const login = request.agent(app);
    const second = await start(login, 'github');
    expect((await callback(login, 'github', second.state)).headers.location).toContain(
      '/auth/callback',
    );
    const me = await login.post('/api/v1/auth/refresh').expect(200);
    expect(me.body.user.id).toBe(user.id);

    const meRes = await request(app).get('/api/v1/me').set(user.auth).expect(200);
    expect(meRes.body.identities).toEqual([expect.objectContaining({ provider: 'github' })]);
  });

  it('refuses to link an identity that already belongs to another account', async () => {
    const owner = await createUser(app, mails);
    const other = await createUser(app, mails);
    for (const [u, expectLocation] of [
      [owner, `${WEB_ORIGIN}/settings/account?linked=google`],
      [other, `${WEB_ORIGIN}/settings/account?error=identity_in_use`],
    ] as const) {
      const link = await request(app)
        .post('/api/v1/auth/oauth/google/link')
        .set(u.auth)
        .expect(200);
      stubProvider('google', googleProfile('g-shared', 'shared@example.com'));
      const agent = request.agent(app);
      const { state } = await start(agent, 'google', new URL(link.body.url as string).search);
      expect((await callback(agent, 'google', state)).headers.location).toBe(expectLocation);
    }
    expect(await AuthIdentityModel.countDocuments({ providerUserId: 'g-shared' })).toBe(1);
  });

  it('rejects link starts with a missing or forged link token', async () => {
    const res = await request(app).get(
      '/api/v1/auth/oauth/google/start?intent=link&linkToken=forged',
    );
    expectErrorRedirect(res, 'oauth_state_invalid', '/settings/account');
    await request(app).post('/api/v1/auth/oauth/google/link').expect(401);
  });

  it('will not unlink the only sign-in method of an OAuth-only account', async () => {
    stubProvider('google', googleProfile('g-only', 'only@example.com'));
    const agent = request.agent(app);
    const { state } = await start(agent, 'google');
    await callback(agent, 'google', state);
    const { accessToken } = (await agent.post('/api/v1/auth/refresh').expect(200)).body as {
      accessToken: string;
    };
    const res = await request(app)
      .delete('/api/v1/me/identities/google')
      .set('Authorization', `Bearer ${accessToken}`);
    expect(res.status).toBe(409);
  });
});

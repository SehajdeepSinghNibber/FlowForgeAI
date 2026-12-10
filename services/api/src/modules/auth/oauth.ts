import type { Request } from 'express';
import { Passport, type Profile } from 'passport';
import { Strategy as GitHubStrategy } from 'passport-github2';
import { Strategy as GoogleStrategy } from 'passport-google-oauth20';
import type OAuth2Strategy from 'passport-oauth2';
import type { StateStore } from 'passport-oauth2';
import mongoose, { Types } from 'mongoose';
import { API_BASE_PATH, type OAuthErrorCode, type OAuthProvider } from '@flowforge/shared';
import { AuthIdentityModel, UserModel } from '@flowforge/server-core';
import type { AppConfig } from '../../config.js';
import { randomToken, safeEqual } from '../../lib/crypto.js';
import { recordAudit, type AuditContext } from '../audit/service.js';

export const OAUTH_STATE_COOKIE = 'ff_oauth';
const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
const OAUTH_COOKIE_PATH = `${API_BASE_PATH}/auth/oauth`;

/** What the browser asked for when starting the flow; kept server-side in a signed cookie. */
export interface OAuthAppState {
  intent: 'login' | 'link';
  /** Set when intent is "link": the authenticated user who started linking. */
  linkUserId?: string;
  /** Safe relative path in the web app to return to after login. */
  returnTo: string;
}

interface StateCookie {
  provider: OAuthProvider;
  handle: string;
  verifier: string | null;
  appState: OAuthAppState;
  expiresAt: number;
}

/** Normalized provider profile; the only data our linking logic sees. */
export interface OAuthProfile {
  provider: OAuthProvider;
  providerUserId: string;
  email: string | null;
  emailVerified: boolean;
  name: string;
  avatarUrl: string | null;
}

export function oauthCookieOptions(secure: boolean) {
  return { httpOnly: true, secure, sameSite: 'lax' as const, path: OAUTH_COOKIE_PATH };
}

/**
 * passport-oauth2 state store that keeps `state` (CSRF) and the PKCE verifier in a signed,
 * httpOnly, 10-minute cookie instead of a server session, so the API stays stateless.
 * Method arities matter: passport-oauth2 selects the PKCE-aware call signature by `length`.
 */
class CookieStateStore {
  constructor(
    private readonly provider: OAuthProvider,
    private readonly secure: boolean,
  ) {}

  store(
    req: Request,
    verifier: string | undefined,
    appState: OAuthAppState,
    _meta: unknown,
    callback: (err: Error | null, handle?: string) => void,
  ): void {
    const handle = randomToken();
    const cookie: StateCookie = {
      provider: this.provider,
      handle,
      verifier: verifier ?? null,
      appState,
      expiresAt: Date.now() + OAUTH_STATE_TTL_MS,
    };
    req.res!.cookie(OAUTH_STATE_COOKIE, JSON.stringify(cookie), {
      ...oauthCookieOptions(this.secure),
      signed: true,
      maxAge: OAUTH_STATE_TTL_MS,
    });
    callback(null, handle);
  }

  verify(
    req: Request,
    providedHandle: string,
    _meta: unknown,
    callback: (
      err: Error | null,
      ok: string | boolean,
      state?: OAuthAppState | { message: string },
    ) => void,
  ): void {
    const raw: unknown = req.signedCookies?.[OAUTH_STATE_COOKIE];
    req.res!.clearCookie(OAUTH_STATE_COOKIE, oauthCookieOptions(this.secure));
    const cookie = typeof raw === 'string' ? parseStateCookie(raw) : null;
    if (
      !cookie ||
      cookie.provider !== this.provider ||
      cookie.expiresAt < Date.now() ||
      !safeEqual(cookie.handle, providedHandle)
    ) {
      callback(null, false, { message: 'oauth_state_invalid' });
      return;
    }
    callback(null, cookie.verifier ?? true, cookie.appState);
  }
}

function parseStateCookie(raw: string): StateCookie | null {
  try {
    return JSON.parse(raw) as StateCookie;
  } catch {
    return null;
  }
}

type ProviderEmail = { value: string; verified?: boolean | string; primary?: boolean };

/** Picks the email we may trust: Google's account email, GitHub's primary email; verified flag kept. */
export function normalizeProfile(provider: OAuthProvider, profile: Profile): OAuthProfile {
  const emails = (profile.emails ?? []) as ProviderEmail[];
  const chosen = provider === 'github' ? (emails.find((e) => e.primary) ?? emails[0]) : emails[0];
  const username = (profile as Profile & { username?: string }).username;
  return {
    provider,
    providerUserId: String(profile.id),
    email: chosen?.value?.toLowerCase() ?? null,
    emailVerified: chosen?.verified === true || chosen?.verified === 'true',
    name: profile.displayName || username || chosen?.value?.split('@')[0] || 'FlowForge user',
    avatarUrl: profile.photos?.[0]?.value ?? null,
  };
}

export interface OAuthSetup {
  passport: InstanceType<typeof Passport>;
  enabled: OAuthProvider[];
  /** Exposed so tests can replace the provider HTTP calls (token exchange, profile fetch). */
  strategies: Partial<Record<OAuthProvider, OAuth2Strategy>>;
}

/** Builds an isolated Passport instance with only the providers whose credentials are configured. */
export function createOAuth(config: AppConfig): OAuthSetup {
  const passport = new Passport();
  const strategies: OAuthSetup['strategies'] = {};
  const callbackURL = (provider: OAuthProvider) =>
    `${config.apiPublicUrl}${API_BASE_PATH}/auth/oauth/${provider}/callback`;
  const verify =
    (provider: OAuthProvider) =>
    (
      _accessToken: string,
      _refreshToken: string,
      profile: Profile,
      done: (err: null, user: OAuthProfile) => void,
    ) =>
      done(null, normalizeProfile(provider, profile));

  if (config.oauth.google) {
    const strategy = new GoogleStrategy(
      {
        clientID: config.oauth.google.clientId,
        clientSecret: config.oauth.google.clientSecret,
        callbackURL: callbackURL('google'),
        scope: ['openid', 'email', 'profile'],
        pkce: true,
        state: true,
        store: new CookieStateStore('google', config.secureCookies) as unknown as StateStore,
      },
      verify('google'),
    );
    passport.use('google', strategy);
    strategies.google = strategy as unknown as OAuth2Strategy;
  }

  if (config.oauth.github) {
    const strategy = new GitHubStrategy(
      {
        clientID: config.oauth.github.clientId,
        clientSecret: config.oauth.github.clientSecret,
        callbackURL: callbackURL('github'),
        scope: ['read:user', 'user:email'],
        allRawEmails: true,
        store: new CookieStateStore('github', config.secureCookies) as unknown as StateStore,
      },
      verify('github'),
    );
    passport.use('github', strategy);
    strategies.github = strategy as unknown as OAuth2Strategy;
  }

  return { passport, enabled: Object.keys(strategies) as OAuthProvider[], strategies };
}

export type OAuthResolution =
  | { kind: 'login'; userId: string }
  | { kind: 'linked'; userId: string }
  | { kind: 'error'; code: OAuthErrorCode };

/**
 * Account-linking policy (prevents takeover through email matching):
 * 1. Known identity → sign in its owner (login) / confirm or reject (link).
 * 2. Link intent → attach the identity to the authenticated user who started the flow.
 * 3. Login with an email that already belongs to an account → refuse (`account_link_required`);
 *    the owner must sign in their usual way and link from settings.
 * 4. New user → only with a provider-verified email.
 */
export async function resolveOAuthLogin(
  profile: OAuthProfile,
  appState: OAuthAppState,
  ctx: AuditContext,
): Promise<OAuthResolution> {
  const identity = await AuthIdentityModel.findOne({
    provider: profile.provider,
    providerUserId: profile.providerUserId,
  }).lean();

  if (appState.intent === 'link') {
    const linkUserId = appState.linkUserId;
    if (!linkUserId) return { kind: 'error', code: 'oauth_state_invalid' };
    if (identity) {
      return identity.userId.toString() === linkUserId
        ? { kind: 'linked', userId: linkUserId }
        : { kind: 'error', code: 'identity_in_use' };
    }
    try {
      await AuthIdentityModel.create({
        userId: new Types.ObjectId(linkUserId),
        provider: profile.provider,
        providerUserId: profile.providerUserId,
        email: profile.email,
        emailVerified: profile.emailVerified,
      });
    } catch (err) {
      // Unique (userId, provider): this account already has a different identity of this provider.
      if ((err as { code?: number }).code === 11000)
        return { kind: 'error', code: 'identity_in_use' };
      throw err;
    }
    await recordAudit(ctx, {
      action: 'identity.linked',
      actorUserId: linkUserId,
      metadata: { provider: profile.provider },
    });
    return { kind: 'linked', userId: linkUserId };
  }

  if (identity) {
    const user = await UserModel.findById(identity.userId, { status: 1 }).lean();
    if (!user) return { kind: 'error', code: 'oauth_failed' };
    if (user.status !== 'active') return { kind: 'error', code: 'account_disabled' };
    return { kind: 'login', userId: identity.userId.toString() };
  }

  if (!profile.email || !profile.emailVerified)
    return { kind: 'error', code: 'oauth_email_unverified' };
  if (await UserModel.exists({ email: profile.email })) {
    await recordAudit(ctx, {
      action: 'auth.oauth_link_required',
      actorUserId: null,
      metadata: { provider: profile.provider, email: profile.email },
    });
    return { kind: 'error', code: 'account_link_required' };
  }

  const email = profile.email;
  try {
    // User, identity and audit record commit together: no half-created OAuth accounts.
    const userId = await mongoose.connection.transaction(async (session) => {
      const [user] = await UserModel.create(
        [
          {
            email,
            name: profile.name.slice(0, 100),
            avatarUrl: profile.avatarUrl?.startsWith('https://') ? profile.avatarUrl : null,
            emailVerifiedAt: new Date(),
          },
        ],
        { session },
      );
      const id = user!._id.toString();
      await AuthIdentityModel.create(
        [
          {
            userId: user!._id,
            provider: profile.provider,
            providerUserId: profile.providerUserId,
            email,
            emailVerified: true,
          },
        ],
        { session },
      );
      await recordAudit(
        ctx,
        {
          action: 'user.registered',
          actorUserId: id,
          target: { type: 'user', id },
          metadata: { method: profile.provider },
        },
        session,
      );
      return id;
    });
    return { kind: 'login', userId };
  } catch (err) {
    // Concurrent sign-up with the same email or the same provider identity.
    if ((err as { code?: number }).code === 11000)
      return { kind: 'error', code: 'account_link_required' };
    throw err;
  }
}

/** Only same-site relative paths are accepted as post-login destinations (no open redirects). */
export function safeReturnTo(value: unknown): string {
  return typeof value === 'string' &&
    value.length <= 200 &&
    /^\/(?![/\\])[A-Za-z0-9\-._~!$&'()*+,;=:@%/?]*$/.test(value)
    ? value
    : '/';
}

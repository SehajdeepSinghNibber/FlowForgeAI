import { Router, type Request, type RequestHandler, type Response } from 'express';
import type { AuthenticateCallback } from 'passport';
import { z } from 'zod';
import {
  API_BASE_PATH,
  changePasswordBodySchema,
  forgotPasswordBodySchema,
  loginBodySchema,
  oauthProviderSchema,
  registerBodySchema,
  resetPasswordBodySchema,
  updateProfileBodySchema,
  verifyEmailBodySchema,
  type AuthTokenResponse,
  type OAuthErrorCode,
  type OAuthProvider,
  type OAuthProvidersResponse,
} from '@flowforge/shared';
import { AppError, UserModel, type Logger } from '@flowforge/server-core';
import type { AppConfig } from '../../config.js';
import type { Mailer } from '../../lib/mailer.js';
import { requireAuth } from '../../middleware/authenticate.js';
import { ipAndEmailKey, type RateLimiterFactory } from '../../middleware/rate-limit.js';
import { requireTrustedOrigin } from '../../middleware/trusted-origin.js';
import { auditContext, recordAudit } from '../audit/service.js';
import {
  OAUTH_STATE_COOKIE,
  oauthCookieOptions,
  resolveOAuthLogin,
  safeReturnTo,
  type OAuthAppState,
  type OAuthProfile,
  type OAuthSetup,
} from './oauth.js';
import * as auth from './service.js';
import {
  clearRefreshCookie,
  createSession,
  REFRESH_COOKIE,
  rotateSession,
  revokeAllSessions,
  revokeSessionByToken,
  setRefreshCookie,
  type IssuedSession,
} from './sessions.js';
import { ACCESS_TOKEN_TTL_SECONDS, type TokenService } from './tokens.js';

export interface AuthRouterDeps {
  config: AppConfig;
  tokens: TokenService;
  oauth: OAuthSetup;
  mailer: Mailer;
  logger: Logger;
  limiter: RateLimiterFactory;
}

const noLimit: RequestHandler = (_req, _res, next) => next();

const oauthStartQuerySchema = z.object({
  intent: z.enum(['login', 'link']).default('login'),
  linkToken: z.string().max(2000).optional(),
  returnTo: z.string().optional(),
});

/** `/api/v1/auth/*`: credentials, tokens, email flows and OAuth. */
export function createAuthRouter(deps: AuthRouterDeps): Router {
  const { config, tokens, oauth, logger } = deps;
  const router = Router();
  const serviceDeps = { mailer: deps.mailer, logger, webOrigin: config.webOrigin };
  const limits = config.rateLimits;
  const authLimit = limits ? deps.limiter('auth', limits.auth) : noLimit;
  const loginLimit = limits ? deps.limiter('login', limits.login, ipAndEmailKey) : noLimit;
  const refreshLimit = limits ? deps.limiter('refresh', limits.refresh) : noLimit;
  const oauthLimit = limits ? deps.limiter('oauth', limits.oauth) : noLimit;
  const authenticated = requireAuth(tokens);
  const trustedOrigin = requireTrustedOrigin(config.webOrigin);

  const sendTokens = async (
    res: Response,
    session: IssuedSession,
    user: AuthTokenResponse['user'],
  ) => {
    setRefreshCookie(res, config.secureCookies, session);
    const accessToken = await tokens.signAccess({ userId: user.id, sessionId: session.sessionId });
    const body: AuthTokenResponse = { accessToken, expiresIn: ACCESS_TOKEN_TTL_SECONDS, user };
    res.json(body);
  };

  router.post('/register', authLimit, async (req, res) => {
    await auth.register(registerBodySchema.parse(req.body), auditContext(req), serviceDeps);
    res.status(202).json({ status: 'verification_sent' });
  });

  router.post('/login', loginLimit, async (req, res) => {
    const { user, session } = await auth.login(loginBodySchema.parse(req.body), auditContext(req));
    await sendTokens(res, session, user);
  });

  router.post('/refresh', refreshLimit, trustedOrigin, async (req, res) => {
    const token: unknown = req.cookies?.[REFRESH_COOKIE];
    if (typeof token !== 'string' || !token)
      throw new AppError('UNAUTHENTICATED', 'No active session');

    const result = await rotateSession(token);
    if (result.status === 'race') {
      throw new AppError('UNAUTHENTICATED', 'Session refresh already in progress, retry');
    }
    if (result.status !== 'rotated') {
      clearRefreshCookie(res, config.secureCookies);
      if (result.status === 'reused') {
        req.log.warn(
          { userId: result.userId, sessionId: result.sessionId },
          'refresh token reuse detected',
        );
        await recordAudit(auditContext(req), {
          action: 'auth.refresh_token_reuse',
          actorUserId: result.userId,
          metadata: { sessionId: result.sessionId },
        });
      }
      throw new AppError('UNAUTHENTICATED', 'Session expired, please sign in again');
    }

    const user = await UserModel.findById(result.userId).select('+passwordHash').lean();
    if (!user || user.status !== 'active') {
      await revokeAllSessions(result.userId, 'account_inactive');
      clearRefreshCookie(res, config.secureCookies);
      throw new AppError('UNAUTHENTICATED', 'Session expired, please sign in again');
    }
    await sendTokens(res, result, auth.toUserDto(user, Boolean(user.passwordHash)));
  });

  router.post('/logout', trustedOrigin, async (req, res) => {
    const token: unknown = req.cookies?.[REFRESH_COOKIE];
    if (typeof token === 'string' && token) {
      const userId = await revokeSessionByToken(token);
      if (userId)
        await recordAudit(auditContext(req), { action: 'auth.logout', actorUserId: userId });
    }
    clearRefreshCookie(res, config.secureCookies);
    res.status(204).end();
  });

  router.post('/logout-all', authenticated, async (req, res) => {
    await revokeAllSessions(req.auth!.userId, 'logout_all');
    await recordAudit(auditContext(req), { action: 'auth.logout_all' });
    clearRefreshCookie(res, config.secureCookies);
    res.status(204).end();
  });

  router.post('/verify-email', authLimit, async (req, res) => {
    await auth.verifyEmail(verifyEmailBodySchema.parse(req.body).token, auditContext(req));
    res.status(204).end();
  });

  router.post('/verify-email/resend', authLimit, authenticated, async (req, res) => {
    await auth.resendVerification(req.auth!.userId, serviceDeps);
    res.status(204).end();
  });

  router.post('/password/forgot', authLimit, async (req, res) => {
    await auth.forgotPassword(
      forgotPasswordBodySchema.parse(req.body).email,
      auditContext(req),
      serviceDeps,
    );
    res.status(204).end();
  });

  router.post('/password/reset', authLimit, async (req, res) => {
    const { token, password } = resetPasswordBodySchema.parse(req.body);
    await auth.resetPassword(token, password, auditContext(req));
    clearRefreshCookie(res, config.secureCookies);
    res.status(204).end();
  });

  // ---------- OAuth ----------

  router.get('/oauth/providers', (_req, res) => {
    const body: OAuthProvidersResponse = { providers: oauth.enabled };
    res.json(body);
  });

  /** Authenticated SPA asks for a URL that starts linking a provider to the current account. */
  router.post('/oauth/:provider/link', authenticated, async (req, res) => {
    const provider = parseEnabledProvider(req.params.provider);
    const linkToken = await tokens.signLink(req.auth!.userId);
    const url = new URL(`${config.apiPublicUrl}${API_BASE_PATH}/auth/oauth/${provider}/start`);
    url.searchParams.set('intent', 'link');
    url.searchParams.set('linkToken', linkToken);
    res.json({ url: url.toString() });
  });

  router.get('/oauth/:provider/start', oauthLimit, async (req, res, next) => {
    const provider = oauthProviderSchema.safeParse(req.params.provider);
    if (!provider.success || !oauth.enabled.includes(provider.data)) {
      return redirectWithError(res, 'oauth_provider_unavailable');
    }
    const query = oauthStartQuerySchema.safeParse(req.query);
    if (!query.success) return redirectWithError(res, 'oauth_state_invalid');

    const appState: OAuthAppState = {
      intent: query.data.intent,
      returnTo: safeReturnTo(query.data.returnTo),
    };
    if (appState.intent === 'link') {
      const userId = query.data.linkToken ? await tokens.verifyLink(query.data.linkToken) : null;
      if (!userId) return redirectWithError(res, 'oauth_state_invalid', 'link');
      appState.linkUserId = userId;
    }
    // passport-oauth2 >= 1.6 passes an object `state` to the state store (CookieStateStore);
    // @types/passport still declares it as a string.
    const options = { session: false, state: appState as unknown as string };
    oauth.passport.authenticate(provider.data, options)(req, res, next);
  });

  router.get('/oauth/:provider/callback', oauthLimit, (req, res, next) => {
    const provider = oauthProviderSchema.safeParse(req.params.provider);
    if (!provider.success || !oauth.enabled.includes(provider.data)) {
      return redirectWithError(res, 'oauth_provider_unavailable');
    }
    if (typeof req.query.error === 'string') {
      // The user declined consent (access_denied) or the provider reported an error.
      res.clearCookie(OAUTH_STATE_COOKIE, oauthCookieOptions(config.secureCookies));
      const code: OAuthErrorCode =
        req.query.error === 'access_denied' ? 'oauth_cancelled' : 'oauth_failed';
      req.log.info(
        { provider: provider.data, providerError: req.query.error },
        'oauth flow not completed',
      );
      return redirectWithError(res, code);
    }

    const done: AuthenticateCallback = (err, user, info) => {
      void handleCallback(req, res, provider.data, err, user, info).catch(next);
    };
    oauth.passport.authenticate(provider.data, { session: false }, done)(req, res, next);
  });

  async function handleCallback(
    req: Request,
    res: Response,
    provider: OAuthProvider,
    err: unknown,
    user: unknown,
    info: unknown,
  ) {
    if (err) {
      req.log.warn({ err, provider }, 'oauth provider exchange failed');
      return redirectWithError(res, 'oauth_failed');
    }
    const appState = (info as { state?: OAuthAppState } | undefined)?.state;
    if (!user || !appState) return redirectWithError(res, 'oauth_state_invalid');

    const ctx = auditContext(req);
    const result = await resolveOAuthLogin(user as OAuthProfile, appState, ctx);
    if (result.kind === 'error') return redirectWithError(res, result.code, appState.intent);
    if (result.kind === 'linked') {
      return res.redirect(303, `${config.webOrigin}/settings/account?linked=${provider}`);
    }

    const session = await createSession(result.userId, ctx);
    await UserModel.updateOne({ _id: result.userId }, { $set: { lastLoginAt: new Date() } });
    await recordAudit(ctx, {
      action: 'auth.login_succeeded',
      actorUserId: result.userId,
      metadata: { method: provider, sessionId: session.sessionId },
    });
    setRefreshCookie(res, config.secureCookies, session);
    // The SPA exchanges the refresh cookie for an access token via POST /auth/refresh.
    const target = new URL(`${config.webOrigin}/auth/callback`);
    target.searchParams.set('returnTo', appState.returnTo);
    res.redirect(303, target.toString());
  }

  function parseEnabledProvider(value: unknown): OAuthProvider {
    const provider = oauthProviderSchema.safeParse(value);
    if (!provider.success || !oauth.enabled.includes(provider.data)) {
      throw new AppError('NOT_FOUND', 'This sign-in provider is not available');
    }
    return provider.data;
  }

  function redirectWithError(
    res: Response,
    code: OAuthErrorCode,
    intent: 'login' | 'link' = 'login',
  ) {
    const page = intent === 'link' ? '/settings/account' : '/login';
    res.redirect(303, `${config.webOrigin}${page}?error=${code}`);
  }

  return router;
}

/** `/api/v1/me/*`: the signed-in user's own account. */
export function createMeRouter(deps: { tokens: TokenService }): Router {
  const router = Router();
  router.use(requireAuth(deps.tokens));

  router.get('/', async (req, res) => {
    res.json(await auth.getMe(req.auth!.userId));
  });

  router.patch('/', async (req, res) => {
    const user = await auth.updateProfile(
      req.auth!.userId,
      updateProfileBodySchema.parse(req.body),
    );
    res.json({ user });
  });

  router.post('/password', async (req, res) => {
    const body = changePasswordBodySchema.parse(req.body);
    await auth.changePassword(req.auth!.userId, req.auth!.sessionId, body, auditContext(req));
    res.status(204).end();
  });

  router.delete('/identities/:provider', async (req, res) => {
    const provider = oauthProviderSchema.parse(req.params.provider);
    await auth.unlinkIdentity(req.auth!.userId, provider, auditContext(req));
    res.status(204).end();
  });

  return router;
}

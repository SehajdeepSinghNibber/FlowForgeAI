import { z } from 'zod';
import type { OAuthProvider } from '@flowforge/shared';
import { baseEnvSchema, encryptionKeysEnvSchema } from '@flowforge/server-core';
import type { AppConfig } from './config.js';

/** Optional secret/setting; an empty value (`KEY=` in .env) counts as unset. */
const optional = z.preprocess(
  (v) => (v === '' ? undefined : v),
  z.string().trim().min(1).optional(),
);

export const apiEnvSchema = baseEnvSchema
  .extend({
    PORT: z.coerce.number().int().min(1).max(65535).default(4000),
    /** Exact origin of the web app, used for CORS (credentials are allowed only for this origin). */
    WEB_ORIGIN: z.url(),
    /** Public base URL browsers use to reach the API. OAuth callback URLs are derived from it. */
    API_PUBLIC_URL: z.url(),
    JWT_ACCESS_SECRET: z.string().min(32, 'must be at least 32 characters'),
    COOKIE_SECRET: z.string().min(32, 'must be at least 32 characters'),
    CREDENTIALS_ENCRYPTION_KEYS: encryptionKeysEnvSchema,
    CREDENTIALS_ACTIVE_KEY_ID: z.string().min(1),
    /** Number of reverse proxies in front of the API (0 locally, 1 behind an ingress). */
    TRUST_PROXY: z.coerce.number().int().min(0).max(5).default(0),
    RATE_LIMIT_ENABLED: z.stringbool().default(true),
    GOOGLE_CLIENT_ID: optional,
    GOOGLE_CLIENT_SECRET: optional,
    GITHUB_CLIENT_ID: optional,
    GITHUB_CLIENT_SECRET: optional,
    SMTP_HOST: z.string().default('localhost'),
    SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(1025),
    SMTP_SECURE: z.stringbool().default(false),
    SMTP_USER: optional,
    SMTP_PASS: optional,
    MAIL_FROM: z.string().default('FlowForge AI <no-reply@flowforge.local>'),
  })
  .superRefine((env, ctx) => {
    for (const provider of ['GOOGLE', 'GITHUB'] as const) {
      const id = env[`${provider}_CLIENT_ID`];
      const secret = env[`${provider}_CLIENT_SECRET`];
      if (Boolean(id) !== Boolean(secret)) {
        ctx.addIssue({
          code: 'custom',
          path: [`${provider}_CLIENT_SECRET`],
          message: `${provider}_CLIENT_ID and ${provider}_CLIENT_SECRET must be set together`,
        });
      }
    }
    if (!Object.hasOwn(env.CREDENTIALS_ENCRYPTION_KEYS, env.CREDENTIALS_ACTIVE_KEY_ID)) {
      ctx.addIssue({
        code: 'custom',
        path: ['CREDENTIALS_ACTIVE_KEY_ID'],
        message: 'must name a key in CREDENTIALS_ENCRYPTION_KEYS',
      });
    }
    if (env.NODE_ENV === 'production') {
      for (const key of ['WEB_ORIGIN', 'API_PUBLIC_URL'] as const) {
        if (!env[key].startsWith('https://')) {
          ctx.addIssue({ code: 'custom', path: [key], message: 'must use https in production' });
        }
      }
    }
  });
export type ApiEnv = z.infer<typeof apiEnvSchema>;

export function configFromEnv(env: ApiEnv): AppConfig {
  const oauth: AppConfig['oauth'] = {};
  const providers: [OAuthProvider, string | undefined, string | undefined][] = [
    ['google', env.GOOGLE_CLIENT_ID, env.GOOGLE_CLIENT_SECRET],
    ['github', env.GITHUB_CLIENT_ID, env.GITHUB_CLIENT_SECRET],
  ];
  for (const [provider, clientId, clientSecret] of providers) {
    if (clientId && clientSecret) oauth[provider] = { clientId, clientSecret };
  }
  return {
    webOrigin: env.WEB_ORIGIN,
    apiPublicUrl: env.API_PUBLIC_URL.replace(/\/$/, ''),
    jwtAccessSecret: env.JWT_ACCESS_SECRET,
    cookieSecret: env.COOKIE_SECRET,
    credentials: {
      keys: env.CREDENTIALS_ENCRYPTION_KEYS,
      activeKeyId: env.CREDENTIALS_ACTIVE_KEY_ID,
    },
    secureCookies: env.NODE_ENV === 'production',
    trustProxy: env.TRUST_PROXY,
    rateLimits: env.RATE_LIMIT_ENABLED ? DEFAULT_RATE_LIMITS : null,
    oauth,
  };
}

/**
 * Requests allowed per window, per client IP (login: per IP + email; webhook: per endpoint;
 * execution: started by hand, per organization).
 */
export const DEFAULT_RATE_LIMITS: NonNullable<AppConfig['rateLimits']> = {
  global: { limit: 600, windowMs: 60_000 },
  auth: { limit: 20, windowMs: 15 * 60_000 },
  login: { limit: 10, windowMs: 15 * 60_000 },
  refresh: { limit: 60, windowMs: 60_000 },
  oauth: { limit: 30, windowMs: 60_000 },
  webhook: { limit: 300, windowMs: 60_000 },
  execution: { limit: 120, windowMs: 60_000 },
};

import type { CredentialKeyRing } from '@flowforge/server-core';
import type { OAuthProvider } from '@flowforge/shared';

export interface RateLimitRule {
  limit: number;
  windowMs: number;
}

/** Runtime configuration for the API app, derived from validated env (see env.ts). */
export interface AppConfig {
  webOrigin: string;
  apiPublicUrl: string;
  jwtAccessSecret: string;
  cookieSecret: string;
  /** Encrypts stored secrets that must be recoverable, such as webhook signing secrets. */
  credentials: CredentialKeyRing;
  /** `Secure` flag on cookies; always true in production. */
  secureCookies: boolean;
  trustProxy: number;
  /** null disables rate limiting (only for local experiments; never in production). */
  rateLimits: Record<
    'global' | 'auth' | 'login' | 'refresh' | 'oauth' | 'webhook' | 'execution',
    RateLimitRule
  > | null;
  /** Only configured providers are enabled; others answer `oauth_provider_unavailable`. */
  oauth: Partial<Record<OAuthProvider, { clientId: string; clientSecret: string }>>;
}

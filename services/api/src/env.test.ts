import { describe, expect, it } from 'vitest';
import { EnvValidationError, parseEnv } from '@flowforge/server-core';
import { apiEnvSchema, configFromEnv } from './env.js';

const base = {
  MONGODB_URI: 'mongodb://localhost:27018/flowforge?directConnection=true',
  REDIS_URL: 'redis://localhost:6379',
  WEB_ORIGIN: 'http://localhost:5173',
  API_PUBLIC_URL: 'http://localhost:5173/',
  JWT_ACCESS_SECRET: 'x'.repeat(40),
  COOKIE_SECRET: 'y'.repeat(40),
};

describe('api env', () => {
  it('treats empty optional values as unset and enables only fully configured providers', () => {
    const env = parseEnv(apiEnvSchema, {
      ...base,
      GOOGLE_CLIENT_ID: '',
      GOOGLE_CLIENT_SECRET: '',
      GITHUB_CLIENT_ID: 'id',
      GITHUB_CLIENT_SECRET: 'secret',
    });
    const config = configFromEnv(env);
    expect(Object.keys(config.oauth)).toEqual(['github']);
    expect(config.apiPublicUrl).toBe('http://localhost:5173');
    expect(config.secureCookies).toBe(false);
    expect(config.rateLimits).not.toBeNull();
  });

  it('requires OAuth client id and secret together, and strong secrets', () => {
    expect(() => parseEnv(apiEnvSchema, { ...base, GOOGLE_CLIENT_ID: 'only-id' })).toThrow(
      EnvValidationError,
    );
    expect(() => parseEnv(apiEnvSchema, { ...base, JWT_ACCESS_SECRET: 'short' })).toThrow(
      /JWT_ACCESS_SECRET/,
    );
  });

  it('enforces https and secure cookies in production', () => {
    expect(() => parseEnv(apiEnvSchema, { ...base, NODE_ENV: 'production' })).toThrow(
      /WEB_ORIGIN.*https|https/,
    );
    const env = parseEnv(apiEnvSchema, {
      ...base,
      NODE_ENV: 'production',
      WEB_ORIGIN: 'https://app.flowforge.dev',
      API_PUBLIC_URL: 'https://app.flowforge.dev',
    });
    expect(configFromEnv(env).secureCookies).toBe(true);
  });
});

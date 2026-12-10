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
  CREDENTIALS_ENCRYPTION_KEYS: JSON.stringify({ k1: Buffer.alloc(32, 1).toString('base64') }),
  CREDENTIALS_ACTIVE_KEY_ID: 'k1',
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

  it('requires a usable credential key ring and never echoes it', () => {
    for (const CREDENTIALS_ENCRYPTION_KEYS of [
      '',
      'not-json',
      '{}',
      '[]',
      '{"k1":"dG9vLXNob3J0"}',
    ]) {
      let message = '';
      try {
        parseEnv(apiEnvSchema, { ...base, CREDENTIALS_ENCRYPTION_KEYS });
      } catch (err) {
        message = (err as Error).message;
      }
      expect(message).toContain('CREDENTIALS_ENCRYPTION_KEYS');
      expect(message).not.toContain('dG9vLXNob3J0');
    }
    expect(() => parseEnv(apiEnvSchema, { ...base, CREDENTIALS_ACTIVE_KEY_ID: 'missing' })).toThrow(
      /CREDENTIALS_ACTIVE_KEY_ID/,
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

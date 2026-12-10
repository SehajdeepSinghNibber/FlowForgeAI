import { describe, expect, it } from 'vitest';
import { baseEnvSchema, EnvValidationError, parseEnv } from './env.js';

const valid = {
  MONGODB_URI: 'mongodb://localhost:27017/flowforge?directConnection=true',
  REDIS_URL: 'redis://localhost:6379',
};

describe('parseEnv', () => {
  it('applies defaults and returns typed values', () => {
    const env = parseEnv(baseEnvSchema, valid);
    expect(env.NODE_ENV).toBe('development');
    expect(env.LOG_LEVEL).toBe('info');
    expect(env.MONGODB_URI).toBe(valid.MONGODB_URI);
  });

  it('lists every invalid variable by name without leaking values', () => {
    let error: unknown;
    try {
      parseEnv(baseEnvSchema, { MONGODB_URI: 'postgres://secret-host', LOG_LEVEL: 'loud' });
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(EnvValidationError);
    const { issues, message } = error as EnvValidationError;
    expect(issues.map((i) => i.split(':')[0]).sort()).toEqual([
      'LOG_LEVEL',
      'MONGODB_URI',
      'REDIS_URL',
    ]);
    expect(message).not.toContain('secret-host');
  });
});

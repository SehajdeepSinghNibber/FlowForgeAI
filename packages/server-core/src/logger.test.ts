import { Writable } from 'node:stream';
import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import { REDACT_PATHS } from './logger.js';

describe('REDACT_PATHS', () => {
  it('censors secrets at top level and one level deep', () => {
    const lines: string[] = [];
    const sink = new Writable({
      write(chunk, _enc, cb) {
        lines.push(String(chunk));
        cb();
      },
    });
    const logger = pino({ redact: { paths: REDACT_PATHS, censor: '[REDACTED]' } }, sink);
    logger.info({ password: 'p1', user: { accessToken: 't1', email: 'a@b.c' } }, 'login');
    const entry = JSON.parse(lines[0] ?? '{}');
    expect(entry.password).toBe('[REDACTED]');
    expect(entry.user.accessToken).toBe('[REDACTED]');
    expect(entry.user.email).toBe('a@b.c');
  });
});

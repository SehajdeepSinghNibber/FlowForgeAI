import { pino, type LevelWithSilent, type Logger } from 'pino';

export type { Logger };

/** Paths censored in every log line. Extend when new secret-bearing fields are introduced. */
export const REDACT_PATHS = [
  'password',
  'token',
  'secret',
  'authorization',
  'cookie',
  '*.password',
  '*.token',
  '*.accessToken',
  '*.refreshToken',
  '*.secret',
  '*.apiKey',
  'req.headers.authorization',
  'req.headers.cookie',
  'res.headers["set-cookie"]',
];

export interface LoggerOptions {
  service: string;
  level: LevelWithSilent;
  /** Human-readable output for local development. Requires the pino-pretty dev dependency. */
  pretty?: boolean;
}

/**
 * Structured JSON logger. Convention: always log objects first, message second, and bind context
 * with `logger.child({ requestId, orgId, executionId })` instead of string interpolation.
 */
export function createLogger({ service, level, pretty = false }: LoggerOptions): Logger {
  return pino({
    level,
    base: { service },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: { paths: REDACT_PATHS, censor: '[REDACTED]' },
    ...(pretty && {
      transport: {
        target: 'pino-pretty',
        options: { colorize: true, translateTime: 'SYS:HH:MM:ss.l', ignore: 'pid,hostname' },
      },
    }),
  });
}

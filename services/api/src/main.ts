import {
  connectMongo,
  connectRedis,
  createLogger,
  disconnectMongo,
  EnvValidationError,
  parseEnv,
  pingMongo,
  pingRedis,
  registerShutdown,
} from '@flowforge/server-core';
import { createApp } from './app.js';
import { apiEnvSchema, configFromEnv, type ApiEnv } from './env.js';
import { createSmtpMailer } from './lib/mailer.js';

let env: ApiEnv;
try {
  env = parseEnv(apiEnvSchema);
} catch (err) {
  if (!(err instanceof EnvValidationError)) throw err;
  process.stderr.write(`[api] ${err.message}\n`);
  process.exit(1);
}

const logger = createLogger({
  service: 'api',
  level: env.LOG_LEVEL,
  pretty: env.NODE_ENV === 'development',
});

try {
  await connectMongo(env.MONGODB_URI, logger);
  const redis = await connectRedis(env.REDIS_URL, logger);

  const config = configFromEnv(env);
  const mailer = createSmtpMailer({
    host: env.SMTP_HOST,
    port: env.SMTP_PORT,
    secure: env.SMTP_SECURE,
    user: env.SMTP_USER,
    pass: env.SMTP_PASS,
    from: env.MAIL_FROM,
  });
  const app = createApp({
    logger,
    config,
    mailer,
    redis,
    readinessChecks: { mongo: pingMongo, redis: () => pingRedis(redis) },
  });
  if (!config.rateLimits) logger.warn('rate limiting is disabled (RATE_LIMIT_ENABLED=false)');
  logger.info({ oauthProviders: Object.keys(config.oauth) }, 'oauth providers configured');

  const server = app.listen(env.PORT, (err) => {
    if (err) {
      logger.fatal({ err }, 'failed to bind port');
      process.exit(1);
    }
    logger.info({ port: env.PORT }, 'api listening');
  });

  registerShutdown(logger, async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
      server.closeIdleConnections();
    });
    await disconnectMongo();
    await redis.quit();
  });
} catch (err) {
  logger.fatal({ err }, 'api failed to start');
  process.exit(1);
}

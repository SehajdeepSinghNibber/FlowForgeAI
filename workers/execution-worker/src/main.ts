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
import { workerEnvSchema, type WorkerEnv } from './env.js';
import { createHealthServer } from './health-server.js';

const SERVICE = 'execution-worker';

let env: WorkerEnv;
try {
  env = parseEnv(workerEnvSchema);
} catch (err) {
  if (!(err instanceof EnvValidationError)) throw err;
  process.stderr.write(`[${SERVICE}] ${err.message}\n`);
  process.exit(1);
}

const logger = createLogger({
  service: SERVICE,
  level: env.LOG_LEVEL,
  pretty: env.NODE_ENV === 'development',
});

try {
  await connectMongo(env.MONGODB_URI, logger);
  const redis = await connectRedis(env.REDIS_URL, logger);

  const healthServer = createHealthServer(SERVICE, {
    mongo: pingMongo,
    redis: () => pingRedis(redis),
  });
  healthServer.on('error', (err) => {
    logger.fatal({ err }, 'health server failed');
    process.exit(1);
  });
  healthServer.listen(env.EXECUTION_WORKER_HEALTH_PORT, () =>
    logger.info({ port: env.EXECUTION_WORKER_HEALTH_PORT }, 'execution worker started'),
  );

  registerShutdown(logger, async () => {
    // Phase 7: close BullMQ workers first so in-flight jobs finish before connections close.
    await new Promise<void>((resolve) => healthServer.close(() => resolve()));
    await disconnectMongo();
    await redis.quit();
  });
} catch (err) {
  logger.fatal({ err }, `${SERVICE} failed to start`);
  process.exit(1);
}

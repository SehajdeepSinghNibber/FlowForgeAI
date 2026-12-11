import {
  connectMongo,
  createLogger,
  disconnectMongo,
  EnvValidationError,
  parseEnv,
  pingMongo,
  registerShutdown,
} from '@flowforge/server-core';
import { workerEnvSchema, type WorkerEnv } from './env.js';
import { startEngine } from './engine/engine.js';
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
  const engine = await startEngine({
    redisUrl: env.REDIS_URL,
    logger,
    prefix: env.QUEUE_PREFIX,
    orchestrationConcurrency: env.ORCHESTRATION_CONCURRENCY,
    nodeConcurrency: env.NODE_CONCURRENCY,
  });

  const healthServer = createHealthServer(
    SERVICE,
    { mongo: pingMongo, redis: engine.checkRedis },
    engine.stats,
  );
  healthServer.on('error', (err) => {
    logger.fatal({ err }, 'health server failed');
    process.exit(1);
  });
  healthServer.listen(env.EXECUTION_WORKER_HEALTH_PORT, () =>
    logger.info({ port: env.EXECUTION_WORKER_HEALTH_PORT }, 'execution worker started'),
  );

  registerShutdown(
    logger,
    async () => {
      // First, while MongoDB is still connected: running nodes have to store their outcome.
      await engine.stop(env.WORKER_SHUTDOWN_GRACE_MS);
      await new Promise<void>((resolve) => {
        healthServer.close(() => resolve());
        healthServer.closeIdleConnections();
      });
      await disconnectMongo();
    },
    { timeoutMs: env.WORKER_SHUTDOWN_GRACE_MS + 10_000 },
  );
} catch (err) {
  logger.fatal({ err }, `${SERVICE} failed to start`);
  process.exit(1);
}

import type { Logger } from './logger.js';

/**
 * Installs SIGTERM/SIGINT handlers that run `cleanup` once (stop accepting work, drain, close
 * connections) and exit. A hard timeout guarantees the process exits within Kubernetes'
 * termination grace period. Uncaught errors are logged as fatal and trigger the same path.
 */
export function registerShutdown(
  logger: Logger,
  cleanup: () => Promise<void>,
  { timeoutMs = 25_000 }: { timeoutMs?: number } = {},
): void {
  let shuttingDown = false;

  const shutdown = async (reason: string, exitCode: number) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ reason }, 'shutting down');
    const timer = setTimeout(() => {
      logger.error({ timeoutMs }, 'shutdown timed out, forcing exit');
      process.exit(1);
    }, timeoutMs);
    timer.unref();
    try {
      await cleanup();
      logger.info('shutdown complete');
    } catch (err) {
      logger.error({ err }, 'error during shutdown');
      exitCode = 1;
    }
    process.exit(exitCode);
  };

  process.once('SIGTERM', () => void shutdown('SIGTERM', 0));
  process.once('SIGINT', () => void shutdown('SIGINT', 0));
  process.on('uncaughtException', (err) => {
    logger.fatal({ err }, 'uncaught exception');
    void shutdown('uncaughtException', 1);
  });
  process.on('unhandledRejection', (err) => {
    logger.fatal({ err }, 'unhandled promise rejection');
    void shutdown('unhandledRejection', 1);
  });
}

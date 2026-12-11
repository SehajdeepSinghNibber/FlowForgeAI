import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { DelayedError, Worker, type Job, type Processor, type WorkerOptions } from 'bullmq';
import {
  QUEUES,
  advanceJobSchema,
  runNodeJobSchema,
  syncScheduleJobSchema,
} from '@flowforge/shared';
import {
  OutboxEventModel,
  connectRedis,
  type Logger,
  type ReadinessCheck,
  pingRedis,
} from '@flowforge/server-core';
import { createNodeExecutors } from '../nodes/index.js';
import type { NodeExecutors } from '../nodes/types.js';
import { addDeadLetter, closeQueues, createQueues, type EngineQueues } from '../queues.js';
import { startOutboxRelay } from '../relay.js';
import { advanceExecution } from './advance.js';
import { createSnapshotLoader, type EngineContext } from './context.js';
import { reconcile } from './reconcile.js';
import { NodeBusyError, runNode } from './run-node.js';
import { fireSchedule, syncAllSchedules, syncSchedule } from './schedules.js';

export interface EngineOptions {
  redisUrl: string;
  logger: Logger;
  /** Namespace of all queue keys in Redis. */
  prefix?: string;
  orchestrationConcurrency?: number;
  nodeConcurrency?: number;
  /** Silence after which a worker counts as dead, for both the queue's and our own lease. */
  leaseMs?: number;
  relayPollMs?: number;
  /** 0 turns the timer off (tests call `reconcile` themselves). */
  reconcileIntervalMs?: number;
  executors?: NodeExecutors;
}

export interface EngineStats {
  queues: Record<string, Record<string, number>>;
  outbox: { unpublished: number; failed: number; oldestAgeSeconds: number };
}

export interface Engine {
  workerId: string;
  queues: EngineQueues;
  checkRedis: ReadinessCheck;
  reconcile(): Promise<{ checked: number }>;
  syncSchedules(): Promise<void>;
  stats(): Promise<EngineStats>;
  /**
   * Takes no new jobs and lets running ones finish. After `graceMs`, nodes that can be repeated are
   * handed back and the others recorded as having an unknown outcome.
   */
  stop(graceMs: number): Promise<void>;
}

const SCHEDULE_SYNC_INTERVAL_MS = 10 * 60_000;

/**
 * Starts everything that runs workflows: the outbox relay, the queue consumers and the reconciler.
 * Any number of processes may do this against the same databases.
 */
export async function startEngine(options: EngineOptions): Promise<Engine> {
  const { redisUrl, logger, prefix = 'ff', leaseMs = 30_000 } = options;
  const workerId = `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;
  const connectionName = `ff-engine-${workerId.replace(/[^\w.:-]/g, '_')}`;

  // Consumers wait out an outage; the relay must notice it and leave events in the outbox.
  const [consumer, producer] = await Promise.all([
    connectRedis(redisUrl, logger, { connectionName }),
    connectRedis(redisUrl, logger, { connectionName, mode: 'producer' }),
  ]);
  const queues = createQueues(producer, prefix);
  for (const queue of Object.values(queues)) {
    queue.on('error', (err: Error) => logger.error({ err: err.message }, 'queue error'));
  }

  const relay = startOutboxRelay({
    queues,
    redis: producer,
    logger,
    pollMs: options.relayPollMs ?? 500,
  });
  const shutdown = new AbortController();
  const ctx: EngineContext = {
    logger,
    queues,
    executors: options.executors ?? createNodeExecutors(),
    workerId,
    leaseMs,
    loadSnapshot: createSnapshotLoader(),
    wakeRelay: () => relay.wake(),
    shutdown: shutdown.signal,
  };

  const consume = (name: string, concurrency: number, processor: Processor) => {
    const settings: WorkerOptions = {
      connection: consumer,
      prefix,
      name: workerId,
      concurrency,
      lockDuration: leaseMs,
      stalledInterval: leaseMs,
      // Redeliveries are harmless and bounded by our own recovery counter.
      maxStalledCount: 5,
    };
    const worker = new Worker(name, processor, settings);
    worker.on('error', (err) => logger.error({ err, queue: name }, 'worker error'));
    worker.on('stalled', (jobId) => logger.warn({ jobId, queue: name }, 'job stalled'));
    worker.on('failed', (job, err) => void onJobFailed(name, job, err));
    return worker;
  };

  /** Handlers record expected failures themselves, so a failed job means broken infrastructure. */
  const onJobFailed = async (queue: string, job: Job | undefined, err: Error) => {
    const gaveUp = !job || job.finishedOn !== undefined;
    logger.error({ err, queue, jobId: job?.id, gaveUp }, 'job failed');
    if (!job || !gaveUp) return;
    const data = job.data as Record<string, unknown>;
    const text = (value: unknown) => (typeof value === 'string' ? value : null);
    try {
      await addDeadLetter(
        queues,
        {
          v: 1,
          queue,
          jobId: job.id ?? '',
          orgId: text(data.orgId),
          executionId: text(data.executionId),
          nodeId: text(data.nodeId),
          attempt: typeof data.attempt === 'number' ? data.attempt : null,
          code: 'JOB_FAILED',
          traceId: text(data.traceId),
          failedAt: new Date().toISOString(),
        },
        `dead-job-${(job.id ?? randomUUID()).replaceAll(':', '-')}`,
      );
    } catch (deadLetterError) {
      logger.error({ err: deadLetterError, jobId: job.id }, 'dead letter not stored');
    }
  };

  const workers = [
    consume(QUEUES.orchestration, options.orchestrationConcurrency ?? 20, (job) =>
      advanceExecution(ctx, advanceJobSchema.parse(job.data)),
    ),
    consume(QUEUES.nodes, options.nodeConcurrency ?? 50, async (job, token) => {
      try {
        await runNode(ctx, runNodeJobSchema.parse(job.data));
      } catch (err) {
        if (!(err instanceof NodeBusyError)) throw err;
        await job.moveToDelayed(Math.max(err.until.getTime(), Date.now()) + 100, token);
        throw new DelayedError();
      }
    }),
    consume(QUEUES.schedules, 10, (job) =>
      job.name === 'fire'
        ? fireSchedule(ctx, job)
        : syncSchedule(ctx, syncScheduleJobSchema.parse(job.data)),
    ),
  ];

  // ----- Periodic work: an overrunning round is skipped, not stacked -----
  const pending = new Set<Promise<void>>();
  const timers: NodeJS.Timeout[] = [];
  const every = (intervalMs: number, name: string, task: () => Promise<unknown>) => {
    if (intervalMs <= 0) return;
    let running = false;
    const run = () => {
      if (running || shutdown.signal.aborted) return;
      running = true;
      const round: Promise<void> = task()
        .catch((err: unknown) => logger.error({ err }, `${name} failed`))
        .then(() => {
          running = false;
          pending.delete(round);
        });
      pending.add(round);
    };
    run();
    timers.push(setInterval(run, intervalMs));
  };
  const reconcileIntervalMs = options.reconcileIntervalMs ?? 30_000;
  every(reconcileIntervalMs, 'reconciler', () => reconcile(ctx));
  every(reconcileIntervalMs && SCHEDULE_SYNC_INTERVAL_MS, 'schedule sync', () =>
    syncAllSchedules(ctx),
  );

  return {
    workerId,
    queues,
    checkRedis: async () => {
      await Promise.all([pingRedis(consumer), pingRedis(producer)]);
    },
    reconcile: () => reconcile(ctx),
    syncSchedules: () => syncAllSchedules(ctx),
    async stats() {
      const unpublished: ('pending' | 'publishing')[] = ['pending', 'publishing'];
      const [counts, waiting, failed, oldest] = await Promise.all([
        Promise.all(
          Object.values(queues).map(async (queue) => [queue.name, await queue.getJobCounts()]),
        ),
        OutboxEventModel.countDocuments({ status: { $in: unpublished } }),
        OutboxEventModel.countDocuments({ status: 'failed' }),
        OutboxEventModel.findOne(
          { status: { $in: unpublished } },
          { createdAt: 1 },
          { sort: { _id: 1 } },
        ).lean(),
      ]);
      const age = oldest ? (Date.now() - oldest.createdAt.getTime()) / 1000 : 0;
      return {
        queues: Object.fromEntries(counts) as EngineStats['queues'],
        outbox: { unpublished: waiting, failed, oldestAgeSeconds: Math.round(age) },
      };
    },
    async stop(graceMs) {
      timers.forEach(clearInterval);
      const deadline = setTimeout(() => shutdown.abort(), graceMs);
      // Resolves once the jobs in progress are done; the abort above bounds how long that takes.
      await Promise.all(workers.map((worker) => worker.close()));
      clearTimeout(deadline);
      await Promise.all(pending);
      await relay.stop();
      await closeQueues(queues);
      consumer.disconnect();
      producer.disconnect();
    },
  };
}

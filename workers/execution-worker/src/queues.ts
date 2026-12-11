import { Queue, type JobsOptions } from 'bullmq';
import { QUEUES, type DeadLetterJob, type OutboxEventBody } from '@flowforge/shared';
import type { Redis } from '@flowforge/server-core';

/**
 * Attempts here cover infrastructure trouble (MongoDB unreachable, a bug in a handler). Retries of
 * a failing node are decided by its retry policy and scheduled through MongoDB, see `run-node.ts`.
 */
export const JOB_DEFAULTS: JobsOptions = {
  attempts: 5,
  backoff: { type: 'exponential', delay: 1000, jitter: 0.5 },
  removeOnComplete: { age: 24 * 3600, count: 10_000 },
  removeOnFail: { age: 7 * 24 * 3600, count: 10_000 },
};

export interface EngineQueues {
  orchestration: Queue;
  nodes: Queue;
  schedules: Queue;
  deadLetter: Queue;
}

export function createQueues(connection: Redis, prefix: string): EngineQueues {
  const create = (name: string) =>
    new Queue(name, { connection, prefix, defaultJobOptions: JOB_DEFAULTS });
  return {
    orchestration: create(QUEUES.orchestration),
    nodes: create(QUEUES.nodes),
    schedules: create(QUEUES.schedules),
    deadLetter: create(QUEUES.deadLetter),
  };
}

export async function closeQueues(queues: EngineQueues): Promise<void> {
  await Promise.all(Object.values(queues).map((queue: Queue) => queue.close()));
}

export interface EventDelivery {
  jobId: string;
  priority: number | null;
  runAt: Date | null;
}

/** Turns an outbox event into its queue job. Repeating it with the same job id has no effect. */
export async function enqueue(
  queues: EngineQueues,
  event: OutboxEventBody,
  { jobId, priority, runAt }: EventDelivery,
): Promise<void> {
  const options: JobsOptions = {
    jobId,
    ...(priority !== null && { priority }),
    ...(runAt && { delay: Math.max(0, runAt.getTime() - Date.now()) }),
  };
  switch (event.type) {
    case 'execution.advance':
      await queues.orchestration.add('advance', event.payload, options);
      return;
    case 'node.dispatch':
      await queues.nodes.add('run-node', event.payload, options);
      return;
    case 'workflow.schedule_changed':
      await queues.schedules.add('sync', event.payload, options);
      return;
    case 'job.dead_lettered':
      await addDeadLetter(queues, event.payload, jobId);
      return;
  }
}

export async function addDeadLetter(
  queues: EngineQueues,
  payload: DeadLetterJob,
  jobId: string,
): Promise<void> {
  await queues.deadLetter.add('dead-letter', payload, { jobId });
}

const LIVE_STATES = new Set(['waiting', 'prioritized', 'delayed', 'active', 'waiting-children']);

/** Whether the queue will still run this job. */
export async function jobIsLive(queue: Queue, jobId: string): Promise<boolean> {
  const job = await queue.getJob(jobId);
  return job ? LIVE_STATES.has(await job.getState()) : false;
}

import { z } from 'zod';
import { objectIdSchema } from './common.js';

// Contracts between the database outbox, the relay and the queue consumers. Producers validate
// before writing an outbox row; consumers validate again before acting.
//
// Delivery is at-least-once and unordered. A job is only a signal to look at MongoDB and make
// progress, so payloads carry ids, never state or customer data.

export const QUEUES = {
  orchestration: 'workflow-orchestration',
  nodes: 'node-executions',
  schedules: 'workflow-schedules',
  /** No consumer: ids of work that failed for good, kept for inspection. */
  deadLetter: 'dead-letter',
} as const;
export type QueueName = (typeof QUEUES)[keyof typeof QUEUES];

/** BullMQ priority: a lower number runs first. */
export const EXECUTION_PRIORITY = { manual: 1, webhook: 2, schedule: 3 } as const;

const base = {
  /** Payload version. A consumer refuses versions it does not know. */
  v: z.literal(1),
  orgId: objectIdSchema,
};
const traceId = z.string().max(100);

export const ADVANCE_REASONS = [
  'start',
  'node_finished',
  'resume',
  'cancel',
  'slot_free',
  'reconcile',
] as const;
export type AdvanceReason = (typeof ADVANCE_REASONS)[number];

/** Compute what an execution can do next. `reason` is for logs only; the handler ignores it. */
export const advanceJobSchema = z.object({
  ...base,
  executionId: objectIdSchema,
  reason: z.enum(ADVANCE_REASONS),
  traceId,
});
export type AdvanceJob = z.infer<typeof advanceJobSchema>;

/** Run one attempt of one node. Stale once the node run has moved past `attempt`. */
export const runNodeJobSchema = z.object({
  ...base,
  executionId: objectIdSchema,
  nodeId: z.string(),
  attempt: z.int().min(1),
  traceId,
});
export type RunNodeJob = z.infer<typeof runNodeJobSchema>;

/** Make the schedule in Redis match the workflow in MongoDB, whatever changed. */
export const syncScheduleJobSchema = z.object({ ...base, workflowId: objectIdSchema });
export type SyncScheduleJob = z.infer<typeof syncScheduleJobSchema>;

/** Produced by the BullMQ job scheduler of an active schedule-triggered workflow. */
export const fireScheduleJobSchema = syncScheduleJobSchema;

export const deadLetterJobSchema = z.object({
  v: z.literal(1),
  /** Queue and job that gave up. */
  queue: z.string(),
  jobId: z.string(),
  orgId: objectIdSchema.nullable(),
  executionId: objectIdSchema.nullable(),
  nodeId: z.string().nullable(),
  attempt: z.int().nullable(),
  code: z.string(),
  traceId: traceId.nullable(),
  failedAt: z.iso.datetime(),
});
export type DeadLetterJob = z.infer<typeof deadLetterJobSchema>;

/** Row of `outbox_events`, written in the same transaction as the state change it announces. */
export const outboxEventSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('execution.advance'), payload: advanceJobSchema }),
  z.object({ type: z.literal('node.dispatch'), payload: runNodeJobSchema }),
  z.object({ type: z.literal('workflow.schedule_changed'), payload: syncScheduleJobSchema }),
  z.object({ type: z.literal('job.dead_lettered'), payload: deadLetterJobSchema }),
]);
export type OutboxEventBody = z.infer<typeof outboxEventSchema>;
export const OUTBOX_EVENT_TYPES = [
  'execution.advance',
  'node.dispatch',
  'workflow.schedule_changed',
  'job.dead_lettered',
] as const satisfies readonly OutboxEventBody['type'][];

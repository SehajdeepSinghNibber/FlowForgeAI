import { z } from 'zod';
import { objectIdSchema, paginationQuerySchema } from './common.js';
import type { NodeType, SourceHandle, TriggerType } from './workflows/nodes.js';

export const EXECUTION_STATUSES = [
  'queued',
  'running',
  'waiting_approval',
  'cancelling',
  'succeeded',
  'failed',
  'cancelled',
] as const;
export type ExecutionStatus = (typeof EXECUTION_STATUSES)[number];
/** Statuses that can still change. The other three are final. */
export const ACTIVE_EXECUTION_STATUSES = [
  'queued',
  'running',
  'waiting_approval',
  'cancelling',
] as const satisfies readonly ExecutionStatus[];

export function isActiveExecution(status: ExecutionStatus): boolean {
  return (ACTIVE_EXECUTION_STATUSES as readonly ExecutionStatus[]).includes(status);
}

export const NODE_RUN_STATUSES = [
  /** Waiting for a worker, a retry delay or a delay node. */
  'pending',
  'running',
  'waiting_approval',
  'completed',
  'failed',
  'skipped',
  'cancelled',
] as const;
export type NodeRunStatus = (typeof NODE_RUN_STATUSES)[number];

export const APPROVAL_STATUSES = [
  'pending',
  'approved',
  'rejected',
  'expired',
  'cancelled',
] as const;
export type ApprovalStatus = (typeof APPROVAL_STATUSES)[number];

export const EXECUTION_ERROR_CODES = [
  'INPUT_INVALID',
  'HTTP_STATUS',
  'HTTP_FAILED',
  'HTTP_BLOCKED',
  'RESPONSE_TOO_LARGE',
  'NODE_TIMEOUT',
  'NODE_UNSUPPORTED',
  'NODE_ERROR',
  /** A worker died after the request may have been sent, and repeating it is not known to be safe. */
  'OUTCOME_UNKNOWN',
  'WORKER_LOST',
  'EXECUTION_TIMEOUT',
  'SNAPSHOT_UNREADABLE',
  'ENGINE_ERROR',
] as const;
export type ExecutionErrorCode = (typeof EXECUTION_ERROR_CODES)[number];

export interface ExecutionErrorDto {
  code: ExecutionErrorCode;
  message: string;
  nodeId: string | null;
}

/** Characters of JSON accepted as manual input. */
export const EXECUTION_INPUT_LIMIT = 256_000;

/** `Idempotency-Key` header of the endpoints that create an execution. */
export const idempotencyKeySchema = z
  .string()
  .regex(/^[A-Za-z0-9_.:-]{8,128}$/, 'must be 8-128 letters, digits or "_.:-"');

export const runWorkflowBodySchema = z.strictObject({
  /** Published version to run; default: the active one, otherwise the latest. */
  version: z.int().min(1).optional(),
  input: z.record(z.string(), z.unknown()).default({}),
});
export type RunWorkflowBody = z.infer<typeof runWorkflowBodySchema>;

export const retryExecutionBodySchema = z.strictObject({
  /** Keep the results of completed nodes and continue from the rest; otherwise start over. */
  fromFailedNode: z.boolean().default(true),
});

export const listExecutionsQuerySchema = paginationQuerySchema.extend({
  workflowId: objectIdSchema.optional(),
  status: z.enum(EXECUTION_STATUSES).optional(),
  from: z.iso.datetime().optional(),
  to: z.iso.datetime().optional(),
});
export type ListExecutionsQuery = z.infer<typeof listExecutionsQuerySchema>;

export const listApprovalsQuerySchema = paginationQuerySchema.extend({
  status: z.enum(APPROVAL_STATUSES).optional(),
});
export type ListApprovalsQuery = z.infer<typeof listApprovalsQuerySchema>;

export const approvalDecisionBodySchema = z.strictObject({
  decision: z.enum(['approved', 'rejected']),
  comment: z.string().trim().max(2000).optional(),
});
export type ApprovalDecisionBody = z.infer<typeof approvalDecisionBodySchema>;

/** Answer of every endpoint that starts an execution. */
export interface ExecutionStartedDto {
  executionId: string;
  /** False when the idempotency key was seen before: this is the execution it started then. */
  created: boolean;
}

export interface ExecutionSummaryDto {
  id: string;
  orgId: string;
  workspaceId: string;
  workflowId: string;
  workflowVersion: number;
  status: ExecutionStatus;
  trigger: { type: TriggerType; actorUserId: string | null };
  /** Execution this one retries. */
  retryOf: string | null;
  error: ExecutionErrorDto | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  durationMs: number | null;
}

export interface NodeAttemptDto {
  attempt: number;
  startedAt: string;
  finishedAt: string;
  error: { code: ExecutionErrorCode; message: string };
}

export interface NodeRunDto {
  nodeId: string;
  nodeType: NodeType;
  status: NodeRunStatus;
  /** Attempt that is pending, running or produced the result. */
  attempt: number;
  retryCount: number;
  /** Earlier attempts that failed and were retried. */
  failedAttempts: NodeAttemptDto[];
  /** Branch taken by a condition or approval. */
  branch: SourceHandle | null;
  /** While pending: when the retry or the delay is due. */
  availableAt: string | null;
  /** Config with templates resolved; null until the node runs. */
  input: unknown;
  output: unknown;
  error: { code: ExecutionErrorCode; message: string } | null;
  startedAt: string | null;
  finishedAt: string | null;
  durationMs: number | null;
}

export interface ExecutionDto extends ExecutionSummaryDto {
  /** Results keyed by output node. */
  output: Record<string, unknown>;
  /** Nodes reached so far. */
  nodes: NodeRunDto[];
}

export type ExecutionStatsDto = Record<ExecutionStatus, number>;

export interface ApprovalDto {
  id: string;
  executionId: string;
  workflowId: string;
  nodeId: string;
  title: string;
  instructions: string;
  status: ApprovalStatus;
  decidedBy: string | null;
  decidedAt: string | null;
  comment: string | null;
  expiresAt: string;
  createdAt: string;
}

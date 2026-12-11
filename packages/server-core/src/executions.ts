import mongoose, { Types, type ClientSession, type UpdateQuery } from 'mongoose';
import {
  ACTIVE_EXECUTION_STATUSES,
  type AdvanceReason,
  type ExecutionStartedDto,
  type TriggerType,
} from '@flowforge/shared';
import { AppError } from './errors.js';
import { ApprovalModel, ExecutionModel, NodeRunModel, type Execution } from './models/index.js';
import { writeOutbox } from './outbox.js';

// State changes that both the API and the execution worker make. Everything else about running an
// execution belongs to the worker.

/** How long work may look lost before the reconciler intervenes. */
export const RECOVERY_GRACE_MS = 60_000;

const oid = (id: string) => new Types.ObjectId(id);
const isDuplicateKey = (err: unknown) => (err as { code?: unknown }).code === 11000;

/** Result of a node that can be carried over to a new execution. */
export interface CompletedNodeRun {
  nodeId: string;
  nodeType: string;
  attempt: number;
  branch: string | null;
  inputJson: string | null;
  outputJson: string | null;
  startedAt: Date | null;
  finishedAt: Date | null;
  durationMs: number | null;
}

export interface NewExecution {
  workspaceId: Types.ObjectId;
  workflowId: Types.ObjectId;
  workflowVersionId: Types.ObjectId;
  workflowVersion: number;
  trigger: { type: TriggerType; actorUserId: string | null; payload: unknown };
  priority: number;
  retryOf?: Types.ObjectId;
  completedRuns?: CompletedNodeRun[];
}

export interface StartRequest {
  orgId: string;
  idempotencyKey: string;
  /** Hash of everything that defines the request; a reused key must come with the same one. */
  requestHash: string;
  traceId: string;
}

/**
 * Creates an execution and the event that starts it, atomically and at most once per idempotency
 * key: repeating the request returns the execution it started the first time. `build` runs inside
 * the transaction, so what it reads (is the workflow still active?) is consistent.
 */
export async function startExecution(
  request: StartRequest,
  build: (session: ClientSession) => Promise<NewExecution>,
): Promise<ExecutionStartedDto> {
  const orgId = oid(request.orgId);
  const { idempotencyKey, requestHash, traceId } = request;

  const findExisting = async (): Promise<ExecutionStartedDto | null> => {
    const existing = await ExecutionModel.findOne(
      { orgId, idempotencyKey },
      { requestHash: 1 },
    ).lean();
    if (!existing) return null;
    if (existing.requestHash !== requestHash) {
      throw new AppError('CONFLICT', 'This idempotency key was used for a different request');
    }
    return { executionId: existing._id.toString(), created: false };
  };

  const existing = await findExisting();
  if (existing) return existing;
  try {
    return await mongoose.connection.transaction(async (session) => {
      const { trigger, completedRuns = [], ...fields } = await build(session);
      const executionId = new Types.ObjectId();
      await ExecutionModel.create(
        [
          {
            _id: executionId,
            ...fields,
            orgId,
            trigger: {
              type: trigger.type,
              actorUserId: trigger.actorUserId ? oid(trigger.actorUserId) : null,
              payloadJson: JSON.stringify(trigger.payload),
            },
            idempotencyKey,
            requestHash,
            traceId,
          },
        ],
        { session },
      );
      if (completedRuns.length > 0) {
        await NodeRunModel.insertMany(
          completedRuns.map((run) => ({ ...run, orgId, executionId, status: 'completed' })),
          { session },
        );
      }
      await requestAdvance(session, { _id: executionId, orgId }, 'start');
      return { executionId: executionId.toString(), created: true };
    });
  } catch (err) {
    // A concurrent request with the same key won the race.
    const winner = isDuplicateKey(err) ? await findExisting() : null;
    if (winner) return winner;
    throw err;
  }
}

/**
 * Asks the engine to look at an execution, as part of the caller's transaction. Returns the
 * updated execution, or null if it has already finished (or is another organization's).
 */
export async function requestAdvance(
  session: ClientSession,
  target: { _id: Types.ObjectId; orgId: Types.ObjectId },
  reason: AdvanceReason,
  set: UpdateQuery<Execution>['$set'] = {},
) {
  const execution = await ExecutionModel.findOneAndUpdate(
    {
      _id: target._id,
      orgId: target.orgId,
      status: { $in: [...ACTIVE_EXECUTION_STATUSES] },
    },
    {
      $inc: { revision: 1, advanceSeq: 1 },
      $set: { ...set, nextCheckAt: new Date(Date.now() + RECOVERY_GRACE_MS) },
    },
    { session, returnDocument: 'after' },
  ).lean();
  if (!execution) return null;
  const executionId = execution._id.toString();
  const jobId = `advance-${executionId}-${execution.advanceSeq}`;
  await ExecutionModel.updateOne(
    { _id: execution._id },
    { $set: { advanceJobId: jobId } },
    { session },
  );
  await writeOutbox(session, [
    {
      type: 'execution.advance',
      payload: {
        v: 1,
        orgId: execution.orgId.toString(),
        executionId,
        reason,
        traceId: execution.traceId,
      },
      jobId,
      priority: execution.priority,
    },
  ]);
  return execution;
}

export interface ApprovalDecision {
  decision: 'approved' | 'rejected' | 'expired';
  decidedBy: string | null;
  comment: string | null;
}

/**
 * Settles a pending approval, completes its node and resumes the execution. Returns null if the
 * approval is no longer pending, so of two concurrent decisions exactly one counts.
 */
export async function settleApproval(
  session: ClientSession,
  target: { _id: Types.ObjectId; orgId: Types.ObjectId },
  { decision, decidedBy, comment }: ApprovalDecision,
) {
  const now = new Date();
  const approval = await ApprovalModel.findOneAndUpdate(
    {
      _id: target._id,
      orgId: target.orgId,
      status: 'pending',
      // A person cannot decide after the deadline, even if the sweep has not run yet.
      ...(decision !== 'expired' && { expiresAt: { $gt: now } }),
    },
    {
      $set: {
        status: decision,
        decidedBy: decidedBy ? oid(decidedBy) : null,
        decidedAt: now,
        comment,
      },
    },
    { session, returnDocument: 'after' },
  ).lean();
  if (!approval) return null;
  await NodeRunModel.updateOne(
    {
      executionId: approval.executionId,
      orgId: approval.orgId,
      nodeId: approval.nodeId,
      status: 'waiting_approval',
    },
    {
      $set: {
        status: 'completed',
        branch: decision === 'approved' ? 'approved' : 'rejected',
        outputJson: JSON.stringify({ decision, decidedBy, decidedAt: now.toISOString(), comment }),
        finishedAt: now,
        durationMs: now.getTime() - approval.createdAt.getTime(),
      },
    },
    { session },
  );
  await requestAdvance(session, { _id: approval.executionId, orgId: approval.orgId }, 'resume');
  return approval;
}

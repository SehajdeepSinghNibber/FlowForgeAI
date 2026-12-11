import mongoose from 'mongoose';
import type { RunNodeJob } from '@flowforge/shared';
import {
  ApprovalModel,
  ExecutionModel,
  NodeRunModel,
  OutboxEventModel,
  RECOVERY_GRACE_MS,
  requestAdvance,
  settleApproval,
  writeOutbox,
} from '@flowforge/server-core';
import type { Queue } from 'bullmq';
import { jobIsLive } from '../queues.js';
import { forceFail, nextCheck, nodeJobId } from './advance.js';
import type { EngineContext, ExecutionDoc, NodeRunDoc } from './context.js';

const BATCH = 200;
/** Interventions without any progress in between before an execution is given up. */
const MAX_RECOVERIES = 20;
const MAX_REDISPATCHES = 10;

/**
 * Repairs executions whose next step got lost: Redis was wiped, a job exhausted its attempts
 * during an outage, a worker died at a bad moment. It compares what MongoDB says should happen
 * with what the queues hold and publishes only what is missing. Also enforces deadlines and
 * expires approvals.
 *
 * Runs on a timer in every worker rather than as a queue job, because it must work after Redis
 * lost everything. Claiming an execution by moving `nextCheckAt` keeps workers off each other.
 */
export async function reconcile(ctx: EngineContext): Promise<{ checked: number }> {
  await expireApprovals(ctx);
  let checked = 0;
  while (checked < BATCH) {
    const now = new Date();
    const claimedUntil = new Date(now.getTime() + RECOVERY_GRACE_MS);
    const execution = await ExecutionModel.findOneAndUpdate(
      { nextCheckAt: { $lte: now } },
      { $set: { nextCheckAt: claimedUntil } },
      { sort: { nextCheckAt: 1 }, returnDocument: 'after' },
    ).lean();
    if (!execution) break;
    checked++;
    try {
      await reconcileExecution(ctx, execution, claimedUntil);
    } catch (err) {
      ctx.logger.error({ err, executionId: execution._id }, 'reconciling an execution failed');
    }
  }
  if (checked > 0) ctx.wakeRelay();
  return { checked };
}

async function reconcileExecution(
  ctx: EngineContext,
  execution: ExecutionDoc,
  claimedUntil: Date,
): Promise<void> {
  const now = new Date();
  const mine = { orgId: execution.orgId, executionId: execution._id };
  const open = await NodeRunModel.find(
    { ...mine, status: { $in: ['pending', 'running'] } },
    { inputJson: 0, outputJson: 0, failedAttempts: 0 },
  ).lean();

  for (const run of open) {
    const due = run.status === 'pending' ? run.availableAt : run.leaseUntil;
    if (due && due > now) continue;
    if (run.jobId && (await isPending(ctx.queues.nodes, run.jobId))) continue;
    await redispatch(ctx, execution, run);
  }

  const overdue = execution.deadlineAt && execution.deadlineAt <= now;
  const stopping = execution.status === 'cancelling' || execution.error;
  const idle = open.length === 0 || (stopping && open.every((r) => r.status === 'pending'));
  if (overdue || idle) {
    const { advanceJobId } = execution;
    if (advanceJobId && (await isPending(ctx.queues.orchestration, advanceJobId))) return;
    if (execution.recoveries >= MAX_RECOVERIES) {
      ctx.logger.error({ executionId: execution._id }, 'giving up on execution');
      return forceFail(execution);
    }
    await mongoose.connection.transaction((session) =>
      // The advance handler resets the counter, so it only grows while the handler never succeeds.
      requestAdvance(session, execution, 'reconcile', { recoveries: execution.recoveries + 1 }),
    );
    return;
  }
  // Unless the engine scheduled a check itself in the meantime.
  await ExecutionModel.updateOne(
    { _id: execution._id, nextCheckAt: claimedUntil },
    { $set: { nextCheckAt: nextCheck(open, execution.deadlineAt ?? null, now) } },
  );
}

/** The job is in the queue, or its outbox event is still on the way there. */
async function isPending(queue: Queue, jobId: string): Promise<boolean> {
  const unpublished = await OutboxEventModel.exists({
    jobId,
    status: { $in: ['pending', 'publishing'] },
  });
  return unpublished !== null || (await jobIsLive(queue, jobId));
}

/** Publishes a new job for a node whose job is gone. The attempt stays the same. */
async function redispatch(
  ctx: EngineContext,
  execution: ExecutionDoc,
  run: NodeRunDoc,
): Promise<void> {
  const { executionId, orgId, nodeId, attempt } = run;
  const unchanged = { _id: run._id, status: run.status, attempt, jobId: run.jobId ?? null };
  ctx.logger.warn({ executionId, nodeId, attempt, status: run.status }, 'node job lost');

  await mongoose.connection.transaction(async (session) => {
    if (run.redispatches >= MAX_REDISPATCHES) {
      const message = 'The job of this node was lost repeatedly';
      const failed = await NodeRunModel.updateOne(
        { ...unchanged, leaseToken: run.leaseToken ?? null },
        {
          $set: {
            status: 'failed',
            error: { code: 'WORKER_LOST', message },
            finishedAt: new Date(),
            leaseToken: null,
            leaseUntil: null,
          },
        },
        { session },
      );
      if (failed.matchedCount > 0) await requestAdvance(session, execution, 'node_finished');
      return;
    }
    const redispatches = run.redispatches + 1;
    const jobId = nodeJobId(executionId.toString(), nodeId, attempt, redispatches);
    const updated = await NodeRunModel.updateOne(
      unchanged,
      { $set: { jobId, redispatches } },
      { session },
    );
    if (updated.matchedCount === 0) return;
    const payload: RunNodeJob = {
      v: 1,
      orgId: orgId.toString(),
      executionId: executionId.toString(),
      nodeId,
      attempt,
      traceId: execution.traceId,
    };
    await writeOutbox(session, [
      { type: 'node.dispatch', payload, jobId, priority: execution.priority },
    ]);
  });
}

async function expireApprovals(ctx: EngineContext): Promise<void> {
  const expired = await ApprovalModel.find(
    { status: 'pending', expiresAt: { $lte: new Date() } },
    { orgId: 1 },
  )
    .limit(BATCH)
    .lean();
  for (const approval of expired) {
    try {
      await mongoose.connection.transaction((session) =>
        settleApproval(session, approval, { decision: 'expired', decidedBy: null, comment: null }),
      );
    } catch (err) {
      ctx.logger.error({ err, approvalId: approval._id }, 'expiring an approval failed');
    }
  }
  if (expired.length > 0) ctx.wakeRelay();
}

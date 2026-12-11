import mongoose, { type ClientSession } from 'mongoose';
import {
  ACTIVE_EXECUTION_STATUSES,
  isTriggerType,
  type AdvanceJob,
  type ExecutionErrorCode,
  type ExecutionStatus,
  type WorkflowNode,
} from '@flowforge/shared';
import {
  ApprovalModel,
  ExecutionModel,
  NodeRunModel,
  RECOVERY_GRACE_MS,
  WorkflowModel,
  requestAdvance,
  writeOutbox,
} from '@flowforge/server-core';
import {
  SnapshotError,
  oid,
  type EngineContext,
  type ExecutionDoc,
  type NodeRunDoc,
} from './context.js';
import { planNext, type RunState } from './plan.js';

interface ExecutionError {
  code: ExecutionErrorCode;
  message: string;
  nodeId: string | null;
}

const ACTIVE = { $in: [...ACTIVE_EXECUTION_STATUSES] };

export const nodeJobId = (executionId: string, nodeId: string, attempt: number, retry = 0) =>
  `node-${executionId}-${nodeId}-${attempt}${retry > 0 ? `-r${retry}` : ''}`;

/**
 * Moves an execution forward: starts it, schedules the nodes that became ready, skips the ones on
 * branches not taken, and finishes it. Idempotent and safe to run concurrently: everything is
 * derived from MongoDB inside one transaction that always writes the execution, so two handlers
 * of the same execution conflict and one of them starts over on the new state.
 */
export async function advanceExecution(ctx: EngineContext, job: AdvanceJob): Promise<void> {
  const target = { _id: oid(job.executionId), orgId: oid(job.orgId) };
  const status = await mongoose.connection.transaction(async (session) => {
    const execution = await ExecutionModel.findOneAndUpdate(
      { ...target, status: ACTIVE },
      { $inc: { revision: 1 }, $set: { recoveries: 0 } },
      { session, returnDocument: 'after' },
    ).lean();
    if (!execution) return null; // Finished already, or not this organization's.
    return advance(ctx, session, execution);
  });
  ctx.wakeRelay();
  if (status) {
    const { executionId, orgId, traceId, reason } = job;
    ctx.logger.info({ executionId, orgId, traceId, reason, status }, 'execution advanced');
  }
}

async function advance(
  ctx: EngineContext,
  session: ClientSession,
  execution: ExecutionDoc,
): Promise<ExecutionStatus> {
  const now = new Date();
  let snapshot;
  try {
    snapshot = await ctx.loadSnapshot(execution);
  } catch (err) {
    if (!(err instanceof SnapshotError)) throw err;
    const error = { code: 'SNAPSHOT_UNREADABLE' as const, message: err.message, nodeId: null };
    return stop(session, execution, await loadRuns(session, execution), error, now);
  }
  const { definition, stages } = snapshot;

  const runs = await loadRuns(session, execution);
  const state = new Map<string, RunState>(
    runs.map((r) => [r.nodeId, { status: r.status, branch: r.branch ?? null }]),
  );
  let plan = planNext(definition, stages, state);

  // ----- Cancellation, failure and timeout all stop the execution -----
  const failed = runs.find((r) => r.status === 'failed');
  let error: ExecutionError | null = execution.error
    ? { ...execution.error, nodeId: execution.error.nodeId ?? null }
    : null;
  if (!error && failed?.error) {
    error = { code: failed.error.code, message: failed.error.message, nodeId: failed.nodeId };
  }
  let abort = false;
  // Without an error or a cancellation, a node is cancelled only because the deadline passed on the
  // clock of its worker. That counts even if this clock is behind: nothing else would happen.
  const overdue =
    (execution.deadlineAt !== null &&
      execution.deadlineAt !== undefined &&
      execution.deadlineAt <= now) ||
    runs.some((r) => r.status === 'cancelled');
  if (overdue && !error && !plan.complete && execution.status !== 'cancelling') {
    const message = `The execution took longer than ${definition.settings.timeoutMs} ms`;
    error = { code: 'EXECUTION_TIMEOUT', message, nodeId: null };
    abort = true;
  }
  if (error || execution.status === 'cancelling') {
    return stop(session, execution, runs, error, now, abort);
  }

  // ----- Start -----
  const limit = definition.settings.maxConcurrentExecutions;
  if (execution.status === 'queued') {
    if (limit !== null && !(await takeSlot(session, execution, limit))) {
      const nextCheckAt = new Date(now.getTime() + RECOVERY_GRACE_MS);
      await save(session, execution, { blocked: true, nextCheckAt });
      return 'queued';
    }
    const trigger = definition.nodes.find((n) => isTriggerType(n.type))!;
    if (!state.has(trigger.id)) {
      await NodeRunModel.create(
        [
          {
            ...owner(execution, trigger),
            status: 'completed',
            outputJson: execution.trigger.payloadJson,
            startedAt: now,
            finishedAt: now,
            durationMs: 0,
          },
        ],
        { session },
      );
      state.set(trigger.id, { status: 'completed', branch: null });
      plan = planNext(definition, stages, state);
    }
  }

  // ----- Schedule what became ready -----
  if (plan.skipped.length > 0) {
    await NodeRunModel.insertMany(
      plan.skipped.map((node) => ({
        ...owner(execution, node),
        status: 'skipped',
        finishedAt: now,
      })),
      { session },
    );
  }
  const scheduled = plan.ready.map((node) => {
    const delay = node.type === 'logic.delay' ? node.config.durationMs : 0;
    return {
      ...owner(execution, node),
      status: 'pending' as const,
      attempt: 1,
      availableAt: new Date(now.getTime() + delay),
      // A delay node has started; it just takes long to finish.
      startedAt: delay > 0 ? now : null,
      jobId: nodeJobId(execution._id.toString(), node.id, 1),
    };
  });
  if (scheduled.length > 0) {
    await NodeRunModel.insertMany(scheduled, { session });
    await writeOutbox(
      session,
      scheduled.map((run) => ({
        type: 'node.dispatch' as const,
        payload: {
          v: 1 as const,
          orgId: execution.orgId.toString(),
          executionId: execution._id.toString(),
          nodeId: run.nodeId,
          attempt: run.attempt,
          traceId: execution.traceId,
        },
        jobId: run.jobId,
        priority: execution.priority,
        runAt: run.availableAt,
      })),
    );
  }
  if (plan.complete) return finish(session, execution, 'succeeded', null, now);

  // ----- Status and clocks -----
  const open = [...runs, ...scheduled];
  const busy = open.some(isWorking);
  const unsettled = open.some((r) => r.status === 'pending' || r.status === 'running');
  const activeMs = execution.activeMs + (busy ? 0 : sinceActive(execution, now));
  const activeSince = busy ? (execution.activeSince ?? now) : null;
  const deadlineAt = activeSince
    ? new Date(activeSince.getTime() + definition.settings.timeoutMs - activeMs)
    : null;
  const status = unsettled ? 'running' : 'waiting_approval';
  await save(session, execution, {
    status,
    blocked: false,
    startedAt: execution.startedAt ?? now,
    activeMs,
    activeSince,
    deadlineAt,
    nextCheckAt: unsettled ? nextCheck(open, deadlineAt, now) : null,
  });
  return status;
}

type OpenRun = Pick<NodeRunDoc, 'status' | 'nodeType' | 'availableAt'>;

/** Delays and approvals do not count against the execution's time budget. */
const isWorking = (run: OpenRun) =>
  run.status === 'running' || (run.status === 'pending' && run.nodeType !== 'logic.delay');

const sinceActive = (execution: ExecutionDoc, now: Date) =>
  execution.activeSince ? now.getTime() - execution.activeSince.getTime() : 0;

/** Earliest moment at which something would be overdue, but never sooner than the grace period. */
export function nextCheck(runs: OpenRun[], deadlineAt: Date | null, now: Date): Date {
  const grace = now.getTime() + RECOVERY_GRACE_MS;
  const due = runs
    .filter((r) => r.status === 'pending' || r.status === 'running')
    .map((r) =>
      r.status === 'pending' && r.availableAt
        ? Math.max(grace, r.availableAt.getTime() + RECOVERY_GRACE_MS)
        : grace,
    );
  // The deadline needs to be noticed on time even if nothing else happens until then.
  if (deadlineAt) due.push(Math.max(now.getTime(), deadlineAt.getTime()));
  return new Date(due.length > 0 ? Math.min(...due) : grace);
}

const owner = (execution: ExecutionDoc, node: WorkflowNode) => ({
  orgId: execution.orgId,
  executionId: execution._id,
  nodeId: node.id,
  nodeType: node.type,
});

function loadRuns(session: ClientSession, execution: ExecutionDoc) {
  return NodeRunModel.find(
    { orgId: execution.orgId, executionId: execution._id },
    { inputJson: 0, outputJson: 0, failedAttempts: 0 },
    { session },
  ).lean();
}

async function save(
  session: ClientSession,
  execution: ExecutionDoc,
  set: Partial<ExecutionDoc>,
): Promise<void> {
  await ExecutionModel.updateOne({ _id: execution._id }, { $set: set }, { session });
}

/**
 * Stops an execution. Nodes that have not started are cancelled; running ones are left to report
 * their outcome (a request in flight may well have succeeded, and that must be recorded), so the
 * execution finishes once the last of them has. On cancellation and timeout they are also told to
 * abort.
 */
async function stop(
  session: ClientSession,
  execution: ExecutionDoc,
  runs: OpenRun[],
  error: ExecutionError | null,
  now: Date,
  abort = false,
): Promise<ExecutionStatus> {
  await cancelWaiting(session, execution, ['pending', 'waiting_approval'], now);
  if (runs.some((r) => r.status === 'running')) {
    const nextCheckAt = new Date(now.getTime() + RECOVERY_GRACE_MS);
    await save(session, execution, {
      error,
      nextCheckAt,
      deadlineAt: null,
      ...(abort && { abortRequested: true }),
    });
    return execution.status;
  }
  const status = execution.status === 'cancelling' ? 'cancelled' : 'failed';
  return finish(session, execution, status, error, now);
}

async function cancelWaiting(
  session: ClientSession,
  execution: ExecutionDoc,
  statuses: NodeRunDoc['status'][],
  now: Date,
): Promise<void> {
  const mine = { orgId: execution.orgId, executionId: execution._id };
  await NodeRunModel.updateMany(
    { ...mine, status: { $in: statuses } },
    { $set: { status: 'cancelled', finishedAt: now, leaseToken: null, leaseUntil: null } },
    { session },
  );
  await ApprovalModel.updateMany(
    { ...mine, status: 'pending' },
    { $set: { status: 'cancelled', decidedAt: now } },
    { session },
  );
}

async function finish(
  session: ClientSession,
  execution: ExecutionDoc,
  status: 'succeeded' | 'failed' | 'cancelled',
  error: ExecutionError | null,
  now: Date,
): Promise<ExecutionStatus> {
  const startedAt = execution.startedAt ?? (status === 'succeeded' ? now : null);
  await save(session, execution, {
    status,
    error,
    blocked: false,
    startedAt,
    finishedAt: now,
    durationMs: startedAt ? now.getTime() - startedAt.getTime() : null,
    activeMs: execution.activeMs + sinceActive(execution, now),
    activeSince: null,
    deadlineAt: null,
    nextCheckAt: null,
  });
  await releaseSlot(session, execution);
  return status;
}

/** Last resort for an execution the engine keeps failing to advance. */
export async function forceFail(target: {
  _id: ExecutionDoc['_id'];
  orgId: ExecutionDoc['orgId'];
}): Promise<void> {
  await mongoose.connection.transaction(async (session) => {
    const execution = await ExecutionModel.findOneAndUpdate(
      { _id: target._id, orgId: target.orgId, status: ACTIVE },
      { $inc: { revision: 1 } },
      { session, returnDocument: 'after' },
    ).lean();
    if (!execution) return;
    const now = new Date();
    await cancelWaiting(session, execution, ['pending', 'waiting_approval', 'running'], now);
    const message = 'The engine repeatedly failed to continue this execution';
    const error = { code: 'ENGINE_ERROR' as const, message, nodeId: null };
    const status = execution.status === 'cancelling' ? 'cancelled' : 'failed';
    await finish(session, execution, status, error, now);
  });
}

// ---------- maxConcurrentExecutions ----------

const runningSiblings = (execution: ExecutionDoc) => ({
  orgId: execution.orgId,
  workflowId: execution.workflowId,
  _id: { $ne: execution._id },
  status: { $in: ['running', 'waiting_approval', 'cancelling'] as ExecutionStatus[] },
});

/** Two executions cannot both take the last slot: each check writes the workflow and conflicts. */
async function lockSlots(session: ClientSession, execution: ExecutionDoc): Promise<void> {
  await WorkflowModel.updateOne(
    { _id: execution.workflowId, orgId: execution.orgId },
    { $inc: { slotVersion: 1 } },
    { session, timestamps: false },
  );
}

async function takeSlot(
  session: ClientSession,
  execution: ExecutionDoc,
  limit: number,
): Promise<boolean> {
  await lockSlots(session, execution);
  const running = await ExecutionModel.countDocuments(runningSiblings(execution), { session });
  return running < limit;
}

/**
 * Wakes the oldest execution waiting for a slot. If one blocks itself at this very moment it may
 * be missed here; the reconciler re-checks blocked executions.
 */
async function releaseSlot(session: ClientSession, execution: ExecutionDoc): Promise<void> {
  const waiting = await ExecutionModel.findOne(
    {
      orgId: execution.orgId,
      workflowId: execution.workflowId,
      status: 'queued',
      blocked: true,
    },
    { orgId: 1 },
    { session, sort: { _id: 1 } },
  ).lean();
  if (!waiting) return;
  await lockSlots(session, execution);
  await requestAdvance(session, waiting, 'slot_free', { blocked: false });
}

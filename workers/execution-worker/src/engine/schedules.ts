import { createHash } from 'node:crypto';
import type { Job } from 'bullmq';
import { EXECUTION_PRIORITY, fireScheduleJobSchema, type SyncScheduleJob } from '@flowforge/shared';
import { WorkflowModel, startExecution } from '@flowforge/server-core';
import { oid, type EngineContext } from './context.js';

const schedulerId = (workflowId: string) => `schedule-${workflowId}`;

/** The schedule a workflow should have right now, or null. */
async function desiredSchedule({ orgId, workflowId }: SyncScheduleJob) {
  const workflow = await WorkflowModel.findOne(
    { _id: oid(workflowId), orgId: oid(orgId), deletedAt: null, isActive: true },
    { activeTrigger: 1 },
  ).lean();
  const trigger = workflow?.activeTrigger;
  return trigger?.type === 'trigger.schedule' && trigger.cron && trigger.timezone
    ? { pattern: trigger.cron, tz: trigger.timezone }
    : null;
}

/**
 * Makes the BullMQ job scheduler match the workflow. It looks at the current state instead of
 * applying a change, so events may arrive late, twice or out of order.
 */
export async function syncSchedule(ctx: EngineContext, job: SyncScheduleJob): Promise<void> {
  const { schedules } = ctx.queues;
  const id = schedulerId(job.workflowId);
  const desired = await desiredSchedule(job);
  if (!desired) {
    await schedules.removeJobScheduler(id);
    return;
  }
  const current = await schedules.getJobScheduler(id);
  if (current?.pattern === desired.pattern && current.tz === desired.tz) return;
  await schedules.upsertJobScheduler(id, desired, {
    name: 'fire',
    data: { v: 1, orgId: job.orgId, workflowId: job.workflowId },
    opts: { priority: EXECUTION_PRIORITY.schedule },
  });
  ctx.logger.info({ workflowId: job.workflowId, ...desired }, 'schedule registered');
}

/** Registers every active schedule; covers loss of Redis and workflows activated before Phase 7. */
export async function syncAllSchedules(ctx: EngineContext): Promise<void> {
  const active = WorkflowModel.find(
    { isActive: true, deletedAt: null, 'activeTrigger.type': 'trigger.schedule' },
    { orgId: 1 },
  )
    .lean()
    .cursor();
  for await (const workflow of active) {
    await syncSchedule(ctx, {
      v: 1,
      orgId: workflow.orgId.toString(),
      workflowId: workflow._id.toString(),
    });
  }
}

class ScheduleInactiveError extends Error {}

/** Starts the execution of one scheduled time; the idempotency key makes a second fire a no-op. */
export async function fireSchedule(ctx: EngineContext, job: Job): Promise<void> {
  const data = fireScheduleJobSchema.parse(job.data);
  const scheduledFor = new Date(job.opts.prevMillis ?? job.timestamp);
  const idempotencyKey = `schedule:${data.workflowId}:${scheduledFor.getTime()}`;
  try {
    const started = await startExecution(
      {
        orgId: data.orgId,
        idempotencyKey,
        requestHash: createHash('sha256').update(idempotencyKey).digest('hex'),
        traceId: idempotencyKey,
      },
      async (session) => {
        const workflow = await WorkflowModel.findOne(
          {
            _id: oid(data.workflowId),
            orgId: oid(data.orgId),
            deletedAt: null,
            isActive: true,
            'activeTrigger.type': 'trigger.schedule',
          },
          { draft: 0 },
          { session },
        ).lean();
        if (!workflow?.activeVersionId || !workflow.activeVersion) {
          throw new ScheduleInactiveError();
        }
        return {
          workspaceId: workflow.workspaceId,
          workflowId: workflow._id,
          workflowVersionId: workflow.activeVersionId,
          workflowVersion: workflow.activeVersion,
          priority: EXECUTION_PRIORITY.schedule,
          trigger: {
            type: 'trigger.schedule',
            actorUserId: null,
            payload: {
              firedAt: new Date().toISOString(),
              scheduledFor: scheduledFor.toISOString(),
              timezone: workflow.activeTrigger?.timezone ?? 'UTC',
            },
          },
        };
      },
    );
    ctx.logger.info({ ...started, workflowId: data.workflowId, scheduledFor }, 'schedule fired');
    ctx.wakeRelay();
  } catch (err) {
    if (!(err instanceof ScheduleInactiveError)) throw err;
    // The workflow was deactivated but its schedule survived; repair that here.
    await ctx.queues.schedules.removeJobScheduler(schedulerId(data.workflowId));
  }
}

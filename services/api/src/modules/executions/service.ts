import mongoose, { Types, type QueryFilter } from 'mongoose';
import {
  EXECUTION_INPUT_LIMIT,
  EXECUTION_PRIORITY,
  EXECUTION_STATUSES,
  WORKFLOW_LIMITS,
  exceedsDepth,
  isActiveExecution,
  isTriggerType,
  type ApprovalDecisionBody,
  type ApprovalDto,
  type ExecutionDto,
  type ExecutionStartedDto,
  type ExecutionStatsDto,
  type ExecutionSummaryDto,
  type ListApprovalsQuery,
  type ListExecutionsQuery,
  type NodeRunDto,
  type Page,
  type RunWorkflowBody,
  type TriggerType,
  type WorkflowDefinition,
} from '@flowforge/shared';
import {
  AppError,
  ApprovalModel,
  ExecutionModel,
  NodeRunModel,
  WorkflowModel,
  WorkflowVersionModel,
  requestAdvance,
  settleApproval,
  startExecution,
  type Approval,
  type Execution,
  type NodeRun,
} from '@flowforge/server-core';
import { sha256 } from '../../lib/crypto.js';
import { recordAudit, type AuditContext } from '../audit/service.js';

// The API starts executions, requests cancellation and records decisions. Everything in between is
// done by the execution worker; the two communicate through MongoDB and the outbox only.

type ExecutionDoc = Execution & { _id: Types.ObjectId };
/** Lists leave the trigger payload out. */
type ExecutionListDoc = Omit<ExecutionDoc, 'trigger'> & {
  trigger: Omit<ExecutionDoc['trigger'], 'payloadJson'>;
};
type ApprovalDoc = Approval & { _id: Types.ObjectId };

const oid = (id: string) => new Types.ObjectId(id);

/** Filter for one document of the org; malformed ids are a 404, not a cast error. */
function scoped(orgId: string, id: string, what: string) {
  if (!/^[a-f0-9]{24}$/.test(id)) throw new AppError('NOT_FOUND', `${what} not found`);
  return { _id: oid(id), orgId: oid(orgId) };
}

const iso = (date: Date | null | undefined) => date?.toISOString() ?? null;
const json = (text: string | null | undefined): unknown => (text ? JSON.parse(text) : null);

function toSummary(doc: ExecutionListDoc): ExecutionSummaryDto {
  return {
    id: doc._id.toString(),
    orgId: doc.orgId.toString(),
    workspaceId: doc.workspaceId.toString(),
    workflowId: doc.workflowId.toString(),
    workflowVersion: doc.workflowVersion,
    status: doc.status,
    trigger: {
      type: doc.trigger.type,
      actorUserId: doc.trigger.actorUserId?.toString() ?? null,
    },
    retryOf: doc.retryOf?.toString() ?? null,
    error: doc.error
      ? { code: doc.error.code, message: doc.error.message, nodeId: doc.error.nodeId ?? null }
      : null,
    createdAt: doc.createdAt.toISOString(),
    startedAt: iso(doc.startedAt),
    finishedAt: iso(doc.finishedAt),
    durationMs: doc.durationMs ?? null,
  };
}

const toNodeRun = (run: NodeRun): NodeRunDto => ({
  nodeId: run.nodeId,
  nodeType: run.nodeType,
  status: run.status,
  attempt: run.attempt,
  retryCount: run.attempt - 1,
  failedAttempts: run.failedAttempts.map((a) => ({
    attempt: a.attempt,
    startedAt: a.startedAt.toISOString(),
    finishedAt: a.finishedAt.toISOString(),
    error: { code: a.error.code, message: a.error.message },
  })),
  branch: run.branch ?? null,
  availableAt: run.status === 'pending' ? iso(run.availableAt) : null,
  input: json(run.inputJson),
  output: json(run.outputJson),
  error: run.error ? { code: run.error.code, message: run.error.message } : null,
  startedAt: iso(run.startedAt),
  finishedAt: iso(run.finishedAt),
  durationMs: run.durationMs ?? null,
});

// ---------- Starting ----------

/** Must run before anything recursive (serialization, hashing) touches the input. */
function checkInput(input: unknown): void {
  let message: string | null = null;
  if (exceedsDepth(input, WORKFLOW_LIMITS.depth)) {
    message = `must not be nested more than ${WORKFLOW_LIMITS.depth} levels deep`;
  } else if (JSON.stringify(input).length > EXECUTION_INPUT_LIMIT) {
    message = `must not be larger than ${EXECUTION_INPUT_LIMIT} characters`;
  }
  if (!message) return;
  throw new AppError('VALIDATION_FAILED', 'Request validation failed', {
    details: [{ path: 'input', message }],
  });
}

/** What the trigger would have produced, so any workflow can be tried out by hand. */
function manualPayload(type: TriggerType, definition: WorkflowDefinition, input: unknown) {
  const firedAt = new Date().toISOString();
  switch (type) {
    case 'trigger.manual':
      return { firedAt, input };
    case 'trigger.webhook':
      return { firedAt, deliveryId: 'manual', headers: {}, query: {}, body: input };
    case 'trigger.schedule': {
      const trigger = definition.nodes.find((n) => n.type === 'trigger.schedule');
      return { firedAt, scheduledFor: firedAt, timezone: trigger?.config.timezone ?? 'UTC' };
    }
  }
}

export interface StartContext {
  userId: string;
  idempotencyKey: string;
  traceId: string;
}

/** Runs a published version now. The workflow does not have to be active. */
export async function runWorkflow(
  orgId: string,
  workflowId: string,
  body: RunWorkflowBody,
  { userId, idempotencyKey, traceId }: StartContext,
): Promise<ExecutionStartedDto> {
  const filter = { ...scoped(orgId, workflowId, 'Workflow'), deletedAt: null };
  if (!(await WorkflowModel.exists(filter))) throw new AppError('NOT_FOUND', 'Workflow not found');
  checkInput(body.input);
  return startExecution(
    {
      orgId,
      // Scoped to user and workflow, so a key can only ever replay the caller's own request.
      idempotencyKey: `manual:${workflowId}:${userId}:${idempotencyKey}`,
      requestHash: sha256(JSON.stringify([body.version ?? null, body.input])),
      traceId,
    },
    async (session) => {
      const workflow = await WorkflowModel.findOne(filter, { draft: 0 }, { session }).lean();
      if (!workflow) throw new AppError('NOT_FOUND', 'Workflow not found');
      const number = body.version ?? workflow.activeVersion ?? workflow.latestVersion;
      if (number === 0) throw new AppError('CONFLICT', 'Publish the workflow before running it');
      const version = await WorkflowVersionModel.findOne(
        { orgId: workflow.orgId, workflowId: workflow._id, version: number },
        null,
        { session },
      ).lean();
      if (!version) throw new AppError('NOT_FOUND', 'Workflow version not found');
      const definition = version.definition as WorkflowDefinition;
      const type = definition.nodes.map((n) => n.type).find(isTriggerType)!;
      return {
        workspaceId: workflow.workspaceId,
        workflowId: workflow._id,
        workflowVersionId: version._id,
        workflowVersion: version.version,
        priority: EXECUTION_PRIORITY.manual,
        trigger: {
          type,
          actorUserId: userId,
          payload: manualPayload(type, definition, body.input),
        },
      };
    },
  );
}

/**
 * Runs a finished execution again on the same version with the same trigger data. A new execution
 * rather than a reopened one, so the history of the first is never rewritten.
 */
export async function retryExecution(
  orgId: string,
  id: string,
  fromFailedNode: boolean,
  { userId, idempotencyKey, traceId }: StartContext,
): Promise<ExecutionStartedDto> {
  const filter = scoped(orgId, id, 'Execution');
  if (!(await ExecutionModel.exists(filter))) {
    throw new AppError('NOT_FOUND', 'Execution not found');
  }
  return startExecution(
    {
      orgId,
      idempotencyKey: `retry:${id}:${userId}:${idempotencyKey}`,
      requestHash: sha256(String(fromFailedNode)),
      traceId,
    },
    async (session) => {
      const original = await ExecutionModel.findOne(filter, null, { session }).lean();
      if (!original) throw new AppError('NOT_FOUND', 'Execution not found');
      if (original.status !== 'failed' && original.status !== 'cancelled') {
        throw new AppError('CONFLICT', 'Only failed or cancelled executions can be retried');
      }
      const workflow = { _id: original.workflowId, orgId: original.orgId, deletedAt: null };
      if (!(await WorkflowModel.exists(workflow).session(session))) {
        throw new AppError('CONFLICT', 'The workflow of this execution was deleted');
      }
      const completed = fromFailedNode
        ? await NodeRunModel.find(
            { orgId: original.orgId, executionId: original._id, status: 'completed' },
            null,
            { session },
          ).lean()
        : [];
      return {
        workspaceId: original.workspaceId,
        workflowId: original.workflowId,
        workflowVersionId: original.workflowVersionId,
        workflowVersion: original.workflowVersion,
        priority: EXECUTION_PRIORITY.manual,
        retryOf: original._id,
        trigger: {
          type: original.trigger.type,
          actorUserId: userId,
          payload: json(original.trigger.payloadJson),
        },
        completedRuns: completed.map((run) => ({
          nodeId: run.nodeId,
          nodeType: run.nodeType,
          attempt: run.attempt,
          branch: run.branch ?? null,
          inputJson: run.inputJson ?? null,
          outputJson: run.outputJson ?? null,
          startedAt: run.startedAt ?? null,
          finishedAt: run.finishedAt ?? null,
          durationMs: run.durationMs ?? null,
        })),
      };
    },
  );
}

// ---------- Reading ----------

export async function listExecutions(
  orgId: string,
  query: ListExecutionsQuery,
): Promise<Page<ExecutionSummaryDto>> {
  const filter: QueryFilter<Execution> = { orgId: oid(orgId) };
  if (query.workflowId) filter.workflowId = oid(query.workflowId);
  if (query.status) filter.status = query.status;
  if (query.from || query.to) {
    filter.createdAt = {
      ...(query.from && { $gte: new Date(query.from) }),
      ...(query.to && { $lte: new Date(query.to) }),
    };
  }
  if (query.cursor) filter._id = { $lt: oid(query.cursor) };
  const docs = await ExecutionModel.find(filter, { 'trigger.payloadJson': 0 })
    .sort({ _id: -1 })
    .limit(query.limit + 1)
    .lean();
  const page = docs.slice(0, query.limit);
  return {
    items: page.map(toSummary),
    nextCursor: docs.length > query.limit ? (page.at(-1)?._id.toString() ?? null) : null,
  };
}

export async function getExecution(orgId: string, id: string): Promise<ExecutionDto> {
  const filter = scoped(orgId, id, 'Execution');
  const execution = await ExecutionModel.findOne(filter).lean();
  if (!execution) throw new AppError('NOT_FOUND', 'Execution not found');
  const runs = await NodeRunModel.find({ orgId: filter.orgId, executionId: filter._id })
    .sort({ _id: 1 })
    .lean();
  const nodes = runs.map(toNodeRun);
  const results = nodes.filter((n) => n.nodeType === 'output' && n.status === 'completed');
  return {
    ...toSummary(execution),
    nodes,
    output: Object.fromEntries(
      results.map((n) => [n.nodeId, (n.output as { value?: unknown } | null)?.value ?? null]),
    ),
  };
}

/** Number of executions of this organization per status. */
export async function executionStats(orgId: string): Promise<ExecutionStatsDto> {
  const counts = await Promise.all(
    EXECUTION_STATUSES.map(async (status) => [
      status,
      await ExecutionModel.countDocuments({ orgId: oid(orgId), status }),
    ]),
  );
  return Object.fromEntries(counts) as ExecutionStatsDto;
}

// ---------- Cancelling ----------

/** Requests cancellation; the worker stops running nodes and then marks the execution cancelled. */
export async function cancelExecution(
  orgId: string,
  id: string,
  userId: string,
  ctx: AuditContext,
): Promise<ExecutionSummaryDto> {
  const filter = scoped(orgId, id, 'Execution');
  return mongoose.connection.transaction(async (session) => {
    const current = await ExecutionModel.findOne(filter, null, { session }).lean();
    if (!current) throw new AppError('NOT_FOUND', 'Execution not found');
    if (current.status === 'cancelling' || current.status === 'cancelled') {
      return toSummary(current);
    }
    const updated = isActiveExecution(current.status)
      ? await requestAdvance(session, filter, 'cancel', {
          status: 'cancelling',
          abortRequested: true,
          cancelledBy: oid(userId),
        })
      : null;
    if (!updated) throw new AppError('CONFLICT', 'The execution has already finished');
    await recordAudit(
      ctx,
      { action: 'execution.cancelled', orgId, target: { type: 'execution', id } },
      session,
    );
    return toSummary(updated);
  });
}

// ---------- Approvals ----------

const toApproval = (doc: ApprovalDoc): ApprovalDto => ({
  id: doc._id.toString(),
  executionId: doc.executionId.toString(),
  workflowId: doc.workflowId.toString(),
  nodeId: doc.nodeId,
  title: doc.title,
  instructions: doc.instructions,
  status: doc.status,
  decidedBy: doc.decidedBy?.toString() ?? null,
  decidedAt: iso(doc.decidedAt),
  comment: doc.comment ?? null,
  expiresAt: doc.expiresAt.toISOString(),
  createdAt: doc.createdAt.toISOString(),
});

export async function listApprovals(
  orgId: string,
  { limit, cursor, status }: ListApprovalsQuery,
): Promise<Page<ApprovalDto>> {
  const filter: QueryFilter<Approval> = { orgId: oid(orgId) };
  if (status) filter.status = status;
  if (cursor) filter._id = { $lt: oid(cursor) };
  const docs = await ApprovalModel.find(filter)
    .sort({ _id: -1 })
    .limit(limit + 1)
    .lean();
  const page = docs.slice(0, limit);
  return {
    items: page.map(toApproval),
    nextCursor: docs.length > limit ? (page.at(-1)?._id.toString() ?? null) : null,
  };
}

export async function decideApproval(
  orgId: string,
  id: string,
  { decision, comment }: ApprovalDecisionBody,
  userId: string,
  ctx: AuditContext,
): Promise<ApprovalDto> {
  const filter = scoped(orgId, id, 'Approval');
  return mongoose.connection.transaction(async (session) => {
    const settled = await settleApproval(session, filter, {
      decision,
      decidedBy: userId,
      comment: comment || null,
    });
    if (!settled) {
      const exists = await ApprovalModel.exists(filter).session(session);
      if (!exists) throw new AppError('NOT_FOUND', 'Approval not found');
      throw new AppError('CONFLICT', 'This approval has already been decided or has expired');
    }
    await recordAudit(
      ctx,
      {
        action: 'approval.decided',
        orgId,
        target: { type: 'approval', id },
        metadata: { decision, executionId: settled.executionId.toString() },
      },
      session,
    );
    return toApproval(settled);
  });
}

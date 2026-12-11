import { Schema, model, type InferSchemaType } from 'mongoose';
import { EXECUTION_ERROR_CODES, EXECUTION_STATUSES, TRIGGER_TYPES } from '@flowforge/shared';

/**
 * One run of a workflow version. MongoDB is the only source of truth: Redis can be lost at any
 * moment and the reconciler rebuilds its jobs from these records.
 */
const executionSchema = new Schema(
  {
    orgId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true },
    workspaceId: { type: Schema.Types.ObjectId, ref: 'Workspace', required: true },
    workflowId: { type: Schema.Types.ObjectId, ref: 'Workflow', required: true },
    /** Pinned at creation; edits and publishes never affect a running execution. */
    workflowVersionId: { type: Schema.Types.ObjectId, ref: 'WorkflowVersion', required: true },
    workflowVersion: { type: Number, required: true },
    trigger: {
      type: new Schema(
        {
          type: { type: String, enum: TRIGGER_TYPES, required: true },
          actorUserId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
          /** JSON text; see `node_runs.outputJson` for why. */
          payloadJson: { type: String, required: true },
        },
        { _id: false },
      ),
      required: true,
    },
    /** Unique per org, prefixed by its source (`manual:`, `retry:`, `schedule:`, `webhook:`). */
    idempotencyKey: { type: String, required: true },
    /** Detects an idempotency key reused for a different request. */
    requestHash: { type: String, required: true },
    retryOf: { type: Schema.Types.ObjectId, ref: 'Execution', default: null },
    priority: { type: Number, required: true },
    traceId: { type: String, required: true },

    status: { type: String, enum: EXECUTION_STATUSES, required: true, default: 'queued' },
    error: {
      type: new Schema(
        {
          code: { type: String, enum: EXECUTION_ERROR_CODES, required: true },
          message: { type: String, required: true },
          nodeId: { type: String, default: null },
        },
        { _id: false },
      ),
      default: null,
    },
    /** Tells running nodes to stop: set on cancellation and timeout, not when a sibling fails. */
    abortRequested: { type: Boolean, required: true, default: false },
    cancelledBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },

    /** Incremented by every transaction that changes the execution, so concurrent ones conflict. */
    revision: { type: Number, required: true, default: 0 },
    /** Makes the job id of each `advance` request unique. */
    advanceSeq: { type: Number, required: true, default: 0 },
    advanceJobId: { type: String, default: null },
    /** Queued because the workflow is at `maxConcurrentExecutions`. */
    blocked: { type: Boolean, required: true, default: false },
    /** When the reconciler looks at it next; null when finished or waiting only for a person. */
    nextCheckAt: { type: Date, default: null },
    /** Reconciler interventions since the engine last made progress. */
    recoveries: { type: Number, required: true, default: 0 },

    /** Time spent working, excluding delays and approvals; `timeoutMs` limits it. */
    activeMs: { type: Number, required: true, default: 0 },
    activeSince: { type: Date, default: null },
    deadlineAt: { type: Date, default: null },

    startedAt: { type: Date, default: null },
    finishedAt: { type: Date, default: null },
    durationMs: { type: Number, default: null },
  },
  { timestamps: true },
);
executionSchema.index({ orgId: 1, idempotencyKey: 1 }, { unique: true });
executionSchema.index({ orgId: 1, _id: -1 });
executionSchema.index({ orgId: 1, workflowId: 1, _id: -1 });
executionSchema.index({ orgId: 1, status: 1, _id: -1 });
executionSchema.index({ workflowId: 1, status: 1, _id: 1 });
executionSchema.index(
  { nextCheckAt: 1 },
  { partialFilterExpression: { nextCheckAt: { $type: 'date' } } },
);

export type Execution = InferSchemaType<typeof executionSchema>;
export const ExecutionModel = model('Execution', executionSchema, 'executions');

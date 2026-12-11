import { Schema, model, type InferSchemaType } from 'mongoose';
import {
  EXECUTION_ERROR_CODES,
  NODE_RUN_STATUSES,
  NODE_TYPES,
  SOURCE_HANDLES,
} from '@flowforge/shared';

const errorFields = {
  code: { type: String, enum: EXECUTION_ERROR_CODES, required: true },
  message: { type: String, required: true },
};

/** State of one node within one execution. Created when the node becomes ready or is skipped. */
const nodeRunSchema = new Schema(
  {
    orgId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true },
    executionId: { type: Schema.Types.ObjectId, ref: 'Execution', required: true },
    nodeId: { type: String, required: true },
    nodeType: { type: String, enum: NODE_TYPES, required: true },
    status: { type: String, enum: NODE_RUN_STATUSES, required: true },
    /** Logical attempt, counted against the retry policy. Crash recoveries do not consume one. */
    attempt: { type: Number, required: true, default: 1 },
    failedAttempts: {
      type: [
        new Schema(
          {
            attempt: { type: Number, required: true },
            startedAt: { type: Date, required: true },
            finishedAt: { type: Date, required: true },
            error: { type: new Schema(errorFields, { _id: false }), required: true },
          },
          { _id: false },
        ),
      ],
      default: [],
    },
    branch: { type: String, enum: [...SOURCE_HANDLES, null], default: null },
    /**
     * JSON text rather than BSON: third-party responses may contain keys MongoDB interprets
     * (`$...`, dots) and must come back exactly as they were.
     */
    inputJson: { type: String, default: null },
    outputJson: { type: String, default: null },
    error: { type: new Schema(errorFields, { _id: false }), default: null },

    /** Earliest start: now, the end of a retry backoff, or the end of a delay node. */
    availableAt: { type: Date, default: null },
    /** Queue job expected to run it; lets the reconciler detect that the job was lost. */
    jobId: { type: String, default: null },
    /** Jobs published again because the previous one disappeared. */
    redispatches: { type: Number, required: true, default: 0 },
    /** Fencing token of the worker that owns the attempt. Results without it are discarded. */
    leaseToken: { type: String, default: null },
    leaseUntil: { type: Date, default: null },
    workerId: { type: String, default: null },
    /** Times the attempt was taken over from a worker that disappeared. */
    recoveries: { type: Number, required: true, default: 0 },
    /** Set just before an external call; a takeover then knows the call may have happened. */
    sideEffectAt: { type: Date, default: null },

    /** Start of the first and of the current attempt. */
    startedAt: { type: Date, default: null },
    attemptStartedAt: { type: Date, default: null },
    finishedAt: { type: Date, default: null },
    durationMs: { type: Number, default: null },
  },
  { timestamps: true },
);
/** Also what makes scheduling a node idempotent. */
nodeRunSchema.index({ executionId: 1, nodeId: 1 }, { unique: true });
nodeRunSchema.index({ orgId: 1, executionId: 1 });

export type NodeRun = InferSchemaType<typeof nodeRunSchema>;
export const NodeRunModel = model('NodeRun', nodeRunSchema, 'node_runs');

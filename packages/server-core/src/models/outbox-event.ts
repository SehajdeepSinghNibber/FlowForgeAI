import { Schema, model, type InferSchemaType } from 'mongoose';
import { OUTBOX_EVENT_TYPES } from '@flowforge/shared';

/**
 * Transactional outbox: a row is inserted in the same transaction as the change it announces and
 * turned into a queue job by the relay, so state and queue cannot diverge.
 */
const outboxEventSchema = new Schema(
  {
    type: { type: String, enum: OUTBOX_EVENT_TYPES, required: true },
    payload: { type: Schema.Types.Mixed, required: true },
    /** Deterministic BullMQ job id: publishing the same row twice adds one job. */
    jobId: { type: String, required: true },
    priority: { type: Number, default: null },
    /** The job becomes runnable at this time; null means at once. */
    runAt: { type: Date, default: null },
    status: {
      type: String,
      enum: ['pending', 'publishing', 'published', 'failed'],
      required: true,
      default: 'pending',
    },
    attempts: { type: Number, required: true, default: 0 },
    /** Pending: earliest (re)try. Publishing: end of the relay's lease. */
    availableAt: { type: Date, required: true },
    /** Identifies the relay's claim; a relay that lost its lease cannot settle the row. */
    claimToken: { type: String, default: null },
    publishedAt: { type: Date, default: null },
    lastError: { type: String, default: null },
  },
  { timestamps: true },
);
outboxEventSchema.index({ jobId: 1 }, { unique: true });
outboxEventSchema.index({ status: 1, availableAt: 1 });
/** Only published rows have the field set to a date, so unpublished ones never expire. */
outboxEventSchema.index({ publishedAt: 1 }, { expireAfterSeconds: 7 * 24 * 3600 });

export type OutboxEvent = InferSchemaType<typeof outboxEventSchema>;
export const OutboxEventModel = model('OutboxEvent', outboxEventSchema, 'outbox_events');

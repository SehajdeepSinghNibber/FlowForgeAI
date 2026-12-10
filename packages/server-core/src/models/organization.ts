import { Schema, model, type InferSchemaType } from 'mongoose';
import { PLAN_IDS } from '@flowforge/shared';

const organizationSchema = new Schema(
  {
    name: { type: String, required: true, trim: true },
    slug: { type: String, required: true },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    /** Denormalized plan for fast quota checks (billing arrives in Phase 11). */
    planId: { type: String, enum: PLAN_IDS, default: 'free' },
    /**
     * Incremented inside every transaction that changes roles or removes members, so concurrent
     * transactions that each preserve "at least one admin" conflict instead of both committing.
     */
    membershipVersion: { type: Number, default: 0 },
    /** Same technique for workflow activations, so the plan limit holds under concurrency. */
    activationVersion: { type: Number, default: 0 },
  },
  { timestamps: true },
);
organizationSchema.index({ slug: 1 }, { unique: true });

export type Organization = InferSchemaType<typeof organizationSchema>;
export const OrganizationModel = model('Organization', organizationSchema, 'organizations');

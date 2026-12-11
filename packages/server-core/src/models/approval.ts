import { Schema, model, type InferSchemaType } from 'mongoose';
import { APPROVAL_STATUSES } from '@flowforge/shared';

/** Human decision an execution waits for. */
const approvalSchema = new Schema(
  {
    orgId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true },
    executionId: { type: Schema.Types.ObjectId, ref: 'Execution', required: true },
    workflowId: { type: Schema.Types.ObjectId, ref: 'Workflow', required: true },
    nodeId: { type: String, required: true },
    title: { type: String, required: true },
    instructions: { type: String, default: '' },
    status: { type: String, enum: APPROVAL_STATUSES, required: true, default: 'pending' },
    decidedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    decidedAt: { type: Date, default: null },
    comment: { type: String, default: null },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true },
);
approvalSchema.index({ executionId: 1, nodeId: 1 }, { unique: true });
approvalSchema.index({ orgId: 1, status: 1, _id: -1 });
approvalSchema.index({ status: 1, expiresAt: 1 });

export type Approval = InferSchemaType<typeof approvalSchema>;
export const ApprovalModel = model('Approval', approvalSchema, 'approvals');

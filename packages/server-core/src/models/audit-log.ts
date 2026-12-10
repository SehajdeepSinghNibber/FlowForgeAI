import { Schema, model, type InferSchemaType } from 'mongoose';

/** Append-only record of security-relevant actions. No update or delete paths exist. */
const auditLogSchema = new Schema(
  {
    orgId: { type: Schema.Types.ObjectId, ref: 'Organization', default: null },
    actorUserId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    actorType: { type: String, enum: ['user', 'system', 'agent'], default: 'user' },
    action: { type: String, required: true },
    target: {
      type: new Schema({ type: String, id: String }, { _id: false }),
      default: null,
    },
    metadata: { type: Schema.Types.Mixed, default: {} },
    ip: { type: String, default: null },
    userAgent: { type: String, default: null },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);
auditLogSchema.index({ orgId: 1, _id: -1 });
auditLogSchema.index({ actorUserId: 1, _id: -1 });

export type AuditLog = InferSchemaType<typeof auditLogSchema>;
export const AuditLogModel = model('AuditLog', auditLogSchema, 'audit_logs');

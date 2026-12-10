import { Schema, model, type InferSchemaType } from 'mongoose';

/** Public endpoint and signing secret of a workflow's webhook trigger. One per workflow. */
const webhookTriggerSchema = new Schema(
  {
    orgId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true },
    workflowId: { type: Schema.Types.ObjectId, ref: 'Workflow', required: true },
    /** Random, unguessable part of the public URL. */
    publicId: { type: String, required: true },
    /** Encrypted rather than hashed: verifying an HMAC needs the original value. */
    secret: {
      type: new Schema(
        {
          ciphertext: { type: String, required: true },
          iv: { type: String, required: true },
          tag: { type: String, required: true },
          keyId: { type: String, required: true },
        },
        { _id: false },
      ),
      required: true,
      select: false,
    },
    secretHint: { type: String, required: true },
    secretRotatedAt: { type: Date, required: true },
    /** True while a version with a webhook trigger is active. */
    isEnabled: { type: Boolean, required: true, default: false },
  },
  { timestamps: true },
);
webhookTriggerSchema.index({ publicId: 1 }, { unique: true });
webhookTriggerSchema.index({ workflowId: 1 }, { unique: true });

export type WebhookTrigger = InferSchemaType<typeof webhookTriggerSchema>;
export const WebhookTriggerModel = model(
  'WebhookTrigger',
  webhookTriggerSchema,
  'webhook_triggers',
);

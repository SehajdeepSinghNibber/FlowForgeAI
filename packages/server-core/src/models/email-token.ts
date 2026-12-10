import { Schema, model, type InferSchemaType } from 'mongoose';

/** Single-use email verification / password reset token, stored as a SHA-256 hash. */
const emailTokenSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    purpose: { type: String, enum: ['verify_email', 'reset_password'], required: true },
    tokenHash: { type: String, required: true },
    expiresAt: { type: Date, required: true },
    usedAt: { type: Date, default: null },
  },
  { timestamps: true },
);
emailTokenSchema.index({ tokenHash: 1 }, { unique: true });
emailTokenSchema.index({ userId: 1, purpose: 1 });
emailTokenSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export type EmailToken = InferSchemaType<typeof emailTokenSchema>;
export const EmailTokenModel = model('EmailToken', emailTokenSchema, 'email_tokens');

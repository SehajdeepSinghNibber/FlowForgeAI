import { Schema, model, type InferSchemaType } from 'mongoose';

/** An OAuth identity linked to a user. `(provider, providerUserId)` is globally unique. */
const authIdentitySchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    provider: { type: String, enum: ['google', 'github'], required: true },
    providerUserId: { type: String, required: true },
    email: { type: String, default: null },
    emailVerified: { type: Boolean, default: false },
  },
  { timestamps: true },
);
authIdentitySchema.index({ provider: 1, providerUserId: 1 }, { unique: true });
authIdentitySchema.index({ userId: 1, provider: 1 }, { unique: true });

export type AuthIdentity = InferSchemaType<typeof authIdentitySchema>;
export const AuthIdentityModel = model('AuthIdentity', authIdentitySchema, 'auth_identities');

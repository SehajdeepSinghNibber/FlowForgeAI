import { Schema, model, type InferSchemaType } from 'mongoose';

const workspaceSchema = new Schema(
  {
    orgId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true },
    name: { type: String, required: true, trim: true },
    slug: { type: String, required: true },
  },
  { timestamps: true },
);
workspaceSchema.index({ orgId: 1, slug: 1 }, { unique: true });

export type Workspace = InferSchemaType<typeof workspaceSchema>;
export const WorkspaceModel = model('Workspace', workspaceSchema, 'workspaces');

import { Schema, model, type InferSchemaType } from 'mongoose';

/**
 * Immutable snapshot of a published workflow. Executions pin one by id, so it is never updated or
 * deleted; the middleware below turns an accidental write into an error.
 */
const workflowVersionSchema = new Schema(
  {
    orgId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true },
    workflowId: { type: Schema.Types.ObjectId, ref: 'Workflow', required: true },
    version: { type: Number, required: true },
    /** Format of `definition`; readers upgrade older formats in memory (`versioning.ts`). */
    schemaVersion: { type: Number, required: true },
    definition: { type: Schema.Types.Mixed, required: true },
    /** SHA-256 of the canonical definition. */
    checksum: { type: String, required: true },
    publishedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  },
  { timestamps: { createdAt: true, updatedAt: false }, minimize: false },
);
workflowVersionSchema.index({ workflowId: 1, version: 1 }, { unique: true });
workflowVersionSchema.index({ orgId: 1, workflowId: 1, version: -1 });

function refuse(): never {
  throw new Error('workflow versions are immutable');
}
workflowVersionSchema.pre('save', function () {
  if (!this.isNew) refuse();
});
workflowVersionSchema.pre(
  [
    'updateOne',
    'updateMany',
    'replaceOne',
    'findOneAndUpdate',
    'findOneAndReplace',
    'findOneAndDelete',
    'deleteOne',
    'deleteMany',
  ],
  refuse,
);

export type WorkflowVersion = InferSchemaType<typeof workflowVersionSchema>;
export const WorkflowVersionModel = model(
  'WorkflowVersion',
  workflowVersionSchema,
  'workflow_versions',
);

import { Schema, model, type InferSchemaType } from 'mongoose';
import { TRIGGER_TYPES } from '@flowforge/shared';

/**
 * Editable workflow. Executions never read `draft`: they run an immutable `workflow_versions`
 * snapshot, so changes here cannot affect runs already in progress.
 */
const workflowSchema = new Schema(
  {
    orgId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true },
    workspaceId: { type: Schema.Types.ObjectId, ref: 'Workspace', required: true },
    name: { type: String, required: true },
    description: { type: String, default: '' },
    /** WorkflowDraft from `@flowforge/shared`; validated by the API before every write. */
    draft: { type: Schema.Types.Mixed, required: true },
    /** Incremented on every draft save (optimistic concurrency). */
    revision: { type: Number, required: true, default: 1 },
    /** Draft revision of the latest published version; differs when there are unpublished changes. */
    publishedRevision: { type: Number, default: null },
    latestVersion: { type: Number, required: true, default: 0 },
    /** The next four describe what triggers run. Set together on activation, cleared together. */
    isActive: { type: Boolean, required: true, default: false },
    activeVersionId: { type: Schema.Types.ObjectId, ref: 'WorkflowVersion', default: null },
    activeVersion: { type: Number, default: null },
    activeTrigger: {
      type: new Schema(
        {
          type: { type: String, enum: TRIGGER_TYPES, required: true },
          cron: { type: String, default: null },
          timezone: { type: String, default: null },
        },
        { _id: false },
      ),
      default: null,
    },
    /** Written by the engine so that concurrent checks of `maxConcurrentExecutions` conflict. */
    slotVersion: { type: Number, default: 0 },
    ownerId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    /** Soft delete: versions stay so past and running executions remain readable. */
    deletedAt: { type: Date, default: null },
  },
  // Without `minimize: false` Mongoose would drop empty objects such as a trigger's `config: {}`.
  { timestamps: true, minimize: false },
);
workflowSchema.index({ orgId: 1, _id: -1 });
workflowSchema.index({ orgId: 1, workspaceId: 1, _id: -1 });
workflowSchema.index({ orgId: 1, isActive: 1 });

export type Workflow = InferSchemaType<typeof workflowSchema>;
export const WorkflowModel = model('Workflow', workflowSchema, 'workflows');

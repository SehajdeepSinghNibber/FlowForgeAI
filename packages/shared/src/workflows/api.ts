import { z } from 'zod';
import { objectIdSchema, paginationQuerySchema } from '../common.js';
import type { WorkflowDefinition, WorkflowDraft } from './definition.js';
import type { TriggerType } from './nodes.js';
import type { WorkflowIssue } from './validate.js';

const nameSchema = z.string().trim().min(1).max(120);
const descriptionSchema = z.string().trim().max(2000);
/** Draft revision the caller last saw; a mismatch answers 409 instead of overwriting. */
const revisionSchema = z.int().min(1);

// Workflow documents are `unknown` here on purpose: `parseWorkflowDraft` / `validateWorkflow` check
// them, because those guard against hostile nesting and report issues per node.

export const listWorkflowsQuerySchema = paginationQuerySchema.extend({
  workspaceId: objectIdSchema.optional(),
  ownerId: objectIdSchema.optional(),
  isActive: z.stringbool().optional(),
  search: z.string().trim().min(1).max(120).optional(),
});
export type ListWorkflowsQuery = z.infer<typeof listWorkflowsQuerySchema>;

export const createWorkflowBodySchema = z.strictObject({
  workspaceId: objectIdSchema,
  name: nameSchema,
  description: descriptionSchema.default(''),
  draft: z.unknown().optional(),
});
export type CreateWorkflowBody = z.infer<typeof createWorkflowBodySchema>;

export const updateWorkflowBodySchema = z
  .strictObject({
    name: nameSchema.optional(),
    description: descriptionSchema.optional(),
    ownerId: objectIdSchema.optional(),
  })
  .refine((body) => Object.keys(body).length > 0, 'nothing to update');
export type UpdateWorkflowBody = z.infer<typeof updateWorkflowBodySchema>;

export const saveDraftBodySchema = z.strictObject({
  draft: z.unknown(),
  expectedRevision: revisionSchema,
});
export type SaveDraftBody = z.infer<typeof saveDraftBodySchema>;

/** Without `draft` the stored draft is validated. */
export const validateWorkflowBodySchema = z.strictObject({ draft: z.unknown().optional() });

export const publishWorkflowBodySchema = z.strictObject({ expectedRevision: revisionSchema });

/** Without `version` the latest published version is activated. */
export const activateWorkflowBodySchema = z.strictObject({ version: z.int().min(1).optional() });

export interface WorkflowScheduleDto {
  cron: string;
  timezone: string;
  /** Next matching time, computed when the response is built. */
  nextRunAt: string | null;
}

export interface WorkflowSummaryDto {
  id: string;
  orgId: string;
  workspaceId: string;
  name: string;
  description: string;
  ownerId: string;
  isActive: boolean;
  /** Version that triggers run; null while inactive. */
  activeVersion: number | null;
  /** Trigger of the active version; null while inactive. */
  triggerType: TriggerType | null;
  /** Set while a version with a schedule trigger is active. */
  schedule: WorkflowScheduleDto | null;
  /** 0 until the first publish. */
  latestVersion: number;
  hasUnpublishedChanges: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface WorkflowDto extends WorkflowSummaryDto {
  draft: WorkflowDraft;
  revision: number;
  createdBy: string;
  updatedBy: string;
}

export interface WorkflowVersionSummaryDto {
  id: string;
  workflowId: string;
  version: number;
  schemaVersion: number;
  /** SHA-256 of the canonical definition. */
  checksum: string;
  publishedBy: string;
  publishedAt: string;
}

export interface WorkflowVersionDto extends WorkflowVersionSummaryDto {
  definition: WorkflowDefinition;
  stages: string[][];
}

export interface WorkflowValidationDto {
  valid: boolean;
  errors: WorkflowIssue[];
  /** Execution order when valid, otherwise null. */
  stages: string[][] | null;
}

export interface WebhookConfigDto {
  url: string;
  publicId: string;
  /** Last characters of the signing secret, to tell secrets apart. */
  secretHint: string;
  /** True while a version with a webhook trigger is active. */
  isEnabled: boolean;
  secretRotatedAt: string;
}

/** Returned only when a secret is created or rotated; it cannot be read again. */
export interface WebhookSecretDto extends WebhookConfigDto {
  secret: string;
}

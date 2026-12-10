import { z } from 'zod';
import { nodeConfigSchemas, nodeTypeSchema, sourceHandleSchema } from './nodes.js';

// The workflow JSON document. Two strictness levels share one shape:
// - draft: well-formed and safe to store, but node configs may be incomplete (editor autosave);
// - definition: complete and valid; the only thing that is ever published or executed.

/**
 * Version written by this code. Within a version only optional additions are allowed, so stored
 * documents keep parsing. Anything else needs a new version plus a migration in `versioning.ts`.
 */
export const WORKFLOW_SCHEMA_VERSION = 1;

export const WORKFLOW_LIMITS = {
  nodes: 100,
  edges: 200,
  /** Characters of serialized JSON for the whole document. */
  size: 256_000,
  /** Object/array nesting, well below MongoDB's limit of 100. */
  depth: 32,
} as const;

/** Keys that could pollute prototypes when a path is resolved or an id is used as an object key. */
export const RESERVED_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

const graphIdSchema = z
  .string()
  .regex(/^[a-zA-Z0-9_-]{1,64}$/, 'must be 1-64 letters, digits, "_" or "-"')
  .refine((id) => !RESERVED_KEYS.has(id), 'is a reserved word');

export const retryPolicySchema = z.strictObject({
  /** Total attempts including the first; 1 disables retries. */
  maxAttempts: z.int().min(1).max(5),
  /** First delay; doubles on every further attempt. */
  backoffMs: z.int().min(100).max(600_000),
});
export type RetryPolicy = z.infer<typeof retryPolicySchema>;

/** Execution configuration. Part of the definition, so it is versioned with the graph. */
export const workflowSettingsSchema = z.strictObject({
  /** Budget for one execution, not counting time spent in delays and waiting for approval. */
  timeoutMs: z.int().min(10_000).max(86_400_000).default(3_600_000),
  /** Executions of this workflow allowed to run at once; further ones stay queued. null: no limit. */
  maxConcurrentExecutions: z.int().min(1).max(100).nullable().default(null),
  /** Used by retryable nodes without their own `retry`. */
  defaultRetry: retryPolicySchema.default({ maxAttempts: 3, backoffMs: 2000 }),
});
export type WorkflowSettings = z.infer<typeof workflowSettingsSchema>;

const coordinate = z.number().min(-1_000_000).max(1_000_000);

const nodeBase = {
  id: graphIdSchema,
  name: z.string().trim().min(1).max(80),
  /** Canvas position; ignored by the engine. */
  position: z.strictObject({ x: coordinate, y: coordinate }),
};

const workflowEdgeSchema = z.strictObject({
  id: graphIdSchema,
  source: graphIdSchema,
  target: graphIdSchema,
  sourceHandle: sourceHandleSchema.optional(),
});
export type WorkflowEdge = z.infer<typeof workflowEdgeSchema>;

const workflowBase = {
  schemaVersion: z.literal(WORKFLOW_SCHEMA_VERSION),
  edges: z.array(workflowEdgeSchema).max(WORKFLOW_LIMITS.edges),
  settings: workflowSettingsSchema.prefault({}),
};

const draftNodeSchema = z.strictObject({
  ...nodeBase,
  type: nodeTypeSchema,
  config: z.record(z.string(), z.unknown()),
  retry: retryPolicySchema.optional(),
  timeoutMs: z.int().min(1000).max(900_000).optional(),
});

export const workflowDraftSchema = z.strictObject({
  ...workflowBase,
  nodes: z.array(draftNodeSchema).max(WORKFLOW_LIMITS.nodes),
});
export type WorkflowDraft = z.infer<typeof workflowDraftSchema>;

/** Only nodes that call external systems have retries and a per-attempt timeout. */
const retryable = (timeout: { default: number; max: number }) => ({
  retry: retryPolicySchema.optional(),
  timeoutMs: z.int().min(1000).max(timeout.max).default(timeout.default),
});

const config = nodeConfigSchemas;

export const workflowNodeSchema = z.discriminatedUnion('type', [
  z.strictObject({
    ...nodeBase,
    type: z.literal('trigger.manual'),
    config: config['trigger.manual'],
  }),
  z.strictObject({
    ...nodeBase,
    type: z.literal('trigger.schedule'),
    config: config['trigger.schedule'],
  }),
  z.strictObject({
    ...nodeBase,
    type: z.literal('trigger.webhook'),
    config: config['trigger.webhook'],
  }),
  z.strictObject({
    ...nodeBase,
    type: z.literal('action.http'),
    config: config['action.http'],
    ...retryable({ default: 30_000, max: 120_000 }),
  }),
  z.strictObject({
    ...nodeBase,
    type: z.literal('ai.agent'),
    config: config['ai.agent'],
    ...retryable({ default: 120_000, max: 900_000 }),
  }),
  z.strictObject({
    ...nodeBase,
    type: z.literal('logic.condition'),
    config: config['logic.condition'],
  }),
  z.strictObject({ ...nodeBase, type: z.literal('logic.delay'), config: config['logic.delay'] }),
  z.strictObject({
    ...nodeBase,
    type: z.literal('human.approval'),
    config: config['human.approval'],
  }),
  z.strictObject({ ...nodeBase, type: z.literal('output'), config: config.output }),
]);
export type WorkflowNode = z.infer<typeof workflowNodeSchema>;

/**
 * Field-level schema of a publishable workflow. Passing it is necessary but not sufficient:
 * always go through `validateWorkflow`, which also checks the graph and the templates.
 */
export const workflowDefinitionSchema = z.strictObject({
  ...workflowBase,
  nodes: z.array(workflowNodeSchema).max(WORKFLOW_LIMITS.nodes),
});
export type WorkflowDefinition = z.infer<typeof workflowDefinitionSchema>;

export function emptyWorkflowDraft(): WorkflowDraft {
  return workflowDraftSchema.parse({
    schemaVersion: WORKFLOW_SCHEMA_VERSION,
    nodes: [],
    edges: [],
  });
}

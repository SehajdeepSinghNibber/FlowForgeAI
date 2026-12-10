import type { z } from 'zod';
import {
  RESERVED_KEYS,
  WORKFLOW_LIMITS,
  workflowDefinitionSchema,
  workflowDraftSchema,
  type WorkflowDefinition,
  type WorkflowDraft,
} from './definition.js';
import { ancestorsOf, descendantsOf, executionStages, findCycle } from './graph.js';
import { NODE_CONTRACTS, isTriggerType, nodeOutputSchemas } from './nodes.js';
import { collectStrings, parseTemplate, type TemplateReference } from './templates.js';
import { upgradeWorkflowDocument } from './versioning.js';

export const WORKFLOW_ISSUE_CODES = [
  // The document cannot even be stored as a draft.
  'MALFORMED',
  'SCHEMA_VERSION_UNSUPPORTED',
  'TOO_LARGE',
  'DUPLICATE_ID',
  'EDGE_ENDPOINT_MISSING',
  // Storable as a draft, but not publishable.
  'NODE_CONFIG_INVALID',
  'TRIGGER_COUNT',
  'NO_STEPS',
  'TRIGGER_HAS_INPUT',
  'HANDLE_INVALID',
  'DUPLICATE_EDGE',
  'CYCLE',
  'UNREACHABLE',
  'TEMPLATE_INVALID',
  'TEMPLATE_REFERENCE_INVALID',
  // Checks that need the server; added by the API.
  'CRON_INVALID',
  'AGENT_NOT_FOUND',
  'INTEGRATION_NOT_FOUND',
  'WEBHOOK_NOT_CONFIGURED',
] as const;
export type WorkflowIssueCode = (typeof WORKFLOW_ISSUE_CODES)[number];

export interface WorkflowIssue {
  code: WorkflowIssueCode;
  message: string;
  /** Location in the document; relative to the node or edge when its id is set (`config.url`). */
  path: string;
  nodeId?: string;
  edgeId?: string;
}

export type DraftResult =
  { ok: true; draft: WorkflowDraft } | { ok: false; issues: WorkflowIssue[] };

export type WorkflowValidation =
  | {
      valid: true;
      issues: [];
      /** Normalized document with every default filled in. */
      definition: WorkflowDefinition;
      /** Topological stages; see `executionStages`. */
      stages: string[][];
    }
  | { valid: false; issues: WorkflowIssue[] };

/**
 * Finds content that must never reach storage or a recursive parser. Iterative, so hostile nesting
 * cannot overflow the stack. `$` keys are refused because MongoDB gives them meaning.
 */
function unsafeJson(root: object): string | null {
  const stack: { value: unknown; depth: number }[] = [{ value: root, depth: 0 }];
  for (let item = stack.pop(); item; item = stack.pop()) {
    const { value, depth } = item;
    if (typeof value !== 'object' || value === null) continue;
    if (depth >= WORKFLOW_LIMITS.depth) {
      return `is nested more than ${WORKFLOW_LIMITS.depth} levels deep`;
    }
    for (const [key, child] of Object.entries(value)) {
      if (RESERVED_KEYS.has(key) || key.startsWith('$') || key.includes('\0')) {
        return `contains the forbidden key "${key.slice(0, 80)}"`;
      }
      stack.push({ value: child, depth: depth + 1 });
    }
  }
  return null;
}

/** Turns a Zod path such as `nodes.3.config.url` into an issue attached to that node or edge. */
function fromZodIssue(
  issue: z.core.$ZodIssue,
  document: Record<string, unknown>,
  code: WorkflowIssueCode,
): WorkflowIssue {
  const { message, path } = issue;
  const [collection, index] = path;
  if ((collection === 'nodes' || collection === 'edges') && typeof index === 'number') {
    const items = document[collection] as ({ id?: unknown } | null)[];
    const id = items[index]?.id;
    if (typeof id === 'string' && id.length <= 64) {
      const relative = path.slice(2).join('.');
      return collection === 'nodes'
        ? { code, message, path: relative, nodeId: id }
        : { code, message, path: relative, edgeId: id };
    }
  }
  return { code, message, path: path.join('.') };
}

/**
 * Checks that untrusted input is a well-formed workflow document of a supported version: safe to
 * store as a draft, with unique ids and no dangling edges. Node configs may still be incomplete.
 */
export function parseWorkflowDraft(input: unknown): DraftResult {
  const fail = (...issues: WorkflowIssue[]): DraftResult => ({ ok: false, issues });
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return fail({ code: 'MALFORMED', message: 'workflow must be a JSON object', path: '' });
  }
  const unsafe = unsafeJson(input);
  if (unsafe) return fail({ code: 'MALFORMED', message: `workflow ${unsafe}`, path: '' });
  if (JSON.stringify(input).length > WORKFLOW_LIMITS.size) {
    const message = `workflow is larger than ${WORKFLOW_LIMITS.size} characters`;
    return fail({ code: 'TOO_LARGE', message, path: '' });
  }

  const upgraded = upgradeWorkflowDocument(input as Record<string, unknown>);
  if (!upgraded.ok) {
    const { message } = upgraded;
    return fail({ code: 'SCHEMA_VERSION_UNSUPPORTED', message, path: 'schemaVersion' });
  }
  const { document } = upgraded;
  const parsed = workflowDraftSchema.safeParse(document);
  if (!parsed.success) {
    return fail(...parsed.error.issues.map((i) => fromZodIssue(i, document, 'MALFORMED')));
  }

  const draft = parsed.data;
  const issues: WorkflowIssue[] = [];
  const nodeIds = new Set<string>();
  for (const { id: nodeId } of draft.nodes) {
    if (nodeIds.has(nodeId)) {
      issues.push({ code: 'DUPLICATE_ID', message: 'node id is not unique', path: 'id', nodeId });
    }
    nodeIds.add(nodeId);
  }
  const edgeIds = new Set<string>();
  for (const edge of draft.edges) {
    const edgeId = edge.id;
    if (edgeIds.has(edgeId)) {
      issues.push({ code: 'DUPLICATE_ID', message: 'edge id is not unique', path: 'id', edgeId });
    }
    edgeIds.add(edgeId);
    for (const path of ['source', 'target'] as const) {
      if (!nodeIds.has(edge[path])) {
        const message = `${path} node "${edge[path]}" does not exist`;
        issues.push({ code: 'EDGE_ENDPOINT_MISSING', message, path, edgeId });
      }
    }
  }
  return issues.length > 0 ? fail(...issues) : { ok: true, draft };
}

/**
 * Reads a published snapshot (`workflow_versions.definition`) in the current format. Deliberately
 * skips the graph, template and reference checks it passed when it was published: an execution
 * that pinned a snapshot must be able to finish even if those rules become stricter later.
 */
export function loadWorkflowSnapshot(stored: unknown): {
  definition: WorkflowDefinition;
  stages: string[][];
} {
  const upgraded = upgradeWorkflowDocument(stored as Record<string, unknown>);
  if (!upgraded.ok) throw new Error(`unreadable workflow snapshot: ${upgraded.message}`);
  const definition = workflowDefinitionSchema.parse(upgraded.document);
  const stages = executionStages(definition);
  if (!stages) throw new Error('unreadable workflow snapshot: graph has a cycle');
  return { definition, stages };
}

function graphIssues(draft: WorkflowDraft): WorkflowIssue[] {
  const issues: WorkflowIssue[] = [];
  const byId = new Map(draft.nodes.map((n) => [n.id, n]));
  const triggers = draft.nodes.filter((n) => isTriggerType(n.type));

  if (triggers.length !== 1) {
    const message = `workflow must have exactly one trigger, found ${triggers.length}`;
    issues.push({ code: 'TRIGGER_COUNT', message, path: 'nodes' });
  }
  if (draft.nodes.length === triggers.length) {
    issues.push({ code: 'NO_STEPS', message: 'workflow has no steps', path: 'nodes' });
  }

  const connections = new Set<string>();
  for (const edge of draft.edges) {
    const edgeId = edge.id;
    const sourceType = byId.get(edge.source)!.type;
    const { handles } = NODE_CONTRACTS[sourceType];

    let handleProblem: string | null = null;
    if (handles === null) {
      if (edge.sourceHandle) handleProblem = `"${sourceType}" has a single, unnamed output`;
    } else if (handles.length === 0) {
      handleProblem = `"${sourceType}" ends the workflow and cannot have outgoing edges`;
    } else if (!edge.sourceHandle || !handles.includes(edge.sourceHandle)) {
      handleProblem = `an edge leaving "${sourceType}" must use one of: ${handles.join(', ')}`;
    }
    if (handleProblem) {
      issues.push({ code: 'HANDLE_INVALID', message: handleProblem, path: 'sourceHandle', edgeId });
    }
    if (isTriggerType(byId.get(edge.target)!.type)) {
      const message = 'a trigger cannot have incoming edges';
      issues.push({ code: 'TRIGGER_HAS_INPUT', message, path: 'target', edgeId });
    }
    const connection = [edge.source, edge.sourceHandle, edge.target].join(' ');
    if (connections.has(connection)) {
      const message = 'these nodes are already connected this way';
      issues.push({ code: 'DUPLICATE_EDGE', message, path: '', edgeId });
    }
    connections.add(connection);
  }

  const cycle = findCycle(draft);
  if (cycle) {
    const message = `nodes form a loop: ${[...cycle, cycle[0]].join(' -> ')}`;
    issues.push({ code: 'CYCLE', message, path: 'edges', nodeId: cycle[0]! });
  }

  if (triggers.length > 0) {
    const start = triggers.map((t) => t.id);
    const reachable = descendantsOf(draft, start);
    for (const { id: nodeId, type } of draft.nodes) {
      if (!isTriggerType(type) && !reachable.has(nodeId)) {
        const message = 'node is not connected to the trigger';
        issues.push({ code: 'UNREACHABLE', message, path: '', nodeId });
      }
    }
  }
  return issues;
}

/** Checks `{{ }}` syntax and that every referenced value can exist by the time the node runs. */
function templateIssues(draft: WorkflowDraft): WorkflowIssue[] {
  const issues: WorkflowIssue[] = [];
  const byId = new Map(draft.nodes.map((n) => [n.id, n]));
  const triggers = draft.nodes.filter((n) => isTriggerType(n.type));

  const referenceProblem = (
    reference: TemplateReference,
    ancestors: Set<string>,
  ): string | null => {
    const source = reference.source === 'trigger' ? triggers[0] : byId.get(reference.nodeId);
    if (reference.source === 'trigger') {
      // Ambiguous until there is exactly one trigger, which TRIGGER_COUNT already reports.
      if (triggers.length !== 1) return null;
    } else if (!source) {
      return `references unknown node "${reference.nodeId}"`;
    } else if (!ancestors.has(reference.nodeId)) {
      return `references node "${reference.nodeId}", which does not run before this node`;
    }
    const fields = Object.keys(nodeOutputSchemas[source!.type].shape);
    const field = reference.path[0];
    return field === undefined || fields.includes(field)
      ? null
      : `"${source!.type}" has no output "${field}" (available: ${fields.join(', ')})`;
  };

  for (const { id: nodeId, type, config } of draft.nodes) {
    const strings = NODE_CONTRACTS[type].templateFields.flatMap((field) =>
      collectStrings(config[field], `config.${field}`),
    );
    if (strings.length === 0) continue;
    const ancestors = ancestorsOf(draft, nodeId);
    for (const { path, text } of strings) {
      const { references, errors } = parseTemplate(text);
      for (const message of errors) {
        issues.push({ code: 'TEMPLATE_INVALID', message, path, nodeId });
      }
      for (const reference of references) {
        const message = referenceProblem(reference, ancestors);
        if (message) issues.push({ code: 'TEMPLATE_REFERENCE_INVALID', message, path, nodeId });
      }
    }
  }
  return issues;
}

/**
 * Full validation of untrusted input, reporting every problem at once where possible. Pure and
 * isomorphic: the editor can run it for instant feedback, but only the API's result counts, and
 * the API adds the checks that need the server (cron, referenced agents and integrations).
 */
export function validateWorkflow(input: unknown): WorkflowValidation {
  const parsed = parseWorkflowDraft(input);
  if (!parsed.ok) return { valid: false, issues: parsed.issues };
  const { draft } = parsed;

  const typed = workflowDefinitionSchema.safeParse(draft);
  const configIssues = typed.success
    ? []
    : typed.error.issues.map((i) => fromZodIssue(i, draft, 'NODE_CONFIG_INVALID'));
  const issues = [...configIssues, ...graphIssues(draft), ...templateIssues(draft)];
  const stages = executionStages(draft);
  if (!typed.success || !stages || issues.length > 0) return { valid: false, issues };
  return { valid: true, issues: [], definition: typed.data, stages };
}

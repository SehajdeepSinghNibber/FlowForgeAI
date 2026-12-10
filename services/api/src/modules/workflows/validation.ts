import {
  nodeConfigSchemas,
  parseWorkflowDraft,
  validateWorkflow,
  type WorkflowDraft,
  type WorkflowIssue,
  type WorkflowValidation,
} from '@flowforge/shared';
import { AppError } from '@flowforge/server-core';
import { nextRun } from './schedule.js';

export interface WorkflowScope {
  orgId: string;
  workspaceId: string;
}

/**
 * Tells which of the given ids exist and may be used by a workflow in `scope`. Implementations must
 * filter by `scope`; an id owned by another tenant is simply absent from the result.
 */
export interface WorkflowReferences {
  findAgents(scope: WorkflowScope, ids: string[]): Promise<Set<string>>;
  findIntegrations(scope: WorkflowScope, ids: string[]): Promise<Set<string>>;
}

/**
 * Agents (Phase 8) and integrations (Phase 10) do not exist yet, so no reference to one can be
 * authorized: such workflows can be drafted but not published. Those phases replace this.
 */
export const noReferences: WorkflowReferences = {
  findAgents: async () => new Set(),
  findIntegrations: async () => new Set(),
};

async function serverIssues(
  draft: WorkflowDraft,
  scope: WorkflowScope,
  references: WorkflowReferences,
): Promise<WorkflowIssue[]> {
  const issues: WorkflowIssue[] = [];
  const agents: { nodeId: string; id: string }[] = [];
  const integrations: { nodeId: string; id: string }[] = [];

  // Nodes whose config does not parse are already reported by validateWorkflow.
  for (const node of draft.nodes) {
    if (node.type === 'trigger.schedule') {
      const config = nodeConfigSchemas[node.type].safeParse(node.config).data;
      if (config && !nextRun(config.cron, config.timezone)) {
        const message = 'cron expression is invalid or never matches a date';
        issues.push({ code: 'CRON_INVALID', message, path: 'config.cron', nodeId: node.id });
      }
    } else if (node.type === 'ai.agent') {
      const config = nodeConfigSchemas[node.type].safeParse(node.config).data;
      if (config) agents.push({ nodeId: node.id, id: config.agentId });
    } else if (node.type === 'action.http') {
      const config = nodeConfigSchemas[node.type].safeParse(node.config).data;
      if (config?.integrationId) integrations.push({ nodeId: node.id, id: config.integrationId });
    }
  }

  const ids = (refs: { id: string }[]) => [...new Set(refs.map((r) => r.id))];
  const [knownAgents, knownIntegrations] = await Promise.all([
    agents.length > 0 ? references.findAgents(scope, ids(agents)) : new Set<string>(),
    integrations.length > 0
      ? references.findIntegrations(scope, ids(integrations))
      : new Set<string>(),
  ]);
  for (const { nodeId, id } of agents) {
    if (knownAgents.has(id)) continue;
    const message = 'agent does not exist in this workspace';
    issues.push({ code: 'AGENT_NOT_FOUND', message, path: 'config.agentId', nodeId });
  }
  for (const { nodeId, id } of integrations) {
    if (knownIntegrations.has(id)) continue;
    const message = 'integration does not exist in this organization';
    issues.push({ code: 'INTEGRATION_NOT_FOUND', message, path: 'config.integrationId', nodeId });
  }
  return issues;
}

/** The authoritative check: shared validation plus schedule and cross-tenant reference checks. */
export async function validateForScope(
  input: unknown,
  scope: WorkflowScope,
  references: WorkflowReferences,
): Promise<WorkflowValidation> {
  const result = validateWorkflow(input);
  const parsed = parseWorkflowDraft(input);
  const extra = parsed.ok ? await serverIssues(parsed.draft, scope, references) : [];
  return extra.length > 0 ? { valid: false, issues: [...result.issues, ...extra] } : result;
}

export function workflowInvalid(issues: WorkflowIssue[]): AppError {
  return new AppError('WORKFLOW_INVALID', 'Workflow validation failed', {
    details: issues.slice(0, 200),
  });
}

/** Parses a submitted draft or rejects the request. */
export function requireDraft(input: unknown): WorkflowDraft {
  const result = parseWorkflowDraft(input);
  if (!result.ok) throw workflowInvalid(result.issues);
  return result.draft;
}

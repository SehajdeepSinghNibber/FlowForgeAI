import type { Edge, Node } from '@xyflow/react';
import {
  emptyWorkflowDraft,
  workflowDraftSchema,
  type NodeType,
  type RetryPolicy,
  type WorkflowDraft,
  type WorkflowSettings,
} from '@flowforge/shared';

export type NodeExecutionStatus =
  'pending' | 'running' | 'completed' | 'failed' | 'skipped' | 'waiting_approval';

export type WorkflowNodeData = Record<string, unknown> & {
  nodeType: NodeType;
  name: string;
  config: Record<string, unknown>;
  retry?: RetryPolicy;
  timeoutMs?: number;
  executionStatus?: NodeExecutionStatus;
  onDelete?: (nodeId: string) => void;
};

export type FlowNode = Node<WorkflowNodeData, 'workflowNode'>;
export type FlowEdge = Edge<Record<string, never>>;

export const NODE_META: Record<NodeType, { title: string; group: string; description: string }> = {
  'trigger.manual': {
    title: 'Manual trigger',
    group: 'Triggers',
    description: 'Start a run manually when the execution API is available.',
  },
  'trigger.schedule': {
    title: 'Schedule trigger',
    group: 'Triggers',
    description: 'Run on a recurring cron schedule.',
  },
  'trigger.webhook': {
    title: 'Webhook trigger',
    group: 'Triggers',
    description: 'Start a run from a signed HTTP request.',
  },
  'action.http': {
    title: 'HTTP request',
    group: 'Actions',
    description: 'Call a public HTTP endpoint.',
  },
  'ai.agent': {
    title: 'AI agent',
    group: 'Actions',
    description: 'Delegate a focused task to an organization agent.',
  },
  'logic.condition': {
    title: 'Condition',
    group: 'Logic',
    description: 'Branch on one or more values.',
  },
  'logic.delay': {
    title: 'Delay',
    group: 'Logic',
    description: 'Wait before continuing the workflow.',
  },
  'human.approval': {
    title: 'Approval',
    group: 'Human review',
    description: 'Pause for a person to approve or reject.',
  },
  output: {
    title: 'Output',
    group: 'Finish',
    description: 'Return a value and end this branch.',
  },
};

const DEFAULT_CONFIG: Record<NodeType, Record<string, unknown>> = {
  'trigger.manual': {},
  'trigger.schedule': { cron: '0 9 * * MON-FRI', timezone: 'Asia/Kolkata' },
  'trigger.webhook': {},
  'action.http': {
    method: 'GET',
    url: '',
    headers: [],
    query: [],
    body: { type: 'none' },
    failOnErrorStatus: true,
  },
  'ai.agent': { agentId: '', prompt: '' },
  'logic.condition': { match: 'all', rules: [{ left: '', op: 'eq', right: '' }] },
  'logic.delay': { durationMs: 60_000 },
  'human.approval': { title: 'Review required', instructions: '', expiresInMs: 604_800_000 },
  output: { value: null },
};

function createId(prefix: 'node' | 'edge') {
  const random =
    globalThis.crypto?.randomUUID?.().replaceAll('-', '') ?? Math.random().toString(36).slice(2);
  return `${prefix}_${random.slice(0, 24)}`;
}

export function makeFlowNode(
  type: NodeType,
  position: { x: number; y: number },
  index: number,
): FlowNode {
  const node: FlowNode = {
    id: createId('node'),
    type: 'workflowNode',
    position,
    data: {
      nodeType: type,
      name: `${NODE_META[type].title} ${index + 1}`,
      config: structuredClone(DEFAULT_CONFIG[type]),
    },
  };

  if (type === 'action.http') {
    node.data.retry = { maxAttempts: 3, backoffMs: 2000 };
    node.data.timeoutMs = 30_000;
  } else if (type === 'ai.agent') {
    node.data.retry = { maxAttempts: 3, backoffMs: 2000 };
    node.data.timeoutMs = 120_000;
  }
  return node;
}

export function draftToFlowNodes(
  draft: WorkflowDraft,
  onDelete?: (nodeId: string) => void,
): FlowNode[] {
  return draft.nodes.map((node) => ({
    id: node.id,
    type: 'workflowNode',
    position: { ...node.position },
    data: {
      nodeType: node.type,
      name: node.name,
      config: node.config,
      ...(node.retry && { retry: node.retry }),
      ...(node.timeoutMs !== undefined && { timeoutMs: node.timeoutMs }),
      ...(onDelete && { onDelete }),
    },
  }));
}

export function draftToFlowEdges(draft: WorkflowDraft): FlowEdge[] {
  return draft.edges.map((edge) => ({
    ...edge,
    type: 'smoothstep',
    label: edge.sourceHandle,
    sourceHandle: edge.sourceHandle ?? null,
    markerEnd: { type: 'arrowclosed' as const },
  }));
}

export function flowToDraft(
  nodes: FlowNode[],
  edges: FlowEdge[],
  settings: WorkflowSettings,
): WorkflowDraft {
  return workflowDraftSchema.parse({
    schemaVersion: emptyWorkflowDraft().schemaVersion,
    settings,
    nodes: nodes.map(({ id, position, data }) => ({
      id,
      name: data.name,
      type: data.nodeType,
      position: { x: position.x, y: position.y },
      config: data.config,
      ...(data.retry && { retry: data.retry }),
      ...(data.timeoutMs !== undefined && { timeoutMs: data.timeoutMs }),
    })),
    edges: edges.map(({ id, source, target, sourceHandle }) => ({
      id,
      source,
      target,
      ...(sourceHandle && { sourceHandle }),
    })),
  });
}

export function makeFlowEdgeId() {
  return createId('edge');
}

export function objectConfig(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function stringValue(value: unknown, fallback = '') {
  return typeof value === 'string' ? value : fallback;
}

export function numberValue(value: unknown, fallback: number) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

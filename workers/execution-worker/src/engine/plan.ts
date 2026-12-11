import {
  isTriggerType,
  type NodeRunStatus,
  type SourceHandle,
  type WorkflowDefinition,
  type WorkflowNode,
} from '@flowforge/shared';

export interface RunState {
  status: NodeRunStatus;
  branch: SourceHandle | null;
}

export interface Plan {
  /** Nodes whose inputs are settled and that should run now. */
  ready: WorkflowNode[];
  /** Nodes no taken branch leads to. */
  skipped: WorkflowNode[];
  /** Every node is completed or skipped. */
  complete: boolean;
}

/**
 * Decides what happens next from the graph and the node runs so far; pure, so it gives the same
 * answer however often and wherever it is computed. A node is settled once its source completed
 * or was skipped on every incoming edge; it runs if at least one of those edges was taken.
 * `stages` is the topological order, which lets skipping propagate in a single pass.
 */
export function planNext(
  definition: WorkflowDefinition,
  stages: string[][],
  runs: ReadonlyMap<string, RunState>,
): Plan {
  const nodes = new Map(definition.nodes.map((n) => [n.id, n]));
  const state = new Map(runs);
  const plan: Plan = { ready: [], skipped: [], complete: true };

  for (const id of stages.flat()) {
    const known = state.get(id);
    if (known) {
      if (known.status !== 'completed' && known.status !== 'skipped') plan.complete = false;
      continue;
    }
    const node = nodes.get(id)!;
    let settled = true;
    let taken = isTriggerType(node.type);
    for (const edge of definition.edges) {
      if (edge.target !== id) continue;
      const source = state.get(edge.source);
      if (source?.status === 'completed') {
        taken ||= !edge.sourceHandle || edge.sourceHandle === source.branch;
      } else if (source?.status !== 'skipped') {
        settled = false;
      }
    }
    if (settled && !taken) {
      plan.skipped.push(node);
      state.set(id, { status: 'skipped', branch: null });
      continue;
    }
    plan.complete = false;
    if (settled) plan.ready.push(node);
  }
  return plan;
}

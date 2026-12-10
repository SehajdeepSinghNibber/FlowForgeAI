// Pure graph algorithms over workflow nodes and edges. Edges must reference existing nodes.

export interface Graph {
  nodes: readonly { id: string }[];
  edges: readonly { source: string; target: string }[];
}

function adjacency(graph: Graph, direction: 'forward' | 'backward'): Map<string, string[]> {
  const map = new Map<string, string[]>(graph.nodes.map((n) => [n.id, []]));
  for (const { source, target } of graph.edges) {
    if (direction === 'forward') map.get(source)?.push(target);
    else map.get(target)?.push(source);
  }
  return map;
}

function reach(map: Map<string, string[]>, start: readonly string[]): Set<string> {
  const seen = new Set<string>();
  const queue = [...start];
  for (let id = queue.pop(); id !== undefined; id = queue.pop()) {
    for (const next of map.get(id) ?? []) {
      if (!seen.has(next)) {
        seen.add(next);
        queue.push(next);
      }
    }
  }
  return seen;
}

/** Nodes reachable from `start` by following edges; `start` itself only if it is on a cycle. */
export function descendantsOf(graph: Graph, start: readonly string[]): Set<string> {
  return reach(adjacency(graph, 'forward'), start);
}

/** Every node that runs before `id` on some path, i.e. whose output `id` may reference. */
export function ancestorsOf(graph: Graph, id: string): Set<string> {
  return reach(adjacency(graph, 'backward'), [id]);
}

/** One cycle as a list of node ids in edge order, or null for an acyclic graph. */
export function findCycle(graph: Graph): string[] | null {
  const next = adjacency(graph, 'forward');
  const done = new Set<string>();
  const path: string[] = [];

  // Recursion depth is bounded by WORKFLOW_LIMITS.nodes.
  const visit = (id: string): string[] | null => {
    const start = path.indexOf(id);
    if (start !== -1) return path.slice(start);
    if (done.has(id)) return null;
    path.push(id);
    for (const target of next.get(id) ?? []) {
      const cycle = visit(target);
      if (cycle) return cycle;
    }
    path.pop();
    done.add(id);
    return null;
  };

  for (const { id } of graph.nodes) {
    const cycle = visit(id);
    if (cycle) return cycle;
  }
  return null;
}

/**
 * Topological order grouped into stages: a node's stage comes after the stages of everything it
 * depends on, so nodes within one stage are independent. Deterministic (document order within a
 * stage). Null if the graph has a cycle.
 */
export function executionStages(graph: Graph): string[][] | null {
  const next = adjacency(graph, 'forward');
  const waitingFor = new Map(graph.nodes.map((n) => [n.id, 0]));
  for (const { target } of graph.edges) waitingFor.set(target, (waitingFor.get(target) ?? 0) + 1);

  const stages: string[][] = [];
  let stage = graph.nodes.map((n) => n.id).filter((id) => waitingFor.get(id) === 0);
  let placed = 0;
  while (stage.length > 0) {
    stages.push(stage);
    placed += stage.length;
    const ready = new Set<string>();
    for (const target of stage.flatMap((id) => next.get(id) ?? [])) {
      const remaining = (waitingFor.get(target) ?? 0) - 1;
      waitingFor.set(target, remaining);
      if (remaining === 0) ready.add(target);
    }
    stage = graph.nodes.map((n) => n.id).filter((id) => ready.has(id));
  }
  return placed === graph.nodes.length ? stages : null;
}

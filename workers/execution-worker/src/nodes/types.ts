import type {
  ExecutionErrorCode,
  NodeType,
  SourceHandle,
  TemplateScope,
  WorkflowNode,
} from '@flowforge/shared';

export type NodeOf<T extends NodeType> = Extract<WorkflowNode, { type: T }>;

/**
 * Whether a failed attempt may be repeated:
 * - `safe`: the external system certainly did not act on the request;
 * - `if_repeatable`: it may have, so only a node whose effect is idempotent is retried;
 * - `never`: repeating would fail in the same way.
 */
export type RetrySafety = 'safe' | 'if_repeatable' | 'never';

/** Expected failure of a node. The message is shown to users, so it must not leak internals. */
export class NodeError extends Error {
  constructor(
    readonly code: ExecutionErrorCode,
    message: string,
    readonly retry: RetrySafety = 'never',
    /** Lower bound for the next attempt, from `Retry-After`. */
    readonly retryAfterMs = 0,
  ) {
    super(message);
    this.name = 'NodeError';
  }
}

export interface ExecutorContext {
  /** Aborted on cancellation, timeout, shutdown or loss of the lease. */
  signal: AbortSignal;
  /** Stable across retries and recoveries of this node in this execution. */
  idempotencyKey: string;
}

export type NodeOutcome =
  | { kind: 'completed'; output: unknown; branch?: SourceHandle }
  | { kind: 'approval'; title: string; instructions: string; expiresInMs: number };

/** How one node type runs. `I` is its resolved input, which is stored on the node run. */
export interface NodeExecutor<T extends NodeType, I = unknown> {
  resolve(node: NodeOf<T>, scope: TemplateScope): I;
  execute(input: I, context: ExecutorContext): Promise<NodeOutcome> | NodeOutcome;
  /**
   * Present on nodes that call external systems: whether doing so twice is harmless. Nodes without
   * it have no effect outside our own transaction and can always be repeated.
   */
  isRepeatable?(node: NodeOf<T>): boolean;
}

// The executor for a type always receives nodes and inputs of that type; `any` hides that pairing
// from the map's type only.
export type NodeExecutors = {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  [T in NodeType]?: NodeExecutor<T, any>;
};

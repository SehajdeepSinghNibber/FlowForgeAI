import { Types } from 'mongoose';
import { loadWorkflowSnapshot } from '@flowforge/shared';
import {
  WorkflowVersionModel,
  type Execution,
  type Logger,
  type NodeRun,
} from '@flowforge/server-core';
import type { NodeExecutors } from '../nodes/types.js';
import type { EngineQueues } from '../queues.js';

export type ExecutionDoc = Execution & { _id: Types.ObjectId };
export type NodeRunDoc = Omit<NodeRun, 'failedAttempts'> & { _id: Types.ObjectId };
export type Snapshot = ReturnType<typeof loadWorkflowSnapshot>;

/** Everything the job handlers need; built once per process in `engine.ts`. */
export interface EngineContext {
  logger: Logger;
  queues: EngineQueues;
  executors: NodeExecutors;
  workerId: string;
  /** How long a worker may go silent before another one takes its node over. */
  leaseMs: number;
  loadSnapshot(execution: ExecutionDoc): Promise<Snapshot>;
  /** Called after a transaction that wrote outbox events. */
  wakeRelay(): void;
  /** Aborted when a graceful shutdown runs out of time. */
  shutdown: AbortSignal;
}

/** The pinned version is missing or cannot be read by this code; retrying will not help. */
export class SnapshotError extends Error {}

/** Versions are immutable, so a parsed snapshot can be reused for as long as the process lives. */
export function createSnapshotLoader(maxEntries = 200): EngineContext['loadSnapshot'] {
  const cache = new Map<string, Snapshot>();
  return async ({ orgId, workflowId, workflowVersionId }) => {
    const key = `${orgId.toString()}:${workflowVersionId.toString()}`;
    const cached = cache.get(key);
    if (cached) return cached;
    const version = await WorkflowVersionModel.findOne({
      _id: workflowVersionId,
      orgId,
      workflowId,
    }).lean();
    if (!version) throw new SnapshotError('The workflow version no longer exists');
    let snapshot: Snapshot;
    try {
      snapshot = loadWorkflowSnapshot(version.definition);
    } catch (err) {
      throw new SnapshotError('The workflow version cannot be read by this engine', { cause: err });
    }
    if (cache.size >= maxEntries) cache.delete(cache.keys().next().value!);
    cache.set(key, snapshot);
    return snapshot;
  };
}

export const oid = (id: string) => new Types.ObjectId(id);

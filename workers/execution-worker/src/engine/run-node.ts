import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import mongoose from 'mongoose';
import {
  NODE_CONTRACTS,
  collectStrings,
  isActiveExecution,
  isTriggerType,
  parseTemplate,
  type ExecutionErrorCode,
  type RetryPolicy,
  type RunNodeJob,
  type TemplateScope,
  type WorkflowDefinition,
  type WorkflowNode,
} from '@flowforge/shared';
import {
  ApprovalModel,
  ExecutionModel,
  NodeRunModel,
  requestAdvance,
  writeOutbox,
  type NodeRun,
} from '@flowforge/server-core';
import { NodeError, type NodeExecutor, type NodeOutcome } from '../nodes/types.js';
import { nextCheck, nodeJobId } from './advance.js';
import { oid, type EngineContext, type ExecutionDoc, type NodeRunDoc } from './context.js';

/** Takeovers from dead workers before a node is considered to be what kills them. */
const MAX_RECOVERIES = 3;
const MAX_BACKOFF_MS = 60 * 60_000;
const MAX_INPUT_CHARACTERS = 2_000_000;
/** How often a running node checks for cancellation and renews its lease. */
const MAX_HEARTBEAT_MS = 2000;

/** Another worker holds the node, or it is not due yet: deliver the job again at `until`. */
export class NodeBusyError extends Error {
  constructor(readonly until: Date) {
    super('node is not available yet');
  }
}

type AbortReason = 'stopped' | 'lease_lost' | 'shutdown' | 'timeout';

interface FailedAttempt {
  attempt: number;
  startedAt: Date;
  finishedAt: Date;
  error: { code: ExecutionErrorCode; message: string };
}

interface Claim {
  execution: ExecutionDoc;
  run: NodeRunDoc;
  leaseToken: string;
  /** Taken over from a worker that stopped renewing its lease. */
  recovered: boolean;
}

/**
 * Runs one attempt of a node. May be called any number of times for the same job:
 *
 * - The claim is an atomic transition in MongoDB, so a duplicate job finds nothing to do.
 * - A claim is a lease that the worker renews. If the worker dies, the redelivered job takes the
 *   node over once the lease has expired.
 * - Every later write requires the lease token, so a worker that was only paused cannot overwrite
 *   the result of its successor.
 */
export async function runNode(ctx: EngineContext, job: RunNodeJob): Promise<void> {
  const claim = await claimNode(ctx, job);
  if (!claim) return;
  const { execution, run } = claim;
  const log = ctx.logger.child({
    orgId: job.orgId,
    executionId: job.executionId,
    nodeId: job.nodeId,
    attempt: job.attempt,
    traceId: job.traceId,
  });
  if (claim.recovered) log.warn({ previousWorker: run.workerId }, 'node taken over');

  const { definition } = await ctx.loadSnapshot(execution);
  const node = definition.nodes.find((n) => n.id === job.nodeId);
  if (!node) throw new Error(`node ${job.nodeId} is not part of the pinned version`);
  const attempt = new Attempt(ctx, claim, node, definition);

  if (execution.status === 'cancelling' || execution.error || execution.abortRequested) {
    await attempt.commitCancelled();
  } else if (claim.recovered && run.sideEffectAt && !attempt.repeatable) {
    const message =
      'A worker stopped while the request was in flight. It may have been processed, so it was not repeated';
    await attempt.commitFailure(new NodeError('OUTCOME_UNKNOWN', message));
  } else if (claim.recovered && run.recoveries >= MAX_RECOVERIES) {
    const message = `Workers stopped ${MAX_RECOVERIES + 1} times while running this node`;
    await attempt.commitFailure(new NodeError('WORKER_LOST', message));
  } else {
    await attempt.run();
  }
  ctx.wakeRelay();
  log.info('node attempt finished');
}

async function claimNode(ctx: EngineContext, job: RunNodeJob): Promise<Claim | null> {
  const orgId = oid(job.orgId);
  const executionId = oid(job.executionId);
  const execution = await ExecutionModel.findOne({ _id: executionId, orgId }).lean();
  if (!execution || !isActiveExecution(execution.status)) return null;
  const run = await NodeRunModel.findOne({ executionId, orgId, nodeId: job.nodeId }).lean();
  // A different attempt number means the job is a leftover of one that was already settled.
  if (!run || run.attempt !== job.attempt) return null;
  if (run.status !== 'pending' && run.status !== 'running') return null;

  const now = new Date();
  const recovered = run.status === 'running';
  const freeAt = recovered ? run.leaseUntil : run.availableAt;
  // Tolerates small clock differences for pending nodes, none for a lease.
  if (freeAt && freeAt.getTime() > now.getTime() + (recovered ? 0 : 1000)) {
    throw new NodeBusyError(freeAt);
  }
  const leaseToken = randomUUID();
  const claimed = await NodeRunModel.findOneAndUpdate(
    { _id: run._id, status: run.status, attempt: run.attempt, leaseToken: run.leaseToken ?? null },
    {
      $set: {
        status: 'running',
        leaseToken,
        leaseUntil: new Date(now.getTime() + ctx.leaseMs),
        workerId: ctx.workerId,
        startedAt: run.startedAt ?? now,
        attemptStartedAt: now,
      },
      ...(recovered && { $inc: { recoveries: 1 } }),
    },
  ).lean(); // Returns the state before the update.
  return claimed ? { execution, run: claimed, leaseToken, recovered } : null;
}

/** One claimed attempt: execution, lease renewal and the transactions that settle it. */
class Attempt {
  readonly repeatable: boolean;
  private readonly executor: NodeExecutor<never> | undefined;
  private readonly external: boolean;
  private readonly retry: RetryPolicy | null;
  private readonly startedAt = new Date();
  /** The executor was called, so an external request may have left. */
  private sent = false;

  constructor(
    private readonly ctx: EngineContext,
    private readonly claim: Claim,
    private readonly node: WorkflowNode,
    private readonly definition: WorkflowDefinition,
  ) {
    // Executor and node agree on the type by construction of the map.
    this.executor = ctx.executors[node.type] as NodeExecutor<never> | undefined;
    const isRepeatable = this.executor?.isRepeatable as ((n: WorkflowNode) => boolean) | undefined;
    this.external = isRepeatable !== undefined;
    this.repeatable = isRepeatable ? isRepeatable(node) : true;
    this.retry = 'timeoutMs' in node ? (node.retry ?? definition.settings.defaultRetry) : null;
  }

  async run(): Promise<void> {
    const { executor, ctx } = this;
    if (!executor) {
      const message = `This engine cannot run "${this.node.type}" nodes`;
      return this.commitFailure(new NodeError('NODE_UNSUPPORTED', message));
    }
    const abort = new AbortController();
    const stopWith = (reason: AbortReason) => abort.abort(reason);
    const onShutdown = () => stopWith('shutdown');
    if (ctx.shutdown.aborted) onShutdown();
    ctx.shutdown.addEventListener('abort', onShutdown);
    const timeoutMs = 'timeoutMs' in this.node ? this.node.timeoutMs : null;
    const timeout = timeoutMs ? setTimeout(() => stopWith('timeout'), timeoutMs) : undefined;
    const stopHeartbeat = this.heartbeat(stopWith);

    try {
      let outcome: NodeOutcome;
      try {
        const input = this.resolveInput(await this.loadScope());
        const go = await this.begin(input);
        if (go === 'lease_lost') return;
        if (go === 'stopped') return await this.commitCancelled();
        abort.signal.throwIfAborted();
        this.sent = this.external;
        outcome = await executor.execute(input as never, {
          signal: abort.signal,
          idempotencyKey: `${this.claim.execution._id.toString()}:${this.node.id}`,
        });
      } catch (err) {
        // A result obtained despite an abort is kept; only a failure is interpreted through it.
        return await this.settleError(
          err,
          abort.signal.aborted ? (abort.signal.reason as AbortReason) : null,
        );
      } finally {
        clearTimeout(timeout);
      }
      await this.settleOutcome(outcome);
    } finally {
      // The lease is renewed until the outcome is stored, however long MongoDB takes.
      stopHeartbeat();
      ctx.shutdown.removeEventListener('abort', onShutdown);
    }
  }

  // ---------- Running ----------

  /** Loads only the outputs the templates refer to. */
  private async loadScope(): Promise<TemplateScope> {
    const config = this.node.config as Record<string, unknown>;
    const references = NODE_CONTRACTS[this.node.type].templateFields
      .flatMap((field) => collectStrings(config[field], field))
      .flatMap(({ text }) => parseTemplate(text).references);
    const trigger = this.definition.nodes.find((n) => isTriggerType(n.type))!;
    const ids = references.map((r) => (r.source === 'trigger' ? trigger.id : r.nodeId));
    const { _id: executionId, orgId } = this.claim.execution;
    const outputs = new Map<string, unknown>();
    if (ids.length > 0) {
      const runs = await NodeRunModel.find(
        { executionId, orgId, nodeId: { $in: ids }, status: 'completed' },
        { nodeId: 1, outputJson: 1 },
      ).lean();
      for (const run of runs) {
        outputs.set(run.nodeId, run.outputJson ? JSON.parse(run.outputJson) : null);
      }
    }
    return { trigger: outputs.get(trigger.id) ?? null, nodes: outputs };
  }

  private resolveInput(scope: TemplateScope): unknown {
    return this.executor!.resolve(this.node as never, scope);
  }

  /**
   * Stores the input and, for external calls, the fact that the call is about to happen. Being a
   * fenced write followed by a fresh look at the execution, it is also the last point at which a
   * worker that lost its lease or missed a cancellation is stopped before causing an effect.
   */
  private async begin(input: unknown): Promise<'go' | 'lease_lost' | 'stopped'> {
    const inputJson = JSON.stringify(input);
    if (inputJson.length > MAX_INPUT_CHARACTERS) {
      throw new NodeError('INPUT_INVALID', 'The resolved input of this node is too large');
    }
    const now = new Date();
    const result = await NodeRunModel.updateOne(this.fence(), {
      $set: {
        inputJson,
        leaseUntil: new Date(now.getTime() + this.ctx.leaseMs),
        ...(this.external && { sideEffectAt: now }),
      },
    });
    if (result.matchedCount === 0) return 'lease_lost';
    return (await this.executionStopped()) ? 'stopped' : 'go';
  }

  private fence() {
    return {
      _id: this.claim.run._id,
      status: 'running' as const,
      leaseToken: this.claim.leaseToken,
    };
  }

  private async executionStopped(): Promise<boolean> {
    const { _id, orgId } = this.claim.execution;
    const execution = await ExecutionModel.findOne(
      { _id, orgId },
      { status: 1, abortRequested: 1, deadlineAt: 1 },
    ).lean();
    return (
      !execution ||
      !isActiveExecution(execution.status) ||
      execution.status === 'cancelling' ||
      execution.abortRequested ||
      (execution.deadlineAt ? execution.deadlineAt <= new Date() : false)
    );
  }

  /** Renews the lease and watches for cancellation and the execution's deadline. */
  private heartbeat(stopWith: (reason: AbortReason) => void): () => void {
    const { leaseMs } = this.ctx;
    let leaseUntil = Date.now() + leaseMs;
    let busy = false;
    const beat = async () => {
      const next = new Date(Date.now() + leaseMs);
      const result = await NodeRunModel.updateOne(this.fence(), { $set: { leaseUntil: next } });
      if (result.matchedCount === 0) return stopWith('lease_lost');
      leaseUntil = next.getTime();
      if (await this.executionStopped()) stopWith('stopped');
    };
    const timer = setInterval(
      () => {
        // Without MongoDB the lease cannot be renewed; give up before someone else may take over.
        if (Date.now() >= leaseUntil) stopWith('lease_lost');
        if (busy) return;
        busy = true;
        beat()
          .catch((err: unknown) => this.ctx.logger.warn({ err }, 'node heartbeat failed'))
          .finally(() => (busy = false));
      },
      Math.min(leaseMs / 3, MAX_HEARTBEAT_MS),
    );
    return () => clearInterval(timer);
  }

  // ---------- Settling ----------

  private async settleOutcome(outcome: NodeOutcome): Promise<void> {
    if (outcome.kind === 'completed') {
      return this.commit({
        status: 'completed',
        outputJson: JSON.stringify(outcome.output),
        branch: outcome.branch ?? null,
      });
    }
    const { title, instructions, expiresInMs } = outcome;
    const { orgId, _id: executionId, workflowId } = this.claim.execution;
    return this.commit({ status: 'waiting_approval' }, async (session) => {
      const expiresAt = new Date(Date.now() + expiresInMs);
      await ApprovalModel.create(
        [{ orgId, executionId, workflowId, nodeId: this.node.id, title, instructions, expiresAt }],
        { session },
      );
    });
  }

  private async settleError(err: unknown, aborted: AbortReason | null): Promise<void> {
    if (aborted === 'lease_lost') return; // The successor decides.
    if (aborted === 'stopped') return this.commitCancelled();
    if (aborted === 'shutdown') {
      if (this.repeatable || !this.sent) return this.release();
      const message = 'The worker was shut down while the request was in flight';
      return this.commitFailure(new NodeError('OUTCOME_UNKNOWN', message));
    }
    if (aborted === 'timeout') {
      const retry = this.sent ? 'if_repeatable' : 'safe';
      return this.settleFailure(new NodeError('NODE_TIMEOUT', 'The node took too long', retry));
    }
    if (err instanceof NodeError) return this.settleFailure(err);
    // Infrastructure trouble before anything external happened: let the queue retry the job.
    if (isMongoError(err)) throw err;
    this.ctx.logger.error({ err, nodeType: this.node.type }, 'node executor failed unexpectedly');
    return this.commitFailure(new NodeError('NODE_ERROR', 'The node failed unexpectedly'));
  }

  private async settleFailure(error: NodeError): Promise<void> {
    const { attempt } = this.claim.run;
    const allowed = error.retry === 'safe' || (error.retry === 'if_repeatable' && this.repeatable);
    if (allowed && this.retry && attempt < this.retry.maxAttempts) {
      return this.scheduleRetry(error, this.retry.backoffMs);
    }
    if (error.retry === 'if_repeatable' && !this.repeatable) {
      const message = `${error.message}. It may have been processed, so it was not repeated`;
      return this.commitFailure(new NodeError(error.code, message));
    }
    return this.commitFailure(error);
  }

  private commit(
    set: Partial<NodeRun>,
    also?: (session: mongoose.ClientSession) => Promise<void>,
  ): Promise<void> {
    const now = new Date();
    const { run, execution } = this.claim;
    const startedAt = run.startedAt ?? this.startedAt;
    const final = set.status !== 'waiting_approval';
    return this.persist(async (session) => {
      const updated = await NodeRunModel.updateOne(
        this.fence(),
        {
          $set: {
            ...set,
            leaseToken: null,
            leaseUntil: null,
            ...(final && {
              finishedAt: now,
              durationMs: now.getTime() - startedAt.getTime(),
            }),
          },
        },
        { session },
      );
      if (updated.matchedCount === 0) return; // Lease lost; discard this result.
      await also?.(session);
      await requestAdvance(session, execution, 'node_finished');
    });
  }

  async commitCancelled(): Promise<void> {
    const { run, recovered } = this.claim;
    const sent = this.sent || (recovered && run.sideEffectAt !== null);
    const unknown = sent && !this.repeatable;
    const message =
      'The request was in flight when the node was stopped; it may have been processed';
    return this.commit({
      status: 'cancelled',
      error: unknown ? { code: 'OUTCOME_UNKNOWN', message } : null,
    });
  }

  /** Final failure: recorded on the node, announced to the engine, copied to the dead letters. */
  async commitFailure({ code, message }: { code: ExecutionErrorCode; message: string }) {
    const { run, execution } = this.claim;
    return this.commit({ status: 'failed', error: { code, message } }, (session) =>
      writeOutbox(session, [
        {
          type: 'job.dead_lettered',
          payload: {
            v: 1,
            queue: 'node-executions',
            jobId: run.jobId ?? '',
            orgId: execution.orgId.toString(),
            executionId: execution._id.toString(),
            nodeId: run.nodeId,
            attempt: run.attempt,
            code,
            traceId: execution.traceId,
            failedAt: new Date().toISOString(),
          },
          jobId: `dead-${execution._id.toString()}-${run.nodeId}`,
        },
      ]),
    );
  }

  /** Exponential backoff with jitter. The next attempt exists in MongoDB, not only in Redis. */
  private async scheduleRetry(error: NodeError, backoffMs: number): Promise<void> {
    const { run } = this.claim;
    const exponential = Math.min(backoffMs * 2 ** (run.attempt - 1), MAX_BACKOFF_MS);
    const delay = Math.max(exponential * (1 + Math.random() * 0.2), error.retryAfterMs);
    const { code, message } = error;
    const now = new Date();
    this.ctx.logger.warn({ nodeId: run.nodeId, code, delay }, 'node attempt failed, will retry');
    await this.requeue({
      attempt: run.attempt + 1,
      redispatches: 0,
      recoveries: 0,
      availableAt: new Date(now.getTime() + delay),
      failed: {
        attempt: run.attempt,
        startedAt: this.startedAt,
        finishedAt: now,
        error: { code, message },
      },
    });
  }

  /** Gives the node back on shutdown without using up an attempt. */
  private release(): Promise<void> {
    const { attempt, redispatches, recoveries } = this.claim.run;
    return this.requeue({
      attempt,
      recoveries,
      redispatches: redispatches + 1,
      availableAt: new Date(),
    });
  }

  private requeue(next: {
    attempt: number;
    redispatches: number;
    recoveries: number;
    availableAt: Date;
    failed?: FailedAttempt;
  }): Promise<void> {
    const { failed, ...fields } = next;
    const { execution, run } = this.claim;
    const jobId = nodeJobId(execution._id.toString(), run.nodeId, next.attempt, next.redispatches);
    return this.persist(async (session) => {
      const current = await ExecutionModel.findOneAndUpdate(
        { _id: execution._id, orgId: execution.orgId },
        { $inc: { revision: 1 } },
        { session, returnDocument: 'after' },
      ).lean();
      const stopped =
        !current ||
        !isActiveExecution(current.status) ||
        current.status === 'cancelling' ||
        current.error !== null;
      if (stopped) {
        const updated = await NodeRunModel.updateOne(
          this.fence(),
          {
            $set: {
              status: failed ? 'failed' : 'cancelled',
              error: failed?.error ?? null,
              finishedAt: new Date(),
              leaseToken: null,
              leaseUntil: null,
            },
          },
          { session },
        );
        if (updated.matchedCount > 0) await requestAdvance(session, execution, 'node_finished');
        return;
      }
      const updated = await NodeRunModel.updateOne(
        this.fence(),
        {
          $set: {
            ...fields,
            status: 'pending',
            jobId,
            leaseToken: null,
            leaseUntil: null,
            sideEffectAt: null,
          },
          ...(failed && { $push: { failedAttempts: failed } }),
        },
        { session },
      );
      if (updated.matchedCount === 0) return;
      const pending = { ...run, status: 'pending' as const, availableAt: next.availableAt };
      await ExecutionModel.updateOne(
        { _id: execution._id },
        { $min: { nextCheckAt: nextCheck([pending], current.deadlineAt ?? null, new Date()) } },
        { session },
      );
      await writeOutbox(session, [
        {
          type: 'node.dispatch',
          payload: {
            v: 1,
            orgId: execution.orgId.toString(),
            executionId: execution._id.toString(),
            nodeId: run.nodeId,
            attempt: next.attempt,
            traceId: execution.traceId,
          },
          jobId,
          priority: execution.priority,
          runAt: next.availableAt,
        },
      ]);
    });
  }

  /**
   * Commits an outcome, riding out short MongoDB outages: the external effect has happened, so
   * losing its result is worse than waiting. Meanwhile the heartbeat keeps trying to renew the
   * lease, and the fence rejects the write if another worker took over.
   */
  private async persist(
    transaction: (session: mongoose.ClientSession) => Promise<void>,
  ): Promise<void> {
    for (let tries = 1; ; tries++) {
      try {
        return await mongoose.connection.transaction(transaction);
      } catch (err) {
        if (tries >= 6) throw err;
        this.ctx.logger.warn({ err, tries }, 'storing the node outcome failed, retrying');
        await sleep(250 * 2 ** tries);
      }
    }
  }
}

function isMongoError(err: unknown): boolean {
  return (
    err instanceof mongoose.Error ||
    err instanceof mongoose.mongo.MongoError ||
    (err instanceof Error && err.name.startsWith('Mongo'))
  );
}

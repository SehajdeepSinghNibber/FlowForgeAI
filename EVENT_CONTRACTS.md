# FlowForge AI — Event Contracts

> Status: **Implemented in Phase 07** for the execution engine. Schemas: `packages/shared/src/events.ts` (Zod). Producers validate before writing an outbox row; consumers validate again. Planned additions are listed at the end.

## Delivery model

- **At-least-once and unordered.** Neither Redis nor the outbox relay is exactly-once. Every handler may run twice, concurrently, late or out of order.
- **MongoDB is the source of truth.** A job is only a signal to "look at execution X or node Y and make progress". Payloads carry ids, never state or customer data.
- **Nobody calls `queue.add` for domain events.** They are inserted into `outbox_events` in the same transaction as the state change and published by the relay. Exceptions: BullMQ's own schedulers, and dead letters of jobs that failed because the infrastructure did.
- **Two layers of duplicate protection.** Deterministic job ids let BullMQ ignore repeated publishing while it remembers the job (24 h). Correctness does not depend on that: the handlers' atomic transitions in MongoDB do the real work.
- Every payload has `v: 1`, and everything tied to an execution carries `traceId` (the API request id that started it). A consumer refuses a version it does not know.

## Queues

Redis keys are prefixed with `QUEUE_PREFIX` (default `ff`).

| Queue                    | Consumer         | Concurrency per process          | Purpose                                               |
| ------------------------ | ---------------- | -------------------------------- | ----------------------------------------------------- |
| `workflow-orchestration` | execution-worker | `ORCHESTRATION_CONCURRENCY` (20) | Advance an execution: schedule, skip, finish          |
| `node-executions`        | execution-worker | `NODE_CONCURRENCY` (50)          | Run one attempt of one node                           |
| `workflow-schedules`     | execution-worker | 10                               | Register schedules; start an execution when one fires |
| `dead-letter`            | none             | —                                | Ids of work that failed for good, for inspection      |

Job options: `attempts: 5`, exponential backoff from 1 s with jitter, completed jobs kept 24 h / 10,000, failed jobs 7 d / 10,000. **These attempts are for infrastructure trouble only** (MongoDB unreachable, handler bug). Retries of a failing node follow its retry policy and are scheduled through MongoDB, see below.

Priority (lower runs first): manual 1, webhook 2, schedule 3. It is stored on the execution and applies to all its jobs.

## Outbox events

| `type`                      | Written by                                                                    | Becomes                              | Job id                                                  |
| --------------------------- | ----------------------------------------------------------------------------- | ------------------------------------ | ------------------------------------------------------- |
| `execution.advance`         | execution start, node outcome, approval, cancellation, freed slot, reconciler | `workflow-orchestration` / `advance` | `advance-{executionId}-{advanceSeq}`                    |
| `node.dispatch`             | advance handler, node retry, release on shutdown, reconciler                  | `node-executions` / `run-node`       | `node-{executionId}-{nodeId}-{attempt}[-r{redispatch}]` |
| `workflow.schedule_changed` | API: activate, deactivate, delete                                             | `workflow-schedules` / `sync`        | `schedule-sync-{workflowId}-{random}`                   |
| `job.dead_lettered`         | final failure of a node                                                       | `dead-letter` / `dead-letter`        | `dead-{executionId}-{nodeId}`                           |

`runAt` on the row becomes the BullMQ delay (retry backoff, delay nodes); `priority` the BullMQ priority.

### Relay (`workers/execution-worker/src/relay.ts`)

1. Claims due rows atomically: `pending`, or `publishing` with an expired 30 s lease → `publishing` + a fresh claim token.
2. Adds the job, then marks the row `published` (kept 7 days).
3. If Redis fails, the row returns to `pending` with exponential backoff (max 30 s), indefinitely. While the Redis connection is down the relay does not claim anything.
4. A row whose payload does not validate becomes `failed`, is logged and stays for inspection.

Every worker process runs a relay. It polls every 500 ms and is woken at once by handlers in the same process, so steps within an execution do not wait for the poll. A change stream was planned; polling proved sufficient and has no resume state to lose.

## Jobs

### `workflow-orchestration` / `advance`

```ts
{ v: 1, orgId, executionId, reason: 'start'|'node_finished'|'resume'|'cancel'|'slot_free'|'reconcile', traceId }
```

`reason` is informational. One transaction, which always writes the execution so that concurrent handlers of the same execution conflict and start over:

1. Finished or not found in this organization → no-op.
2. Cancelled, a node failed, or the time budget is used up → cancel waiting nodes and approvals; once no node is running, finish as `cancelled` or `failed`.
3. Still `queued` → take a slot (`maxConcurrentExecutions`) or stay queued with `blocked: true`.
4. Compute ready and skipped nodes from the pinned snapshot and the node runs; insert their node runs and `node.dispatch` events.
5. Everything completed or skipped → `succeeded`. Finishing wakes the oldest blocked execution of the workflow.

### `node-executions` / `run-node`

```ts
{
  v: (1, orgId, executionId, nodeId, attempt, traceId);
}
```

1. **Claim:** `pending → running` with a lease (30 s, renewed while running) and a random lease token. The job is a no-op if `attempt` is not the node run's current attempt or the node is settled. If another worker holds a valid lease, the job is delayed until that lease ends.
2. **Takeover:** a `running` node whose lease has expired belonged to a dead worker. It is taken over without using up an attempt (at most 3 times), unless the request may have been sent and is not repeatable → `OUTCOME_UNKNOWN`.
3. Resolve templates, store the input and the fact that an external call is about to happen, look once more for cancellation, then execute.
4. **Settle** in one transaction conditional on the lease token: node run + `execution.advance` (or the next `node.dispatch`, or `job.dead_lettered`). A worker that lost its lease changes nothing.

| Node type         | Behaviour                                                                                                                                        |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `action.http`     | Request with `Idempotency-Key: {executionId}:{nodeId}`, the same for every retry and takeover. SSRF guard, 1 MB response, 3 redirects (GET/HEAD) |
| `logic.condition` | Declarative rules, no code; records the branch                                                                                                   |
| `logic.delay`     | The job is delayed, no worker is occupied; runs when due                                                                                         |
| `human.approval`  | Creates an `approvals` row; the node completes on decision or expiry                                                                             |
| `output`          | Stores the value                                                                                                                                 |
| `ai.agent`        | Not supported before Phase 8 (`NODE_UNSUPPORTED`); cannot be published yet                                                                       |

#### When a node is stopped

Cancellation and the time budget abort a running node, which becomes `cancelled`. If a POST or PATCH that is not `idempotent` was in flight, the node run carries the error `OUTCOME_UNKNOWN`, because its target may have processed it. A worker that has to shut down hands back nodes that are repeatable or whose request was not sent yet; only a non-repeatable request in flight fails with `OUTCOME_UNKNOWN`.

#### When a node is retried

Up to `maxAttempts`, waiting `backoffMs × 2^(attempt-1)` plus up to 20 % jitter (max 1 h, at least `Retry-After`). What counts is whether repeating can duplicate an effect:

| Outcome                                                                     | GET, HEAD, PUT, DELETE, or `idempotent: true` | POST, PATCH                              |
| --------------------------------------------------------------------------- | --------------------------------------------- | ---------------------------------------- |
| Not sent (DNS, connection refused), status 429, 503 with `Retry-After`      | retried                                       | retried                                  |
| Timeout, connection lost, status 408, any other 5xx (including a plain 503) | retried                                       | **not retried**: may have been processed |
| Worker died during the request                                              | repeated by another worker                    | **not repeated**: `OUTCOME_UNKNOWN`      |
| Other 4xx, blocked address, response too large, bad input                   | not retried                                   | not retried                              |

### `workflow-schedules` / `sync` and `fire`

```ts
{
  v: (1, orgId, workflowId);
}
```

- `sync` makes the BullMQ job scheduler `schedule-{workflowId}` match the workflow's **current** state, so late or reordered events are harmless.
- `fire` is produced by that scheduler. It starts the active version with the key `schedule:{workflowId}:{scheduled time in ms}`, so a second delivery finds the existing execution. If the workflow is no longer active it removes the scheduler instead.
- All active schedules are synchronized at worker start and every 10 minutes.
- After downtime, the overdue occurrence fires once; further missed occurrences are not made up for.

### `dead-letter`

```ts
{
  v: (1, queue, jobId, orgId, executionId, nodeId, attempt, code, traceId, failedAt);
}
```

`code` is the node's error code, or `JOB_FAILED` for a job that ran out of infrastructure attempts (that execution is still repaired by the reconciler). The authoritative failure record is the node run in MongoDB. To run the work again, use `POST /executions/:id/retry`.

## Reconciler

Runs every 30 s in each worker on a timer, **not** as a queue job, because it has to work after Redis lost everything. It picks executions whose `nextCheckAt` has passed and:

- publishes a new job for a due node (or execution) whose job is neither in its queue nor in the outbox;
- triggers the time budget (`EXECUTION_TIMEOUT`);
- expires approvals (the `rejected` branch is taken);
- gives up after 10 lost jobs of one node (`WORKER_LOST`) or 20 interventions without progress (`ENGINE_ERROR`), so nothing loops forever.

## Failure and recovery matrix

| Failure                                  | Recovery                                                                           | Tested                             |
| ---------------------------------------- | ---------------------------------------------------------------------------------- | ---------------------------------- |
| API crashes after commit                 | The outbox row is published by any worker's relay                                  | ✅                                 |
| Relay crashes after adding the job       | Lease expires, published again under the same job id, ignored                      | ✅                                 |
| Job delivered twice                      | Claim or attempt check makes the second a no-op                                    | ✅                                 |
| Worker killed during a node              | Lease expires, BullMQ redelivers the job, takeover (see table above)               | ✅                                 |
| Worker paused, then resumes              | Its writes fail the lease-token check; it aborts its request at the next heartbeat | ✅                                 |
| Redis connection lost                    | Consumers reconnect; events wait in the outbox                                     | ✅                                 |
| Redis data lost                          | Reconciler restores missing jobs within about 90 s; schedules within 10 min        | ✅ (schedules: sync on start only) |
| MongoDB unreachable when a node finishes | The outcome is retried for about 15 s; afterwards treated like a crashed worker    | ✅                                 |
| Duplicate webhook or schedule fire       | Unique `{orgId, idempotencyKey}` on `executions`                                   | ✅                                 |
| SIGTERM                                  | Running nodes finish within the grace period; then repeatable ones are handed over | ✅                                 |

## Planned

| What                                                                                  | Phase |
| ------------------------------------------------------------------------------------- | ----- |
| Queue `ai-node-executions` with consumer `ai-worker` for `ai.agent` nodes             | 8     |
| Queue `notifications` (Slack, email)                                                  | 10    |
| Redis pub/sub channel `ff:exec-events` for Socket.IO (UI only, never for correctness) | 12    |
| `expire-orders` (billing) and `cleanup-checkpoints` (LangGraph) periodic tasks        | 11, 8 |

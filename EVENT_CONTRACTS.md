# FlowForge AI — Event Contracts

> Status: **Planned.** No queues exist yet (Phase 2 connects to Redis only; BullMQ arrives in Phase 7). Payloads are Zod schemas in `packages/shared/events`; producers validate before writing outbox rows, consumers validate before processing.
>
> **Hand-over from Phase 5:** workflows can already be activated, but no outbox event is written because `outbox_events` has no consumer. Phase 7 must (1) insert `workflow.activated` / `workflow.deactivated` inside the existing transactions in `modules/workflows/service.ts` (activate, deactivate, delete) and (2) at startup, register schedulers for workflows that are already active with `activeTrigger.type = 'trigger.schedule'`. Snapshots are read with `loadWorkflowSnapshot()` from `@flowforge/shared`.

## Delivery model

- **At-least-once.** Redis/BullMQ is not exactly-once. Every handler must be idempotent.
- **Source of truth is MongoDB.** A job is only a signal to "go look at execution X / node Y and make progress".
- **Producers never call `queue.add` directly** for domain events; they insert into `outbox_events` in the same transaction as the state change. The relay publishes. Exception: the relay itself and BullMQ-native retries.
- **Deterministic `jobId`s** prevent duplicate enqueues while the job is retained (`removeOnComplete: {age: 86400}`), and the handler's DB check prevents duplicate processing after that.
- Every payload carries `v` (schema version, starts at 1), `orgId` and `traceId`.

## Queues

| Queue                    | Consumer                       | Concurrency (default/env) | Purpose                                                |
| ------------------------ | ------------------------------ | ------------------------- | ------------------------------------------------------ |
| `workflow-orchestration` | execution-worker               | 20                        | Advance an execution: compute ready nodes, finalize    |
| `node-executions`        | execution-worker               | 50                        | Run non-AI nodes                                       |
| `ai-node-executions`     | ai-worker                      | 5                         | Run `ai.agent` nodes (LangGraph)                       |
| `workflow-schedules`     | execution-worker               | 10                        | Fires from BullMQ Job Schedulers → create execution    |
| `notifications`          | execution-worker               | 10                        | Slack / email notifications and reports                |
| `maintenance`            | execution-worker               | 1                         | Reconciler, expired payment orders, checkpoint cleanup |
| `dead-letter`            | none (inspected via API/admin) | —                         | Copies of permanently failed jobs                      |

Default job options: `attempts` from node retry config (default 3, plan max 5), `backoff: {type: 'exponential', delay: 2000}`, `removeOnComplete: {age: 86400, count: 10000}`, `removeOnFail: {age: 604800}`.
Priority: lower number = higher priority. `manual` = 1, `webhook` = 2, `schedule` = 3 (ADV: paid plans −1).

## Jobs

### `workflow-orchestration` / `advance`

```ts
{ v: 1, orgId, executionId, seq: number, reason: 'start'|'node_finished'|'resume'|'cancel'|'reconcile', traceId }
```

jobId: `exec:{executionId}:advance:{seq}`.
Handler: load execution; if terminal → no-op. If `cancelling` → cancel pending nodes, finalize `cancelled`. Otherwise compute ready nodes from `node_runs` + pinned version, mark untaken branches `skipped`, insert `node_runs(pending)` and `node.dispatch` outbox rows in one txn. If all nodes terminal → finalize execution (`succeeded` / `failed`), update `usage_counters`, publish realtime event, enqueue notifications.

### `node-executions` / `run-node` and `ai-node-executions` / `run-ai-node`

```ts
{ v: 1, orgId, executionId, nodeId, attempt: number, traceId }
```

jobId: `exec:{executionId}:node:{nodeId}:{attempt}` (attempt = logical dispatch; BullMQ retries reuse the same job).
Handler: load node_run; if `completed|skipped|cancelled` → no-op. Check execution not cancelling. Mark `running`, resolve inputs, execute with `AbortSignal` + timeout, persist output/error, txn: update node_run + outbox `advance`. On final failure → node `failed` and copy to `dead-letter`.

Per-type behaviour:

| Node type         | Behaviour                                                                                              |
| ----------------- | ------------------------------------------------------------------------------------------------------ |
| `action.http`     | outbound request with `Idempotency-Key: {executionId}:{nodeId}`; SSRF guard; response size/time limits |
| `logic.condition` | evaluates a declarative condition (`{left, op, right}` list, no JS); records taken handle              |
| `logic.delay`     | first run sets node `running` and re-enqueues itself with BullMQ `delay`; second run completes         |
| `human.approval`  | creates `approvals` row; node `waiting_approval`; execution `waiting_approval`; completes on decision  |
| `output`          | stores final output on execution                                                                       |
| `ai.agent`        | LangGraph run in ai-worker (see ARCHITECTURE §8); may pause on tool approval                           |

### `workflow-schedules` / `fire`

Created by `upsertJobScheduler('schedule:{workflowId}', {pattern: cron, tz}, {data})` on activation, removed on deactivation.

```ts
{
  v: (1, orgId, workflowId, workflowVersionId);
}
```

Handler: create execution with `idempotencyKey = schedule:{workflowId}:{scheduledTimestamp}` (unique index makes duplicate fires harmless) + outbox `advance`.

### `notifications` / `send`

```ts
{ v: 1, orgId, channel: 'slack'|'email', template: 'execution_failed'|'execution_report'|'approval_requested'|'invitation'|'verify_email'|'password_reset', refId, traceId }
```

jobId: `notify:{template}:{refId}:{channel}`. Handler loads data by `refId` (no PII in payload).

### `maintenance` / `reconcile` (every 60 s), `expire-orders` (every 5 min), `cleanup-checkpoints` (daily)

Repeatable via Job Schedulers; idempotent by construction.

## Outbox event types (`outbox_events.type`)

| Type                                          | Producer                               | Published as                                  |
| --------------------------------------------- | -------------------------------------- | --------------------------------------------- |
| `execution.start`                             | API (manual/webhook), schedule handler | `advance` reason `start`                      |
| `execution.advance`                           | workers after node finish              | `advance` reason `node_finished`              |
| `execution.resume`                            | API approval decision                  | `advance` reason `resume`                     |
| `execution.cancel`                            | API cancel                             | `advance` reason `cancel`                     |
| `node.dispatch`                               | advance handler                        | `run-node` or `run-ai-node` by node type      |
| `workflow.activated` / `workflow.deactivated` | API                                    | scheduler upsert / remove (executed by relay) |
| `notification.requested`                      | API / workers                          | `notifications/send`                          |

## Realtime pub/sub (Redis channel `ff:exec-events`)

Best-effort, UI-only; never used for correctness.

```ts
{ v: 1, orgId, executionId, type: 'execution:status'|'node:status'|'node:log'|'approval:requested', payload, ts }
```

The API forwards to Socket.IO rooms (see `API_CONTRACTS.md` §11).

## Failure & recovery matrix

| Failure                                  | Effect                 | Recovery                                                                                 |
| ---------------------------------------- | ---------------------- | ---------------------------------------------------------------------------------------- |
| API crashes after txn commit             | outbox row pending     | relay startup sweep publishes it                                                         |
| Relay crashes after enqueue, before mark | row stuck `publishing` | lease expires → re-publish → same jobId ignored                                          |
| Worker crashes mid-job                   | BullMQ stalled job     | job re-delivered; handler sees `running` node_run, re-executes with same idempotency key |
| Redis data loss                          | queued jobs gone       | reconciler re-derives ready nodes from Mongo                                             |
| Duplicate webhook                        | —                      | `processed_events` unique index → 202 no-op                                              |
| Duplicate schedule fire                  | —                      | `executions.{orgId, idempotencyKey}` unique                                              |
| Final node failure                       | node `failed`          | `dead-letter` copy; user retry via API                                                   |

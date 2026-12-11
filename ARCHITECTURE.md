# FlowForge AI — Architecture

> Status: **Phases 02–07 implemented:** monorepo, shared packages, API and worker foundations, local MongoDB RS and Redis (§14, §14b); authentication, OAuth, sessions, organizations, RBAC, tenant isolation, audit logs (§10); React SPA; workflow definitions, validation, versioning, activation (§6); React Flow editor; **execution engine with outbox, retries, crash recovery, cancellation, approvals, schedules and inbound webhooks (§5, §7)**. The web app does not use the execution API yet. Agents, integrations, billing, analytics and realtime remain planned. Each phase must record changes and deviations in `IMPLEMENTATION_LOG.md`.
> Last updated: 2026-12-11

---

## 1. Architectural style

A **modular monolith API + independently scalable workers**, not a fleet of micro-services. Rationale:

- The domains (auth, orgs, workflows, agents, integrations, billing) share one tenant model and need transactional consistency (e.g. coupon reservation + order creation, workflow publish + outbox). Splitting them into network services would add distributed-transaction problems with no scaling benefit.
- The parts with genuinely different scaling profiles are separated into their own deployables: **execution workers** (I/O-bound, queue-driven), **AI workers** (slow, token-bound, provider rate-limited) and the **MCP server** (tool boundary, holds decrypted credentials).
- Every deployable can start, scale and fail independently and has its own health/readiness endpoints.

Inside the API, modules communicate via direct function calls through each module's service file. Modules never reach into another module's Mongoose models directly; they call that module's service.

## 2. System context

```mermaid
graph TB
  user[Browser user] -->|HTTPS REST + Socket.IO| web[apps/web<br/>React SPA]
  web -->|/api/v1, /socket.io| api[services/api<br/>Express + Socket.IO]
  ext[GitHub / Slack / Razorpay<br/>webhooks] -->|HMAC-signed POST| api
  api -->|Mongoose| mongo[(MongoDB<br/>replica set)]
  api -->|outbox relay -> BullMQ| redis[(Redis)]
  redis --> ew[workers/execution-worker]
  redis --> aw[workers/ai-worker]
  ew --> mongo
  aw --> mongo
  ew -->|pub/sub execution events| redis
  aw -->|pub/sub execution events| redis
  redis -->|subscribe| api
  aw -->|MCP Streamable HTTP + service token| mcp[services/mcp-server]
  mcp --> mongo
  mcp -->|REST| gh[GitHub API]
  mcp -->|REST| slack[Slack API]
  aw -->|LangChain| llm[LLM providers<br/>Gemini / Groq]
  ew -->|HTTP node| internet[External HTTP APIs]
  api -->|Orders API, test mode| rzp[Razorpay]
  api -->|SMTP| mail[Mail server / Mailpit]
```

## 3. Deployables and responsibilities

| Deployable       | Path                       | Responsibility                                                                                                                                                                                                                                                                  | Scales on              |
| ---------------- | -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------- |
| Web              | `apps/web`                 | React SPA: landing, account and OAuth flows, organization selection/settings, profile, dashboard shell, and routed workflow/agent/integration/execution/usage surfaces. Uses shared schemas and API contracts; product-domain screens remain unavailable until their APIs ship. | Static (CDN / nginx)   |
| API              | `services/api`             | REST API, auth/OAuth, tenancy/RBAC, workflows, agents, integrations (OAuth connect), webhooks ingestion, billing/Razorpay, analytics queries, Socket.IO gateway (planned). Writes outbox events; never talks to BullMQ.                                                         | CPU / RPS              |
| Execution worker | `workers/execution-worker` | ✅ Outbox relay; workflow orchestration (`advance` jobs); non-AI node handlers (HTTP, condition, delay, approval, output); schedules; reconciler; dead letters. Later: notifications (Slack messages).                                                                          | Queue depth            |
| AI worker        | `workers/ai-worker`        | AI agent nodes: LangGraph runtime, LangChain model calls, MCP client, token accounting, checkpointing.                                                                                                                                                                          | Queue depth (AI queue) |
| MCP server       | `services/mcp-server`      | Official MCP SDK server(s): FlowForge internal tools, GitHub tools, Slack tools. Resolves and decrypts org credentials itself; enforces tool permissions; writes tool audit records.                                                                                            | CPU / RPS              |
| MongoDB          | infra                      | Source of truth. Runs as a replica set (needed for transactions + change streams).                                                                                                                                                                                              | —                      |
| Redis            | infra                      | BullMQ queues, pub/sub for realtime events, rate-limit counters. Not a source of truth.                                                                                                                                                                                         | —                      |

### Shared packages

| Package                  | Path                   | Contents                                                                                                                                                                                                                                                                                         | Used by                       |
| ------------------------ | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------- |
| `@flowforge/shared`      | `packages/shared`      | Isomorphic: Zod schemas, TS types, workflow definition schema, API DTOs, event/job payload schemas, role/permission matrix, error codes, plan definitions. No Node-only deps.                                                                                                                    | web, api, workers, mcp-server |
| `@flowforge/server-core` | `packages/server-core` | Node-only: env loading/validation, pino logger, `AppError` + error middleware, Mongo/Redis connection helpers, Mongoose models, starting executions and writing outbox events (`startExecution`, `requestAdvance`, `writeOutbox`), credential encryption (AES-256-GCM), health endpoints helper. | api, workers, mcp-server      |

Mongoose models live in `server-core` because the API, workers and MCP server read/write the same collections. **Ownership** (which deployable may write) is still enforced by convention and documented in `DATABASE_SCHEMA.md`.

## 4. Planned repository layout

```
/
├─ apps/web/                     React + Vite + Tailwind SPA
├─ services/api/                 Express API (modules: auth, orgs, workflows, agents,
│                                executions, integrations, webhooks, billing, analytics, realtime)
├─ services/mcp-server/          MCP servers (flowforge, github, slack)
├─ workers/execution-worker/     orchestration, node handlers, outbox relay, reconciler
├─ workers/ai-worker/            LangGraph runtime, MCP client, token accounting
├─ packages/shared/              isomorphic types + Zod schemas
├─ packages/server-core/         Node infra + Mongoose models
├─ infra/docker/                 Compose files, Mongo RS init
├─ infra/k8s/                    Kubernetes manifests (Phase 13)
├─ infra/observability/          Prometheus, Grafana (Phase 14)
├─ tests/e2e/                    Playwright
├─ tests/load/                   k6 scripts
└─ *.md                          project documentation
```

API module layout (only files that are needed): `routes.ts` (Express router + Zod validation + RBAC guards), `service.ts` (business logic), optional `*.test.ts`. Phase 3 modules: `modules/auth` (also `tokens.ts`, `sessions.ts`, `passwords.ts`, `oauth.ts`), `modules/orgs` (also `invitations.ts`), `modules/audit`. Phase 5: `modules/workflows` (also `validation.ts`, `schedule.ts`, `webhooks.ts`), and Phase 7: `modules/executions` and `modules/hooks` (inbound webhooks); `modules/orgs/lookup.ts`, the tenancy questions other modules may ask; cross-cutting helpers in `lib/` and `middleware/`. No repository/controller/DTO layering beyond that.

## 5. Communication patterns

| From → To                | Mechanism                                                                                              | Guarantees                                                                                                       |
| ------------------------ | ------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------- |
| Web → API                | REST JSON over HTTPS, `Authorization: Bearer <access JWT>`; refresh via httpOnly cookie                | Request/response                                                                                                 |
| Web ↔ API                | Socket.IO (planned; auth by access JWT in handshake)                                                   | Best-effort; client refetches state over REST on (re)connect                                                     |
| API → workers            | **Transactional outbox** (`outbox_events`) → relay → BullMQ                                            | At-least-once; deterministic job IDs make duplicates harmless                                                    |
| Worker → worker          | Worker commits DB state + outbox event in one transaction; relay enqueues next job                     | At-least-once                                                                                                    |
| Workers → API (realtime) | Redis pub/sub channel `ff:exec-events` (planned)                                                       | Best-effort (UI only)                                                                                            |
| AI worker → MCP server   | MCP Streamable HTTP, short-lived service JWT carrying `orgId`, `executionId`, `agentId`, allowed tools | Request/response, audited                                                                                        |
| External → API           | Signed webhooks (workflow ✅, GitHub, Razorpay)                                                        | Verified + deduplicated: workflow webhooks by the execution's idempotency key, the others via `processed_events` |
| Services → Mongo/Redis   | Drivers                                                                                                | —                                                                                                                |

### Why an outbox everywhere? (✅ Phase 7)

A state change (execution created, node completed, approval granted) and the job that continues it must never diverge. Both are written in one MongoDB transaction; a relay in every worker process turns the rows into BullMQ jobs. The relay polls every 500 ms and is woken immediately by handlers in its own process. It claims rows with a lease, so several relays are safe and a crashed one is replaced. A crash between adding the job and marking the row publishes it again under the same job id, which BullMQ ignores; and the handlers are idempotent anyway. Details: `EVENT_CONTRACTS.md`.

### Reconciler (recovery) (✅ Phase 7)

Every active execution has `nextCheckAt`: when somebody should look whether it is still moving. Each worker checks due executions every 30 s on a plain timer, because a queue job could not repair the loss of the queue. It asks whether the job a node run is waiting for still exists (in its queue, or as an unpublished outbox row) and publishes a new one only if not. It also enforces the time budget and expires approvals. Because MongoDB holds the full state, any worker and even all Redis data can be lost.

## 6. Workflow definition model (`schemaVersion: 1`, ✅ Phase 5)

Code: `packages/shared/src/workflows/` (isomorphic, so the editor, API and engine share it). The format is pinned by the generated JSON Schema `packages/shared/workflow-definition.v1.schema.json`; a test fails when code and file differ.

```ts
interface WorkflowDefinition {
  schemaVersion: 1;
  nodes: WorkflowNode[]; // max 100
  edges: WorkflowEdge[]; // max 200
  settings: {
    // execution configuration, versioned with the graph
    timeoutMs: number; // default 1 h; excludes time in delays and waiting for approval
    maxConcurrentExecutions: number | null; // default null = no limit; excess executions stay queued
    defaultRetry: { maxAttempts: number; backoffMs: number }; // default 3 attempts, 2 s doubling
  };
}
interface WorkflowNode {
  id: string; // unique, [a-zA-Z0-9_-]{1,64}, stable across edits: run state is keyed by it
  type: NodeType;
  name: string;
  position: { x: number; y: number }; // editor only
  config: NodeConfig; // per type, below
  retry?: { maxAttempts: number; backoffMs: number }; // action.http and ai.agent only
  timeoutMs?: number; // per attempt; action.http (default 30 s) and ai.agent (default 120 s) only
}
interface WorkflowEdge {
  id: string;
  source: string;
  target: string;
  sourceHandle?: 'true' | 'false' | 'approved' | 'rejected';
}
```

### Node types and contracts

`NODE_CONTRACTS`, `nodeConfigSchemas` and `nodeOutputSchemas` (`nodes.ts`) are the single table behind this summary. Node **input** is the config with templates resolved; node **output** is stored on the node run.

| Type               | Config                                                                                                                                        | Output                                              | Outgoing edges          |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- | ----------------------- |
| `trigger.manual`   | `{}`                                                                                                                                          | `{firedAt, input}`                                  | unnamed                 |
| `trigger.schedule` | `{cron (5 fields), timezone (IANA, default UTC)}`                                                                                             | `{firedAt, scheduledFor, timezone}`                 | unnamed                 |
| `trigger.webhook`  | `{}` (URL and secret live in `webhook_triggers`)                                                                                              | `{firedAt, deliveryId, headers, query, body}`       | unnamed                 |
| `action.http`      | `{method, url*, headers*[], query*[], body* (none/json/text), integrationId?, failOnErrorStatus (default true), idempotent? (default false)}` | `{status, headers, body}`                           | unnamed                 |
| `ai.agent`         | `{agentId, prompt*}`                                                                                                                          | `{text, structured, usage}`                         | unnamed                 |
| `logic.condition`  | `{match: all/any, rules*: [{left, op, right?}]}`                                                                                              | `{result}`                                          | `true` / `false`        |
| `logic.delay`      | `{durationMs}` (1 s to 30 d)                                                                                                                  | `{resumedAt}`                                       | unnamed                 |
| `human.approval`   | `{title*, instructions*, expiresInMs (default 7 d)}`; expiry takes the `rejected` branch                                                      | `{decision, decidedBy, decidedAt, comment}`         | `approved` / `rejected` |
| `output`           | `{value*}` (any JSON)                                                                                                                         | `{value}`; execution result is keyed by output node | none (ends the branch)  |

`*` = may contain templates.

### Templates

`{{ trigger.<path> }}` and `{{ nodes.<nodeId>.output.<path> }}`: path lookups only, no expressions or code (`templates.ts`). Rules for the engine: a string that is exactly one expression becomes the referenced JSON value; otherwise values are interpolated as text. A reference to a skipped node, or a missing path, resolves to `null`. Resolved header values must be re-checked for line breaks, and resolved URLs go through the SSRF guard.

### Validation

Two strictness levels, both applied by the API (the editor may run the same shared code for feedback, but only the server's answer counts):

1. **Draft** (`parseWorkflowDraft`, every save): supported `schemaVersion`, exact shape, no unknown keys, known node types, unique ids, no dangling edges, ≤ 256,000 characters, nesting ≤ 32, no `__proto__`/`constructor`/`prototype`, `$…` or NUL keys. Node configs may be unfinished.
2. **Publishable** (`validateWorkflow` + `modules/workflows/validation.ts`, on validate, publish **and** activate): per-type config; exactly one trigger and at least one step; no edges into triggers; correct handles; no duplicate connections; **no cycles**; every step reachable from the trigger; templates well-formed and referring only to nodes that run earlier and to fields in their output contract. Server-only: the cron expression can fire; referenced agents and integrations exist in this tenant.

Issues carry `code`, `message`, `path` and `nodeId`/`edgeId`; all are reported together where possible.

Loops are not supported at all in version 1. A future loop construct would be a node type with its own bounds, not a cycle in the graph.

### Execution ordering

`executionStages()` gives a deterministic topological order in stages; nodes within a stage do not depend on each other. At run time a node is ready when every incoming edge is settled (its source completed or was skipped). It runs if at least one incoming edge was taken (source completed and the edge's handle matches the branch), otherwise it is `skipped`, which propagates downstream.

### Versions and snapshots

- Editing changes only `workflows.draft`. Publishing validates it, fills in all defaults and inserts an immutable `workflow_versions` snapshot (Mongoose middleware rejects updates and deletes). Executions pin a `workflowVersionId`, so edits, publishes, activation changes and workflow deletion cannot affect one in progress.
- Publishing does not activate. Activation selects which version triggers run and can switch back to an older one.
- The engine must read snapshots with `loadWorkflowSnapshot()`. It upgrades the format but does not repeat graph or reference checks, so stricter future rules cannot break running executions.
- Not in the snapshot: agents are referenced by id, so editing an agent affects later nodes of a running execution unless Phase 8 pins agent configuration at execution start.

### Version compatibility

Within a `schemaVersion`, only optional fields with defaults may be added, and field rules are never tightened. Any other change increments `WORKFLOW_SCHEMA_VERSION` and adds a migration in `versioning.ts`. Old documents are upgraded in memory on read; stored snapshots are never rewritten. Documents newer than the running code are refused (`SCHEMA_VERSION_UNSUPPORTED`), which keeps rolling deploys safe.

## 7. Execution lifecycle (✅ Phase 7)

```mermaid
stateDiagram-v2
  [*] --> queued: start (blocked while at maxConcurrentExecutions)
  queued --> running
  running --> waiting_approval: only approvals left
  waiting_approval --> running: decision or expiry
  running --> succeeded
  running --> failed: node failed or time budget used up
  queued --> cancelling
  running --> cancelling
  waiting_approval --> cancelling
  cancelling --> cancelled: no node running any more
```

Node run: `pending → running → completed | failed`, `running → pending` (retry, or handed over on shutdown), `pending → waiting_approval → completed`, plus `skipped` and `cancelled`.

```mermaid
sequenceDiagram
  participant U as User / webhook / schedule
  participant A as API (schedules: worker)
  participant M as MongoDB
  participant R as Outbox relay
  participant Q as BullMQ
  participant W as Execution worker
  U->>A: start (idempotency key)
  A->>M: txn: execution (pinned version) + outbox execution.advance
  A-->>U: 202 {executionId, created}
  R->>M: claim row
  R->>Q: add advance job
  Q->>W: advance
  W->>M: txn: node_runs(pending) + outbox node.dispatch
  R->>Q: add run-node job
  Q->>W: run-node
  W->>M: claim: running + lease token
  W->>W: HTTP request, condition, ...
  W->>M: txn (only with lease token): result + outbox execution.advance
  Note over Q,W: repeats until nothing is left
  W->>M: txn: execution succeeded / failed / cancelled
```

### How duplicates are made harmless

| Risk                                     | Protection                                                                                                                                   |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Same start request twice                 | Unique `{orgId, idempotencyKey}`; the second call returns the first execution. The same key with a different request is refused (`409`)      |
| Same `advance` job twice or in parallel  | The transaction always writes the execution, so parallel handlers conflict; node runs are unique per `{executionId, nodeId}`                 |
| Same `run-node` job twice or in parallel | Atomic claim with a lease; a settled node or an old attempt is a no-op                                                                       |
| A worker believed dead comes back        | Every write requires its lease token (fencing)                                                                                               |
| A request to a third party is repeated   | `Idempotency-Key: {executionId}:{nodeId}` on every request, and no repetition when an unsafe request may already have been processed (below) |

**What cannot be guaranteed:** exactly-once effects in someone else's system. A worker can die after the request left and before the answer was stored. For GET, HEAD, PUT, DELETE, and for POST/PATCH nodes marked `idempotent: true` (the target honours `Idempotency-Key`), the engine repeats the request. For other POST/PATCH it does not: the node fails with `OUTCOME_UNKNOWN` and a person decides. At-most-once is chosen over at-least-once there because a duplicate payment or message is worse than a visible failure.

### Retries

A node's `retry` policy (else the workflow's default) sets attempts and backoff; which failures are retried at all is listed in `EVENT_CONTRACTS.md`. A waiting retry occupies no worker. Earlier failures are kept in `failedAttempts`. After the last attempt the node and the execution fail and a dead letter is published. `POST /executions/:id/retry` creates a **new** execution of the same version, by default with the results of completed nodes; the failed one stays unchanged.

### Failure, cancellation and timeout

- **A node fails for good:** nothing new is started, waiting nodes and approvals are cancelled, nodes already running finish and record their result, then the execution is `failed`.
- **Cancellation:** as above, but running nodes are aborted (noticed within about 2 s). An aborted request may still have been processed by its target; for an unsafe one the cancelled node carries the error `OUTCOME_UNKNOWN`.
- **Timeout:** `settings.timeoutMs` limits time spent working; delays, retry backoffs and approvals do not count while nothing else runs. Running nodes are aborted, error `EXECUTION_TIMEOUT`. A node stopped at the deadline ends the execution even if the clock of the worker that advances it is behind. Each attempt is also limited by the node's own timeout (`NODE_TIMEOUT`).

### Approval

An approval node creates an `approvals` row. The first decision counts, made by a developer or admin; after `expiresInMs` the `rejected` branch is taken with `decision: 'expired'`. Approvals requested by AI tools follow in Phase 8.

### Shutdown

On SIGTERM a worker stops taking jobs and lets running nodes finish for `WORKER_SHUTDOWN_GRACE_MS` (45 s). After that it aborts them: repeatable ones and those whose request was not sent yet return to `pending` for another worker at once, the rest fail with `OUTCOME_UNKNOWN`.

## 8. AI architecture (Phase 8)

- One LangGraph graph per AI node run, compiled from the agent config: `agent` node (model with bound tools) ↔ `tools` node (MCP tool calls), with conditional edge on tool calls, limited by `maxSteps`.
- Checkpointer: `@langchain/langgraph-checkpoint-mongodb` (collections `agent_checkpoints`, `agent_checkpoint_writes`), `thread_id = "{executionId}:{nodeId}"`.
- Structured output: agent may declare an output Zod/JSON schema; output validated before it is stored and passed downstream; invalid → node retry/fail.
- Token usage from LangChain `usage_metadata` recorded per node run and incremented on `usage_counters` atomically; quota checked before each model call.
- Agents have no DB or shell access; the only side-effect channel is allowlisted MCP tools.
- Multi-agent handoff (ADV): supervisor graph where agents are subgraphs.

## 9. MCP architecture (Phase 9)

```mermaid
sequenceDiagram
  participant AW as AI worker (MCP client)
  participant MS as MCP server
  participant DB as MongoDB
  participant GH as GitHub API
  AW->>MS: initialize (service JWT: org, exec, agent, allowedTools)
  AW->>MS: tools/list
  MS-->>AW: tools filtered by allowedTools + org integrations
  AW->>MS: tools/call github.create_review_comment {args}
  MS->>MS: verify JWT, validate args (Zod), check permission
  alt tool requires approval and no approved record
    MS-->>AW: result {status: approval_required, approvalId}
  else allowed
    MS->>DB: insert tool_invocations (started)
    MS->>DB: load + decrypt org GitHub token (never returned)
    MS->>GH: REST call
    MS->>DB: tool_invocations (succeeded/failed)
    MS-->>AW: sanitized result
  end
```

Raw OAuth tokens never leave the MCP server. External MCP servers (ADV) are connected from the AI worker only if registered by an org admin and on the allowlist, with their credentials stored encrypted.

## 10. Authentication and tenancy (✅ Phase 3)

**Sessions:** password login and OAuth both end in the same session model: a `sessions` row (refresh-token family) + an `ff_refresh` httpOnly cookie + a 15-minute access JWT returned in JSON. The SPA keeps the access token in memory and calls `POST /auth/refresh` when it expires or on page load.

**OAuth (Passport.js, `session: false`):**

```mermaid
sequenceDiagram
  participant B as Browser (SPA)
  participant A as API (Passport)
  participant G as Google / GitHub
  B->>A: GET /api/v1/auth/oauth/google/start?returnTo=/workflows
  A-->>B: 302 to provider (state handle + PKCE challenge), Set-Cookie ff_oauth (signed, httpOnly, 10 min)
  B->>G: consent
  G-->>B: 302 /api/v1/auth/oauth/google/callback?code&state
  B->>A: callback (cookie sent: SameSite=Lax top-level GET)
  A->>A: CookieStateStore.verify: signature, provider, expiry, timing-safe handle; delete cookie
  A->>G: code + PKCE verifier → access token → profile (verified email)
  A->>A: resolveOAuthLogin: known identity → login / email collision → refuse / new verified → create (txn)
  A-->>B: 303 {WEB_ORIGIN}/auth/callback?returnTo=… + Set-Cookie ff_refresh
  B->>A: POST /api/v1/auth/refresh → {accessToken, user}
```

Linking: `POST /auth/oauth/:provider/link` (Bearer) → `{url}` with a 5-minute link JWT → the browser follows it → same flow with `intent=link` → identity attached to that user → 303 `/settings/account?linked=<provider>`.

**Tenancy request pipeline** for `/api/v1/orgs/:orgId/*`:

```mermaid
graph LR
  R[request] --> RL[global rate limit] --> AU[requireAuth<br/>Bearer JWT → req.auth] --> TM[requireOrgMember<br/>membership(orgId,userId) → req.tenant<br/>else 404] --> RR[requireRole(min)<br/>else 403] --> H[handler → service(orgId, …)<br/>every query filtered by orgId]
```

**Data written in Phase 3:** `users`, `auth_identities`, `sessions`, `email_tokens`, `organizations`, `workspaces`, `memberships`, `invitations`, `audit_logs` (see `DATABASE_SCHEMA.md`). Multi-document operations (org creation, OAuth sign-up, invitation acceptance, role change, member removal, workspace deletion) run in MongoDB transactions.

**Email:** `lib/mailer.ts` sends plain-text mail over SMTP (Mailpit locally). Delivery failures are logged and never surfaced to clients. Sending happens in the request process for now; it can move to the `notifications` queue when that exists (Phase 10).

## 11. Payment and coupon flow (Phase 11)

```mermaid
sequenceDiagram
  participant B as Browser
  participant A as API
  participant M as MongoDB
  participant RZ as Razorpay (test)
  B->>A: POST /billing/orders {planId, couponCode?}
  A->>M: txn: check eligibility, reserve coupon (unique partial index), compute amount in paise
  A->>RZ: create order (amount, receipt)
  A->>M: save payment_order(created) linked to reservation
  A-->>B: {orderId, amount, discount, keyId(test)}
  B->>RZ: test checkout
  RZ-->>B: {payment_id, order_id, signature}
  B->>A: POST /billing/verify
  A->>A: HMAC-SHA256(order_id|payment_id, key_secret) timing-safe compare
  A->>M: txn: order paid, redemption reserved->redeemed, subscription active, audit
  RZ->>A: webhook payment.captured / payment.failed (signature verified, deduped)
  A->>M: idempotent same transition / release reservation on failure
```

## 12. Realtime (planned; nothing is published yet)

Workers publish `{orgId, executionId, type, payload}` to Redis channel `ff:exec-events`. Each API instance subscribes and emits to Socket.IO room `execution:{executionId}` / `org:{orgId}`. Joining a room is authorized server-side (membership + org match). Because pub/sub is lossy, the UI always loads authoritative state from REST and treats socket events as deltas.

## 13. Deployment topology (Phase 13)

```mermaid
graph TB
  ing[Ingress] --> websvc[web Service] --> webdep[web Deployment]
  ing --> apisvc[api Service] --> apidep[api Deployment + HPA CPU]
  apidep --> mongo[(mongo StatefulSet / managed)]
  apidep --> redis[(redis StatefulSet / managed)]
  ewdep[execution-worker Deployment + HPA] --> redis
  ewdep --> mongo
  awdep[ai-worker Deployment + HPA] --> redis
  awdep --> mongo
  awdep --> mcpsvc[mcp-server Service ClusterIP] --> mcpdep[mcp-server Deployment]
  mcpdep --> mongo
```

MongoDB, Redis and the MCP server are ClusterIP-only (never exposed through ingress).

## 14. Cross-cutting conventions (✅ implemented in Phase 2)

- **Errors:** throw `AppError(code, message, {details, cause})` (`server-core/errors.ts`); HTTP status derives from the code. `services/api/src/middleware/error-handler.ts` is the only place errors become responses: `{ error: { code, message, details?, requestId } }`. `ZodError` → `VALIDATION_FAILED`, malformed JSON → `BAD_REQUEST`, > 1 MB → `PAYLOAD_TOO_LARGE`, anything else → generic `INTERNAL_ERROR` (logged with stack, message hidden). Codes live in `shared/errors.ts`.
- **Logging:** pino JSON via `createLogger` (pretty in development); object first, message second; context via `logger.child(...)` (`requestId` today; `orgId`, `userId`, `executionId`, `nodeId` as they appear); secrets redacted by `REDACT_PATHS`. One access-log line per request; probe requests at `debug`.
- **Request ids:** `x-request-id` reused if it matches `[A-Za-z0-9_-]{8,64}`, otherwise a UUID; echoed in response header and error bodies.
- **Config:** each deployable extends `baseEnvSchema` and calls `parseEnv()` first; invalid config prints variable names (never values) and exits 1. Local dev loads root `.env` with Node's `--env-file-if-exists`; production injects env via ConfigMap/Secret.
- **Connections:** `connectMongo` / `connectRedis` fail fast at startup; afterwards drivers reconnect automatically and readiness reports outages.
- **Health:** `GET /healthz` (process alive, no I/O), `GET /readyz` (`runReadinessChecks`: Mongo + Redis pings in parallel, 2 s timeout each, 200/503). Workers serve the same contracts from a `node:http` server on their own port.
- **Shutdown:** on SIGTERM stop accepting work, `worker.close()` (finish in-flight jobs up to a grace period), close DB/Redis, exit.

## 14b. Phase 2 implementation notes

- **Deployables present:** `apps/web`, `services/api`, `workers/execution-worker`. The AI worker and MCP server are **not** scaffolded yet; they would be empty copies of the worker foundation and are created in Phases 8 and 9.
- **Workspace resolution:** each package's `exports` maps the `development` condition to `src/*.ts` and the default to `dist/*.js`. `tsx --conditions=development`, Vite and Vitest (whose defaults include `development` outside production) run TypeScript sources directly; production runs compiled `dist`. Backend builds use `tsc -b` project references (`tsconfig.build.json`); per-package `tsconfig.json` is `noEmit` for typechecking, including tests.
- **TypeScript 6.0** (not 7.x): `typescript-eslint` 8.x supports `<6.1`.
- **Local MongoDB** runs as single-node replica set `rs0` on host port 27018 with `directConnection=true` (the member advertises `localhost:27017` inside the container). Containerized services (Phase 13) will use a service hostname instead.
- **Redis** uses `noeviction` (required by BullMQ) and AOF persistence.

## 15. Technology decision record

| Decision                                                                                 | Alternatives considered                                       | Reason                                                                                                                                                  |
| ---------------------------------------------------------------------------------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Modular monolith API + separate workers                                                  | Full micro-services                                           | Transactional consistency across domains; scaling needs concentrated in workers                                                                         |
| MongoDB replica set                                                                      | Standalone Mongo                                              | Multi-document transactions (outbox, coupon) and change streams require it                                                                              |
| Transactional outbox + idempotent handlers                                               | Direct enqueue after write                                    | Prevents lost jobs on crash; Redis is not exactly-once                                                                                                  |
| JWT access + rotating refresh cookie                                                     | Server sessions                                               | Stateless API/Socket.IO auth across replicas; refresh reuse detection limits theft                                                                      |
| Passport.js strategies, `session: false`, custom signed-cookie state store (Phase 3)     | Hand-written OAuth with `jose`; Passport with express-session | Well-known, less custom protocol code; the cookie store keeps the API stateless and supports PKCE. Linking rules stay in our code (`resolveOAuthLogin`) |
| `jose` for our own JWTs                                                                  | `jsonwebtoken`                                                | Maintained, ESM, explicit algorithm allowlist                                                                                                           |
| Mongo transactions + org `membershipVersion` bump                                        | Distributed locks                                             | Prevents last-admin write skew with the database we already run                                                                                         |
| Argon2id                                                                                 | bcrypt                                                        | Memory-hard, current OWASP recommendation                                                                                                               |
| MCP server owns third-party credentials                                                  | Pass tokens to AI worker                                      | Tokens never enter LLM context or AI worker memory                                                                                                      |
| Razorpay Orders API, one order per period                                                | Razorpay Subscriptions                                        | Simpler, fully testable in test mode                                                                                                                    |
| Socket.IO inside API                                                                     | Separate realtime service                                     | Avoids another deployable; can be split later if needed                                                                                                 |
| Gemini + Groq providers                                                                  | OpenAI/Anthropic                                              | Credentials already provisioned in `.env`; provider layer is swappable via LangChain                                                                    |
| TS sources via `development` export condition                                            | Build packages before dev / path aliases                      | No build step in dev, one resolution rule for tsx, Vite and Vitest; prod uses `dist`                                                                    |
| Hand-written request logging middleware                                                  | `pino-http`                                                   | ~20 lines; avoids another dependency                                                                                                                    |
| Worker probes on `node:http`                                                             | Express in workers                                            | Workers need two GET routes only                                                                                                                        |
| Two validation levels (draft / publishable) (Phase 5)                                    | Reject every incomplete draft                                 | The editor must be able to save unfinished work; only validated snapshots can run                                                                       |
| Schema version + in-memory migrations, pinned by a committed JSON Schema (Phase 5)       | Rewrite stored versions on change                             | Snapshots stay immutable; accidental format changes fail a test                                                                                         |
| `cron-parser` in the API (Phase 5)                                                       | Hand-written cron parsing                                     | BullMQ 6 uses the same version (5.10.7), so validation and the future scheduler agree                                                                   |
| Credential key ring + record-bound AES-256-GCM in `server-core/credentials.ts` (Phase 5) | Store a hash of webhook secrets                               | HMAC verification needs the original secret; Phase 10 reuses it for integration tokens                                                                  |
| Outbox relay by polling + in-process wake-up (Phase 7)                                   | Change stream + sweep (planned before)                        | The sweep is needed anyway; no resume tokens, one code path. Costs up to 500 ms when the writer is another process                                      |
| Node retries scheduled in MongoDB (Phase 7)                                              | BullMQ `attempts`/`backoff`                                   | Attempts survive the loss of Redis and are visible in the API; BullMQ attempts remain for infrastructure errors                                         |
| Leases with fencing tokens in MongoDB (Phase 7)                                          | Trusting BullMQ's job lock; Redis locks                       | A paused worker can outlive any Redis lock; the check must be in the database the result is written to                                                  |
| Ambiguous POST/PATCH not repeated by default, opt-in `idempotent` (Phase 7)              | Retry everything; retry nothing                               | No duplicated side effects without giving up retries for targets that support idempotency keys                                                          |
| Reconciler on an in-process timer (Phase 7)                                              | Repeatable BullMQ job (planned before)                        | It must work when Redis has lost its data                                                                                                               |
| Node inputs and outputs stored as JSON text (Phase 7)                                    | BSON documents                                                | Responses may contain `$` or dotted keys and must come back unchanged; they are never queried                                                           |

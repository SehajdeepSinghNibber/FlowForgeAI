# FlowForge AI — Database Schema

> Status: identity and tenancy (§1, §2) and `audit_logs` (§9) from Phase 03, workflows (§3) from Phase 05, executions (§5) and the outbox (§6) from Phase 07 exist as Mongoose models. Collections marked _planned_ and all of §4, §7, §8 do not exist yet. The phase that implements a collection must update this file to match the real Mongoose model.
> Database: MongoDB (replica set `rs0`), accessed via Mongoose. Models live in `packages/server-core`.

## Conventions

- `_id`: ObjectId. Timestamps `createdAt` / `updatedAt` on every collection (Mongoose `timestamps: true`) unless noted.
- **Tenant key first:** every tenant-owned document carries `orgId` (and `workspaceId` where applicable); every compound index used by tenant queries starts with `orgId`. Queries without `orgId` on tenant collections are a bug.
- Secrets/tokens are never stored in plaintext: one-way hashes (SHA-256) for lookup tokens, Argon2id for passwords, AES-256-GCM (`{ciphertext, iv, tag, keyId}`) for credentials that must be recovered.
- Money: integer **paise** (`amountPaise`), currency `INR`.
- **Owner** = the only deployable allowed to write. Others may read.

---

## 1. Identity (owner: API `auth` module) ✅ Phase 3

Models: `packages/server-core/src/models/*.ts`. All have `createdAt`/`updatedAt` unless noted.

### `users`

| Field           | Type                   | Notes                                                |
| --------------- | ---------------------- | ---------------------------------------------------- |
| email           | string                 | lowercase, trimmed                                   |
| emailVerifiedAt | Date \| null           |                                                      |
| passwordHash    | string \| null         | Argon2id; null for OAuth-only users; `select: false` |
| name            | string                 |                                                      |
| avatarUrl       | string \| null         | https only                                           |
| status          | `active` \| `disabled` | disabled users cannot log in or refresh              |
| lastLoginAt     | Date \| null           |                                                      |

Indexes: `{email: 1}` unique.

### `auth_identities`

| Field          | Type                                         |
| -------------- | -------------------------------------------- |
| userId         | ObjectId → users                             |
| provider       | `google` \| `github`                         |
| providerUserId | string                                       |
| email          | string \| null (as reported by the provider) |
| emailVerified  | boolean                                      |

Indexes: `{provider: 1, providerUserId: 1}` unique (an identity belongs to one account); `{userId: 1, provider: 1}` unique (one identity per provider per account).

### `sessions`

One login on one device = one refresh-token family.

| Field                    | Type                 | Notes                                                                                                   |
| ------------------------ | -------------------- | ------------------------------------------------------------------------------------------------------- |
| userId                   | ObjectId             |                                                                                                         |
| currentTokenHash         | string               | SHA-256 of the current refresh token                                                                    |
| previousTokenHashes      | string[]             | last 50; presenting one revokes the family                                                              |
| rotatedAt                | Date \| null         | used for the 10 s concurrent-refresh grace                                                              |
| userAgent, ip            | string \| null       |                                                                                                         |
| expiresAt                | Date                 | absolute lifetime (30 d), not extended by rotation                                                      |
| revokedAt, revokedReason | Date, string \| null | `logout`, `logout_all`, `password_reset`, `password_changed`, `refresh_token_reuse`, `account_inactive` |

Indexes: `{currentTokenHash: 1}` unique; `{previousTokenHashes: 1}`; `{userId: 1}`; TTL `{expiresAt: 1}` (expireAfterSeconds 0).

### `email_tokens`

| Field     | Type                                               |
| --------- | -------------------------------------------------- |
| userId    | ObjectId                                           |
| purpose   | `verify_email` (24 h) \| `reset_password` (30 min) |
| tokenHash | string (SHA-256)                                   |
| expiresAt | Date                                               |
| usedAt    | Date \| null                                       |

Indexes: `{tokenHash: 1}` unique; `{userId: 1, purpose: 1}`; TTL `{expiresAt: 1}`. Issuing a new token deletes unused older ones of the same purpose. Consumption is one atomic `findOneAndUpdate` on `usedAt: null`.

## 2. Tenancy (owner: API `orgs` module) ✅ Phase 3

### `organizations`

`name`, `slug` (unique; `slugify(name)-<6 hex>`), `createdBy` (userId), `planId` (`free`, set by billing in Phase 11), `membershipVersion` (number; incremented inside every transaction that changes roles, removes members or deletes workspaces, so concurrent invariant checks write-conflict), `activationVersion` (Phase 5; same technique for the active-workflow limit).
Indexes: `{slug: 1}` unique.

### `workspaces`

`orgId`, `name`, `slug` (stable after creation). Indexes: `{orgId: 1, slug: 1}` unique.
Invariant: ≥ 1 workspace per org (checked in a transaction).

### `memberships`

`orgId`, `userId`, `role` (`admin` | `developer` | `viewer`), `invitedBy` (userId | null).
Indexes: `{orgId: 1, userId: 1}` unique; `{userId: 1}`; `{orgId: 1, role: 1}`.
Invariant: ≥ 1 admin per org (checked in a transaction together with the `membershipVersion` bump).

### `invitations`

`orgId`, `email`, `role`, `tokenHash`, `invitedBy`, `expiresAt` (7 d), `acceptedAt`, `acceptedBy`, `revokedAt`.
Indexes: `{tokenHash: 1}` unique; `{orgId: 1, email: 1}`; TTL `{expiresAt: 1}`. Creating an invitation revokes pending ones for the same org and email.

### `audit_logs` ✅ Phase 3 (see §9)

## 3. Workflows (owner: API `workflows` module) ✅ Phase 5

### `workflows`

| Field                | Type                                 | Notes                                                                                                    |
| -------------------- | ------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| orgId, workspaceId   | ObjectId                             |                                                                                                          |
| name, description    | string                               |                                                                                                          |
| draft                | Mixed (`WorkflowDraft`)              | see ARCHITECTURE §6; never executed                                                                      |
| revision             | number                               | +1 on every draft save; optimistic concurrency                                                           |
| publishedRevision    | number \| null                       | draft revision of the latest version; `≠ revision` means unpublished changes                             |
| latestVersion        | number                               | 0 until the first publish                                                                                |
| isActive             | boolean                              | set and cleared together with the next three                                                             |
| activeVersionId      | ObjectId \| null → workflow_versions |                                                                                                          |
| activeVersion        | number \| null                       |                                                                                                          |
| activeTrigger        | `{type, cron, timezone}` \| null     | schedule metadata copied from the active version; `nextRunAt` is never stored                            |
| ownerId              | ObjectId → users                     | transferable; independent of `createdBy`                                                                 |
| createdBy, updatedBy | ObjectId                             |                                                                                                          |
| slotVersion          | number                               | written whenever an execution takes a slot, so that concurrent ones conflict (`maxConcurrentExecutions`) |
| deletedAt            | Date \| null                         | soft delete; versions stay                                                                               |

Indexes: `{orgId: 1, _id: -1}`; `{orgId: 1, workspaceId: 1, _id: -1}` (cursor pagination by `_id`); `{orgId: 1, isActive: 1}`.

### `workflow_versions` (immutable)

`orgId`, `workflowId`, `version` (int), `schemaVersion`, `definition` (normalized `WorkflowDefinition`), `checksum` (SHA-256 of the canonical definition), `publishedBy`, `createdAt` (no `updatedAt`).
Indexes: `{workflowId: 1, version: 1}` unique; `{orgId: 1, workflowId: 1, version: -1}`.
Model middleware throws on every update, replace and delete.

### `webhook_triggers`

`orgId`, `workflowId`, `publicId` (random, used in the URL), `secret` (`{ciphertext, iv, tag, keyId}`, AES-256-GCM bound to the workflow, `select: false`), `secretHint` (last 4 characters), `secretRotatedAt`, `isEnabled` (true while a webhook-triggered version is active).
Indexes: `{publicId: 1}` unique; `{workflowId: 1}` unique. Deleted together with the workflow.

Invariants, each protected by a write conflict inside a transaction: active workflows ≤ plan limit (`organizations.activationVersion`), no workflow in a deleted workspace (creation writes the workspace), one version per published content (publishing writes the workflow).

The live BullMQ job scheduler id is `schedule-{workflowId}` (see EVENT_CONTRACTS).

## 4. Agents (owner: API `agents` module)

### `agents`

`orgId`, `workspaceId`, `name`, `description`, `instructions`, `model` `{provider, name}`, `temperature`, `maxOutputTokens`, `tools` `[{server, tool, requiresApproval}]`, `memory` `{mode: 'none'|'execution'|'thread'}`, `limits` `{maxSteps, maxTokensPerRun, timeoutMs}`, `outputSchema?` (JSON Schema), `createdBy`, `deletedAt?`.
Indexes: `{orgId: 1, workspaceId: 1, name: 1}` unique (partial: not deleted).

### `agent_checkpoints`, `agent_checkpoint_writes`

Managed by `@langchain/langgraph-checkpoint-mongodb` (owner: AI worker). `thread_id = "{executionId}:{nodeId}"`. Schema defined by the library; a TTL/cleanup job removes checkpoints of terminal executions older than 30 days.

## 5. Executions ✅ Phase 7

Writers: the API creates executions, requests cancellation and records approval decisions; the execution worker does everything else. Both use the same functions (`server-core/src/executions.ts`) inside transactions. Final executions are never changed again. There is no retention limit yet.

### `executions`

| Field                              | Type                                                                          | Notes                                                                |
| ---------------------------------- | ----------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| orgId, workspaceId, workflowId     | ObjectId                                                                      |                                                                      |
| workflowVersionId, workflowVersion | ObjectId, number                                                              | pinned at creation                                                   |
| trigger                            | `{type, actorUserId, payloadJson}`                                            | type as in the definition (`trigger.manual` …); payload as JSON text |
| idempotencyKey                     | string                                                                        | prefixed by source: `manual:`, `retry:`, `schedule:`, `webhook:`     |
| requestHash                        | string                                                                        | detects a key reused for a different request                         |
| retryOf                            | ObjectId \| null → executions                                                 |                                                                      |
| priority, traceId                  | number, string                                                                | copied to every job                                                  |
| status                             | `queued\|running\|waiting_approval\|cancelling\|succeeded\|failed\|cancelled` |                                                                      |
| error                              | `{code, message, nodeId}` \| null                                             | codes: `EXECUTION_ERROR_CODES` in `shared/src/executions.ts`         |
| abortRequested                     | boolean                                                                       | running nodes must stop (cancellation, timeout)                      |
| cancelledBy                        | ObjectId \| null                                                              |                                                                      |
| revision                           | number                                                                        | +1 in every transaction that changes the execution                   |
| advanceSeq, advanceJobId           | number, string \| null                                                        | job id of the latest `advance` request                               |
| blocked                            | boolean                                                                       | queued because of `maxConcurrentExecutions`                          |
| nextCheckAt                        | Date \| null                                                                  | when the reconciler looks at it; null when finished                  |
| recoveries                         | number                                                                        | reconciler interventions without progress                            |
| activeMs, activeSince, deadlineAt  | number, Date \| null                                                          | time budget, excluding waiting                                       |
| startedAt, finishedAt, durationMs  | Date \| null, number \| null                                                  |                                                                      |

The result of an execution is not stored; it is read from the runs of its output nodes. `tokenUsage` follows in Phase 8.

Indexes: `{orgId: 1, idempotencyKey: 1}` unique; `{orgId: 1, _id: -1}`, `{orgId: 1, workflowId: 1, _id: -1}`, `{orgId: 1, status: 1, _id: -1}` (lists, cursor pagination by `_id`); `{workflowId: 1, status: 1, _id: 1}` (slots); `{nextCheckAt: 1}` partial on dates (reconciler).

### `node_runs`

One document per node and execution, created when the node becomes ready or is skipped.

| Field                                               | Type                                                                        | Notes                                                                                                                          |
| --------------------------------------------------- | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| orgId, executionId, nodeId, nodeType                |                                                                             |                                                                                                                                |
| status                                              | `pending\|running\|waiting_approval\|completed\|failed\|skipped\|cancelled` |                                                                                                                                |
| attempt                                             | number                                                                      | counted against the retry policy; the API's `retryCount` is `attempt - 1`                                                      |
| failedAttempts                                      | `[{attempt, startedAt, finishedAt, error}]`                                 | earlier attempts that were retried                                                                                             |
| branch                                              | `true\|false\|approved\|rejected` \| null                                   |                                                                                                                                |
| inputJson, outputJson                               | string \| null                                                              | JSON text: foreign keys such as `$x` or `a.b` survive unchanged. **Not redacted**; visible to every member of the organization |
| error                                               | `{code, message}` \| null                                                   |                                                                                                                                |
| availableAt                                         | Date \| null                                                                | earliest start (retry, delay)                                                                                                  |
| jobId, redispatches                                 | string \| null, number                                                      | expected queue job; how often a lost one was replaced                                                                          |
| leaseToken, leaseUntil, workerId                    |                                                                             | owner of the running attempt                                                                                                   |
| recoveries                                          | number                                                                      | takeovers from dead workers (max 3)                                                                                            |
| sideEffectAt                                        | Date \| null                                                                | set just before an external call                                                                                               |
| startedAt, attemptStartedAt, finishedAt, durationMs |                                                                             |                                                                                                                                |

Indexes: `{executionId: 1, nodeId: 1}` unique (makes scheduling idempotent); `{orgId: 1, executionId: 1}`.

### `approvals`

`orgId`, `executionId`, `workflowId`, `nodeId`, `title`, `instructions`, `status` (`pending|approved|rejected|expired|cancelled`), `decidedBy`, `decidedAt`, `comment`, `expiresAt`.
Indexes: `{executionId: 1, nodeId: 1}` unique; `{orgId: 1, status: 1, _id: -1}`; `{status: 1, expiresAt: 1}`. Phase 8 adds what tool-call approvals need.

### `execution_logs` (planned)

Not implemented: node runs already hold status, attempts, input, output and errors. Intended for agent steps in Phase 8: `orgId`, `executionId`, `nodeId?`, `level`, `message`, `data?` (redacted), `ts`, with a TTL per plan retention.

## 6. Messaging infrastructure

### `outbox_events` ✅ Phase 7 (writers: API + worker; claimer: relay)

`type`, `payload` (validated against `shared/src/events.ts`), `jobId` (deterministic), `priority`, `runAt` (delay of the job), `status` (`pending|publishing|published|failed`), `attempts`, `availableAt` (pending: next try; publishing: end of the lease), `claimToken`, `publishedAt`, `lastError`.
Indexes: `{jobId: 1}` unique; `{status: 1, availableAt: 1}`; TTL on `publishedAt` (7 d; unpublished rows never expire).

### `processed_events` (planned, Phases 10 and 11)

For GitHub and Razorpay webhooks: `source`, `eventId`, `receivedAt`; `{source: 1, eventId: 1}` unique; TTL 14 d. Workflow webhooks do not need it: their delivery id is the execution's idempotency key.

## 7. Integrations & MCP (owner: API `integrations`; MCP server reads/decrypts credentials and writes audit)

### `integrations`

`orgId`, `provider` (`github|slack|google|custom_api|mcp_external`), `displayName`, `status` (`connected|expired|revoked|error`), `scopes[]`, `externalAccount` `{id, login/team}`, `connectedBy`, `lastUsedAt?`, `config` (non-secret, e.g. base URL for custom API / MCP URL).
Indexes: `{orgId: 1, provider: 1, 'externalAccount.id': 1}` unique.

### `integration_credentials`

`orgId`, `integrationId` (unique), `accessToken` (encrypted), `refreshToken?` (encrypted), `expiresAt?`, `keyId`, `rotatedAt?`.
Indexes: `{integrationId: 1}` unique; `{orgId: 1}`.
Never selected by default (`select: false`), never serialized to API responses.

### `tool_invocations` (audit)

`orgId`, `executionId?`, `nodeId?`, `agentId?`, `userId?`, `server`, `tool`, `idempotencyKey`, `argsRedacted`, `status` (`started|succeeded|failed|approval_required|denied`), `approvalId?`, `error?`, `durationMs`.
Indexes: `{orgId: 1, createdAt: -1}`; `{idempotencyKey: 1}` unique.

## 8. Billing (owner: API `billing`)

Plans are static code (`packages/shared/plans.ts`) — no collection.

### `subscriptions`

`orgId` (unique), `planId` (`free|pro|team`), `status` (`active|past_due|expired`), `currentPeriodStart`, `currentPeriodEnd`, `lastPaymentOrderId?`.

### `payment_orders`

| Field                                       | Notes                     |
| ------------------------------------------- | ------------------------- |
| orgId, userId                               | payer                     |
| planId                                      |                           |
| razorpayOrderId                             | unique                    |
| baseAmountPaise, discountPaise, amountPaise | integers, server-computed |
| couponCode?, couponRedemptionId?            |                           |
| status                                      | `created                  | paid | failed | expired` |
| razorpayPaymentId?                          |                           |
| mode                                        | always `test` (validated) |
| paidAt?, failureReason?                     |                           |

Indexes: `{razorpayOrderId: 1}` unique; `{orgId: 1, createdAt: -1}`; `{status: 1, createdAt: 1}` (expiry sweep).

### `coupons`

`code` (stored uppercase, e.g. `NEW10`), `percentOff` (int, 10), `eligiblePlans` (`['pro','team']`), `maxRedemptionsPerUser` (1), `isActive`, `validFrom?`, `validUntil?`.
Indexes: `{code: 1}` unique.
Code matching is case-insensitive (`New10` input → `NEW10`).

### `coupon_redemptions`

| Field                                           | Notes                                                |
| ----------------------------------------------- | ---------------------------------------------------- |
| userId, couponId, couponCode                    |                                                      |
| orgId, paymentOrderId                           |                                                      |
| status                                          | `reserved                                            | redeemed | released` |
| active                                          | `true` while reserved/redeemed; **unset** on release |
| discountPaise                                   |                                                      |
| reservedAt, redeemedAt?, releasedAt?, expiresAt | reservation expiry = order expiry                    |

Indexes: **`{userId: 1, couponId: 1}` unique, partial `{active: true}`** — this is the concurrency guard: two concurrent order creations cannot both insert an active redemption; the loser gets E11000 → `COUPON_ALREADY_USED`. Released records remain for audit.

### `usage_counters`

`orgId`, `period` (`YYYY-MM`), `executions`, `tokens`, updated with atomic `$inc`.
Indexes: `{orgId: 1, period: 1}` unique.

## 9. Audit (owner: API; workers/MCP server may append)

### `audit_logs`

`orgId?`, `actorUserId?`, `actorType` (`user|system|agent`), `action` (e.g. `member.role_changed`, `integration.connected`, `coupon.redeemed`), `target` `{type, id}`, `metadata`, `ip?`, `userAgent?`, `createdAt` (no `updatedAt`).
Indexes: `{orgId: 1, _id: -1}`; `{actorUserId: 1, _id: -1}` (cursor pagination by `_id`). Append-only (no update/delete code paths). Action list: `SECURITY.md` §11.

---

## Relationship overview

```mermaid
erDiagram
  users ||--o{ auth_identities : has
  users ||--o{ sessions : has
  users ||--o{ memberships : has
  organizations ||--o{ memberships : has
  organizations ||--o{ workspaces : has
  organizations ||--|| subscriptions : has
  workspaces ||--o{ workflows : contains
  workspaces ||--o{ agents : contains
  workflows ||--o{ workflow_versions : publishes
  workflow_versions ||--o{ executions : pins
  executions ||--o{ node_runs : has
  executions ||--o{ approvals : may_need
  executions |o--o{ executions : retried_as
  organizations ||--o{ integrations : connects
  integrations ||--|| integration_credentials : secures
  organizations ||--o{ payment_orders : pays
  payment_orders ||--o| coupon_redemptions : applies
  coupons ||--o{ coupon_redemptions : redeemed_as
```

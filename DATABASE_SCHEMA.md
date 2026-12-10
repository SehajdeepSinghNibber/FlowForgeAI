# FlowForge AI — Database Schema

> Status: identity and tenancy (§1, §2) and `audit_logs` (§9) from Phase 03 and workflows (§3) from Phase 05 exist as Mongoose models. All other collections are planned. The phase that implements a collection must update this file to match the real Mongoose model.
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

| Field                | Type                                 | Notes                                                                         |
| -------------------- | ------------------------------------ | ----------------------------------------------------------------------------- |
| orgId, workspaceId   | ObjectId                             |                                                                               |
| name, description    | string                               |                                                                               |
| draft                | Mixed (`WorkflowDraft`)              | see ARCHITECTURE §6; never executed                                           |
| revision             | number                               | +1 on every draft save; optimistic concurrency                                |
| publishedRevision    | number \| null                       | draft revision of the latest version; `≠ revision` means unpublished changes  |
| latestVersion        | number                               | 0 until the first publish                                                     |
| isActive             | boolean                              | set and cleared together with the next three                                  |
| activeVersionId      | ObjectId \| null → workflow_versions |                                                                               |
| activeVersion        | number \| null                       |                                                                               |
| activeTrigger        | `{type, cron, timezone}` \| null     | schedule metadata copied from the active version; `nextRunAt` is never stored |
| ownerId              | ObjectId → users                     | transferable; independent of `createdBy`                                      |
| createdBy, updatedBy | ObjectId                             |                                                                               |
| deletedAt            | Date \| null                         | soft delete; versions stay                                                    |

Indexes: `{orgId: 1, _id: -1}`; `{orgId: 1, workspaceId: 1, _id: -1}` (cursor pagination by `_id`); `{orgId: 1, isActive: 1}`.

### `workflow_versions` (immutable)

`orgId`, `workflowId`, `version` (int), `schemaVersion`, `definition` (normalized `WorkflowDefinition`), `checksum` (SHA-256 of the canonical definition), `publishedBy`, `createdAt` (no `updatedAt`).
Indexes: `{workflowId: 1, version: 1}` unique; `{orgId: 1, workflowId: 1, version: -1}`.
Model middleware throws on every update, replace and delete.

### `webhook_triggers`

`orgId`, `workflowId`, `publicId` (random, used in the URL), `secret` (`{ciphertext, iv, tag, keyId}`, AES-256-GCM bound to the workflow, `select: false`), `secretHint` (last 4 characters), `secretRotatedAt`, `isEnabled` (true while a webhook-triggered version is active).
Indexes: `{publicId: 1}` unique; `{workflowId: 1}` unique. Deleted together with the workflow.

Invariants, each protected by a write conflict inside a transaction: active workflows ≤ plan limit (`organizations.activationVersion`), no workflow in a deleted workspace (creation writes the workspace), one version per published content (publishing writes the workflow).

The live BullMQ job scheduler id will be `schedule:{workflowId}` (see EVENT_CONTRACTS).

## 4. Agents (owner: API `agents` module)

### `agents`

`orgId`, `workspaceId`, `name`, `description`, `instructions`, `model` `{provider, name}`, `temperature`, `maxOutputTokens`, `tools` `[{server, tool, requiresApproval}]`, `memory` `{mode: 'none'|'execution'|'thread'}`, `limits` `{maxSteps, maxTokensPerRun, timeoutMs}`, `outputSchema?` (JSON Schema), `createdBy`, `deletedAt?`.
Indexes: `{orgId: 1, workspaceId: 1, name: 1}` unique (partial: not deleted).

### `agent_checkpoints`, `agent_checkpoint_writes`

Managed by `@langchain/langgraph-checkpoint-mongodb` (owner: AI worker). `thread_id = "{executionId}:{nodeId}"`. Schema defined by the library; a TTL/cleanup job removes checkpoints of terminal executions older than 30 days.

## 5. Executions (owner: workers; API creates the initial record and handles cancel/approval transitions)

### `executions`

| Field                              | Type                                                                          | Notes                                                         |
| ---------------------------------- | ----------------------------------------------------------------------------- | ------------------------------------------------------------- |
| orgId, workspaceId, workflowId     | ObjectId                                                                      |                                                               |
| workflowVersionId, workflowVersion | ObjectId, number                                                              | pinned at creation                                            |
| trigger                            | `{type: manual\|schedule\|webhook, actorUserId?, payload}`                    | payload size-limited                                          |
| idempotencyKey                     | string                                                                        | client header / `schedule:{wf}:{ts}` / `webhook:{deliveryId}` |
| status                             | `queued\|running\|waiting_approval\|cancelling\|cancelled\|succeeded\|failed` |                                                               |
| priority                           | number                                                                        |                                                               |
| error                              | `{code, message, nodeId?}`?                                                   |                                                               |
| tokenUsage                         | `{input, output, total}`                                                      |                                                               |
| advanceSeq                         | number                                                                        | monotonic, used in deterministic job ids                      |
| lastProgressAt                     | Date                                                                          | reconciler uses this                                          |
| startedAt, finishedAt              | Date?                                                                         |                                                               |
| durationMs                         | number?                                                                       |                                                               |

Indexes: `{orgId: 1, idempotencyKey: 1}` unique; `{orgId: 1, createdAt: -1}`; `{orgId: 1, workflowId: 1, createdAt: -1}`; `{orgId: 1, status: 1}`; `{status: 1, lastProgressAt: 1}` (reconciler).

### `node_runs`

`orgId`, `executionId`, `nodeId`, `nodeType`, `status` (`pending|running|completed|failed|skipped|waiting_approval|cancelled`), `attempt`, `input` (resolved, redacted), `output`, `error`, `tokenUsage?`, `startedAt`, `finishedAt`, `durationMs`.
Indexes: `{executionId: 1, nodeId: 1}` unique; `{orgId: 1, executionId: 1}`.

### `execution_logs`

`orgId`, `executionId`, `nodeId?`, `level`, `message`, `data?` (redacted), `ts`.
Indexes: `{orgId: 1, executionId: 1, ts: 1}`; TTL on `ts` per plan retention (default 30 d).

### `approvals`

`orgId`, `executionId`, `nodeId`, `kind` (`node` | `tool_call`), `summary`, `payload` (what will happen), `status` (`pending|approved|rejected|expired`), `decidedBy?`, `decidedAt?`, `comment?`, `expiresAt`.
Indexes: `{orgId: 1, status: 1, createdAt: -1}`; `{executionId: 1, nodeId: 1, kind: 1}`.

## 6. Messaging infrastructure

### `outbox_events` (writers: API + workers; claimer: relay)

`type`, `payload`, `jobId` (deterministic), `status` (`pending|publishing|published|failed`), `attempts`, `leaseUntil?`, `publishedAt?`, `lastError?`.
Indexes: `{status: 1, createdAt: 1}`; `{jobId: 1}` unique; TTL on `publishedAt` (7 d).

### `processed_events` (inbound dedupe)

`source` (`github|razorpay|webhook:{publicId}|slack`), `eventId` (delivery id / event id), `receivedAt`.
Indexes: `{source: 1, eventId: 1}` unique; TTL on `receivedAt` (14 d).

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
  executions ||--o{ execution_logs : has
  organizations ||--o{ integrations : connects
  integrations ||--|| integration_credentials : secures
  organizations ||--o{ payment_orders : pays
  payment_orders ||--o| coupon_redemptions : applies
  coupons ||--o{ coupon_redemptions : redeemed_as
```

# FlowForge AI — API Contracts

> Status: §1 Health, §2 Auth, §3 Organizations (Phase 03), §4 Workflows (Phase 05), §5 Executions and the workflow webhook in §6 (Phase 07) are implemented. Everything else is planned. Implementing phases must update each entry to match reality (mark ✅ implemented). Request/response schemas are Zod schemas exported from `packages/shared` and are the single source of truth; this document summarizes them.

## Conventions

- Base path: `/api/v1`. JSON only (`Content-Type: application/json`), except webhooks which keep the raw body for signature verification.
- Auth: `Authorization: Bearer <accessToken>` (JWT, 15 min). Refresh token lives in an httpOnly, `Secure`, `SameSite=Lax` cookie scoped to `/api/v1/auth`.
- Tenant scope: org-scoped routes are nested under `/orgs/:orgId/...`. Middleware loads the caller's membership for `:orgId` and rejects non-members with **404** (do not reveal existence). Role checks then return **403**.
- Roles: `A` = admin, `D` = developer (+ admin), `V` = viewer (+ developer + admin). Full matrix in `SECURITY.md`.
- Pagination: cursor-based — `?limit=20&cursor=<opaque>` → `{ items, nextCursor }`. Max `limit` 100.
- Idempotency: `Idempotency-Key` header (required) on execution creation and billing order creation.
- Errors: `{ "error": { "code": "WORKFLOW_INVALID", "message": "...", "details": [...], "requestId": "..." } }`.

| HTTP | Typical codes                                              |
| ---- | ---------------------------------------------------------- |
| 400  | `VALIDATION_FAILED`, `WORKFLOW_INVALID`                    |
| 401  | `UNAUTHENTICATED`, `TOKEN_EXPIRED`                         |
| 403  | `FORBIDDEN`, `EMAIL_NOT_VERIFIED`                          |
| 404  | `NOT_FOUND`                                                |
| 409  | `CONFLICT`, `COUPON_ALREADY_USED`, `ACCOUNT_LINK_REQUIRED` |
| 402  | `QUOTA_EXCEEDED`, `PLAN_LIMIT_REACHED`                     |
| 429  | `RATE_LIMITED`                                             |

---

## 1. Health (all deployables)

| Method | Path       | Auth | Response                                                                                                                             |
| ------ | ---------- | ---- | ------------------------------------------------------------------------------------------------------------------------------------ |
| GET    | `/healthz` | none | ✅ `200 {status:"ok", service, uptimeSeconds}` — no dependency calls                                                                 |
| GET    | `/readyz`  | none | ✅ `200 {status:"ready", service, checks:{mongo:{status,latencyMs}, redis:{…}}}` / `503 {status:"not_ready", …, checks.<dep>.error}` |

Schemas: `healthResponseSchema`, `readinessResponseSchema` in `packages/shared/src/health.ts`. Both send `Cache-Control: no-store`. API: port `PORT`; execution worker: port `EXECUTION_WORKER_HEALTH_PORT` (non-GET → 405, other paths → 404).

### Implemented cross-cutting behaviour (Phase 2)

- Every response carries `x-request-id`; unknown routes return `404 NOT_FOUND`; malformed JSON `400 BAD_REQUEST`; bodies > 1 MB `413 PAYLOAD_TOO_LARGE`; unexpected errors `500 INTERNAL_ERROR` with no internals.
- Phase 5 added `WORKFLOW_INVALID` (400) and `PLAN_LIMIT_REACHED` (402).
- Implemented error codes (`shared/errors.ts`): `BAD_REQUEST`, `VALIDATION_FAILED`, `INVALID_OR_EXPIRED_TOKEN` (400), `UNAUTHENTICATED`, `TOKEN_EXPIRED` (401, refresh and retry), `FORBIDDEN`, `EMAIL_NOT_VERIFIED` (403), `NOT_FOUND`, `CONFLICT`, `PAYLOAD_TOO_LARGE`, `RATE_LIMITED`, `SERVICE_UNAVAILABLE`, `INTERNAL_ERROR`. Domain codes in the table above are added by their phases.
- CORS: only `WEB_ORIGIN`, credentials allowed. Helmet default headers.

## 2. Auth (✅ Phase 3)

Schemas: `packages/shared/src/auth.ts`. All bodies are strict (unknown keys → `400 VALIDATION_FAILED`). Emails are trimmed and lowercased. `AuthTokenResponse` = `{ accessToken, expiresIn: 900, user: UserDto }`; `UserDto` = `{ id, email, name, avatarUrl, emailVerified, hasPassword, createdAt }`.

| Method | Path                             | Auth                                        | Rate limit       | Body → Response                                                                                                                                                                                                 |
| ------ | -------------------------------- | ------------------------------------------- | ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| POST   | `/auth/register`                 | none                                        | auth             | `{email, password (12–128), name (1–100)}` → `202 {status:"verification_sent"}` **always** (no enumeration); verification email (24 h) or "account exists" email                                                |
| POST   | `/auth/login`                    | none                                        | login (IP+email) | `{email, password}` → `200 AuthTokenResponse` + `Set-Cookie ff_refresh`; `401 UNAUTHENTICATED "Invalid email or password"`; `403` if disabled                                                                   |
| POST   | `/auth/refresh`                  | `ff_refresh` cookie; foreign `Origin` → 403 | refresh          | → `200 AuthTokenResponse` + rotated cookie. `401` when missing/expired/revoked (cookie cleared), on reuse (family revoked, cookie cleared) or concurrent-tab race (cookie kept)                                 |
| POST   | `/auth/logout`                   | cookie; foreign `Origin` → 403              | —                | → `204`, session revoked, cookie cleared                                                                                                                                                                        |
| POST   | `/auth/logout-all`               | Bearer                                      | —                | → `204`, all sessions revoked                                                                                                                                                                                   |
| POST   | `/auth/verify-email`             | none                                        | auth             | `{token}` → `204`; `400 INVALID_OR_EXPIRED_TOKEN`                                                                                                                                                               |
| POST   | `/auth/verify-email/resend`      | Bearer                                      | auth             | → `204` (no-op when already verified)                                                                                                                                                                           |
| POST   | `/auth/password/forgot`          | none                                        | auth             | `{email}` → `204` always; reset email (30 min) only for active accounts                                                                                                                                         |
| POST   | `/auth/password/reset`           | none                                        | auth             | `{token, password}` → `204`; all sessions revoked; `400 INVALID_OR_EXPIRED_TOKEN`                                                                                                                               |
| GET    | `/auth/oauth/providers`          | none                                        | global           | → `{providers: ("google"\|"github")[]}`, only configured ones                                                                                                                                                   |
| POST   | `/auth/oauth/:provider/link`     | Bearer                                      | global           | → `{url}`: start URL with a 5-minute link token; `404` if provider not configured                                                                                                                               |
| GET    | `/auth/oauth/:provider/start`    | none (link: `linkToken`)                    | oauth            | `?intent=login\|link&returnTo=/path&linkToken=` → `302` to provider + `Set-Cookie ff_oauth`                                                                                                                     |
| GET    | `/auth/oauth/:provider/callback` | `ff_oauth` cookie                           | oauth            | → `303 {WEB_ORIGIN}/auth/callback?returnTo=…` + `ff_refresh` (login) · `303 {WEB_ORIGIN}/settings/account?linked=<provider>` (link) · `303 {WEB_ORIGIN}/login?error=<code>` or `/settings/account?error=<code>` |
| GET    | `/me`                            | Bearer                                      | global           | → `MeResponse {user, identities[{provider,email,linkedAt}], memberships[{orgId,orgName,orgSlug,role}]}`                                                                                                         |
| PATCH  | `/me`                            | Bearer                                      | global           | `{name?, avatarUrl? (https or null)}` → `{user}`                                                                                                                                                                |
| POST   | `/me/password`                   | Bearer                                      | global           | `{currentPassword?, newPassword}` → `204`; `403` wrong current password; other sessions revoked                                                                                                                 |
| DELETE | `/me/identities/:provider`       | Bearer                                      | global           | → `204`; `409` if it is the only sign-in method; `404` if not linked                                                                                                                                            |

OAuth `error` codes (`OAUTH_ERROR_CODES` in shared): `oauth_cancelled`, `oauth_failed`, `oauth_state_invalid`, `oauth_provider_unavailable`, `oauth_email_unverified`, `account_link_required`, `identity_in_use`, `account_disabled`.

Web routes implemented in Phase 4 for API redirects: `/auth/callback`, `/login?error=`, `/settings/account`, `/verify-email?token=`, `/reset-password?token=`, `/invitations/accept?token=`, and `/forgot-password`. The SPA also provides `/signup`, `/organizations`, and protected `/app/*` routes for the dashboard shell, product modules, organization settings and profile. Workflow, agent, execution, integration and billing screens remain unavailable until those API phases ship.

## 3. Organizations, workspaces, members, invitations (✅ Phase 3)

Schemas: `packages/shared/src/orgs.ts`. Every `/orgs/:orgId/*` route runs requireAuth → requireOrgMember (non-member, unknown or malformed id → **404**) → requireRole (→ **403**). V = viewer+, A = admin.

| Method | Path                                     | Role                            | Notes                                                                                                                                         |
| ------ | ---------------------------------------- | ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| POST   | `/orgs`                                  | any user, **verified email**    | `{name (2–80)}` → `201 OrgDto {id,name,slug,createdAt}`; creator = admin; workspace "Default" created (transaction)                           |
| GET    | `/orgs/:orgId`                           | V                               | `OrgDto`                                                                                                                                      |
| PATCH  | `/orgs/:orgId`                           | A                               | `{name}` → `OrgDto`                                                                                                                           |
| GET    | `/orgs/:orgId/workspaces`                | V                               | `{items: WorkspaceDto[]}`                                                                                                                     |
| POST   | `/orgs/:orgId/workspaces`                | A                               | `{name}` → `201 WorkspaceDto`; `409` same slug                                                                                                |
| PATCH  | `/orgs/:orgId/workspaces/:workspaceId`   | A                               | `{name}` → `WorkspaceDto` (slug is stable)                                                                                                    |
| DELETE | `/orgs/:orgId/workspaces/:workspaceId`   | A                               | `204`; `409` if it is the last workspace or contains workflows                                                                                |
| GET    | `/orgs/:orgId/members`                   | V                               | `{items: MemberDto[] {userId,email,name,role,joinedAt}}`                                                                                      |
| PATCH  | `/orgs/:orgId/members/:userId`           | A                               | `{role}` → `204`; `409` would leave no admin                                                                                                  |
| DELETE | `/orgs/:orgId/members/:userId`           | A, or any member for themselves | `204`; `409` would leave no admin                                                                                                             |
| GET    | `/orgs/:orgId/invitations`               | A                               | pending only, `{items: InvitationDto[]}`                                                                                                      |
| POST   | `/orgs/:orgId/invitations`               | A, **verified email**           | `{email, role}` → `201 InvitationDto`; replaces a pending invite for the same email; `409` already a member; email with 7-day single-use link |
| DELETE | `/orgs/:orgId/invitations/:invitationId` | A                               | `204` revoke                                                                                                                                  |
| POST   | `/invitations/accept`                    | Bearer, **verified email**      | `{token}` → `{orgId, role}`; `403` if signed in with a different email; `400 INVALID_OR_EXPIRED_TOKEN`; `409` already a member                |
| GET    | `/orgs/:orgId/audit-logs`                | A                               | `?limit (1–100, default 20)&cursor` → `{items: AuditLogDto[], nextCursor}` newest first                                                       |

## 4. Workflows (✅ Phase 5)

Schemas and DTOs: `packages/shared/src/workflows/api.ts`; definition format: `ARCHITECTURE.md` §6. Same pipeline as §3: 401 → 404 (non-member, other org's workflow, malformed id) → 403. All paths are under `/orgs/:orgId/workflows`.

| Method | Path                         | Role | Notes                                                                                                                                                                                                                                                  |
| ------ | ---------------------------- | ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| GET    | `/`                          | V    | `?workspaceId&ownerId&isActive&search&limit&cursor` → `{items: WorkflowSummaryDto[], nextCursor}`, newest first; `search` is a literal, case-insensitive match on the name                                                                             |
| POST   | `/`                          | D    | `{workspaceId, name (1–120), description?, draft?}` → `201 WorkflowDto`; caller becomes owner; `404` if the workspace is not in this org                                                                                                               |
| GET    | `/:id`                       | V    | `WorkflowDto` (summary + `draft`, `revision`, `createdBy`, `updatedBy`)                                                                                                                                                                                |
| PATCH  | `/:id`                       | D    | `{name?, description?, ownerId?}` → `WorkflowDto`. Changing `ownerId`: current owner or admin only (`403`); new owner must be a developer or admin of the org (`400`)                                                                                  |
| DELETE | `/:id`                       | A    | `204`; soft delete, stops triggers and removes the webhook; published versions are kept                                                                                                                                                                |
| PUT    | `/:id/draft`                 | D    | `{draft, expectedRevision}` → `WorkflowDto` with `revision + 1`; `409` if someone saved in between; `400 WORKFLOW_INVALID` if malformed (unfinished node configs are fine)                                                                             |
| POST   | `/:id/validate`              | V    | `{draft?}` (default: stored draft) → `200 {valid, errors: WorkflowIssue[], stages: string[][] \| null}`                                                                                                                                                |
| POST   | `/:id/publish`               | D    | `{expectedRevision}` → `201 WorkflowVersionSummaryDto`; `200` with the latest version if its content is identical; `400 WORKFLOW_INVALID`; `409` stale revision. Does not activate                                                                     |
| GET    | `/:id/versions`              | V    | paginated summaries, newest first                                                                                                                                                                                                                      |
| GET    | `/:id/versions/:version`     | V    | `WorkflowVersionDto` (summary + `definition`, `stages`)                                                                                                                                                                                                |
| POST   | `/:id/activate`              | D    | `{version?}` (default: latest) → `WorkflowDto`; also switches versions. `409` nothing published; `404` unknown version; `400 WORKFLOW_INVALID` (e.g. `AGENT_NOT_FOUND`, `WEBHOOK_NOT_CONFIGURED`); `402 PLAN_LIMIT_REACHED` (active workflows per org) |
| POST   | `/:id/deactivate`            | D    | → `WorkflowDto`; idempotent                                                                                                                                                                                                                            |
| GET    | `/:id/webhook`               | D    | `WebhookConfigDto {url, publicId, secretHint, isEnabled, secretRotatedAt}`; `404` until created                                                                                                                                                        |
| POST   | `/:id/webhook`               | D    | → `201` config + `secret` (**shown once**); `409` if it exists. Required before activating a webhook-triggered version                                                                                                                                 |
| POST   | `/:id/webhook/rotate-secret` | A    | → config + new `secret` (**shown once**); the old secret stops working at once                                                                                                                                                                         |

`WorkflowSummaryDto`: `{id, orgId, workspaceId, name, description, ownerId, isActive, activeVersion, triggerType, schedule: {cron, timezone, nextRunAt} | null, latestVersion, hasUnpublishedChanges, createdAt, updatedAt}`. `triggerType` and `schedule` describe the active version and are null while inactive.

`WORKFLOW_INVALID` details (max 200) are `{code, message, path, nodeId?, edgeId?}`; `path` is relative to the node or edge. Codes: `WORKFLOW_ISSUE_CODES` in `workflows/validate.ts`.

Since Phase 7, activating a scheduled workflow registers its schedule (usually within a second) and activating a webhook workflow makes its URL work. `action.http` has the optional field `idempotent` (default `false`): set it when the target honours the `Idempotency-Key` header, and POST/PATCH requests are then repeated after ambiguous failures too.

Until later phases, workflows that use `ai.agent` or an HTTP `integrationId` can be drafted but not published, because no agent (Phase 8) or integration (Phase 10) exists to authorize. Those phases pass a real `WorkflowReferences` to `createApp`.

The Phase 06 web editor uses the list, create, read, update, draft, validate, publish, activate and deactivate contracts. Draft updates pass the loaded `revision` as `expectedRevision`; a `409` is shown as a stale-edit state. The editor does not call the execution API of §5 yet.

Also changed: `DELETE /orgs/:orgId/workspaces/:workspaceId` answers `409` while the workspace contains workflows.

## 5. Executions (✅ Phase 7)

Schemas and DTOs: `packages/shared/src/executions.ts`. All paths are under `/orgs/:orgId`; same 401 → 404 → 403 pipeline as §4.

| Method | Path                        | Role | Notes                                                                                                                                                                                                                                                                                                                                                              |
| ------ | --------------------------- | ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| POST   | `/workflows/:id/executions` | D    | Header `Idempotency-Key` (8–128 of `A-Za-z0-9_.:-`) required. `{version?, input?}` → `202 {executionId, created}`. Runs the given, else the active, else the latest published version; the workflow need not be active. `409` nothing published, or key already used for a different request; `404` unknown version; input max 256,000 characters; 120/min per org |
| GET    | `/executions`               | V    | `?workflowId&status&from&to&limit&cursor` → `{items: ExecutionSummaryDto[], nextCursor}`, newest first                                                                                                                                                                                                                                                             |
| GET    | `/executions/stats`         | V    | Number of this organization's executions per status                                                                                                                                                                                                                                                                                                                |
| GET    | `/executions/:id`           | V    | `ExecutionDto`: summary + `output` (by output node) + `nodes` (status, attempt, `retryCount`, `failedAttempts`, branch, input, output, error, times)                                                                                                                                                                                                               |
| POST   | `/executions/:id/cancel`    | D    | `202`, also when already being cancelled; `409` when finished. Cancellation completes asynchronously                                                                                                                                                                                                                                                               |
| POST   | `/executions/:id/retry`     | D    | `Idempotency-Key` required. `{fromFailedNode?: true}` → `202 {executionId, created}`: a new execution of the same version and trigger payload, keeping results of completed nodes unless `false`. `409` unless the original is failed or cancelled, or if its workflow was deleted                                                                                 |
| GET    | `/approvals`                | V    | `?status&limit&cursor` → `{items: ApprovalDto[], nextCursor}`                                                                                                                                                                                                                                                                                                      |
| POST   | `/approvals/:id/decision`   | D    | `{decision: 'approved'\|'rejected', comment?}` → `ApprovalDto`; `409` if already decided, expired or cancelled                                                                                                                                                                                                                                                     |

`created: false` means the key was seen before and `executionId` is the execution it started then.

Differences from the plan: no `/executions/:id/logs` (nothing writes logs yet). `/queues/stats` became `/executions/stats`, because queue counts cover all organizations; operators read them from the worker's `GET /stats`. Monthly execution quotas follow in Phase 11.

## 6. Inbound webhooks — no Bearer auth, signature auth

| Method | Path                            | Verification                                                                                                           |
| ------ | ------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| POST   | `/hooks/workflows/:publicId` ✅ | see below                                                                                                              |
| POST   | `/hooks/github` (Phase 10)      | `X-Hub-Signature-256`; dedupe `X-GitHub-Delivery`; routes `pull_request`, `push` to active workflows of the owning org |
| POST   | `/hooks/razorpay` (Phase 11)    | `X-Razorpay-Signature` (HMAC-SHA256 with webhook secret); dedupe by event id                                           |

All return `202` quickly after persisting; work happens via outbox.

### Calling a workflow webhook (✅ Phase 7)

| Header                  | Value                                                                                         |
| ----------------------- | --------------------------------------------------------------------------------------------- |
| `X-FlowForge-Timestamp` | Unix time in seconds, at most 5 minutes off                                                   |
| `X-FlowForge-Delivery`  | Unique id of the event (8–128 of `A-Za-z0-9_.:-`); send the same id when repeating a delivery |
| `X-FlowForge-Signature` | `sha256=` + hex `HMAC-SHA256(secret, "<timestamp>.<delivery>.<raw body>")`                    |

```js
const signature =
  'sha256=' + createHmac('sha256', secret).update(`${timestamp}.${delivery}.${body}`).digest('hex');
```

`202 {executionId, created}`; a repeated delivery id returns the first execution (`409` if the body differs). `401` wrong signature or timestamp, `404` unknown or inactive webhook, `400` malformed JSON or delivery id, `413` over 1 MB, `429` over 300/min per endpoint. The workflow sees `trigger.body`, `trigger.query`, `trigger.headers` (without credentials and signature) and `trigger.deliveryId`. **Query string and other headers are not signed**: do not base decisions on them.

## 7. Agents (Phase 8)

| Method           | Path                               | Role                                                                               |
| ---------------- | ---------------------------------- | ---------------------------------------------------------------------------------- |
| GET              | `/orgs/:orgId/agents?workspaceId`  | V                                                                                  |
| POST             | `/orgs/:orgId/agents`              | D                                                                                  |
| GET/PATCH/DELETE | `/orgs/:orgId/agents/:id`          | V / D / A                                                                          |
| GET              | `/orgs/:orgId/agents/models`       | V — allowlisted `{provider, name, maxTokens}` for which credentials are configured |
| POST             | `/orgs/:orgId/agents/:id/test-run` | D — runs a one-off execution of a single-agent workflow (counts toward quota)      |

## 8. Integrations & MCP (Phases 9, 10)

| Method | Path                                          | Role  | Notes                                                                            |
| ------ | --------------------------------------------- | ----- | -------------------------------------------------------------------------------- |
| GET    | `/orgs/:orgId/integrations`                   | V     | no secrets ever                                                                  |
| GET    | `/orgs/:orgId/integrations/:provider/connect` | A     | `302` to provider OAuth (state bound to org + user)                              |
| GET    | `/integrations/oauth/:provider/callback`      | state | stores encrypted token, `302` back to hub                                        |
| POST   | `/orgs/:orgId/integrations/custom-api`        | A     | `{name, baseUrl, auth:{type, headerName?, value}}` value encrypted               |
| POST   | `/orgs/:orgId/integrations/:id/reauthorize`   | A     |                                                                                  |
| DELETE | `/orgs/:orgId/integrations/:id`               | A     | revokes at provider where supported                                              |
| GET    | `/orgs/:orgId/mcp/tools`                      | V     | discovered tools grouped by server, with `requiresApproval`                      |
| POST   | `/orgs/:orgId/mcp/servers`                    | A     | (ADV) register external MCP server `{name, url, auth?}` — URL allowlist enforced |
| DELETE | `/orgs/:orgId/mcp/servers/:id`                | A     |                                                                                  |
| GET    | `/orgs/:orgId/mcp/invocations`                | A     | tool audit log                                                                   |

## 9. Billing (Phase 11)

| Method | Path                                   | Role | Notes                                                                                                                                  |
| ------ | -------------------------------------- | ---- | -------------------------------------------------------------------------------------------------------------------------------------- |
| GET    | `/billing/plans`                       | none | static plan table                                                                                                                      |
| GET    | `/orgs/:orgId/billing/subscription`    | V    |                                                                                                                                        |
| GET    | `/orgs/:orgId/billing/usage`           | V    | `{period, executions:{used,limit}, tokens:{used,limit}, workflows, agents, integrations}`                                              |
| POST   | `/orgs/:orgId/billing/coupons/preview` | A    | `{planId, couponCode}` → `{baseAmountPaise, discountPaise, amountPaise, eligible, reason?}` (no reservation)                           |
| POST   | `/orgs/:orgId/billing/orders`          | A    | `Idempotency-Key`; `{planId, couponCode?}` → `{orderId, razorpayOrderId, amountPaise, discountPaise, currency, keyId, testMode: true}` |
| POST   | `/orgs/:orgId/billing/verify`          | A    | `{razorpayOrderId, razorpayPaymentId, razorpaySignature}` → `{subscription}`; never trusts client amount                               |
| GET    | `/orgs/:orgId/billing/payments`        | A    | payment history                                                                                                                        |

The client never sends a price or discount; any such field is rejected by schema (`strict()`).

## 10. Analytics (Phase 12, backed by Phases 7/8/11 data)

| Method | Path                                           | Role                                               |
| ------ | ---------------------------------------------- | -------------------------------------------------- |
| GET    | `/orgs/:orgId/analytics/overview?from&to`      | V — counts, success rate, avg/p95 duration, tokens |
| GET    | `/orgs/:orgId/analytics/workflows/:id?from&to` | V                                                  |
| GET    | `/orgs/:orgId/analytics/agents?from&to`        | V — runs, failures, avg tokens, avg latency        |

## 11. Socket.IO (planned: server and client in Phase 12)

Path `/socket.io`, handshake `auth: { token: <accessToken> }`.

| Direction       | Event                   | Payload                                                               |
| --------------- | ----------------------- | --------------------------------------------------------------------- |
| client → server | `execution:subscribe`   | `{orgId, executionId}` → ack `{ok}` or `{error}` (membership checked) |
| client → server | `execution:unsubscribe` | `{executionId}`                                                       |
| client → server | `org:subscribe`         | `{orgId}`                                                             |
| server → client | `execution:status`      | `{executionId, status, error?, ts}`                                   |
| server → client | `node:status`           | `{executionId, nodeId, status, attempt, ts}`                          |
| server → client | `node:log`              | `{executionId, nodeId, level, message, ts}`                           |
| server → client | `approval:requested`    | `{orgId, approvalId, executionId, nodeId, summary}`                   |

## 12. Internal (not exposed through ingress)

MCP server: `POST /mcp/{flowforge|github|slack}` — MCP Streamable HTTP; `Authorization: Bearer <service JWT>` signed with `INTERNAL_SERVICE_JWT_SECRET`, claims `{orgId, executionId, nodeId, agentId, allowedTools[], exp ≤ 15 min}`.

Execution worker (✅ Phase 7), on `EXECUTION_WORKER_HEALTH_PORT`, unauthenticated and for operators only: `GET /healthz`, `GET /readyz`, and `GET /stats` → `{queues: {<queue>: {waiting, prioritized, active, delayed, completed, failed, …}}, outbox: {unpublished, failed, oldestAgeSeconds}}`. Worth an alert: `outbox.oldestAgeSeconds` rising (Redis or relay trouble), `outbox.failed` > 0, growing `dead-letter.waiting`.

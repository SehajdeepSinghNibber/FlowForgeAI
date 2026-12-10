# FlowForge AI — API Contracts

> Status: **Phase 02:** only §1 Health is implemented (API and execution worker). Everything else is planned. Implementing phases must update each entry to match reality (mark ✅ implemented). Request/response schemas are Zod schemas exported from `packages/shared` and are the single source of truth; this document summarizes them.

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
- Implemented error codes (`shared/errors.ts`): `BAD_REQUEST`, `VALIDATION_FAILED`, `UNAUTHENTICATED`, `FORBIDDEN`, `NOT_FOUND`, `CONFLICT`, `PAYLOAD_TOO_LARGE`, `RATE_LIMITED`, `SERVICE_UNAVAILABLE`, `INTERNAL_ERROR`. Domain codes in the table above are added by their phases.
- CORS: only `WEB_ORIGIN`, credentials allowed. Helmet default headers.

## 2. Auth (Phase 3)

| Method | Path                             | Auth                            | Body → Response                                                                                       |
| ------ | -------------------------------- | ------------------------------- | ----------------------------------------------------------------------------------------------------- |
| POST   | `/auth/register`                 | none                            | `{email, password(min 12), name}` → `201 {user}` + verification email                                 |
| POST   | `/auth/login`                    | none                            | `{email, password}` → `200 {accessToken, user}` + refresh cookie                                      |
| POST   | `/auth/refresh`                  | refresh cookie                  | → `200 {accessToken}` + rotated cookie; reuse detected → `401` and family revoked                     |
| POST   | `/auth/logout`                   | refresh cookie                  | → `204`, session revoked                                                                              |
| POST   | `/auth/logout-all`               | Bearer                          | → `204`                                                                                               |
| POST   | `/auth/verify-email`             | none                            | `{token}` → `204`                                                                                     |
| POST   | `/auth/verify-email/resend`      | Bearer                          | → `204`                                                                                               |
| POST   | `/auth/password/forgot`          | none                            | `{email}` → `204` always (no enumeration)                                                             |
| POST   | `/auth/password/reset`           | none                            | `{token, password}` → `204`, all sessions revoked                                                     |
| GET    | `/auth/oauth/:provider/start`    | none or Bearer (`?intent=link`) | `302` to provider. `provider ∈ {google, github}`                                                      |
| GET    | `/auth/oauth/:provider/callback` | state cookie                    | `302` to `/app` or `/login?error=<code>` (`oauth_cancelled`, `oauth_failed`, `account_link_required`) |
| GET    | `/me`                            | Bearer                          | `{user, identities[], memberships[{orgId, orgName, role}]}`                                           |
| PATCH  | `/me`                            | Bearer                          | `{name?, avatarUrl?}` → `{user}`                                                                      |
| POST   | `/me/password`                   | Bearer                          | `{currentPassword?, newPassword}` → `204`                                                             |
| DELETE | `/me/identities/:provider`       | Bearer                          | → `204` (refused if it is the last login method)                                                      |

## 3. Organizations, workspaces, members (Phase 3)

| Method       | Path                            | Role        | Notes                                                                                 |
| ------------ | ------------------------------- | ----------- | ------------------------------------------------------------------------------------- |
| POST         | `/orgs`                         | any user    | `{name}` → `201 {org}`; creator = admin, default workspace created, Free subscription |
| GET          | `/orgs/:orgId`                  | V           |                                                                                       |
| PATCH        | `/orgs/:orgId`                  | A           | `{name}`                                                                              |
| GET          | `/orgs/:orgId/workspaces`       | V           |                                                                                       |
| POST         | `/orgs/:orgId/workspaces`       | A           | `{name}`                                                                              |
| PATCH/DELETE | `/orgs/:orgId/workspaces/:wsId` | A           | delete refused if non-empty                                                           |
| GET          | `/orgs/:orgId/members`          | V           |                                                                                       |
| PATCH        | `/orgs/:orgId/members/:userId`  | A           | `{role}`; last admin cannot be demoted                                                |
| DELETE       | `/orgs/:orgId/members/:userId`  | A (or self) |                                                                                       |
| POST         | `/orgs/:orgId/invitations`      | A           | `{email, role}` → `201` email sent                                                    |
| GET          | `/orgs/:orgId/invitations`      | A           |                                                                                       |
| DELETE       | `/orgs/:orgId/invitations/:id`  | A           | revoke                                                                                |
| POST         | `/invitations/accept`           | Bearer      | `{token}`; invitation email must equal verified user email                            |
| GET          | `/orgs/:orgId/audit-logs`       | A           | paginated                                                                             |

## 4. Workflows (Phase 5)

| Method | Path                                                 | Role | Notes                                                                 |
| ------ | ---------------------------------------------------- | ---- | --------------------------------------------------------------------- |
| GET    | `/orgs/:orgId/workflows?workspaceId&search&isActive` | V    | paginated summaries                                                   |
| POST   | `/orgs/:orgId/workflows`                             | D    | `{workspaceId, name, description?, draft?}`                           |
| GET    | `/orgs/:orgId/workflows/:id`                         | V    | includes draft + version info                                         |
| PUT    | `/orgs/:orgId/workflows/:id/draft`                   | D    | `{draft: WorkflowDefinition, expectedUpdatedAt}` → 409 on stale write |
| POST   | `/orgs/:orgId/workflows/:id/validate`                | V    | → `{valid, errors[{nodeId?, edgeId?, code, message}]}`                |
| POST   | `/orgs/:orgId/workflows/:id/publish`                 | D    | validates, creates immutable version → `{version}`                    |
| GET    | `/orgs/:orgId/workflows/:id/versions`                | V    |                                                                       |
| GET    | `/orgs/:orgId/workflows/:id/versions/:version`       | V    |                                                                       |
| POST   | `/orgs/:orgId/workflows/:id/activate`                | D    | `{version?}`; registers schedule / enables webhook; plan limit check  |
| POST   | `/orgs/:orgId/workflows/:id/deactivate`              | D    |                                                                       |
| DELETE | `/orgs/:orgId/workflows/:id`                         | A    | soft delete, deactivates first                                        |
| GET    | `/orgs/:orgId/workflows/:id/webhook`                 | D    | `{url, secretHint}`                                                   |
| POST   | `/orgs/:orgId/workflows/:id/webhook/rotate-secret`   | A    | returns new secret **once**                                           |

## 5. Executions (Phase 7)

| Method | Path                                                 | Role | Notes                                                                                  |
| ------ | ---------------------------------------------------- | ---- | -------------------------------------------------------------------------------------- |
| POST   | `/orgs/:orgId/workflows/:id/executions`              | D    | header `Idempotency-Key`; `{input?}` → `202 {executionId}`; quota check                |
| GET    | `/orgs/:orgId/executions?workflowId&status&from&to`  | V    | paginated                                                                              |
| GET    | `/orgs/:orgId/executions/:execId`                    | V    | execution + node_runs                                                                  |
| GET    | `/orgs/:orgId/executions/:execId/logs?nodeId&cursor` | V    |                                                                                        |
| POST   | `/orgs/:orgId/executions/:execId/cancel`             | D    | → `202`                                                                                |
| POST   | `/orgs/:orgId/executions/:execId/retry`              | D    | `{fromFailedNode: boolean}` → new execution reusing completed node outputs when `true` |
| GET    | `/orgs/:orgId/approvals?status=pending`              | V    |                                                                                        |
| POST   | `/orgs/:orgId/approvals/:id/decision`                | D    | `{decision: approved\|rejected, comment?}`                                             |
| GET    | `/orgs/:orgId/queues/stats`                          | A    | waiting/active/failed/delayed counts per queue                                         |

## 6. Inbound webhooks (Phases 7, 10, 11) — no Bearer auth, signature auth

| Method | Path                         | Verification                                                                                                           |
| ------ | ---------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| POST   | `/hooks/workflows/:publicId` | `X-FlowForge-Signature: sha256=<hmac(body)>` + `X-FlowForge-Timestamp` (±5 min); dedupe by `X-FlowForge-Delivery`      |
| POST   | `/hooks/github`              | `X-Hub-Signature-256`; dedupe `X-GitHub-Delivery`; routes `pull_request`, `push` to active workflows of the owning org |
| POST   | `/hooks/razorpay`            | `X-Razorpay-Signature` (HMAC-SHA256 with webhook secret); dedupe by event id                                           |

All return `202` quickly after persisting; work happens via outbox.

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

## 11. Socket.IO (Phase 7 server, Phase 12 client)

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

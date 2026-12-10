# FlowForge AI — Security

> Status: **Phase 02:** foundations in place (helmet, single-origin CORS, 1 MB body limit, error masking, log redaction, env validation, localhost-only infra ports). The rest is planned. Controls below are requirements; each implementing phase marks them ✅ with a pointer to the code and test that proves them.

## 1. Threat model summary

| Asset                   | Threats                                                   | Primary controls                                                                                        |
| ----------------------- | --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| User accounts           | credential stuffing, OAuth account takeover, token theft  | Argon2id, rate limits, state+PKCE, no silent email linking, refresh-token rotation with reuse detection |
| Tenant data             | cross-tenant reads/writes (IDOR)                          | org-scoped routes, membership middleware, `orgId` in every query, tests                                 |
| Integration credentials | leakage to frontend, logs, LLM                            | AES-256-GCM at rest, `select:false`, decrypted only in MCP server / execution worker, log redaction     |
| Execution engine        | SSRF, prompt injection causing side effects, runaway cost | SSRF guard, tool allowlist + approval, limits/quotas, no shell                                          |
| Payments                | price tampering, fake success, coupon reuse/race          | server-side pricing, signature verification, unique partial index, test-mode enforcement                |
| Webhooks                | spoofing, replay                                          | HMAC verification, timestamp window, delivery dedupe                                                    |

## 2. Authentication

- **Passwords:** Argon2id (`argon2` lib defaults: memory ≥ 19 MiB, t=2, p=1), min length 12, max 128, checked against a small common-password list.
- **Access token:** JWT HS256 signed with `JWT_ACCESS_SECRET`, 15 min, claims `{sub, sid, iat, exp}`. Kept in memory on the client (not localStorage).
- **Refresh token:** 256-bit random, stored only as SHA-256 hash; httpOnly, `Secure` (prod), `SameSite=Lax`, `Path=/api/v1/auth`; rotated on every use; reuse of a previous token revokes the whole family (theft detection). Absolute session lifetime 30 days.
- **CSRF:** refresh/logout endpoints rely on `SameSite=Lax` cookie + `Origin` header check against `WEB_ORIGIN`. All other endpoints use Bearer tokens (not ambient credentials).
- **Email verification** required before creating orgs, inviting or paying. **Password reset** tokens: single-use, 30-min expiry, hashed; reset revokes all sessions. Forgot-password always returns 204 (no user enumeration).
- **Login rate limits:** per IP and per email (Redis-backed), with generic error messages.

## 3. OAuth (login and integrations)

- Authorization code flow; **PKCE** (S256) for Google; `state` = 256-bit random stored in a signed httpOnly cookie (10 min) and compared timing-safely in the callback.
- Google ID token verified via JWKS (`jose`): `iss`, `aud = GOOGLE_CLIENT_ID`, `exp`, `email_verified`.
- GitHub: primary verified email fetched from `/user/emails`.
- **Account linking policy (prevents takeover):**
  1. Identity `(provider, providerUserId)` already linked → log in that user.
  2. No identity, but email matches an existing user → **do not link**. Redirect with `account_link_required`; user must log in with their existing method and link from Settings (`intent=link`, requires an active session).
  3. No identity, no matching email → create user (email marked verified only if the provider asserts it).
- Cancelled consent (`error=access_denied`) and provider errors map to user-facing error codes; no stack traces.
- Integration OAuth (Phase 10) uses separate callback URLs and binds `state` to `{orgId, userId, provider}`; only org admins can connect.
- Redirect targets after login are validated against an allowlist of relative paths (no open redirect).

Provider setup steps (exact console clicks, redirect URIs, scopes) are documented in Phase 3 / Phase 10 in `DEPLOYMENT.md` §5.

## 4. Authorization (RBAC)

Org roles: `admin`, `developer`, `viewer`. Enforced on the server by `requireOrgRole(minRole)` middleware after `loadMembership`.

| Capability                                                 | viewer | developer | admin |
| ---------------------------------------------------------- | ------ | --------- | ----- |
| View workflows, agents, executions, logs, analytics, usage | ✅     | ✅        | ✅    |
| Create/edit/publish/activate workflows & agents            |        | ✅        | ✅    |
| Run, cancel, retry executions                              |        | ✅        | ✅    |
| Approve/reject pending approvals                           |        | ✅        | ✅    |
| Delete workflows / agents                                  |        |           | ✅    |
| Manage members, roles, invitations, workspaces             |        |           | ✅    |
| Connect/disconnect integrations, MCP servers               |        |           | ✅    |
| Billing (orders, payments, coupons)                        |        |           | ✅    |
| Audit logs, queue stats, dead-letter                       |        |           | ✅    |

The frontend hides controls by role for UX only; it is never the enforcement point.

## 5. Tenant isolation

- Org-scoped URL (`/orgs/:orgId/...`); membership middleware attaches `req.tenant = {orgId, role}`.
- Services take `orgId` as an explicit argument and include it in **every** query filter (`findOne({_id, orgId})`), including updates and deletes. Non-member or wrong-org → 404.
- Referenced IDs inside bodies (agentId in a workflow node, integrationId in an HTTP node, workspaceId) are validated to belong to the same org.
- Workers read `orgId` from the job, then always load records with `{_id, orgId}`.
- MCP service tokens carry `orgId`; the MCP server only loads credentials for that org.
- Socket.IO room joins verify membership.
- Mandatory automated tests: for every resource type, user of org A gets 404 for org B's resource on read, update, delete, execute.

## 6. Secrets & credential encryption

- No secret in git, images, frontend bundle or logs. `.env` is git-ignored; `.env.example` contains placeholders only.
- **⚠️ Current state (Phase 2):** `.gitignore` excludes `.env*` (except `.env.example`), keys, certificates and K8s secret manifests. The folder is still not a git repository. The root `.env` holds real keys, including ones that look like they belong to another project (Cloudinary, Upstash, Mailtrap, JWT secret), and its `MONGODB_URI` points to an Atlas cluster whose default database is `Pingora`. FlowForge must use its own database before Phase 3 writes data. Rotate any key that was ever shared.
- Integration credentials: AES-256-GCM, random 96-bit IV per value, auth tag stored, `keyId` stored to support key rotation (`CREDENTIALS_ENCRYPTION_KEYS` = JSON map of `keyId → base64 32-byte key`, `CREDENTIALS_ACTIVE_KEY_ID`). Re-encryption job on rotation.
- Decryption allowed only in: MCP server (GitHub/Slack/Google tools), execution worker (custom-API auth for HTTP node, Slack notifications). Never in API responses.
- pino `redact` paths: `authorization`, `cookie`, `password`, `*.token`, `*.accessToken`, `*.refreshToken`, `*.secret`, `razorpay_signature`.
- Kubernetes: secrets via `Secret` objects (or external secret manager in cloud), never baked into images.

## 7. Input validation & API hardening

- Zod `.strict()` schemas on every body/query/params; unknown keys rejected.
- `helmet`, JSON body limit (1 MB; webhooks 5 MB raw), CORS restricted to `WEB_ORIGIN` with credentials.
- Rate limiting (Redis store): global per IP, stricter on auth, webhooks per `publicId`, execution creation per org.
- Mongo injection: schemas reject objects where strings are expected; never pass user objects straight into query filters.
- Workflow definitions: size/node/edge limits; template expressions use a restricted path resolver (no `eval`/`Function`).

## 8. Execution & AI safety

- **No shell, no arbitrary code** in any node or tool.
- **SSRF guard** for HTTP nodes and external MCP URLs: `http/https` only, resolve DNS and block private/loopback/link-local/metadata ranges (incl. `169.254.169.254`), re-check after redirects (max 3), timeouts, max response size.
- Agents have no DB access; only allowlisted MCP tools assigned in the agent config.
- Tools are classified `read` / `write` / `destructive`; `write`/`destructive` tools default to `requiresApproval: true`. Approval is enforced by the MCP server, not by the prompt.
- Prompt-injection posture: tool results are treated as untrusted data; the model cannot escalate its own permissions; service JWT limits callable tools.
- Model outputs validated (Zod/JSON Schema) before reaching downstream nodes.
- Limits: max steps, max tokens per run, timeout per node, monthly token quota per org.

## 9. Webhooks

| Source            | Verification                                                                                | Replay/dup protection                                |
| ----------------- | ------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| GitHub            | `X-Hub-Signature-256` HMAC-SHA256 (per-org webhook secret), timing-safe compare on raw body | `processed_events(github, X-GitHub-Delivery)` unique |
| Razorpay          | `X-Razorpay-Signature` HMAC-SHA256 with `RAZORPAY_WEBHOOK_SECRET`                           | `processed_events(razorpay, event id)` unique        |
| Workflow webhooks | `sha256=HMAC(secret, timestamp + "." + body)`, ±5 min timestamp                             | `processed_events(webhook:{publicId}, delivery id)`  |

## 10. Payment security (Razorpay test mode only)

- Startup check: `RAZORPAY_KEY_ID` must start with `rzp_test_`; otherwise the API **refuses to start**. `RAZORPAY_MODE` must equal `test`. No live fallback exists.
- Prices come only from `packages/shared/plans.ts`; client sends `planId` + optional `couponCode`, never amounts.
- Amounts in integer paise; discount = `Math.floor(base * percentOff / 100)`.
- Subscription is activated **only** after server-side verification of `HMAC_SHA256(order_id + "|" + payment_id, RAZORPAY_KEY_SECRET)` (timing-safe) **and** matching the stored order (org, amount, status `created`). Frontend success callbacks alone never activate anything. Webhook `payment.captured` performs the same idempotent transition.
- **`New10` coupon:**
  - Eligibility re-checked inside the order-creation transaction (active, plan eligible, user has no active redemption).
  - Reservation inserted with `active: true`; unique partial index `{userId, couponId}` where `active: true` makes concurrent/second redemptions fail atomically (E11000 → `409 COUPON_ALREADY_USED`).
  - Failed payment (webhook `payment.failed`) or order expiry (maintenance job, 30 min) → status `released`, `active` unset → the user may use it again later.
  - Successful verification → `redeemed` (permanent). Audit log entry with user, coupon, discount, order and payment ids, timestamp.
- UI labels every checkout surface "TEST MODE — no real money is transferred".

## 11. Audit logging

Recorded actions (append-only `audit_logs`): login success/failure (rate-limited aggregation), password change/reset, identity link/unlink, org/workspace changes, member role changes/removal, invitation create/accept/revoke, workflow publish/activate/deactivate/delete, approval decisions, integration connect/disconnect/rotate, MCP server register/remove, tool invocations (separate `tool_invocations`), payment verified/failed, coupon reserved/redeemed/released.

## 12. Known gaps / to verify in later phases

- Email deliverability in production (SMTP provider not chosen; Mailpit for dev).
- Error tracking service (Phase 14 decision).
- Formal penetration testing is out of scope; Phase 14 performs an internal audit only.

# FlowForge AI — Security

> Status: **Phase 03:** authentication, OAuth, sessions, RBAC, tenant isolation, rate limiting and audit logging implemented and tested (§2–§5, §7, §11). **Phase 05:** workflow authorization, definition validation and encrypted webhook secrets (§4–§8, §11). **Phase 07:** SSRF guard, webhook signatures, execution isolation (§7–§9, §11). Phase 2 foundations: helmet, single-origin CORS, 1 MB body limit, error masking, log redaction, env validation, localhost-only infra ports. The rest is planned. Controls below are requirements; each implementing phase marks them ✅ with a pointer to the code and test that proves them.

## 1. Threat model summary

| Asset                   | Threats                                                   | Primary controls                                                                                        |
| ----------------------- | --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| User accounts           | credential stuffing, OAuth account takeover, token theft  | Argon2id, rate limits, state+PKCE, no silent email linking, refresh-token rotation with reuse detection |
| Tenant data             | cross-tenant reads/writes (IDOR)                          | org-scoped routes, membership middleware, `orgId` in every query, tests                                 |
| Integration credentials | leakage to frontend, logs, LLM                            | AES-256-GCM at rest, `select:false`, decrypted only in MCP server / execution worker, log redaction     |
| Execution engine        | SSRF, prompt injection causing side effects, runaway cost | SSRF guard, tool allowlist + approval, limits/quotas, no shell                                          |
| Payments                | price tampering, fake success, coupon reuse/race          | server-side pricing, signature verification, unique partial index, test-mode enforcement                |
| Webhooks                | spoofing, replay                                          | HMAC verification, timestamp window, delivery dedupe                                                    |

## 2. Authentication (✅ Phase 3)

| Control                | Implementation                                                                                                                                                                                                                                                                                             | Proven by                                                 |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| Password hashing       | Argon2id, OWASP baseline `m=19456 KiB, t=2, p=1` (`modules/auth/passwords.ts`); length 12–128. No common-password list (min length 12 is the control; a breached-password check is a candidate for Phase 14)                                                                                               | `passwords.test.ts`                                       |
| Timing-safe login      | Unknown email / OAuth-only account still verifies against a dummy Argon2 hash; identical generic error `Invalid email or password`                                                                                                                                                                         | `auth.integration.test.ts` › login                        |
| No account enumeration | Register always answers `202 {status:"verification_sent"}` (existing owner gets an "account exists" email); forgot-password always `204`                                                                                                                                                                   | `auth.integration.test.ts` › registration, password reset |
| Access token           | JWT HS256 (`jose`), `JWT_ACCESS_SECRET` ≥ 32 chars, 15 min, `iss=flowforge-api`, `aud=flowforge-web`, claims `sub` (user) + `sid` (session). Expired → `TOKEN_EXPIRED`, anything else → `UNAUTHENTICATED`. Only HS256 accepted (no `alg:none`). Stateless: a revoked session's access token lives ≤ 15 min | `tokens.test.ts`                                          |
| Refresh token          | 256-bit random, only SHA-256 stored (`sessions` collection). Cookie `ff_refresh`: `HttpOnly`, `Secure` in production, `SameSite=Lax`, `Path=/api/v1/auth`, absolute 30-day expiry. Rotated on every use with an atomic conditional update (one winner among concurrent requests)                           | `auth.integration.test.ts` › refresh token rotation       |
| Theft detection        | Presenting a previous token revokes the whole session family + audit `auth.refresh_token_reuse`. Exception: the immediately previous token within 10 s (two tabs refreshing) gets a 401 without revocation and without clearing the browser's newer cookie                                                 | same                                                      |
| CSRF                   | Cookie-authenticated endpoints (`/auth/refresh`, `/auth/logout`) need `SameSite=Lax` cookies and reject a foreign `Origin`. Everything else uses `Authorization: Bearer` (no ambient credentials)                                                                                                          | same                                                      |
| Email verification     | Single-use, SHA-256-hashed, 24 h token; only the newest link is valid. Login is allowed before verification; creating orgs, inviting and accepting invitations require it (`EMAIL_NOT_VERIFIED`)                                                                                                           | `auth.integration.test.ts`, `tenancy.integration.test.ts` |
| Password reset         | Single-use 30-min hashed token; reset revokes **all** sessions and marks the email verified (the link proved ownership)                                                                                                                                                                                    | `auth.integration.test.ts` › password reset               |
| Password change        | Requires the current password (unless the account has none yet); revokes all other sessions                                                                                                                                                                                                                | `auth.integration.test.ts` › change password              |
| Logout                 | `/auth/logout` revokes the current session; `/auth/logout-all` revokes every session                                                                                                                                                                                                                       | `auth.integration.test.ts` › logout                       |

## 3. OAuth (✅ Phase 3 for login; Phase 10 adds integration connections)

**Approach: Passport.js** (`passport`, `passport-google-oauth20`, `passport-github2`) with `session: false`. No express-session: the API stays stateless and uses the same JWT + refresh-cookie sessions as password login. One isolated `Passport` instance is built in `modules/auth/oauth.ts`; a provider is enabled only when both its client id and secret are configured (`GET /auth/oauth/providers` tells the UI which buttons to show).

- **State / CSRF:** a custom passport-oauth2 state store (`CookieStateStore`) puts a 256-bit `state` handle, the PKCE verifier and the app state (`intent`, `returnTo`, `linkUserId`) into a **signed** (`COOKIE_SECRET`), `HttpOnly`, `SameSite=Lax`, 10-minute cookie `ff_oauth` scoped to `/api/v1/auth/oauth`. The callback compares the handle timing-safely, checks provider and expiry, and deletes the cookie, so state is single-use. Missing, tampered, replayed or cross-provider state → `oauth_state_invalid`, and the provider is never contacted.
- **PKCE (S256)** for Google. GitHub uses `state` only.
- **Verified email only:** Google `email_verified`; GitHub primary email from `/user/emails` (`allRawEmails`) with its `verified` flag. Unverified → `oauth_email_unverified`, no account created.
- **Account linking policy (prevents takeover):**
  1. Known `(provider, providerUserId)` → sign in its owner.
  2. Unknown identity whose email matches an existing account → **refused** (`account_link_required`). Nothing is linked and no session is issued.
  3. Linking happens only from an authenticated session: `POST /auth/oauth/:provider/link` (Bearer) returns a start URL with a 5-minute link token (JWT, separate audience `flowforge-oauth-link`). The callback attaches the identity to that user. An identity already owned by someone else → `identity_in_use`.
  4. New user + identity + audit entry are created in one transaction.
- **Cancel / errors:** `error=access_denied` → `oauth_cancelled`; other provider errors and failed code exchange → `oauth_failed` (logged as a warning, never shown). Errors redirect to `{WEB_ORIGIN}/login?error=<code>` (or `/settings/account?error=` for linking).
- **No open redirect:** `returnTo` must be a same-site relative path (`safeReturnTo`), otherwise `/`.
- **Unlinking** is refused if it would remove the account's only sign-in method.
- Provider access tokens from login are **not stored** (login needs only the profile). Storing provider tokens for integrations is Phase 10 (encrypted).

### OAuth provider setup

Callback URL pattern: `{API_PUBLIC_URL}/api/v1/auth/oauth/{provider}/callback`. Locally `API_PUBLIC_URL=http://localhost:5173` (the Vite dev server proxies `/api` to the API), so:

- Google: `http://localhost:5173/api/v1/auth/oauth/google/callback`
- GitHub: `http://localhost:5173/api/v1/auth/oauth/github/callback`

**Google Cloud Console**

1. Open https://console.cloud.google.com/ and create or select a project (e.g. "FlowForge AI Dev").
2. **APIs & Services → OAuth consent screen** (labelled "Google Auth Platform" in newer consoles): choose **External**, set app name, user support email and developer contact email, then save.
3. **Data access / Scopes:** add `openid`, `.../auth/userinfo.email`, `.../auth/userinfo.profile`. These are non-sensitive, so no verification is needed.
4. **Audience / Test users:** while the app is in _Testing_, add the Google accounts allowed to sign in.
5. **APIs & Services → Credentials → Create credentials → OAuth client ID**, application type **Web application**.
6. **Authorized JavaScript origins:** `http://localhost:5173` (production: your https web origin).
7. **Authorized redirect URIs:** `http://localhost:5173/api/v1/auth/oauth/google/callback` (production: `https://<your-domain>/api/v1/auth/oauth/google/callback`). It must match `API_PUBLIC_URL` exactly, including scheme and port.
8. Create, then copy **Client ID** → `GOOGLE_CLIENT_ID` and **Client secret** → `GOOGLE_CLIENT_SECRET` in `.env`. Restart the API. The log line `oauth providers configured` should list `google`.

**GitHub OAuth App**

1. GitHub → **Settings → Developer settings → OAuth Apps → New OAuth App** (for an organization: Organization settings → Developer settings → OAuth Apps).
2. **Application name:** FlowForge AI (Dev). **Homepage URL:** `http://localhost:5173`.
3. **Authorization callback URL:** `http://localhost:5173/api/v1/auth/oauth/github/callback` (production: `https://<your-domain>/api/v1/auth/oauth/github/callback`). GitHub allows one callback URL per OAuth App, so create separate apps for dev and production.
4. Leave **Enable Device Flow** unchecked. Register the application.
5. Copy the **Client ID** → `GITHUB_CLIENT_ID`; **Generate a new client secret** → `GITHUB_CLIENT_SECRET` (shown once).
6. Scopes requested at runtime: `read:user`, `user:email` (needed to read the verified primary email).

**Credential handling:** client secrets live only in `.env` locally or Kubernetes Secrets in production. They are never committed, logged or sent to the browser. Rotate a secret by generating a new one in the provider console, updating the env and restarting; the old secret can then be deleted.

## 4. Authorization (RBAC)

Org roles: `admin`, `developer`, `viewer`. Enforced on the server (✅ Phase 3) by `requireOrgMember` then `requireRole(min)` (`middleware/tenant.ts`). Proven by `tenancy.integration.test.ts` › role-based access control. Phase 3 implements the rows for members, roles, invitations, workspaces and audit logs; the other rows are enforced as their features arrive.

Additional rules: any member may leave an org (`DELETE /members/:self`). An org must always keep ≥ 1 admin and ≥ 1 workspace; these invariants are checked inside transactions that also bump `organizations.membershipVersion`, so concurrent changes write-conflict instead of both committing (write skew). Verified by a concurrency test, which fails if the guard is removed.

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

Workflow rows are enforced since Phase 5. Additionally: viewers may call `validate` (read-only); **ownership** is accountability, not an access level, so any developer may edit, but only the owner or an admin may transfer it; rotating a webhook secret is admin-only, creating the endpoint is not. Proven by `workflows.integration.test.ts` › authorization.

The frontend hides controls by role for UX only; it is never the enforcement point.

## 5. Tenant isolation

- ✅ Org-scoped URL (`/orgs/:orgId/...`); `requireOrgMember` attaches `req.tenant = {orgId, role}`. Malformed id, unknown org and non-member all return the same 404.
- Services take `orgId` as an explicit argument and include it in **every** query filter (`findOne({_id, orgId})`), including updates and deletes. Non-member or wrong-org → 404.
- Referenced IDs inside bodies (agentId in a workflow node, integrationId in an HTTP node, workspaceId) are validated to belong to the same org. ✅ Phase 5: `workspaceId`, `ownerId`, and agent/integration ids through `WorkflowReferences`, which **fails closed**: until Phases 8 and 10 supply a resolver, no such reference can be published. Checked on publish and again on activation; drafts may hold an unknown id because they never run. The error does not reveal whether the id exists in another org.
- Workers read `orgId` from the job, then always load records with `{_id, orgId}`.
- MCP service tokens carry `orgId`; the MCP server only loads credentials for that org.
- Socket.IO room joins verify membership.
- Mandatory automated tests: for every resource type, user of org A gets 404 for org B's resource on read, update, delete, execute. ✅ Phase 3 covers orgs, workspaces, members, invitations and audit logs, including org B's ids used through org A's URL (`tenancy.integration.test.ts` › cross-tenant isolation). ✅ Phase 5 covers all 13 per-workflow routes (`workflows.integration.test.ts` › authorization).

## 6. Secrets & credential encryption

- No secret in git, images, frontend bundle or logs. `.env` is git-ignored; `.env.example` contains placeholders only.
- **⚠️ Current state (Phase 2):** `.gitignore` excludes `.env*` (except `.env.example`), keys, certificates and K8s secret manifests. The folder is still not a git repository. The root `.env` holds real keys, including ones that look like they belong to another project (Cloudinary, Upstash, Mailtrap, JWT secret), and its `MONGODB_URI` points to an Atlas cluster whose default database is `Pingora`. FlowForge must use its own database: Phase 3 was developed and tested **only** against the local Docker database, and the API still refuses to start with the current `.env` because the Phase 3 secrets are missing. Rotate any key that was ever shared.
- Phase 3 secrets: `JWT_ACCESS_SECRET`, `COOKIE_SECRET` (≥ 32 chars each, random, different per environment) and OAuth client secrets. Rotating `JWT_ACCESS_SECRET` invalidates outstanding access tokens (clients refresh). Rotating `COOKIE_SECRET` invalidates in-flight OAuth state cookies only.
- Integration credentials: AES-256-GCM, random 96-bit IV per value, auth tag stored, `keyId` stored to support key rotation (`CREDENTIALS_ENCRYPTION_KEYS` = JSON map of `keyId → base64 32-byte key`, `CREDENTIALS_ACTIVE_KEY_ID`). Re-encryption job on rotation.
- ✅ The cipher and key ring exist since Phase 5 (`server-core/credentials.ts`) and encrypt webhook signing secrets. Ciphertexts are bound to their record (GCM additional data), so one copied to another record does not decrypt. Both variables are now **required by the API**. To rotate: add a key, point `CREDENTIALS_ACTIVE_KEY_ID` at it, and keep the old key until its data is re-encrypted (no job exists yet). Losing a key loses the secrets encrypted with it. Proven by `credentials.test.ts`.
- Decryption allowed only in: MCP server (GitHub/Slack/Google tools), execution worker (custom-API auth for HTTP node, Slack notifications). Never in API responses.
- pino `redact` paths: `authorization`, `cookie`, `password`, `*.token`, `*.accessToken`, `*.refreshToken`, `*.secret`, `razorpay_signature`.
- Kubernetes: secrets via `Secret` objects (or external secret manager in cloud), never baked into images.

## 7. Input validation & API hardening

- Zod `.strict()` schemas on every body/query/params; unknown keys rejected.
- `helmet`, JSON body limit (1 MB; workflow webhooks 1 MB raw), CORS restricted to `WEB_ORIGIN` with credentials.
- ✅ Rate limiting (`express-rate-limit` + `rate-limit-redis`, shared across replicas, `draft-8` `RateLimit-*` headers, 429 `RATE_LIMITED` envelope). Phase 3 limits (`env.ts` `DEFAULT_RATE_LIMITS`):

  | Limiter   | Applies to                                                                          | Limit       |
  | --------- | ----------------------------------------------------------------------------------- | ----------- |
  | global    | every `/api/v1` request, per IP                                                     | 600 / min   |
  | auth      | register, verify-email (+resend), forgot/reset password, per IP                     | 20 / 15 min |
  | login     | login, per IP **and** email (one attacker cannot lock a victim out from everywhere) | 10 / 15 min |
  | refresh   | refresh, per IP                                                                     | 60 / min    |
  | oauth     | OAuth start and callback, per IP                                                    | 30 / min    |
  | webhook   | workflow webhook calls, per endpoint (Phase 7)                                      | 300 / min   |
  | execution | executions started by hand, per organization (Phase 7)                              | 120 / min   |

  `TRUST_PROXY` must equal the number of proxies in front of the API, or client IPs are wrong (too high allows `X-Forwarded-For` spoofing).

- Mongo injection: schemas reject objects where strings are expected; never pass user objects straight into query filters.
- ✅ Workflow definitions (Phase 5): strict schemas; limits on size, nodes, edges and nesting, checked iteratively before any recursive parser; `__proto__`/`constructor`/`prototype`, `$…` and NUL keys refused; templates are parsed as plain paths (no `eval`/`Function`). Full rules: `ARCHITECTURE.md` §6.
- ✅ HTTP nodes: the host must be literal, so a trigger payload cannot redirect a request; URLs with credentials, `localhost`, `.local`, `.internal`, IPv6 literals, non-public IPv4 addresses and alternative IPv4 spellings are refused at publish. This is **not** the SSRF guard (§8): DNS is not resolved here. Credential headers (`Authorization`, `Cookie`, `X-Api-Key`, …) are refused because definitions are readable by viewers; authentication comes from an integration. A secret under another header name cannot be detected, and an unfinished draft may still contain one.

## 8. Execution & AI safety

- **No shell, no arbitrary code** in any node or tool.
- ✅ **SSRF guard** for HTTP nodes (`workers/execution-worker/src/nodes/network.ts`): `http/https` only; the address check happens inside the socket's own DNS lookup, so the address checked is the address connected to (no DNS rebinding); private, loopback, link-local, metadata, shared and reserved ranges are refused for IPv4, IPv6 and embedded IPv4; every redirect is checked again (max 3, GET/HEAD only, custom headers dropped when the origin changes); timeout and 1 MB response limit. External MCP URLs must use the same guard (Phase 9). In production add an egress network policy as a second layer.
- ✅ **Tenant isolation in the engine:** every job carries `orgId` and every read and write of the worker filters by it; a job naming another organization does nothing. The worker's `/stats` covers all organizations and must stay internal.
- ✅ **Data in execution records:** resolved inputs, responses and webhook payloads are stored unredacted and are readable by every member, including viewers. `Set-Cookie` of responses and credential headers of webhooks are dropped, and payloads are never logged. Secrets belong in integrations (Phase 10), not in workflow inputs.
- ✅ **Values from outside are data:** templates found inside resolved values are not evaluated; header values with line breaks are refused.
- Agents have no DB access; only allowlisted MCP tools assigned in the agent config.
- Tools are classified `read` / `write` / `destructive`; `write`/`destructive` tools default to `requiresApproval: true`. Approval is enforced by the MCP server, not by the prompt.
- Prompt-injection posture: tool results are treated as untrusted data; the model cannot escalate its own permissions; service JWT limits callable tools.
- Model outputs validated (Zod/JSON Schema) before reaching downstream nodes.
- Limits: max steps, max tokens per run, timeout per node, monthly token quota per org.

## 9. Webhooks

| Source               | Verification                                                                                                                                                                                                                            | Replay/dup protection                                                                                                    |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| GitHub               | `X-Hub-Signature-256` HMAC-SHA256 (per-org webhook secret), timing-safe compare on raw body                                                                                                                                             | `processed_events(github, X-GitHub-Delivery)` unique                                                                     |
| Razorpay             | `X-Razorpay-Signature` HMAC-SHA256 with `RAZORPAY_WEBHOOK_SECRET`                                                                                                                                                                       | `processed_events(razorpay, event id)` unique                                                                            |
| Workflow webhooks ✅ | `sha256=HMAC(secret, timestamp + "." + delivery id + "." + raw body)`, timing-safe, ±5 min. The delivery id is signed, otherwise a captured request could be replayed under a new id. Query string and other headers are **not** signed | Unique `executions.{orgId, idempotencyKey}` with key `webhook:{workflowId}:{delivery id}`; kept as long as the execution |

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

✅ Phase 3 records (append-only `audit_logs`; no update/delete code paths; actor, IP, user agent, org, target and metadata): `user.registered` (password/google/github), `auth.register_existing_email`, `user.email_verified`, `auth.login_succeeded`, `auth.login_failed` (with the attempted email), `auth.logout`, `auth.logout_all`, `auth.refresh_token_reuse`, `auth.password_reset_requested`, `auth.password_reset`, `auth.password_changed`, `auth.password_set`, `auth.oauth_link_required`, `identity.linked`, `identity.unlinked`, `org.created`, `org.updated`, `workspace.created/updated/deleted`, `member.role_changed`, `member.removed`, `member.left`, `invitation.created/revoked/accepted`. Org admins read their org's entries via `GET /orgs/:orgId/audit-logs`.

✅ Phase 5 adds `workflow.created`, `workflow.updated`, `workflow.owner_changed`, `workflow.published`, `workflow.activated`, `workflow.deactivated`, `workflow.deleted`, `webhook.created`, `webhook.secret_rotated`. Draft saves are not audited (the editor autosaves).

✅ Phase 7 adds `execution.cancelled` and `approval.decided`. Who started an execution is stored on the execution itself.

Planned by later phases: integration connect/disconnect/rotate, MCP server register/remove, tool invocations (separate `tool_invocations`), payment verified/failed, coupon reserved/redeemed/released.

## 12. Known gaps / to verify in later phases

- No retention limit for executions and node runs yet, so personal data in payloads stays until deleted by hand.
- Email deliverability in production (SMTP provider not chosen; Mailpit for dev).
- Error tracking service (Phase 14 decision).
- Formal penetration testing is out of scope; Phase 14 performs an internal audit only.

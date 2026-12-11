# FlowForge AI — Implementation Log

> Chronological, newest at the bottom. Each entry: what was done, decisions, issues, what remains. Record only what actually happened.

---

## 2026-12-10 — Phase 01: Project intelligence and master planning

**Assigned to:** Claude Code
**Scope:** Documentation only. No application code written (by explicit user instruction and by phase definition).

### Repository state found

- Folder `FlowAi/` contained only `prompts.md` (15-phase build plan) and `.env`.
- Not a git repository.
- `.env` holds real AI provider keys (`GEMINI_API_KEY2`, `GOOGLE_API_KEY`, `GROQ_API_KEY`) and `PORT`. Values were not read or copied into any document.

### Work completed

Created the 10 required documents:
`PROJECT_BIBLE.md`, `ARCHITECTURE.md`, `IMPLEMENTATION_LOG.md`, `FILE_MAP.md`, `API_CONTRACTS.md`, `EVENT_CONTRACTS.md`, `DATABASE_SCHEMA.md`, `SECURITY.md`, `TESTING.md`, `DEPLOYMENT.md`.

### Key decisions (details in `ARCHITECTURE.md` §15)

1. Modular-monolith API + separately deployable execution worker, AI worker and MCP server (not full micro-services).
2. MongoDB as a replica set (transactions + change streams).
3. Transactional outbox + deterministic BullMQ jobIds + idempotent handlers + reconciler; designed for at-least-once delivery.
4. JWT access token (15 min, in memory) + rotating httpOnly refresh cookie with reuse detection.
5. Direct OAuth 2.0 (state + PKCE) using `jose`; no Passport. No silent email-based account linking.
6. Argon2id password hashing; AES-256-GCM credential encryption with key ring.
7. MCP server is the only holder of decrypted third-party tokens; AI worker talks to it with a scoped service JWT.
8. LLM providers: Gemini and Groq (keys already provisioned), behind a model allowlist.
9. Razorpay Orders API in test mode only; live keys rejected at startup; prices in integer paise.
10. `New10` guarded by a unique partial index `{userId, couponId}` where `active: true`, with reserve → redeem/release lifecycle.
11. Socket.IO hosted inside the API, fed by Redis pub/sub; REST remains authoritative.
12. Plans: Free / Pro ₹999 / Team ₹2,999 with limits in `PROJECT_BIBLE.md` §4 (initial values, adjustable in Phase 11).

### Tests

None executed — no code exists.

### Issues / risks found

- **Secrets hygiene:** `.env` with real keys exists in a non-git folder. A `.gitignore` excluding `.env*` must be created before `git init` (Phase 2). Rotate the keys if they were ever shared.
- `.env` line `GROQ_API_KEY =` has a space before `=`; may not parse as intended.
- `.env` uses `GEMINI_API_KEY2`; the planned variable is `GEMINI_API_KEY`. Also `GOOGLE_API_KEY` exists — Phase 2/8 must decide which name the Gemini client reads.
- Prompt 9 ("GitHub/Slack MCP integration") interpreted as FlowForge-hosted MCP tool servers for GitHub and Slack; external third-party MCP servers are an ADV feature.

### Follow-up (same day)

- Created `.gitignore` (secrets, dependencies, build output, test reports, logs, local DB data, caches, editor/OS files, Claude local settings). Verified `.env` is ignored.

### Remaining / next phase prerequisites (Phase 02)

- User review of these documents.
- `git init` (requires user approval).
- Node.js LTS + npm, Docker Desktop installed locally.
- Then: monorepo scaffold, shared packages, env validation, logging/error conventions, Compose with Mongo RS + Redis + Mailpit, health checks, README.

---

## 2026-12-10 — Phase 02: Architecture and repository foundation

**Assigned to:** Claude Code

### Work completed

- **Monorepo** with npm workspaces: `packages/shared`, `packages/server-core`, `services/api`, `workers/execution-worker`, `apps/web`.
- **Tooling:** shared strict `tsconfig.base.json`, per-package `tsconfig.json` (typecheck) + `tsconfig.build.json` (`tsc -b` project references), ESLint flat config, Prettier, EditorConfig, `.gitattributes`, Vitest with `unit` and `integration` projects.
- **`@flowforge/shared`:** error codes + error envelope schema, health/readiness schemas, `API_BASE_PATH`, `REQUEST_ID_HEADER`.
- **`@flowforge/server-core`:** Zod env validation, pino logger with redaction, `AppError`, MongoDB and Redis connection/ping helpers, readiness runner, graceful shutdown.
- **API:** Express 5 app factory (request ids + access logs, helmet, single-origin CORS, 1 MB JSON limit, `/healthz`, `/readyz`, 404, central error handler), entry point with fail-fast connections and graceful shutdown.
- **Execution worker:** process foundation (connections, `node:http` probe server, graceful shutdown). Queue consumers come in Phase 7.
- **Web:** Vite + React 19 + Tailwind v4 shell. A developer status page shows live API readiness through the Vite proxy (replaced in Phase 4).
- **Local infra:** `infra/docker/compose.dev.yml` with a MongoDB 8.0 single-node replica set (auto-initiated) and Redis 7.4 (AOF, `noeviction`), localhost-only ports.
- `.env.example`, `README.md`; all docs updated.

### Decisions

1. TypeScript **6.0.3**, not 7.0: `typescript-eslint` 8.75 supports `<6.1`.
2. Workspace packages export TS sources under the `development` condition; production uses `dist`. No path aliases, no dev build step.
3. AI worker and MCP server **not scaffolded** (they would be empty); created in Phases 8/9.
4. Dev MongoDB on host port **27018**: this machine runs a MongoDB Windows service (standalone) on 27017.
5. No Mailpit yet; it is added with email features in Phase 3.
6. `pino-http` and Express in workers rejected as unnecessary dependencies (see `ARCHITECTURE.md` §15).
7. Connections fail fast at startup (Kubernetes restarts the pod); after startup the drivers reconnect and `/readyz` reports outages.

### Issues found and fixed during the phase

- Mongo healthcheck initially never ran `rs.initiate` (`db.hello()` doesn't throw on an uninitiated node). Fixed by checking `rs.status()` first.
- `react-hooks/set-state-in-effect` lint error in `App.tsx`. Refactored to a refresh counter.

### `.env` changes

- **Appended** a block of local, non-secret variables (`NODE_ENV`, `LOG_LEVEL`, `MONGODB_URI`, `REDIS_URL`, `WEB_ORIGIN`, `EXECUTION_WORKER_HEALTH_PORT`). Existing lines untouched. A backup was taken first.
- While the phase was running, `.env` was **edited outside this session**: it now contains a second `PORT` (5001, which wins), a `MONGODB_URI` pointing to a MongoDB Atlas replica set whose default database is **`Pingora`**, and other keys that look like they come from another project (`JWT_SECRET`, Mailtrap, Cloudinary, Upstash, `ADMIN_EMAIL`), several written with spaces around `=` and a duplicate `NODE_ENV`. I left these as they are. Phase 2 code only sends `ping` to that database, so nothing was written.

### Tests

See `TESTING.md` §5: 24 unit tests passed, 3 integration tests passed against Docker MongoDB RS + Redis, plus typecheck, lint, format and build clean. Independent service start, the Redis outage/recovery and env-validation failure were checked manually. Graceful SIGTERM shutdown was **not** verified (Windows), so it is deferred to Phase 13 on Linux containers.

### Remaining / prerequisites for Phase 03

- **Decide the FlowForge database:** point `MONGODB_URI` at a dedicated database (e.g. `mongodb://localhost:27018/flowforge?directConnection=true`, or a `flowforge` database on Atlas) before any collections are created.
- Clean `.env`: no spaces around `=`, no duplicate keys, rename `GEMINI_API_KEY2` → `GEMINI_API_KEY` (before Phase 8).
- `git init` + first commit (needs user approval).
- Google Cloud and GitHub OAuth app credentials (Phase 3 documents the exact steps).
- Add Mailpit to `compose.dev.yml` for verification/reset emails.

---

## 2026-12-10 — Phase 03: Authentication, OAuth and multi-tenancy

**Assigned to:** Claude Code

### Work completed

- **Email/password:** registration (Argon2id, no account enumeration), login (timing-equalized, generic errors), email verification, resend, forgot/reset password (single-use, revokes all sessions), change password, logout, logout-all.
- **Sessions:** 15-minute HS256 access JWT + `ff_refresh` httpOnly cookie. The refresh token rotates on every use with an atomic swap, reuse of an old token revokes the family, and there is a 10 s grace for concurrent tabs. 30-day absolute lifetime.
- **OAuth (Passport.js, no server sessions):** Google (PKCE S256 + state) and GitHub (state). Signed-cookie state store, verified-email requirement, cancel/error handling, no-open-redirect `returnTo`. Account linking only from an authenticated session via a short-lived link token. An email collision is refused (`account_link_required`), never auto-linked. Transactional OAuth sign-up. Unlinking the last sign-in method is refused.
- **Multi-tenancy:** organizations (creator = admin + default workspace, in a transaction), workspaces CRUD, members (role change, removal, leave), invitations (7-day single-use link, verified matching email required), audit log listing with cursor pagination.
- **Authorization:** `requireAuth` → `requireOrgMember` (404 for non-members) → `requireRole` (403). Every service query is filtered by `orgId`. Last-admin and last-workspace invariants are protected against write skew by bumping `organizations.membershipVersion` inside the transaction.
- **Security:** Redis-backed rate limits (global, auth, login per IP+email, refresh, OAuth), signed and hardened cookies, CSRF origin check on cookie endpoints, single-origin CORS, strict Zod validation everywhere, audit log of 26 sensitive actions, `TRUST_PROXY` setting.
- **Shared contracts:** `roles.ts`, `common.ts`, `auth.ts`, `orgs.ts`; new error codes `INVALID_OR_EXPIRED_TOKEN`, `TOKEN_EXPIRED`, `EMAIL_NOT_VERIFIED`.
- **Models:** 9 Mongoose models in `server-core/src/models`.
- **Infra:** Mailpit added to `compose.dev.yml`. `.env.example` extended (placeholders only).
- **Docs:** exact Google Cloud Console and GitHub OAuth App setup in `SECURITY.md` §3. All other docs updated.

### Decisions

1. **Passport.js** with `session: false` and a custom signed-cookie state store (supports PKCE, keeps the API stateless). Hand-written OAuth was the Phase 1 plan; switched as recommended to the user before this phase. Only one approach is used.
2. Registration returns `202` for both new and existing emails (enumeration resistance). The consequence is that registering does not log you in.
3. Login is allowed before email verification. Org creation, inviting and accepting invitations require it.
4. Access tokens are stateless (≤ 15 min after revocation); revocation is enforced at refresh.
5. Emails are sent from the API process (fire-and-forget with error logging); they may move to the Phase 7 notifications queue.
6. Workspace slug is fixed at creation; renaming changes only the name.
7. Added `mongoose` as a direct API dependency (the API imports `Types` directly).

### Issues found and fixed during the phase

- An OAuth sign-up that crashed between "create user" and "create identity" would have left an account with no way to sign in. Both writes now happen in one transaction.
- Clearing the signed OAuth cookie wrote a signed empty value; `signed` is now set only when writing.
- A copied `.env.example` with `GOOGLE_CLIENT_ID=` (empty) failed validation; empty optional values are now treated as unset.
- Mongoose 9 deprecation of `{ new: true }` replaced with `returnDocument: 'after'`.
- Integration tests now read `TEST_MONGODB_URI`, not `MONGODB_URI`, so a shell with `.env` loaded cannot point tests at the Atlas database.

### Tests

49 unit and 54 integration tests passed. Typecheck, lint, format and build are clean. A mutation check confirmed the concurrency test fails without the write-conflict guard. A manual end-to-end run against the real API process used real SMTP to Mailpit (details in `TESTING.md` §5). **Not verified:** OAuth against real Google/GitHub (no credentials yet).

### Data safety

All Phase 3 runs used local Docker databases (`flowforge_test_*`, plus `flowforge_manual`, dropped afterwards). `.env` was **not modified** in this phase. With the current `.env` the API refuses to start (missing `JWT_ACCESS_SECRET`, `COOKIE_SECRET`, `API_PUBLIC_URL`), and its `MONGODB_URI` still points to the Atlas `Pingora` database.

### Remaining / prerequisites for Phase 04 (Codex: frontend)

- User: set `MONGODB_URI` to a FlowForge database, add `JWT_ACCESS_SECRET`, `COOKIE_SECRET`, `API_PUBLIC_URL=http://localhost:5173`, and optionally the OAuth credentials.
- Frontend must implement the web routes the API redirects to: `/auth/callback`, `/login?error=`, `/settings/account`, `/verify-email`, `/reset-password`, `/forgot-password`, `/invitations/accept` (`API_CONTRACTS.md` §2).
- SPA token handling: access token in memory, single-flight `POST /auth/refresh` (with `credentials: 'include'`) on load and on `TOKEN_EXPIRED`.
- Git: repository initialized by the user (commit `c19f7fc`, remote `origin`). Phase 3 changes are uncommitted, pending review; `.env` and `prompts.md` verified untracked.

## 2026-12-10 — Phase 04: Frontend foundation and dashboard shell

**Assigned to:** Codex
**Scope:** Replace the Phase 2 readiness screen with the first routed FlowForge web experience. Keep every account and organization action on the existing Phase 3 API and shared schemas.

### Work completed

- Added browser routes for the landing page, signup, login, OAuth callback, email verification, forgot/reset password, invitation acceptance, organization selection, dashboard, workflows, agents, integrations, execution history, usage/billing, organization settings and profile.
- Added protected routes with the existing refresh-cookie session model: access tokens stay in memory, refresh tokens remain httpOnly cookies, and authenticated requests refresh and retry after an expired access token. No hardcoded user or fake sign-in state is used.
- Connected registration, login, logout, password reset, email verification, Google/GitHub OAuth discovery and redirects, profile/password changes, identity linking, organization creation/selection, workspace CRUD creation, member listing, invitations and invitation revocation to implemented API routes.
- Added organization and workspace overview using live API responses. Workflow, agent, integration, execution and billing areas show their delivery phase and do not invent list records, usage or plan values while their APIs are unavailable.
- Added responsive desktop/mobile navigation, persistent light/dark theme selection, accessible form labels and button states, loading/error/success feedback, and reduced-motion handling.
- Added `react-router-dom` and Radix icons. Added the `@flowforge/shared/api` export so the web API client can import base constants without pulling all Zod contracts into the initial bundle.
- Updated `README.md`, `PROJECT_BIBLE.md`, `ARCHITECTURE.md`, `API_CONTRACTS.md` and `FILE_MAP.md`.

### Build and tests

- `npm run build -w @flowforge/web` — passed (TypeScript check and Vite production build).
- No tests were added or run.
- The production build splits route screens into separate chunks; the largest initial chunk is below the Vite 500 kB warning threshold.

### Unresolved scope

- Workflow, agent, execution, integration, billing and usage data remain unavailable until their planned API phases are implemented. Their pages intentionally show no fabricated data.
- OAuth against live Google/GitHub credentials and a full browser sign-in against a running API were not exercised in this phase.

**Recommended commit:** `feat(web): add routed SaaS frontend and auth flows`

## 2026-12-10 — Phase 05: Workflow domain and execution graph model

**Assigned to:** Claude Code
**Scope:** Workflow management backend. No execution engine (by instruction) and no frontend changes.

### Work completed

- **Definition format v1** (`packages/shared/src/workflows`): nine node types with config and output contracts, edges with named handles, versioned execution settings (timeout, concurrency, default retry), templates, limits, deterministic execution order, migrations between schema versions. Pinned by a committed JSON Schema.
- **Validation:** lenient for drafts, strict for anything publishable, with issues located by node, edge and field. The API adds cron and tenant-scoped reference checks, and repeats everything on activation.
- **API** (`modules/workflows`): CRUD, ownership transfer, drafts with optimistic concurrency, validate, publish, versions, activate/deactivate, schedule metadata with next run time, webhook endpoint and secret rotation. Nine new audit actions.
- **Snapshots:** immutable `workflow_versions`, enforced by model middleware.
- **Secrets:** AES-256-GCM credential cipher with key ring, used for webhook signing secrets.
- **Changed behaviour:** deleting a workspace that contains workflows now answers 409.

### Decisions

1. `expectedRevision` (integer) replaces the planned `expectedUpdatedAt`: timestamps collide within a millisecond and also change on activation. Publishing requires it too, so nobody publishes a colleague's unseen edit.
2. Publishing and activating are separate; publishing identical content returns the existing version.
3. Agent and integration references fail closed until Phases 8 and 10 exist. Drafts may contain them; publishing refuses.
4. Ownership does not restrict editing: the RBAC matrix stays authoritative (delete remains admin-only).
5. Added to the planned contract: `PATCH /:id`, `POST /:id/webhook` (the secret must be shown once at a defined moment), `settings` in the definition, `ownerId` and `isActive` filters.
6. The active-workflow plan limit is enforced now (limits from `PROJECT_BIBLE.md` §4), because retrofitting it would deactivate existing workflows.
7. The host of an HTTP node must be literal, and credential headers are refused.
8. New dependency: `cron-parser` (API only), the version BullMQ uses.

### Issues found and fixed during the phase

- The first key-generation command in `.env.example` relied on backticks and `$` and broke in bash and PowerShell. Replaced by a portable one; found by running the documented steps.
- Three documents were not Prettier-formatted since Phase 4 (`format:check` failed); formatted now.

### Tests

85 unit and 76 integration tests pass; both concurrency guards were confirmed by mutation. Details in `TESTING.md` §5.

### Required action

The API now also needs `CREDENTIALS_ENCRYPTION_KEYS` and `CREDENTIALS_ACTIVE_KEY_ID` (see `.env.example`). `.env` was **not modified**; it still lacks the Phase 3 secrets as well, and its `MONGODB_URI` should be pointed at a FlowForge database before the API is started with it.

### For the next phases

- **06 (editor):** reuse `validateWorkflow` and `NODE_CONTRACTS` from `@flowforge/shared`; send `revision` back as `expectedRevision` and handle 409. The workflows page in the web app is still a placeholder.
- **07 (engine):** see the hand-over note at the top of `EVENT_CONTRACTS.md`; run-time rules for templates, skipping and SSRF are in `ARCHITECTURE.md` §6.
- **08 / 10:** implement `WorkflowReferences`; decide whether agent configuration is pinned per execution.
- **11:** downgrading a plan must handle organizations above the new active-workflow limit.

**Recommended commit:** `feat(workflows): add workflow domain, validation, versioning and activation API`

## 2026-12-10 — Phase 06: Visual workflow builder

**Assigned to:** Codex
**Scope:** Build the React Flow editor on the Phase 05 workflow contracts. The backend remains the authority for validation, publishing, activation and execution.

### Work completed

- Added `@xyflow/react` to the web workspace and imported its stylesheet.
- Replaced the workflow placeholder with organization-scoped list, search and pagination; workflow creation requires a real workspace from the API.
- Added `/app/workflows/new` and `/app/workflows/:workflowId` routes under the existing auth and organization guards.
- Built a grouped node library and a controlled React Flow canvas with drag/drop, connection handles, movement, selection and deletion.
- Added configuration forms for manual, schedule and webhook triggers; HTTP requests; AI agents; conditions; delays; approvals; and outputs. HTTP auth is referenced by integration ID, with no credential field stored in workflow JSON.
- Connected webhook endpoint creation and display to the existing webhook API, with one-time secret reveal/copy and admin-only rotation.
- Added shared-contract conversion between React Flow state and `WorkflowDraft`. Saves retain node positions, IDs, connections, source handles, settings, retry/timeout values and per-node config; JSON editor fields block malformed JSON.
- Wired optimistic draft save using `expectedRevision`, API validation with node/edge issue reporting, publish, activate and deactivate. Added stale-revision recovery guidance and viewer read-only behavior.
- Added visual states for pending, running, completed, failed, skipped and waiting-for-approval nodes. No execution state is fabricated: the Phase 07 execution API is absent, so “Run now” remains disabled.
- Updated README, architecture and product status notes, workflow API notes, and the web file map.

### Verification

- `npm run build --workspace=@flowforge/web` — passed (TypeScript and Vite production build).
- No tests were added or run for this UI-only phase.

### Remaining boundary

Manual execution and real node-status updates require the Phase 07 execution API and event stream. AI-agent and integration validation also remains blocked until those domain APIs are implemented.

**Recommended commit:** `feat(web): add API-backed React Flow workflow builder`

## 2026-12-11 — Phase 07: Distributed execution engine

**Assigned to:** Claude Code
**Scope:** Asynchronous execution of published workflows. Backend only; no frontend changes.

### Work completed

- **Contracts:** job and outbox schemas (`shared/events.ts`), statuses, error codes and DTOs (`shared/executions.ts`), template resolution.
- **Persistence:** `executions`, `node_runs`, `approvals`, `outbox_events`.
- **Worker:** outbox relay, orchestration, node execution with leases and fencing, database-driven retries, dead letters, reconciler, schedules, graceful shutdown, `/stats`.
- **Nodes:** HTTP (with SSRF guard), condition, delay, approval, output.
- **API:** start, list, read, statistics, cancel, retry, approvals, signed workflow webhooks; two rate limits; two audit actions.

### Decisions and deviations from the plan

1. MongoDB is the only source of truth; jobs carry ids. Any job may be lost or delivered repeatedly.
2. The relay polls and is woken in-process; no change stream.
3. Node retries are scheduled in MongoDB, not by BullMQ. BullMQ attempts cover infrastructure errors only.
4. POST and PATCH are not repeated after an ambiguous failure unless the node sets the new field `idempotent: true`. The editor writes a retry policy on every HTTP node, so a policy alone is no consent to duplicates.
5. The reconciler runs on a timer in the worker; the planned `maintenance` queue does not exist.
6. `workflow.schedule_changed` replaces the planned activated/deactivated events: the handler reads the current state, so the order of events does not matter.
7. The webhook delivery id is part of the signature.
8. `/queues/stats` became `/executions/stats` per organization; global queue figures are on the worker's internal port.
9. `connectMongo()` waits for the indexes of all models, because unique indexes carry the guarantees.
10. New dependencies: `bullmq`, `ioredis`, `mongoose` in the worker.

### Tests

132 unit and 127 integration tests pass (three runs). Eight safeguards were confirmed by mutation. Details in `TESTING.md` §5.

### Required action

During this phase the `MONGODB_URI` in `.env` pointed to another project's remote database, and a running dev worker used it, so FlowForge collections and indexes were probably created there. The owner changed it to a dedicated `FlowForgeAi` database on 2026-12-11. Remaining: restart dev services started before the change, check the old database for FlowForge collections, and add `JWT_ACCESS_SECRET`, `COOKIE_SECRET`, `CREDENTIALS_ENCRYPTION_KEYS` and `CREDENTIALS_ACTIVE_KEY_ID` (see `.env.example`), without which the API does not start.

### Not implemented

- `ai.agent` nodes (Phase 8), integration credentials for HTTP nodes and Slack (Phases 9, 10).
- Realtime updates and the web app's "Run now" and execution screens (Phase 12).
- `execution_logs`, retention of executions, monthly quotas (Phase 11), concurrency limits per organization (only per workflow).

### For the next phases

- **08:** add the queue `ai-node-executions`, route `ai.agent` to it in the relay, reuse claim, lease and settle from `run-node.ts`; decide whether agent configuration is pinned per execution.
- **12:** poll `GET /executions/:id` or add Socket.IO; send a fresh `Idempotency-Key` per click and reuse it for network retries; offer `idempotent` in the HTTP node form.
- **13:** `terminationGracePeriodSeconds` ≥ 60 for the worker; keep its port internal; verify SIGTERM on Linux.

**Recommended commit:** `feat(engine): add distributed execution engine with outbox, retries and recovery`

### Review of the phase (2026-12-11)

The engine was checked against the assignment. Four defects were found, reproduced by tests and fixed:

1. **Execution stuck forever:** if a worker's clock was ahead, it stopped a node at the deadline while the worker advancing the execution still considered it in time. The execution then stayed in `waiting_approval` with no further check. It now ends with `EXECUTION_TIMEOUT`.
2. **Possible duplicate effect:** a POST was repeated after any 503, but proxies also send 503 after forwarding a request. It is now repeated only after a 503 with `Retry-After`, or with `idempotent: true`.
3. **Lost information:** a POST aborted in flight by cancellation or timeout left no trace that it may have been processed. The cancelled node now carries `OUTCOME_UNKNOWN`.
4. **Needless failure:** a POST that had not been sent when the shutdown grace period ended failed the execution. It is now handed to another worker.

Also added: a test for MongoDB failing while a result is stored. Totals: 132 unit and 131 integration tests.

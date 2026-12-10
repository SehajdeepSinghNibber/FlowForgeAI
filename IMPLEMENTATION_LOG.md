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

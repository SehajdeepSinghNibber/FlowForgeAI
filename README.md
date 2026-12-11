# FlowForge AI

Multi-tenant SaaS platform for building, running and monitoring AI-powered workflow automations.
Visual workflows, configurable AI agents, MCP tool integrations and a distributed, recoverable
execution engine.

> **Status: Phase 07 execution engine implemented.** Published workflows run on queue-driven workers,
> started by hand (API), webhook or schedule, with retries, crash recovery, cancellation and
> approvals. The web editor builds, publishes and activates workflows, but its "Run now" button and
> execution screens are not connected yet. Agents, integrations and billing do not exist yet. See
> `PROJECT_BIBLE.md` for scope and `IMPLEMENTATION_LOG.md` for progress.

## Repository layout

```
apps/web/                    React + Vite + Tailwind SPA
services/api/                Express REST API (Socket.IO gateway planned)
workers/execution-worker/    Queue-driven workflow execution (BullMQ)
packages/shared/             Isomorphic Zod schemas, types and API contracts
packages/server-core/        Node-only infra: env, logging, errors, MongoDB, Redis, readiness, shutdown
infra/docker/                Local development infrastructure (MongoDB replica set, Redis)
```

The AI worker (Phase 8) and MCP server (Phase 9) are added in their phases. Their boundaries are
described in `ARCHITECTURE.md`.

## Prerequisites

- Node.js ≥ 22.12 (developed on 26) and npm ≥ 10
- Docker Desktop (for local MongoDB and Redis)

## Local development setup

```bash
# 1. Install all workspaces
npm install

# 2. Configure environment
cp .env.example .env        # then edit values; never commit .env
#    Required: JWT_ACCESS_SECRET, COOKIE_SECRET and CREDENTIALS_ENCRYPTION_KEYS (commands in .env.example).
#    Optional: Google/GitHub OAuth credentials (setup steps in SECURITY.md section 3).

# 3. Start MongoDB (single-node replica set), Redis and Mailpit; waits until all are healthy
npm run infra:up

# 4. Start the services you need, each in its own terminal (each runs independently)
npm run dev:api                   # http://localhost:4000 (or $PORT)
npm run dev:execution-worker      # runs executions; probes and queue statistics on http://localhost:9101
npm run dev:web                   # http://localhost:5173 (proxies /api, /healthz, /readyz to the API)
```

Workflows only run while at least one execution worker is running. Executions started before that wait.

Open http://localhost:5173 to use the web app. Check `http://localhost:4000/readyz` for API and dependency readiness.

The web app uses browser routes for `/`, `/signup`, `/login`, `/forgot-password`, `/reset-password`,
`/verify-email`, `/auth/callback`, `/invitations/accept`, `/organizations`, and the protected `/app/*`
workspace. Workflow routes include `/app/workflows`, `/app/workflows/new`, and
`/app/workflows/:workflowId`. The workflow editor stores workflow definitions and visual positions;
backend validation, publishing, activation, and execution remain authoritative. Manual execution is
available through the API only (`API_CONTRACTS.md` §5) until the web app uses it. Other product modules remain read-only until their APIs ship.

All email (verification, password reset, invitations) lands in the Mailpit inbox at http://localhost:8025.

Stop the infrastructure with `npm run infra:down` (data is kept in Docker volumes).

### Ports

| Process                 | Port                  | Notes                                                  |
| ----------------------- | --------------------- | ------------------------------------------------------ |
| API                     | `PORT` (default 4000) |                                                        |
| Execution worker probes | 9101                  | `EXECUTION_WORKER_HEALTH_PORT`                         |
| Web (Vite)              | 5173                  | proxies to `http://localhost:$PORT`                    |
| MongoDB (Docker)        | 27018 → 27017         | 27018 avoids clashing with a locally installed MongoDB |
| Redis (Docker)          | 6379                  |                                                        |
| Mailpit SMTP / inbox    | 1025 / 8025           | local email catcher                                    |

All Docker ports are bound to `127.0.0.1` only.

### Environment variables

Every backend service validates its variables at startup with Zod and exits listing the invalid
names (never values). See `.env.example` and the full catalogue in `DEPLOYMENT.md` §4.

`.env` rules: one `KEY=value` per line, **no spaces around `=`**, and each key defined once. Node's
`--env-file` loader and Vite read the same file, and duplicate keys silently take the last value.

## Health checks

Every backend process exposes:

- `GET /healthz`: liveness. Always `200` while the process runs and never calls dependencies.
- `GET /readyz`: readiness. `200` when MongoDB and Redis respond to a ping within 2 s, otherwise
  `503` with the failing dependency named.

```bash
curl localhost:4000/readyz
# {"status":"ready","service":"api","checks":{"mongo":{"status":"up","latencyMs":3},"redis":{"status":"up","latencyMs":1}}}
```

## Scripts

| Command                    | What it does                                                     |
| -------------------------- | ---------------------------------------------------------------- |
| `npm run typecheck`        | `tsc --noEmit` in every workspace                                |
| `npm run lint`             | ESLint (flat config, typescript-eslint, react-hooks)             |
| `npm run format`           | Prettier write (`format:check` to verify)                        |
| `npm test`                 | Unit tests (Vitest), no infrastructure needed                    |
| `npm run test:integration` | Integration tests against `npm run infra:up` services            |
| `npm run build`            | `tsc -b` for backend packages, then `vite build` for the web app |
| `npm run infra:up/down`    | Start/stop local MongoDB + Redis                                 |

Production-style start after a build: `npm run start -w @flowforge/api` (same for the worker).

## Conventions

- **Boundaries:** deployables never import each other. They share code only through
  `@flowforge/shared` (isomorphic) and `@flowforge/server-core` (Node-only), and communicate over
  HTTP, BullMQ and MongoDB (`ARCHITECTURE.md` §5).
- **Workspace resolution:** packages export TypeScript sources under the `development` condition
  (used by `tsx`, Vite and Vitest) and compiled `dist/` otherwise, so there is no build step in dev.
- **Errors:** throw `AppError(code, message, { details })` from `@flowforge/server-core`. The API's
  error middleware turns every error into `{ error: { code, message, details?, requestId } }`.
  Unexpected errors become a generic 500 and are logged with their stack.
- **Logging:** pino JSON (pretty in development). Pass the object first and the message second, use
  `logger.child({...})` for context, and secrets are redacted by path. Every request gets an
  `x-request-id`.
- **Config:** each service owns a Zod env schema that extends `baseEnvSchema`.

## Documentation

| File                    | Purpose                                        |
| ----------------------- | ---------------------------------------------- |
| `PROJECT_BIBLE.md`      | Vision, features, plans, milestones            |
| `ARCHITECTURE.md`       | Services, boundaries, communication, decisions |
| `IMPLEMENTATION_LOG.md` | Chronological record of work                   |
| `FILE_MAP.md`           | What each file does and what it connects to    |
| `API_CONTRACTS.md`      | HTTP and Socket.IO contracts                   |
| `EVENT_CONTRACTS.md`    | Queues, jobs, outbox events                    |
| `DATABASE_SCHEMA.md`    | Collections and indexes                        |
| `SECURITY.md`           | Security model                                 |
| `TESTING.md`            | Test strategy and real results                 |
| `DEPLOYMENT.md`         | Environments, Docker, Kubernetes               |

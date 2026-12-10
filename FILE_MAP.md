# FlowForge AI — File Map

> Every important file: what it does, what it imports / talks to, and what depends on it. Update at the end of every phase. Planned files are listed separately and move to the existing sections only once they actually exist.
> Last updated: 2026-12-10 (Phase 02)

## Dependency direction (enforced)

```mermaid
graph LR
  web[apps/web] --> shared[packages/shared]
  api[services/api] --> shared
  api --> core[packages/server-core]
  ew[workers/execution-worker] --> core
  ew --> shared
  core --> shared
  web -. HTTP via Vite proxy .-> api
  api -. Mongoose / ioredis .-> infra[(MongoDB RS + Redis)]
  ew -. Mongoose / ioredis .-> infra
```

`shared` depends on nothing internal (only `zod`) and must stay browser-safe. `server-core` is Node-only. Deployables never import each other.

## Root configuration

| File                                  | Responsibility                                                                                                                                                            | Connects to                          | Depended on by                         |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ | -------------------------------------- |
| `package.json`                        | npm workspaces (`packages/*`, `services/*`, `workers/*`, `apps/*`), root dev tooling, all orchestration scripts (`dev:*`, `build`, `test`, `lint`, `infra:*`)             | every workspace `package.json`       | developers, CI                         |
| `package-lock.json`                   | Locked dependency tree for all workspaces                                                                                                                                 | —                                    | `npm ci`                               |
| `tsconfig.base.json`                  | Strict TS settings for Node packages: ES2023, `NodeNext`, `customConditions: ["development"]`, `verbatimModuleSyntax`, `noUncheckedIndexedAccess`                         | —                                    | every backend tsconfig                 |
| `eslint.config.js`                    | Flat ESLint config: `@eslint/js` + `typescript-eslint` recommended, `consistent-type-imports`, `no-console`, React hooks rules for `apps/web`, Prettier conflicts off     | all `.ts/.tsx`                       | `npm run lint`                         |
| `.prettierrc.json`, `.prettierignore` | Formatting rules (single quotes, trailing commas, width 100)                                                                                                              | —                                    | `npm run format`                       |
| `.editorconfig`, `.gitattributes`     | UTF-8, LF line endings, 2-space indent across editors and git                                                                                                             | —                                    | editors, git                           |
| `vitest.config.ts`                    | Two Vitest projects: `unit` (`src/**/*.test.ts`) and `integration` (`*.integration.test.ts`)                                                                              | all test files                       | `npm test`, `npm run test:integration` |
| `.env.example`                        | Placeholder-only template of every variable used so far                                                                                                                   | read by humans; mirrors env schemas  | setup                                  |
| `.env`                                | Local values (git-ignored). Loaded by `node/tsx --env-file-if-exists=../../.env` and read for `PORT` by `apps/web/vite.config.ts`                                         | api, execution-worker, web dev proxy | local dev only                         |
| `.gitignore`                          | Keeps private planning notes (`prompts.md`, `*.local.md`, `notes/`), secrets, dependencies, build output, test reports, logs, local data, caches, editor files out of git | —                                    | git                                    |
| `README.md`                           | Local setup, ports, scripts, conventions                                                                                                                                  | all docs                             | developers                             |
| `prompts.md`                          | Original 15-phase plan (input document). **Local only — git-ignored**                                                                                                     | —                                    | docs                                   |

## `packages/shared` — `@flowforge/shared` (isomorphic contracts)

`package.json` exports `src/index.ts` under the `development` condition and `dist/` otherwise. `tsconfig.build.json` emits `dist/` (composite, tests excluded).

| File                 | Responsibility                                                                                               | Imports         | Used by                                                                                                |
| -------------------- | ------------------------------------------------------------------------------------------------------------ | --------------- | ------------------------------------------------------------------------------------------------------ |
| `src/index.ts`       | Public barrel                                                                                                | the files below | everything importing `@flowforge/shared`                                                               |
| `src/errors.ts`      | `ERROR_CODES`, `ErrorCode`, `errorResponseSchema` (the `{error:{code,message,details?,requestId}}` envelope) | `zod`           | `server-core/errors.ts`, `api/middleware/error-handler.ts`, tests; web (Phase 4+)                      |
| `src/health.ts`      | `healthResponseSchema`, `readinessResponseSchema`, `DependencyCheck`                                         | `zod`           | `server-core/readiness.ts`, `api/routes/health.ts`, `execution-worker/health-server.ts`, `web/App.tsx` |
| `src/api.ts`         | `API_BASE_PATH = '/api/v1'`, `REQUEST_ID_HEADER`                                                             | —               | `api/middleware/request-context.ts`; API routers from Phase 3                                          |
| `src/errors.test.ts` | Schema tests                                                                                                 | vitest          | —                                                                                                      |

## `packages/server-core` — `@flowforge/server-core` (Node-only infrastructure)

| File                                  | Responsibility                                                                                                                         | Imports                         | Used by                                                         |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------- | --------------------------------------------------------------- |
| `src/index.ts`                        | Public barrel                                                                                                                          | the files below                 | api, execution-worker                                           |
| `src/env.ts`                          | `baseEnvSchema` (NODE_ENV, LOG_LEVEL, MONGODB_URI, REDIS_URL), `parseEnv()`, `EnvValidationError` (lists variable names, never values) | `zod`                           | `api/env.ts`, `execution-worker/env.ts`, both `main.ts`         |
| `src/logger.ts`                       | `createLogger({service, level, pretty})` pino factory with ISO timestamps and `REDACT_PATHS`                                           | `pino` (+ `pino-pretty` in dev) | both `main.ts`, api request context                             |
| `src/errors.ts`                       | `AppError(code, message, {details, cause})` with HTTP status derived from code                                                         | `@flowforge/shared` types       | `api/middleware/error-handler.ts`; all domain code from Phase 3 |
| `src/readiness.ts`                    | `ReadinessCheck` type, `runReadinessChecks()` (parallel, 2 s timeout each) → `ReadinessResponse`                                       | `@flowforge/shared` types       | `api/routes/health.ts`, `execution-worker/health-server.ts`     |
| `src/mongo.ts`                        | `connectMongo()` (fail-fast, connection event logging), `pingMongo()`, `disconnectMongo()` on the process-wide Mongoose connection     | `mongoose`, logger              | both `main.ts`; Mongoose models from Phase 3                    |
| `src/redis.ts`                        | `connectRedis()` (fail-fast, `maxRetriesPerRequest: null` for BullMQ, capped reconnect backoff), `pingRedis()`                         | `ioredis`, logger               | both `main.ts`; BullMQ from Phase 7                             |
| `src/shutdown.ts`                     | `registerShutdown()` — SIGTERM/SIGINT/uncaught errors → run cleanup once → exit, with hard timeout                                     | logger                          | both `main.ts`                                                  |
| `src/*.test.ts`                       | Unit tests: env, errors, readiness, logger redaction                                                                                   | vitest                          | —                                                               |
| `src/connections.integration.test.ts` | Real MongoDB + Redis: ping, multi-document transaction on the replica set, fail-fast on unreachable Redis                              | vitest, mongoose                | `npm run test:integration`                                      |

## `services/api` — `@flowforge/api`

| File                                | Responsibility                                                                                                                                                                                  | Imports                                                       | Used by / talks to                                     |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- | ------------------------------------------------------ |
| `src/main.ts`                       | Entry point: validate env → logger → connect MongoDB & Redis → `createApp` → listen on `PORT` → register graceful shutdown (close server, Mongo, Redis)                                         | `server-core`, `app.ts`, `env.ts`                             | started by `npm run dev:api` / `start`; MongoDB, Redis |
| `src/env.ts`                        | `apiEnvSchema` = base + `PORT` (default 4000) + `WEB_ORIGIN`                                                                                                                                    | `zod`, `server-core`                                          | `main.ts`                                              |
| `src/app.ts`                        | `createApp({logger, webOrigin, readinessChecks})`: request context → helmet → CORS (single origin, credentials) → JSON 1 MB → health routes → 404 → error handler. No I/O, so tests inject deps | middleware, routes, `express`, `helmet`, `cors`               | `main.ts`, `app.test.ts`                               |
| `src/middleware/request-context.ts` | Request id (reuses safe incoming `x-request-id`, else UUID), per-request child logger `req.log`, one access-log line per response (probes at debug level). Augments `Express.Request`           | `shared` (`REQUEST_ID_HEADER`), `server-core` types           | `app.ts`; every route uses `req.id` / `req.log`        |
| `src/middleware/error-handler.ts`   | `notFoundHandler`; `errorHandler` maps `AppError`, `ZodError` (→ `VALIDATION_FAILED`), body-parser errors (→ `BAD_REQUEST` / `PAYLOAD_TOO_LARGE`), anything else → generic 500                  | `shared` (`ErrorResponse`), `server-core` (`AppError`), `zod` | `app.ts`                                               |
| `src/routes/health.ts`              | `GET /healthz` (liveness), `GET /readyz` (200/503 from `runReadinessChecks`)                                                                                                                    | `shared`, `server-core`, `express`                            | `app.ts`; Kubernetes probes, web status page           |
| `src/app.test.ts`                   | Supertest: health/readiness, request ids, error envelope (404, bad JSON, 413, AppError vs hidden 500), helmet + CORS                                                                            | vitest, supertest                                             | —                                                      |

## `workers/execution-worker` — `@flowforge/execution-worker`

| File                        | Responsibility                                                                                                                      | Imports                                     | Used by / talks to           |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- | ---------------------------- |
| `src/main.ts`               | Entry point: validate env → connect MongoDB & Redis → start probe server → graceful shutdown. BullMQ consumers are added in Phase 7 | `server-core`, `env.ts`, `health-server.ts` | MongoDB, Redis               |
| `src/env.ts`                | `workerEnvSchema` = base + `EXECUTION_WORKER_HEALTH_PORT` (default 9101)                                                            | `zod`, `server-core`                        | `main.ts`                    |
| `src/health-server.ts`      | Dependency-free `node:http` server for `/healthz` and `/readyz` (same contracts as the API); 404 / 405 otherwise                    | `node:http`, `shared`, `server-core`        | `main.ts`; Kubernetes probes |
| `src/health-server.test.ts` | Liveness, 200/503 readiness, 404/405                                                                                                | vitest                                      | —                            |

## `apps/web` — `@flowforge/web`

| File             | Responsibility                                                                                                                                               | Imports                                             | Used by / talks to           |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------- | ---------------------------- |
| `vite.config.ts` | React + Tailwind plugins; dev server on 5173; proxies `/api`, `/healthz`, `/readyz` to `http://localhost:$PORT` (PORT read from root `.env`)                 | `vite`, `@vitejs/plugin-react`, `@tailwindcss/vite` | API (dev proxy)              |
| `tsconfig.json`  | Bundler resolution, DOM libs, `development` condition                                                                                                        | —                                                   | `npm run typecheck`, `build` |
| `index.html`     | SPA shell                                                                                                                                                    | `src/main.tsx`                                      | Vite                         |
| `src/main.tsx`   | Mounts `<App/>` in `StrictMode`                                                                                                                              | `App.tsx`, `index.css`                              | `index.html`                 |
| `src/index.css`  | Tailwind v4 entry                                                                                                                                            | `tailwindcss`                                       | `main.tsx`                   |
| `src/App.tsx`    | Phase 2 developer status page: fetches `/readyz`, validates with `readinessResponseSchema`, shows per-dependency status, refresh button. Replaced in Phase 4 | `@flowforge/shared`                                 | API `/readyz`                |

## `infra/docker`

| File              | Responsibility                                                                                                                                                                                    | Used by                                              |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| `compose.dev.yml` | MongoDB 8.0 single-node replica set `rs0` (healthcheck auto-runs `rs.initiate`, host port **27018**) and Redis 7.4 (AOF, `noeviction`, port 6379); both bound to 127.0.0.1, data in named volumes | `npm run infra:up` / `infra:down`, integration tests |

## Documentation

| File                    | Responsibility                                                 |
| ----------------------- | -------------------------------------------------------------- |
| `PROJECT_BIBLE.md`      | Vision, features (MVP/ADV), plans, milestones                  |
| `ARCHITECTURE.md`       | Deployables, boundaries, communication, flows, decision record |
| `IMPLEMENTATION_LOG.md` | Chronological work log                                         |
| `FILE_MAP.md`           | This file                                                      |
| `API_CONTRACTS.md`      | REST / Socket.IO / internal contracts                          |
| `EVENT_CONTRACTS.md`    | Queues, jobs, outbox, pub/sub                                  |
| `DATABASE_SCHEMA.md`    | Collections and indexes                                        |
| `SECURITY.md`           | Security model                                                 |
| `TESTING.md`            | Strategy and real results                                      |
| `DEPLOYMENT.md`         | Environments, containers, env catalogue                        |

## Planned (not yet created)

| Path                                                        | Will contain                                                                         | Phase  |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------ | ------ |
| `services/api/src/modules/*`                                | `routes.ts` + `service.ts` per domain (auth, orgs, workflows, executions, agents, …) | 3–11   |
| `packages/server-core/src/models/*`                         | Mongoose models per `DATABASE_SCHEMA.md`                                             | 3+     |
| `workers/ai-worker/`                                        | LangGraph runtime, MCP client, token accounting                                      | 8, 9   |
| `services/mcp-server/`                                      | MCP servers: flowforge, github, slack                                                | 9, 10  |
| `infra/docker/compose.test.yml`, `compose.yml`, Dockerfiles | Test stack, full stack, production images                                            | 7, 13  |
| `infra/k8s/`, `infra/observability/`                        | Kubernetes manifests, Prometheus/Grafana                                             | 13, 14 |
| `tests/e2e/`, `tests/load/`                                 | Playwright, k6                                                                       | 12, 14 |

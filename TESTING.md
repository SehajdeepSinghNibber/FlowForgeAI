# FlowForge AI — Testing

> Status: **Phase 02 — 24 unit tests and 3 integration tests exist and pass (see §5).** This file records the strategy and, from Phase 2 onward, the **actual** commands run and their **actual** results. Never record a result that was not executed.

## 1. Strategy

| Level             | Tool                                             | Scope                                                                                                                                                 | Infra needed                                                                               |
| ----------------- | ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Unit              | Vitest                                           | Pure logic: workflow validation, DAG ordering, condition evaluation, template resolution, pricing/discount math, encryption, RBAC matrix, Zod schemas | none                                                                                       |
| Integration       | Vitest + Supertest                               | API routes against real MongoDB replica set + Redis; workers against real BullMQ                                                                      | `npm run infra:up` (Mongo RS + Redis); a dedicated `compose.test.yml` arrives with Phase 7 |
| AI                | Vitest with LangChain fake chat models           | Graph routing, tool calls, structured output validation, approval interrupts, checkpoint resume                                                       | Mongo                                                                                      |
| AI (live, opt-in) | Vitest, tagged `live`                            | Real provider calls; skipped unless `GEMINI_API_KEY`/`GROQ_API_KEY` set and `RUN_LIVE_AI=1`                                                           | provider keys                                                                              |
| MCP               | Vitest + MCP SDK in-memory/HTTP transport        | Tool listing, permission filtering, arg validation, audit, approval gating; GitHub/Slack HTTP mocked at the network boundary                          | Mongo                                                                                      |
| E2E               | Playwright                                       | Critical user journeys in browser against Compose stack                                                                                               | full stack                                                                                 |
| Load              | k6                                               | API throughput, workflow submission, queue throughput, latency percentiles                                                                            | full stack                                                                                 |
| Fault             | scripted (Compose stop/kill) + integration tests | Redis interruption, worker crash, duplicate events, provider timeouts                                                                                 | full stack                                                                                 |

Rules: mock only at external boundaries (LLM providers, GitHub/Slack/Google APIs, Razorpay HTTP). Never mock MongoDB or our own modules in integration tests. Payment tests use Razorpay test-signature generation locally (HMAC with the test secret) — never real payments.

## 2. Mandatory test cases (by phase)

| Phase | Must cover                                                                                                                                                                                                                                                                                 |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 2     | Health/readiness endpoints; env validation failure exits                                                                                                                                                                                                                                   |
| 3     | Register/login/logout; refresh rotation + reuse detection; password reset single-use; email verification; OAuth callback: bad state, cancelled consent, existing identity, email collision → link required; cross-tenant 404 for every org route; RBAC 403s                                |
| 5     | Workflow schema validation (cycles, unreachable nodes, bad handles, foreign-org references); version immutability; optimistic concurrency                                                                                                                                                  |
| 7     | Duplicate job delivery; duplicate execution creation (idempotency key); retries with backoff; worker crash mid-node (stalled job); failed node → dead-letter; cancellation; reconciler recovery after Redis flush; outbox relay crash windows                                              |
| 8     | Mocked-model graph runs; tool call loop limit; structured output rejection; approval interrupt + resume from checkpoint; token accounting; timeout                                                                                                                                         |
| 9     | Tool permission filtering; token never in tool result/LLM context; destructive tool requires approval; audit rows                                                                                                                                                                          |
| 10    | GitHub signature valid/invalid; duplicate delivery; token refresh; expired credential → `expired` status; disconnect                                                                                                                                                                       |
| 11    | Successful test payment; invalid signature; failed payment releases coupon; duplicate webhook; coupon applied (exact 10%); coupon reuse rejected; **concurrent redemption (N parallel order requests → exactly 1 reservation)**; live key rejected at startup; client-sent amount rejected |
| 12    | Playwright journeys: signup → org → build workflow → run → live status → approval → logs; billing test checkout with New10                                                                                                                                                                 |
| 14    | k6 scenarios + fault scenarios with measured results                                                                                                                                                                                                                                       |

## 3. How to run

| Command                    | Scope                                                                                      | Needs              |
| -------------------------- | ------------------------------------------------------------------------------------------ | ------------------ |
| `npm test`                 | Vitest project `unit`: `{packages,services,workers}/*/src/**/*.test.ts` except integration | nothing            |
| `npm run test:integration` | Vitest project `integration`: `*.integration.test.ts`                                      | `npm run infra:up` |
| `npm run typecheck`        | `tsc --noEmit` in every workspace                                                          | nothing            |
| `npm run lint`             | ESLint                                                                                     | nothing            |

Integration tests use `MONGODB_URI` / `REDIS_URL` from the shell if set; otherwise they default to the local Docker services (`localhost:27018` database `flowforge_test`, `localhost:6379`). They do **not** read `.env`, so they never touch a remote database by accident.

Planned later: `npm run test:e2e` (Playwright, Phase 12), `k6 run tests/load/<scenario>.js` (Phase 14).

## Current test inventory

| File                                                       | Type        | Tests | Covers                                                                                                 |
| ---------------------------------------------------------- | ----------- | ----- | ------------------------------------------------------------------------------------------------------ |
| `packages/shared/src/errors.test.ts`                       | unit        | 3     | Error envelope and readiness schemas                                                                   |
| `packages/server-core/src/env.test.ts`                     | unit        | 2     | Defaults; every invalid variable listed by name, values never leaked                                   |
| `packages/server-core/src/errors.test.ts`                  | unit        | 2     | Code → HTTP status; details and cause kept                                                             |
| `packages/server-core/src/readiness.test.ts`               | unit        | 3     | Ready / not ready / hanging check times out                                                            |
| `packages/server-core/src/logger.test.ts`                  | unit        | 1     | Secret redaction at top level and nested                                                               |
| `services/api/src/app.test.ts`                             | unit (HTTP) | 10    | `/healthz`, `/readyz` 200/503, request ids, 404 / bad JSON / 413 / AppError / hidden 500, helmet, CORS |
| `workers/execution-worker/src/health-server.test.ts`       | unit (HTTP) | 3     | Liveness, readiness 200/503, 404/405                                                                   |
| `packages/server-core/src/connections.integration.test.ts` | integration | 3     | Real Mongo + Redis ping, multi-document transaction on replica set, Redis fail-fast                    |

## 4. Coverage

Not measured yet (no coverage provider installed). Target (not a claim): ≥ 80% lines on `packages/shared` and core services (workflow validation, execution engine, billing).

## 5. Results log

| Date       | Phase | Command                                                                                                     | Result                                                                                                  |
| ---------- | ----- | ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| 2026-12-10 | 01    | —                                                                                                           | No tests executed (documentation-only phase)                                                            |
| 2026-12-10 | 02    | `npm test`                                                                                                  | 7 files, **24 passed**, 0 failed (Vitest 5.1.2, Node 26.3.0, Windows 11)                                |
| 2026-12-10 | 02    | `npm run test:integration` (Docker: mongo:8.0 RS on 27018, redis:7.4)                                       | 1 file, **3 passed**, 0 failed                                                                          |
| 2026-12-10 | 02    | `npm run typecheck`, `npm run lint`, `prettier --check .`, `npm run build`                                  | all clean / succeeded                                                                                   |
| 2026-12-10 | 02    | Manual: `dev:api` + `dev:execution-worker` started independently; `curl /healthz`, `/readyz`, unknown route | 200 / 200 ready / 404 envelope with requestId                                                           |
| 2026-12-10 | 02    | Manual fault: `docker compose stop redis` then `start redis`                                                | both services `/readyz` → 503 naming redis (`not ready (reconnecting)`), then back to 200 automatically |
| 2026-12-10 | 02    | Manual: `dev:web`, `curl localhost:5173/readyz` through Vite proxy                                          | 200 ready                                                                                               |
| 2026-12-10 | 02    | Manual: API with invalid env (`MONGODB_URI=postgres://…`, `WEB_ORIGIN=not-a-url`)                           | exit code 1, lists `MONGODB_URI`, `REDIS_URL`, `WEB_ORIGIN`                                             |
| 2026-12-10 | 02    | **Not verified:** graceful SIGTERM shutdown                                                                 | Windows cannot deliver SIGTERM to Node; verify on Linux containers in Phase 13                          |

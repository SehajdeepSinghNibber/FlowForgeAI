# FlowForge AI — Deployment

> Status: **Phase 03:** Mailpit added; API env catalogue extended for auth. **Phase 02:** local development infrastructure (`infra/docker/compose.dev.yml`) implemented and verified. Phase 13 adds production images and Kubernetes manifests. Never record a deployment as working unless it was actually run.

## 1. Environments

| Env              | Purpose                     | How                                                                                   |
| ---------------- | --------------------------- | ------------------------------------------------------------------------------------- |
| local            | development                 | Node processes on host + `infra/docker/compose.dev.yml` (Mongo RS, Redis, Mailpit) ✅ |
| test             | automated integration tests | `infra/docker/compose.test.yml` (ephemeral)                                           |
| compose-full     | full stack demo             | `infra/docker/compose.yml` (all services + Prometheus/Grafana)                        |
| k8s-local        | Kubernetes rehearsal        | Minikube (or kind) + `infra/k8s/`                                                     |
| cloud (optional) | any managed Kubernetes      | same manifests via overlays; managed MongoDB Atlas / Redis optional                   |

No paid infrastructure is required for local development.

## 2. Containers (Phase 13)

| Image                        | Base                            | Notes                                                                                   |
| ---------------------------- | ------------------------------- | --------------------------------------------------------------------------------------- |
| `flowforge/web`              | node build → `nginx:alpine`     | static SPA, SPA fallback, non-root                                                      |
| `flowforge/api`              | `node:<LTS>-alpine` multi-stage | `npm ci --omit=dev`, non-root user, `tini`/`--init` for signals, HEALTHCHECK `/healthz` |
| `flowforge/execution-worker` | same pattern                    | health port `9101`                                                                      |
| `flowforge/ai-worker`        | same pattern                    | health port `9102`                                                                      |
| `flowforge/mcp-server`       | same pattern                    | internal only                                                                           |

MongoDB must run as a single-node replica set locally (`--replSet rs0` + init script) because transactions and change streams require it.

## 3. Kubernetes plan (Phase 13)

- Deployments for web, api, execution-worker, ai-worker, mcp-server; StatefulSets (local only) for MongoDB and Redis with PVCs.
- Services: `web`, `api` (exposed via Ingress); `mcp-server`, `mongo`, `redis` ClusterIP only.
- ConfigMap for non-secret config, Secret for credentials.
- Probes: liveness `/healthz`, readiness `/readyz`.
- Resource requests/limits on all pods.
- HPA: api on CPU; execution-worker and ai-worker on CPU by default; optional KEDA Redis-list scaler on BullMQ wait lists (`ff:<queue>:prioritized`, since jobs have priorities) for queue-depth scaling.
- RollingUpdate with `maxUnavailable: 0`; `terminationGracePeriodSeconds` ≥ worker job grace (at least 60 s for execution, 300 s for AI); `preStop` delay so readiness drops first.
- Execution state is in MongoDB, so restarting workers never loses persisted state; stalled jobs are re-delivered and the reconciler re-drives executions.

## 3a. Local infrastructure (✅ Phase 2)

```bash
npm run infra:up     # docker compose -f infra/docker/compose.dev.yml up -d --wait
npm run infra:down
```

| Service | Image                   | Host port                                             | Notes                                                                              |
| ------- | ----------------------- | ----------------------------------------------------- | ---------------------------------------------------------------------------------- |
| mongo   | `mongo:8.0`             | `127.0.0.1:27018→27017`                               | `--replSet rs0`; healthcheck runs `rs.initiate` on first boot; volume `mongo-data` |
| redis   | `redis:7.4-alpine`      | `127.0.0.1:6379`                                      | `--appendonly yes --maxmemory-policy noeviction`; volume `redis-data`              |
| mailpit | `axllent/mailpit:v1.27` | `127.0.0.1:1025` (SMTP), `127.0.0.1:8025` (web inbox) | catches all local email (Phase 3)                                                  |

Connection string for host processes: `mongodb://localhost:27018/flowforge?directConnection=true`.

## 4. Environment variables

Every deployable validates its own subset at startup with Zod (✅ = validated by code today). `.env.example` contains placeholders only. `.env` lines must be `KEY=value` with no spaces around `=` and no duplicate keys.

| Variable                                                                          | Used by                      | Description                                                                                                                                                                            |
| --------------------------------------------------------------------------------- | ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `NODE_ENV` ✅                                                                     | all                          | `development` \| `test` \| `production`                                                                                                                                                |
| `PORT` ✅                                                                         | api; web dev proxy target    | API HTTP port, default 4000                                                                                                                                                            |
| `EXECUTION_WORKER_HEALTH_PORT` ✅                                                 | execution-worker             | port of `/healthz`, `/readyz`, `/stats`; default 9101; keep it internal                                                                                                                |
| `QUEUE_PREFIX` ✅                                                                 | execution-worker             | prefix of queue keys in Redis, default `ff`. Workers that share a MongoDB database must share it; **environments that share a Redis must not**                                         |
| `ORCHESTRATION_CONCURRENCY`, `NODE_CONCURRENCY` ✅                                | execution-worker             | jobs at once per process, default 20 and 50                                                                                                                                            |
| `WORKER_SHUTDOWN_GRACE_MS` ✅                                                     | execution-worker             | time for running nodes on SIGTERM, default 45000; the orchestrator's grace period must be at least 15 s longer                                                                         |
| `LOG_LEVEL`                                                                       | all                          | pino level                                                                                                                                                                             |
| `MONGODB_URI` ✅                                                                  | api, workers, mcp            | must reach a replica set (local: `directConnection=true` to the RS on 27018; Atlas `mongodb+srv` is also a replica set)                                                                |
| `REDIS_URL`                                                                       | api, workers                 |                                                                                                                                                                                        |
| `WEB_ORIGIN` ✅                                                                   | api                          | exact web origin: CORS, CSRF origin check, post-OAuth redirects, email links; https in production                                                                                      |
| `API_PUBLIC_URL` ✅                                                               | api                          | public base URL of the API; OAuth callback URLs derive from it (locally `http://localhost:5173` through the Vite proxy); https in production                                           |
| `JWT_ACCESS_SECRET` ✅                                                            | api                          | ≥ 32 chars, random; signs access and link JWTs                                                                                                                                         |
| `COOKIE_SECRET` ✅                                                                | api                          | ≥ 32 chars, random; signs the OAuth state cookie                                                                                                                                       |
| `TRUST_PROXY` ✅                                                                  | api                          | number of proxies in front of the API (0 local, 1 behind ingress)                                                                                                                      |
| `RATE_LIMIT_ENABLED` ✅                                                           | api                          | default `true`; `false` only for local experiments                                                                                                                                     |
| `INTERNAL_SERVICE_JWT_SECRET`                                                     | api, ai-worker, mcp          | worker→MCP auth                                                                                                                                                                        |
| `CREDENTIALS_ENCRYPTION_KEYS`, `CREDENTIALS_ACTIVE_KEY_ID` ✅                     | api (workers, mcp later)     | required since Phase 5. AES-256-GCM key ring: JSON object of key id → 32 random bytes in base64, and the id used for new encryptions. Back it up: losing a key loses what it encrypted |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` ✅                                     | api                          | optional pair; enables Google login (setup: `SECURITY.md` §3); Drive integration in Phase 10                                                                                           |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` ✅                                     | api                          | optional pair; enables GitHub login (setup: `SECURITY.md` §3)                                                                                                                          |
| `GITHUB_APP_*` or `GITHUB_INTEGRATION_CLIENT_*`                                   | api, mcp                     | integration (decided Phase 10)                                                                                                                                                         |
| `SLACK_CLIENT_ID`, `SLACK_CLIENT_SECRET`, `SLACK_SIGNING_SECRET`                  | api, mcp                     | Phase 10                                                                                                                                                                               |
| `GEMINI_API_KEY`                                                                  | ai-worker                    | Gemini via LangChain (**current `.env` names it `GEMINI_API_KEY2` and also has `GOOGLE_API_KEY` — rename before Phase 8**)                                                             |
| `GROQ_API_KEY`                                                                    | ai-worker                    | Groq via LangChain (current `.env` writes `GROQ_API_KEY =`; Node's parser tolerates it, but remove the space for consistency)                                                          |
| `AI_MODEL_ALLOWLIST`                                                              | api, ai-worker               | JSON list of `{provider, name}`                                                                                                                                                        |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS`, `MAIL_FROM` ✅ | api (execution-worker later) | defaults target Mailpit (`localhost:1025`)                                                                                                                                             |
| `RAZORPAY_MODE`                                                                   | api                          | must be `test`                                                                                                                                                                         |
| `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`                                          | api                          | must start with `rzp_test_`                                                                                                                                                            |
| `RAZORPAY_WEBHOOK_SECRET`                                                         | api                          |                                                                                                                                                                                        |
| `MCP_SERVER_URL`                                                                  | ai-worker                    | internal URL of mcp-server                                                                                                                                                             |
| `OTEL_EXPORTER_OTLP_ENDPOINT`                                                     | all                          | Phase 14                                                                                                                                                                               |
| `AI_NODE_CONCURRENCY`                                                             | ai-worker                    | Phase 8                                                                                                                                                                                |

## 5. External provider setup (filled in when implemented)

- Google Cloud Console OAuth client — Phase 3 (login) / Phase 10 (Drive).
- GitHub OAuth App — Phase 3; GitHub integration + webhook secret — Phase 10.
- Slack app — Phase 10.
- Razorpay test-mode keys + webhook — Phase 11.

✅ Login providers (Google, GitHub): exact steps in `SECURITY.md` §3 "OAuth provider setup". Phase 10 adds integration apps (GitHub webhooks, Slack, Google Drive) and Phase 11 Razorpay.

## 6. CI/CD (Phase 13/14)

GitHub Actions: install → lint → typecheck → unit tests → integration tests (service containers: Mongo RS, Redis) → build images. Deployment to a cluster is manual/documented; no claim of automated production deploys.

## 7. Deployment status log

| Date       | Target                                                     | Result                                                                                              |
| ---------- | ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| 2026-12-10 | —                                                          | Nothing deployed (Phase 01 planning only)                                                           |
| 2026-12-10 | local Docker (`compose.dev.yml`)                           | mongo + redis healthy; replica set initiated; transactions verified by integration test             |
| 2026-12-10 | local Docker + API on host (Phase 3)                       | mailpit healthy; API delivered a real verification email over SMTP to Mailpit during the manual run |
| 2026-12-11 | local Docker, compiled API and 2 workers on host (Phase 7) | manual, webhook and scheduled executions completed; nothing deployed                                |

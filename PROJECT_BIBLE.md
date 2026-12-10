# FlowForge AI — Project Bible

> Single source of truth for FlowForge AI. Every Claude Code / Codex session must read this file, `ARCHITECTURE.md`, `IMPLEMENTATION_LOG.md` and `FILE_MAP.md` before changing anything.
>
> Status: **Phase 06 workflow builder implemented** (React Flow editor connected to workflow drafts, validation, publishing and activation APIs). The workflow execution engine and manual execution API are not implemented yet. Agent, execution-history, integration, billing and analytics APIs remain planned for their later phases.
> Last updated: 2026-12-10

---

## 1. Product vision

FlowForge AI is a **multi-tenant SaaS platform for building, running and monitoring AI-powered workflow automations**. Teams design workflows in a visual drag-and-drop editor, plug configurable AI agents into them, connect those agents to external tools through the Model Context Protocol (MCP), and run everything asynchronously on a distributed, recoverable execution engine.

Users and organizations can:

- Create AI agents (Agent Studio).
- Build visual workflows from drag-and-drop nodes.
- Connect agents to external tools through MCP.
- Execute workflows asynchronously (manual, scheduled, webhook-triggered).
- Schedule recurring workflows.
- Monitor executions in real time.
- Inspect node-level logs and outputs.
- Retry failed workflows and recover interrupted executions from persisted state.
- Manually approve sensitive AI actions (human-in-the-loop).
- Manage teams, roles and integrations.
- Track usage, token consumption and execution quotas.
- Subscribe to plans using **Razorpay in test mode only** (no real money ever moves).

### Problem statement

Teams want to automate work that mixes deterministic steps (HTTP calls, branching, waiting) with LLM reasoning (reviewing a PR, summarizing a document). Existing scripts are fragile: they lose state when a process dies, retry unsafely, leak credentials to models, and cannot be audited. FlowForge AI treats AI steps as first-class, auditable, recoverable workflow nodes with strict tenant isolation and human approval for dangerous actions.

### Non-goals

- Real payment processing (Razorpay **test mode only**, enforced in code).
- Arbitrary code / shell execution inside workflows or by agents.
- Letting agents access databases directly.
- A general-purpose public plugin marketplace.
- Claiming production readiness without verified operational evidence.

### Guiding principles

1. Backend is authoritative for validation, authorization, pricing and execution.
2. At-least-once delivery + idempotent processing; never assume exactly-once.
3. MongoDB is the source of truth for state; Redis/BullMQ is transport.
4. Secrets never reach the frontend or the LLM.
5. Build only what a phase requires; no speculative abstractions.
6. Never fabricate test, benchmark or deployment results.

---

## 2. Technology decisions (locked)

| Concern           | Choice                                                                                                                                                                 | Notes                                                         |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| Language          | TypeScript everywhere                                                                                                                                                  | Strict mode                                                   |
| Frontend          | React + Vite + Tailwind CSS                                                                                                                                            | `apps/web`                                                    |
| Workflow editor   | React Flow (`@xyflow/react`)                                                                                                                                           | Visualization/config only                                     |
| Backend           | Node.js + Express                                                                                                                                                      | `services/api`                                                |
| Database          | MongoDB + Mongoose                                                                                                                                                     | Must run as a **replica set** (transactions, change streams)  |
| Queue             | Redis + BullMQ                                                                                                                                                         | Transport only                                                |
| AI                | LangChain.js + LangGraph.js                                                                                                                                            | Providers via env credentials                                 |
| LLM providers     | Google Gemini, Groq (keys already present in `.env`)                                                                                                                   | Provider/model allowlist in config; others can be added later |
| MCP               | Official MCP TypeScript SDK (`@modelcontextprotocol/sdk`)                                                                                                              | Client + servers                                              |
| Real-time         | Socket.IO                                                                                                                                                              | Hosted in API, fed by Redis pub/sub                           |
| Validation        | Zod                                                                                                                                                                    | Shared FE/BE schemas in `packages/shared`                     |
| Auth              | Passport.js (`passport-google-oauth20`, `passport-github2`), `argon2` (Argon2id), `jose` (JWT), `cookie-parser`, `express-rate-limit` + `rate-limit-redis`, Nodemailer | Passport without server sessions (decided Phase 3)            |
| Email             | Nodemailer over SMTP; Mailpit locally                                                                                                                                  |                                                               |
| Logging           | pino (structured JSON)                                                                                                                                                 |                                                               |
| Metrics / tracing | prom-client, OpenTelemetry → Prometheus / Grafana (+ Tempo for traces)                                                                                                 | Phase 14                                                      |
| Payments          | Razorpay **test mode**                                                                                                                                                 | Live keys rejected at startup                                 |
| Tests             | Vitest, Supertest, Playwright, k6                                                                                                                                      |                                                               |
| Packaging         | npm workspaces monorepo                                                                                                                                                |                                                               |
| Containers        | Docker, Docker Compose, Kubernetes (Minikube locally)                                                                                                                  |                                                               |

Any deviation requires updating `ARCHITECTURE.md` with a justification.

---

## 3. Feature catalogue

Legend — **MVP**: required for a coherent demoable product. **ADV**: advanced / hardening; planned and in scope, built after MVP slices work. Phase numbers refer to section 6.

### 3.1 Authentication and account management (Phase 3, UI in 4/12)

| Feature                                                                                    | Tier |
| ------------------------------------------------------------------------------------------ | ---- |
| Email/password registration and login (Argon2id)                                           | MVP  |
| Google OAuth 2.0 (authorization code + PKCE + state)                                       | MVP  |
| GitHub OAuth                                                                               | MVP  |
| Safe account linking (explicit, authenticated linking only — no silent email-based merge)  | MVP  |
| JWT access token (15 min) + rotating refresh token in httpOnly cookie with reuse detection | MVP  |
| Logout (single session) and logout-all                                                     | MVP  |
| Password reset (single-use, hashed, expiring token)                                        | MVP  |
| Email verification                                                                         | MVP  |
| User profile                                                                               | MVP  |
| Organization membership + RBAC                                                             | MVP  |

### 3.2 Multi-tenant SaaS (Phase 3)

| Feature                                               | Tier |
| ----------------------------------------------------- | ---- |
| Organization creation (creator becomes `admin`)       | MVP  |
| Multiple workspaces per organization                  | MVP  |
| Member invitations (email token, role preset)         | MVP  |
| Roles: `admin`, `developer`, `viewer`                 | MVP  |
| Tenant isolation enforced in middleware + every query | MVP  |
| Organization-specific integrations                    | MVP  |
| Organization-specific usage limits (from plan)        | MVP  |

### 3.3 Workflow builder (Phases 5, 6)

| Feature                                                                                                                                  | Tier |
| ---------------------------------------------------------------------------------------------------------------------------------------- | ---- |
| Visual drag-and-drop editor (React Flow)                                                                                                 | MVP  |
| Node/edge JSON representation (`schemaVersion: 1`)                                                                                       | MVP  |
| Save / edit drafts                                                                                                                       | MVP  |
| Activate / deactivate                                                                                                                    | MVP  |
| Immutable published versions                                                                                                             | MVP  |
| Server-side validation (DAG, types, config, permissions)                                                                                 | MVP  |
| Manual execution                                                                                                                         | MVP  |
| Scheduled execution (cron)                                                                                                               | MVP  |
| Webhook triggers (HMAC-verified)                                                                                                         | MVP  |
| Node types: manual trigger, schedule trigger, webhook trigger, HTTP request, AI agent, conditional branch, delay, human approval, output | MVP  |

### 3.4 Agent Studio (Phase 8)

| Feature                                                            | Tier |
| ------------------------------------------------------------------ | ---- |
| Create / edit agents                                               | MVP  |
| System instructions                                                | MVP  |
| Model selection from allowlist                                     | MVP  |
| Temperature, max tokens                                            | MVP  |
| Tool assignment (allowlisted MCP tools)                            | MVP  |
| Memory configuration (none / execution-scoped / persistent thread) | ADV  |
| Permissions (which tools need approval)                            | MVP  |
| Execution limits (max steps, max tokens, timeout)                  | MVP  |

### 3.5 Execution engine (Phase 7)

| Feature                                                    | Tier |
| ---------------------------------------------------------- | ---- |
| Async execution via Redis + BullMQ                         | MVP  |
| Independent worker processes                               | MVP  |
| Retry policies with exponential backoff                    | MVP  |
| Job prioritization (by plan / trigger type)                | ADV  |
| Idempotency keys + deterministic job IDs                   | MVP  |
| Cancellation                                               | MVP  |
| Execution history                                          | MVP  |
| Node-level status and logs                                 | MVP  |
| Failure handling and dead-letter queue                     | MVP  |
| State persistence + checkpoint-based recovery (reconciler) | MVP  |
| Transactional outbox for DB→queue consistency              | MVP  |
| Concurrency limits per org                                 | ADV  |

### 3.6 AI orchestration (Phase 8)

| Feature                                              | Tier           |
| ---------------------------------------------------- | -------------- |
| LangChain model + tool integrations                  | MVP            |
| LangGraph stateful runtime with MongoDB checkpointer | MVP            |
| Sequential execution, conditional routing            | MVP            |
| Tool calling, structured (Zod-validated) output      | MVP            |
| Multi-agent handoffs                                 | ADV            |
| Human approval interrupts                            | MVP            |
| Error recovery, timeouts, token tracking             | MVP            |
| Execution tracing                                    | ADV (Phase 14) |
| Example: GitHub Pull Request Review workflow         | MVP            |

### 3.7 MCP integration (Phase 9)

| Feature                                                             | Tier |
| ------------------------------------------------------------------- | ---- |
| MCP client (discovery, schemas, execution, lifecycle)               | MVP  |
| FlowForge internal MCP server                                       | MVP  |
| GitHub MCP tools, Slack MCP tools (hosted by FlowForge MCP service) | MVP  |
| External MCP server connections (admin-registered, allowlisted)     | ADV  |
| Per-org connection permissions + credential isolation               | MVP  |
| Tool execution auditing                                             | MVP  |

### 3.8 Integration Hub (Phase 10)

| Feature                                                              | Tier |
| -------------------------------------------------------------------- | ---- |
| GitHub OAuth app connection + webhooks (PR, push)                    | MVP  |
| Slack connection (messages, notifications, execution reports)        | MVP  |
| Google Drive document retrieval                                      | ADV  |
| Custom API integration (stored encrypted headers/auth for HTTP node) | MVP  |
| Generic inbound webhooks                                             | MVP  |
| Token refresh, rotation, reauthorization, disconnect                 | MVP  |

### 3.9 Billing and payments (Phase 11)

| Feature                                                                 | Tier |
| ----------------------------------------------------------------------- | ---- |
| Plans: Free, Pro, Team (limits defined in section 4)                    | MVP  |
| Usage tracking (executions, tokens) and quota enforcement               | MVP  |
| Razorpay **test-mode** order → checkout → server signature verification | MVP  |
| Razorpay webhook verification (independent signature check, dedupe)     | MVP  |
| Subscription status, payment history                                    | MVP  |
| Coupon management + `New10`                                             | MVP  |

**`New10` rules (non-negotiable):** exactly 10% off; eligible paid plans only; one successful redemption per user account; enforced on backend; atomic reservation protected by a unique partial index; abandoned/failed payments release the reservation; eligibility re-checked at order creation; price and discount computed server-side in integer paise; auditable redemption record; no second redemption from any device, session or concurrent request.

**No real payments.** Live keys (`rzp_live_*`) are rejected at startup; all checkout UI is labelled "Test mode — no real money is transferred".

### 3.10 Analytics (Phase 12, data from 7/8/11)

Execution counts, success/failure rates, execution duration, token consumption, quota usage, agent performance, historical data — all computed from real execution records. MVP.

### 3.11 Infrastructure (Phases 2, 13)

Docker, Docker Compose, Kubernetes, independent deployments, horizontal scaling (AI workers independent of API), health + readiness checks, resource limits, CI/CD (GitHub Actions), environment management. MVP for Compose + K8s manifests; queue-based autoscaling (KEDA) is ADV/optional.

### 3.12 Observability (Phase 14)

Structured logging (MVP from Phase 2), OpenTelemetry, Prometheus, Grafana, distributed tracing, queue monitoring, error tracking (ADV).

### 3.13 Security (all phases; see `SECURITY.md`)

OAuth security, tenant isolation, RBAC, rate limiting, credential encryption (AES-256-GCM), input validation, audit logs, webhook signature verification, MCP tool authorization, human approval for dangerous operations.

---

## 4. Plans (initial values — adjustable in Phase 11, documented here when changed)

Currency: INR, stored as integer **paise**.

| Plan | Price / month          | Active workflows | Executions / month | AI tokens / month | Agents | Integrations |
| ---- | ---------------------- | ---------------- | ------------------ | ----------------- | ------ | ------------ |
| Free | 0                      | 3                | 500                | 100,000           | 2      | 2            |
| Pro  | ₹999 (99,900 paise)    | 25               | 10,000             | 2,000,000         | 15     | 10           |
| Team | ₹2,999 (299,900 paise) | 100              | 50,000             | 10,000,000        | 50     | 30           |

A subscription is per **organization**; a coupon redemption is per **user account** (the paying user).
Billing model: one Razorpay _order_ per 30-day period (not the Razorpay Subscriptions API) — simpler and fully testable in test mode.

---

## 5. Domain glossary

| Term               | Meaning                                                                              |
| ------------------ | ------------------------------------------------------------------------------------ |
| Organization (org) | Tenant boundary. Owns members, subscription, integrations, usage.                    |
| Workspace          | Sub-grouping inside an org for workflows and agents.                                 |
| Membership         | User ↔ org link carrying a role.                                                     |
| Workflow           | Editable draft definition (nodes + edges).                                           |
| Workflow version   | Immutable snapshot published from a draft; executions always pin one.                |
| Execution          | One run of a workflow version.                                                       |
| Node run           | One attempt-tracked run of a node within an execution.                               |
| Agent              | Configured LLM persona: model, instructions, tools, limits.                          |
| Integration        | Org-scoped connection to an external provider (encrypted credentials).               |
| Approval           | Pending human decision blocking a node or tool call.                                 |
| Outbox event       | DB row written in the same transaction as a state change, later published to BullMQ. |

---

## 6. Development milestones and phase dependencies

| #   | Phase                                     | Owner               | Depends on | Outcome                                                                                                                               |
| --- | ----------------------------------------- | ------------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| 01  | Project intelligence & master planning    | Claude Code         | —          | All 10 docs (this phase)                                                                                                              |
| 02  | Architecture & repository foundation      | Claude Code         | 01         | npm-workspace monorepo, shared packages, Compose (Mongo RS + Redis), health checks                                                    |
| 03  | Auth, OAuth & multi-tenancy               | Claude Code         | 02         | Identity, orgs, workspaces, RBAC, tenant middleware                                                                                   |
| 04  | Frontend foundation & dashboard shell     | Codex               | 03         | ✅ Responsive routed SaaS UI wired to real authentication, profile and organization APIs                                              |
| 05  | Workflow domain & graph model             | Claude Code         | 03         | ✅ Workflow CRUD, JSON schema, validation, versions, activation                                                                       |
| 06  | Visual workflow builder                   | Codex               | 04, 05     | ✅ Responsive React Flow editor connected to workflow APIs; node configuration, draft persistence, validation, publish and activation |
| 07  | Redis/BullMQ distributed execution engine | Claude Code         | 05         | Queues, workers, outbox, retries, recovery                                                                                            |
| 08  | Agent Studio, LangChain, LangGraph        | Claude Code         | 07         | Agents, AI node runtime, PR-review example                                                                                            |
| 09  | MCP server & integration hub              | Claude Code         | 08         | MCP client/servers, tool auth/audit                                                                                                   |
| 10  | OAuth integrations & external APIs        | Claude Code         | 03, 09     | GitHub/Slack/Google connections, GitHub webhooks                                                                                      |
| 11  | Billing, Razorpay test mode, coupons      | Claude Code         | 03, 07     | Plans, quotas, test checkout, `New10`                                                                                                 |
| 12  | Frontend integration                      | Codex               | 06–11      | Every module wired, Socket.IO live updates                                                                                            |
| 13  | Docker & Kubernetes                       | Claude Code         | 12         | Production images, Compose, K8s manifests                                                                                             |
| 14  | Testing, observability, reliability       | Claude Code         | 13         | Audit, OTel, Prometheus/Grafana, k6, fault tests                                                                                      |
| 15  | Final audit & portfolio readiness         | Claude Code + Codex | 14         | README, diagrams, benchmark report, handover                                                                                          |

```mermaid
graph LR
  P01-->P02-->P03
  P03-->P04
  P03-->P05
  P04-->P06
  P05-->P06
  P05-->P07-->P08-->P09
  P03-->P10
  P09-->P10
  P03-->P11
  P07-->P11
  P06-->P12
  P10-->P12
  P11-->P12
  P12-->P13-->P14-->P15
```

### MVP slice (minimum coherent demo)

Register/login (email + one OAuth) → create org → build workflow (manual trigger → HTTP → AI agent → approval → output) → run it → watch live node status → inspect logs → retry a failure → see usage → upgrade with Razorpay test checkout + `New10`.

### Advanced (after MVP slice is verified)

Multi-agent handoffs, persistent agent memory, external MCP servers, Google Drive, job prioritization, KEDA autoscaling, distributed tracing dashboards, error tracking.

---

## 7. Working agreement for every phase

Each phase must end with the mandatory completion report (files changed, explanations, connections, features, **actually executed** tests and results, unresolved issues, recommended commit message) and updates to `FILE_MAP.md`, `IMPLEMENTATION_LOG.md` and any affected document. Never assume a previous phase is correct because the docs say so — verify the code.

## 8. Documentation index

| File                    | Responsibility                                                |
| ----------------------- | ------------------------------------------------------------- |
| `PROJECT_BIBLE.md`      | Vision, features, scope, milestones (this file)               |
| `ARCHITECTURE.md`       | Services, boundaries, data ownership, communication, diagrams |
| `IMPLEMENTATION_LOG.md` | Chronological work log, decisions, issues                     |
| `FILE_MAP.md`           | File responsibilities and connections                         |
| `API_CONTRACTS.md`      | HTTP + Socket.IO contracts                                    |
| `EVENT_CONTRACTS.md`    | BullMQ queues/jobs, outbox events, pub/sub channels           |
| `DATABASE_SCHEMA.md`    | Collections, indexes, ownership                               |
| `SECURITY.md`           | Auth, RBAC, OAuth, secrets, tenancy, payments                 |
| `TESTING.md`            | Strategy and real results                                     |
| `DEPLOYMENT.md`         | Docker, K8s, environment variables                            |
| `prompts.md`            | Original 15-phase build plan (input, not maintained)          |

# FlowForge — Distributed Workflow Orchestration

> Define the workflow. FlowForge handles its execution, coordination, and
> recovery.

FlowForge is developer infrastructure for coordinating complete, multi-step
background workflows. Teams define dependency graphs of tasks, publish
immutable versions, and let the scheduler and workers handle readiness,
parallel execution, retries, approvals, and recovery. It is not just a job
queue, cron manager, or no-code automation builder.

The backend is a NestJS/TypeScript application backed by PostgreSQL (Prisma) and
Redis/BullMQ. It runs as three separately deployable processes:

- **API** — authentication, organizations, workflow definitions, execution
  creation, controls, approvals, inspection, health, metrics, and Swagger/OpenAPI.
- **Scheduler** — initializes executions, evaluates dependencies and branches,
  promotes due retries, publishes transactional outbox rows to BullMQ, and
  recovers expired leases.
- **Worker** — consumes BullMQ jobs, claims tasks with fencing-checked PostgreSQL
  leases, runs registered task handlers, renews heartbeats, and persists results.

PostgreSQL is the authority for workflow state and coordination. Redis/BullMQ is
at-least-once transport only; duplicate or delayed jobs cannot override database
leases, fencing tokens, or terminal state.

## Architecture

```mermaid
flowchart LR
  Browser[Browser or API client] -->|HttpOnly cookies, JSON| API[API process<br/>:3000]
  API -->|Prisma| DB[(PostgreSQL)]
  API -->|transactional outbox| DB
  API -->|health / metrics| ProbeAPI["/health*, /metrics"]
  API -.->|optional expose| Docs["/docs, /docs-json"]

  Scheduler[Scheduler process<br/>health :3031] -->|locks, reconciliation, outbox| DB
  Scheduler -->|publish task jobs| Redis[(Redis / BullMQ)]
  Scheduler -->|health / metrics| ProbeSched["/health*, /metrics"]

  Worker[Worker process<br/>health :3032] -->|consume task jobs| Redis
  Worker -->|claims, leases, heartbeats, results| DB
  Worker -->|health / metrics| ProbeWorker["/health*, /metrics"]

  API -->|auth, org, workflow, execution, inspection| DB
```

### Execution flow

```mermaid
sequenceDiagram
  participant C as Client
  participant A as API
  participant P as PostgreSQL
  participant S as Scheduler
  participant R as Redis/BullMQ
  participant W as Worker

  C->>A: POST .../executions
  A->>P: Lock workflow, select latest PUBLISHED version, create execution + BLOCKED tasks + outbox
  S->>P: Reconcile PENDING execution, release ready tasks, write dispatch outbox
  S->>R: Publish task.execution.dispatch with stable jobId
  W->>P: Claim QUEUED task (lease + fencing token + attempt)
  W->>W: Run registered handler with context/idempotency key
  W->>P: Renew lease/heartbeat while running; persist result or failure
  S->>P: Release dependents, schedule retries from PostgreSQL time, aggregate terminal workflow status
  C->>A: Poll execution, approvals, events, summary, tasks, branches
```

## Repository layout

```text
.
├── README.md                  Product overview and quick start (this file)
├── backend/
│   ├── README.md              Complete backend developer guide
│   ├── README.Docker.md       Docker build/compose instructions
│   ├── .env.example           Sanitized configuration reference
│   ├── compose.yaml           PostgreSQL and Redis services
│   ├── Dockerfile             Multi-stage production image
│   ├── prisma/                Schema, migrations, manual seed, recovery script
│   ├── postman/               Postman collection generator and collection
│   ├── test-data/             Manual seed output/Postman environment docs
│   ├── src/                   API, scheduler, worker, OpenAPI, observability
│   ├── test/                  E2E suites and fixtures
│   └── benchmarks/            Phase 9 local benchmark harness
└── frontend/                  Frontend product brief (implementation not yet present)
```

## Quick start

Prerequisites: Node.js 26.x, PostgreSQL 16, Redis, and optionally Docker Compose.
The repository was developed and tested with Node `v26.13.1`.

```bash
cd backend
cp .env.example .env
# Edit .env: set DATABASE_URL, DB_*, REDIS_*, CORS_ORIGINS, and generate two
# distinct JWT secrets of at least 32 bytes (for example: openssl rand -base64 48).
npm ci
```

Start infrastructure with Docker (or point `.env` at existing services):

```bash
docker compose up -d db redis
```

Prepare the database and generate the Prisma client:

```bash
npx prisma migrate deploy
npm run build          # also runs prisma generate
```

Run the three processes in separate terminals from `backend/`:

```bash
npm run start          # API on PORT (default 3000)
npm run start:scheduler
npm run start:worker
```

For watch mode use `npm run start:dev`, `npm run start:scheduler:dev`, and
`npm run start:worker:dev`. Production scripts after `npm run build` are
`node dist/main.js`, `node dist/scheduler.main.js`, and
`node dist/worker.main.js`.

Seed local fixtures and run the manual API collection:

```bash
npm run seed:manual    # writes test-data/manual-api*.json and prints IDs
npm run postman:build  # only needed after editing postman/build-manual-collection.mjs
npm run postman:test
```

The Postman run expects the API, scheduler, worker, PostgreSQL, and Redis to be
running. See `backend/test-data/README.md` and `backend/README.md`.

## API and documentation

- Swagger UI: `GET /docs` (default `http://localhost:3000/docs`)
- OpenAPI JSON: `GET /docs-json`
- Disable both with `SWAGGER_ENABLED=false`.
- Successful JSON API responses use `{ "statusCode": 200, "success": true, "data": ... }`.
- Errors use `{ "statusCode": 400, "success": false, "error": "...", "message": "...", "requestId"?: "..." }`.
- Operational endpoints `/health*` and `/metrics` intentionally bypass that envelope.

Every documented route, role rule, DTO validation constraint, cookie/CSRF rule,
pagination contract, and error status is described in Swagger and in
[`backend/README.md`](backend/README.md#api-conventions).

## Core concepts

- **Organizations and roles** — `OWNER`, `ADMIN`, and `MEMBER`. Every
  organization-scoped request checks membership in PostgreSQL; non-members get
  `404`. Members can read definitions, start executions, and read inspection
  data. `OWNER`/`ADMIN` can edit definitions, manage members, control executions,
  and decide approvals.
- **Workflow versions** — creating a workflow creates DRAFT version 1. Drafts
  can be copied, edited, and then published; published versions are immutable.
  Starting an execution pins the latest PUBLISHED version.
- **Tasks and dependencies** — tasks reference a registered `handlerKey`, carry
  JSON configuration and retry settings, and may depend on predecessors with
  `SUCCESS`, `FAILURE`, or `ALWAYS` conditions.
- **Execution lifecycle** — `PENDING -> RUNNING -> PAUSED/COMPLETED/FAILED/CANCELLING/CANCELLED`.
  Tasks progress through `BLOCKED`, `READY`, `QUEUED`, `RUNNING`,
  `RETRY_WAIT`, `WAITING_APPROVAL`, and terminal states (`COMPLETED`, `FAILED`,
  `SKIPPED`, `CANCELLED`).
- **Reliability** — transactional outbox, at-least-once delivery, PostgreSQL-time
  retry backoff, per-task ownership leases with monotonic fencing tokens,
  heartbeat renewal, stale-worker rejection, and cooperative cancellation.
- **Approvals** — handler key `approval.gate` creates a persistent approval
  request without holding a worker lease or database transaction.
- **Observability** — Nest-style bootstrap logs followed by structured JSON
  runtime logs with correlation/trace context, durable sanitized
  `WorkflowEvent` history, inspection endpoints, bounded Prometheus metrics,
  and liveness/readiness/dependency probes on separate ports.

## Authentication in brief

Browser sessions use two HttpOnly cookies: `flowforge_access` (path `/`) and
`flowforge_refresh` (path `/auth`). Tokens, password hashes, and lease tokens
are never returned in JSON. Refresh tokens rotate; reusing an old refresh token
revokes the session. State-changing requests require a trusted `Origin` outside
development, backed by SameSite cookies and an exact-origin CORS allowlist.
Auth routes are throttled to 30 requests per minute per IP in addition to the
global 100/min guard.

## Testing

From `backend/`:

```bash
npm test               # unit tests
npm run test:e2e       # E2E tests (requires PostgreSQL/Redis per .env)
npm run lint
npm run build
npx prisma validate
```

Full verification steps, Postman coverage, security notes, and troubleshooting
are in [`backend/README.md`](backend/README.md).

## Further documentation

- [`backend/README.md`](backend/README.md) — setup, environment variables,
  architecture, endpoint reference, handler development, execution semantics,
  observability, testing, security, and troubleshooting.
- [`backend/README.Docker.md`](backend/README.Docker.md) — Docker image and
  Compose usage.
- [`backend/test-data/README.md`](backend/test-data/README.md) — seeded accounts,
  workflows, and Postman environment details.

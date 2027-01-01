# FlowForge Backend — Workflow Orchestration

FlowForge is developer infrastructure for coordinating complete, multi-step
background workflows. This backend comprises a NestJS API, a standalone
scheduler, and standalone workers. PostgreSQL (via Prisma) is authoritative for
workflow, execution, lease, approval, event, and outbox state; Redis/BullMQ is
at-least-once message transport, not the orchestration source of truth.

## Architecture

```mermaid
flowchart TB
  subgraph Client
    C[Browser / Postman / API client]
  end

  subgraph APIProcess[API process - src/main.ts]
    HTTP[Express + security headers + validation + envelope]
    AUTH[Auth cookies / CSRF origin / throttling]
    DOMAIN[Organizations, Workflows, Tasks, Executions, Approvals]
    INSPECT[Execution inspection + events]
    OBSAPI[Health + metrics]
    OPENAPI[Swagger /docs + /docs-json]
    OUTBOX[Domain changes write Outbox rows in-transaction]
  end

  subgraph SchedulerProcess[Scheduler process - src/scheduler.main.ts]
    LOOP[Scheduler loop + reconciliation]
    PUB[Outbox publisher]
    DEPS[Dependency evaluator]
    OBSS[Health + metrics :3031]
  end

  subgraph WorkerProcess[Worker process - src/worker.main.ts]
    BULL[BullMQ consumer]
    CLAIM[Claim + lease/heartbeat + fencing]
    HANDLERS[TaskHandlerRegistry]
    OBSW[Health + metrics :3032]
  end

  DB[(PostgreSQL)]
  REDIS[(Redis / BullMQ task-executions)]

  C --> HTTP --> AUTH --> DOMAIN --> DB
  DOMAIN --> OUTBOX --> DB
  INSPECT --> DB
  LOOP --> DB
  PUB --> DB
  PUB --> REDIS
  REDIS --> BULL --> CLAIM --> DB
  CLAIM --> HANDLERS
  CLAIM --> OBSW
  DEPS --> DB
  HTTP --> OPENAPI
  HTTP --> OBSAPI
```

Key module layout:

| Path | Responsibility |
| --- | --- |
| `src/main.ts`, `src/bootstrap/configure-app.ts` | API bootstrap: envelope, safe exception filter, security headers, CORS, cookies, validation pipe, global throttling, optional Swagger. |
| `src/auth/` | Argon2id users, session refresh-token rotation, HttpOnly cookies, access guard, trusted-origin guard, auth throttling. |
| `src/organizations/` | Tenant organization/member management and membership/role guards. |
| `src/workflows/`, `src/tasks/`, `src/graph/` | Workflow/version/task/dependency definitions, publishing, DAG cycle validation. |
| `src/executions/`, `src/dependency/`, `src/approvals/` | Execution creation, pause/resume/cancel, dependency branching, approvals, tenant-scoped inspection. |
| `src/scheduler/` | Standalone reconciliation, outbox publisher, durable events, retry/lease recovery. |
| `src/worker/` | Standalone BullMQ consumer, atomic task claim, handler registry, lease renewal/heartbeats, result persistence, cooperative cancellation. |
| `src/observability/` | Structured logging, correlation context, bounded metrics, health/readiness, optional tracing export. |
| `src/openapi/` | Swagger configuration, decorators, and response schemas. |
| `src/common/` | Security headers, safe exception normalization, sanitization helpers. |
| `prisma/` | Schema, SQL migrations, manual fixtures, orphan-attempt recovery script. |

## Prerequisites and setup

- Node.js 26.x (verified with `v26.13.1`)
- PostgreSQL 16
- Redis
- Optional: Docker + Docker Compose for local PostgreSQL/Redis

```bash
cd backend
cp .env.example .env
# Fill secrets and connection settings; never commit .env.
npm ci
```

Start PostgreSQL and Redis with Compose (uses `DB_*` and `REDIS_*` from `.env`):

```bash
docker compose up -d db redis
```

Create the schema, generate the Prisma client, and build:

```bash
npx prisma validate
npx prisma migrate deploy
npm run build          # runs prisma generate + nest build
```

For development migrations use `npm run prisma:migrate` only after confirming
`DATABASE_URL` points at the intended development database. Do not run
`prisma migrate reset` against data you need. Generate a new migration after
schema changes; do not edit submitted migration history after it has been
applied to shared environments.

### Running the three processes

Run each process in its own terminal from `backend/`:

```bash
# API
npm run start
# or watch mode
npm run start:dev

# Scheduler (owns cron reconciliation and outbox publication)
npm run start:scheduler
npm run start:scheduler:dev

# Worker (consumes BullMQ task jobs)
npm run start:worker
npm run start:worker:dev
```

After `npm run build`, production entrypoints are:

```bash
node dist/main.js
node dist/scheduler.main.js
node dist/worker.main.js
```

The worker and scheduler load the same `.env` file via the Nest scripts; in
containers/environments inject environment variables directly. Configure only
what each process needs: the scheduler and worker validate their own schemas
and do not require API JWT secrets.

### Seed manual fixtures

```bash
npm run seed:manual
```

The seed is idempotent/re-runnable and prints fixture IDs. It creates local
accounts `owner-a@example.test`, `member-a@example.test`,
`owner-b@example.test` (password `FlowForge123!`), organizations Acme/Globex,
published/draft/archived workflows, worker handler fixtures, approval/branching
fixtures, and writes:

- `test-data/manual-api-seed-output.json`
- `test-data/manual-api.postman_environment.json`

## Environment variables

Configuration is validated with Zod at startup; invalid values fail fast.
`.env.example` is the sanitized template. `.env` is gitignored.

### API (`environmentSchema` in `src/config/env/env.validation.ts`)

| Variable | Required / default | Notes |
| --- | --- | --- |
| `NODE_ENV` | `development` | `development`, `production`, or `test`. Production enables Secure cookies and HTTPS-only CORS origins. |
| `PORT` | `3000` | API HTTP port (1–65535). |
| `DATABASE_URL` | required | PostgreSQL URL (`postgres:` or `postgresql:`). |
| `JWT_ACCESS_SECRET` | required | At least 32 bytes. Must differ from `JWT_REFRESH_SECRET`. |
| `JWT_REFRESH_SECRET` | required | At least 32 bytes. |
| `JWT_ACCESS_TOKEN_EXPIRATION` | `15m` | `s`/`m`/`h`/`d`, between 60s and 1h. |
| `JWT_REFRESH_TOKEN_EXPIRATION` | `30d` | Between 1h and 90d; must be longer than access lifetime. |
| `COOKIE_DOMAIN` | unset | Optional bare hostname (no scheme/port/path). |
| `COOKIE_SAME_SITE` | `lax` | `strict`, `lax`, or `none`; `none` requires production. |
| `CORS_ORIGINS` | empty in dev | Comma-separated exact HTTP(S) origins, no wildcards/trailing paths. Production requires at least one HTTPS origin. |
| `REDIS_HOST`, `REDIS_PORT`, `REDIS_PASSWORD` | localhost/6379/unset | BullMQ transport connection (also used by health probes in scheduler/worker). |
| `SWAGGER_ENABLED` | `true` | Boolean (`true/false`, `1/0`, `yes/no`, `on/off`). Disables `/docs` and `/docs-json`. |
| `TRACING_ENABLED` | `true` | Enables lightweight context propagation/no-op-safe tracing. |
| `METRICS_ENABLED` | `true` | When false, `/metrics` returns 404 `{ "status": "disabled" }`. |
| `METRICS_TOKEN` | unset | Optional shared secret; when set, `/metrics` requires `Authorization: Bearer <token>` or `x-metrics-token` with timing-safe comparison. |
| `HEALTH_CACHE_TTL_MS` | `5000` | Dependency check cache (250–60000 ms). |
| `HEALTH_CHECK_TIMEOUT_MS` | `2000` | Dependency probe timeout (100–10000 ms). |
| `HEALTH_HOST` | `127.0.0.1` for standalone probes | Host binding override for standalone health servers. |
| `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD`, `DB_NAME` | optional | Used by `compose.yaml` for PostgreSQL initialization; `DATABASE_URL` is what the app uses. |
| `OBSERVE_APP_KEY`, `OBSERVE_APP_SECRET` | unset | Optional NestJS Observe pair; must be set together. Only enabled in production when both exist. Never commit values. |

### Scheduler (`schedulerEnvironmentSchema`)

Requires `DATABASE_URL` and optional `REDIS_*`. Optional settings:

| Variable | Default | Notes |
| --- | --- | --- |
| `SCHEDULER_POLL_INTERVAL_MS` | `5000` | Cron cycle interval, minimum 1000 ms. |
| `SCHEDULER_BATCH_SIZE` | `100` | Per-cycle batch size, minimum 1. |
| `SCHEDULER_SHUTDOWN_GRACE_PERIOD_MS` | `30000` | Graceful drain window, 1000–300000 ms. |
| `OUTBOX_PUBLISH_TIMEOUT_MS` | `5000` | Bounded per-attempt BullMQ publish timeout, 100–60000 ms. |
| `SCHEDULER_HEALTH_PORT` | `3031` | Standalone health/metrics HTTP port. |
| `HEALTH_HTTP_ENABLED` | `true` | Disables standalone scheduler health/metrics server when false. |
| Observability vars | | `METRICS_ENABLED`, `METRICS_TOKEN`, `TRACING_ENABLED`, `HEALTH_*`. |

### Worker (`workerEnvironmentSchema`)

Requires `DATABASE_URL` and optional `REDIS_*`. Optional settings:

| Variable | Default | Notes |
| --- | --- | --- |
| `WORKER_ID` | generated per process | Unique identity recorded on attempts/leases; max 128 chars. Override only with unique values per process. |
| `WORKER_LEASE_DURATION_MS` | `30000` | Lease lifetime, 3000–3600000 ms. |
| `WORKER_HEARTBEAT_INTERVAL_MS` | `10000` | Renewal/heartbeat period, 1000–3600000 ms, strictly shorter than lease duration. |
| `WORKER_SHUTDOWN_GRACE_PERIOD_MS` | `30000` | Graceful drain window, 1000–300000 ms. |
| `WORKER_HEALTH_PORT` | `3032` | Standalone health/metrics HTTP port. |
| `HEALTH_HTTP_ENABLED` | `true` | Disables standalone worker health/metrics server when false. |
| Observability vars | | `METRICS_ENABLED`, `METRICS_TOKEN`, `TRACING_ENABLED`, `HEALTH_*`. |

Generate independent JWT secrets, for example:

```bash
openssl rand -base64 48
```

## API conventions

### Response envelope and errors

All JSON API endpoints except operational `/health*` and `/metrics` routes use:

```json
{ "statusCode": 201, "success": true, "data": {} }
```

Errors are normalized by the global filter:

```json
{
  "statusCode": 400,
  "success": false,
  "error": "Bad Request",
  "message": ["email must be an email"],
  "requestId": "optional-correlation-id"
}
```

- `x-request-id`/`x-correlation-id` are accepted or generated and returned.
- Unknown routes return a JSON 404 envelope instead of framework HTML.
- Malformed JSON and oversized bodies (> Express default 100kb) return safe 400/413 envelopes.
- 5xx `HttpException` messages are replaced with generic `Internal server error` or `Service temporarily unavailable` to avoid leaking internal detail. Stack traces are never returned.
- DTO validation uses `transform`, `whitelist`, and `forbidNonWhitelisted`; unknown fields and bad UUIDs/query params return 400.

### Security headers and caching

Every API response removes `X-Powered-By` and sets `X-Content-Type-Options: nosniff`,
`X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`,
`X-DNS-Prefetch-Control: off`, `X-Permitted-Cross-Domain-Policies: none`, and a
restrictive `Permissions-Policy`. Production adds HSTS. Non-docs responses set
`Cache-Control: no-store` and `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'`.
Swagger UI assets remain usable without that CSP.

### Pagination, filtering, cursors

- Standard lists take 1-based `page` (max 1,000,000) and bounded `limit`
  (max 100 for workflows/tasks/approvals/executions tasks, 20 default).
- Pagination responses: `{ data, page, limit, total, totalPages }`.
- Workflow listing supports `search` (trimmed, max 255 chars).
- Execution tasks support `status=<TaskExecutionStatus>`.
- Approvals support `status=PENDING|APPROVED|REJECTED`.
- Execution events support `order=asc|desc` and keyset `cursor=<event UUID>`.
  With `cursor`, `page` is ignored; use `nextCursor`/`hasMore`. Malformed
  cursors return 400; unknown cursors return 404. `total` stays the full count.
- Unknown query parameters are rejected with 400.

### API reference (all documented in Swagger)

The generated OpenAPI document (`/docs-json`) is verified in E2E tests against
the actual Express route table. Every operation includes summaries,
descriptions, parameters/bodies, response schemas, and standard error responses.

| Area | Routes |
| --- | --- |
| Root | `GET /` → `Welcome to flowforge API!` inside the envelope |
| Auth | `POST /auth/register`, `POST /auth/login`, `POST /auth/refresh`, `POST /auth/logout`, `POST /auth/logout-all`, `GET /auth/me` |
| Organizations | `POST /organizations`, `GET /organizations`, `GET/PATCH /organizations/:organizationId`, `GET /organizations/:organizationId/members`, `PATCH /organizations/:organizationId/members/:memberId/role`, `DELETE /organizations/:organizationId/members/me`, `DELETE /organizations/:organizationId/members/:memberId` |
| Workflows & versions | `POST/GET /organizations/:organizationId/workflows`, `GET/PATCH/DELETE /organizations/:organizationId/workflows/:workflowId`, `POST /organizations/:organizationId/workflows/:workflowId/versions`, `GET /organizations/:organizationId/workflows/:workflowId/versions/:versionId`, `POST /organizations/:organizationId/workflows/:workflowId/versions/:versionId/publish` |
| Tasks | `POST/GET /organizations/:organizationId/workflows/:workflowId/versions/:versionId/tasks`, `GET/PATCH/DELETE /organizations/:organizationId/workflows/:workflowId/versions/:versionId/tasks/:taskId` |
| Dependencies | `POST /organizations/:organizationId/workflows/:workflowId/versions/:versionId/dependencies`, `PATCH/DELETE /organizations/:organizationId/workflows/:workflowId/versions/:versionId/dependencies/:dependencyId` |
| Executions | `POST /organizations/:organizationId/workflows/:workflowId/executions`, `GET /organizations/:organizationId/workflows/:workflowId/executions/:executionId`, `POST .../:executionId/pause`, `POST .../:executionId/resume`, `POST .../:executionId/cancel` |
| Inspection | `GET .../:executionId/summary`, `GET .../:executionId/tasks`, `GET .../:executionId/tasks/:taskExecutionId/attempts`, `GET .../:executionId/branches`, `GET .../:executionId/events` |
| Approvals | `GET .../:executionId/approvals`, `POST .../:executionId/approvals/:approvalId/approve`, `POST .../:executionId/approvals/:approvalId/reject` |
| Health / metrics | `GET /health/live` (alias `/health/liveness`), `GET /health/ready` (alias `/health/readiness`), `GET /health/dependencies` (alias `/health/deps`), `GET /health`, `GET /metrics` |

Swagger UI is served at `/docs`; raw OpenAPI JSON at `/docs-json`. Keep
decorator schemas in `src/openapi/` and controller decorators aligned with DTOs
and actual responses when adding endpoints; the Phase 10 E2E suite fails on
route/document drift or missing docs.

## Authentication, authorization, and security

### Sessions and cookies

- Passwords are hashed with Argon2id (`memoryCost` 19456, `timeCost` 2, `parallelism` 1). Login uses a dummy verification path for unknown accounts to reduce timing differences.
- Register/login set:
  - `flowforge_access` — JWT access token, `HttpOnly`, path `/`, expiry from `JWT_ACCESS_TOKEN_EXPIRATION`.
  - `flowforge_refresh` — opaque refresh token, `HttpOnly`, path `/auth`, expiry from `JWT_REFRESH_TOKEN_EXPIRATION`.
- Cookies are `SameSite` per `COOKIE_SAME_SITE` (default `lax`) and `Secure` in production.
- Only SHA-256 hashes of refresh tokens are stored in `AuthSession`. Responses never include tokens, hashes, or cookie secrets.
- Refresh rotates both tokens and the stored refresh hash. Reusing a rotated token revokes the session. Logout revokes the current refresh session when present and clears cookies; logout-all revokes every active session for the user.
- Access guard validates the cookie JWT and checks the session has not been revoked.

### CSRF, CORS, and throttling

- Outside `development`, every `POST`/`PUT`/`PATCH`/`DELETE` requires an `Origin` header matching `CORS_ORIGINS`; missing or untrusted origins receive 403. This plus SameSite cookies is the CSRF defense. Development bypasses the origin guard but still uses exact-origin CORS.
- CORS allows only exact configured origins, with credentials and a restricted header allowlist (`Content-Type`, `X-Request-Id`, `X-Correlation-Id`, `traceparent`).
- Global rate limit is 100 requests/minute/IP via `@nestjs/throttler`; auth `register`, `login`, and `refresh` routes override to 30/minute. Default storage is in-memory/process-local; use shared storage when consistent limits across replicas are required. Configure proxy trust appropriately if running behind a reverse proxy.

### Organization roles and tenant isolation

Membership is re-read from PostgreSQL on every organization route; JWT claims
never grant roles. Non-members receive 404 for resources in other organizations
to prevent tenant enumeration. Foreign resource IDs nested under an organization
the caller belongs to also return 404.

| Capability | MEMBER | ADMIN | OWNER |
| --- | --- | --- | --- |
| Read org, members, workflows, versions, tasks, executions/approvals/inspection | yes | yes | yes |
| Start workflow execution | yes | yes | yes |
| Create/update/archive workflows, versions, publish, edit tasks/dependencies | no (403) | yes | yes |
| Pause/resume/cancel execution; approve/reject approvals | no (403) | yes | yes |
| Update org metadata and manage non-OWNER members | no (403) | yes | yes |
| Assign OWNER / remove OWNER | no | no (403) | yes |
| Leave organization | yes | yes | yes, unless final OWNER |

The final OWNER cannot be demoted or removed. Member role changes use
serializable transactions to protect that invariant.

### Sensitive-data handling

- Execution detail/inspection responses expose safe worker metadata, fencing
  token (string), attempt history, and approval state, but never `leaseToken`,
  handler configuration secrets, password hashes, refresh-token hashes, or raw
  auth headers.
- Event payloads are sanitized before persistence/read.
- Health responses omit connection strings, credentials, and stack traces.
- Structured logs bound lengths, redact sensitive keys/values, and never log raw
  configuration payloads or stacks.

## Workflow definitions and publishing

- Creating a workflow also creates DRAFT version 1. Workflow metadata edits do
  not alter version contents.
- `POST .../versions` copies the highest-numbered existing version, cloning tasks
  with new IDs and rewiring dependencies. Archived workflows cannot receive new
  versions.
- Task writes are allowed only on DRAFT versions. Task keys are lowercase
  kebab-case (`^[a-z][a-z0-9-]*$`), handler keys match
  `^[a-z][a-z0-9._-]*$`, configuration must be a JSON object, retry values are
  validated (attempts 1–100, delays up to 604800s, multiplier 1–10, jitter 0–1).
- Dependency edges accept `SUCCESS`, `FAILURE`, or `ALWAYS`. Task/Dependency
  mutations and publishing lock the scoped `WorkflowVersion` row.
- Publishing validates all tasks have key/name/handler/object configuration
  and rejects dependency cycles with 422. Published versions are immutable;
  publishing sets `publishedAt`.
- Starting an execution selects the highest-numbered PUBLISHED version under a
  workflow lock; clients cannot pick a version. DRAFT/ARCHIVED workflows or
  missing published versions are rejected.

## Developing task handlers

Handlers implement `TaskHandler` in `src/worker/handlers/task-handler.interface.ts`:

```ts
export interface TaskHandler<TConfiguration = unknown, TResult = unknown> {
  readonly handlerKey: string;
  handle(
    configuration: TConfiguration,
    context?: TaskHandlerContext,
  ): TResult | Promise<TResult>;
}
```

`TaskHandlerContext` provides `taskExecutionId`, `workflowExecutionId`,
`taskKey`, `attemptId`, `attemptNumber`, a stable `idempotencyKey`
(`task-execution:<taskExecutionId>`), and cooperative cancellation helpers
`isCancellationRequested()` / `throwIfCancellationRequested()`.

Steps to add a handler:

1. Create an `@Injectable()` class implementing `TaskHandler` with a unique
   lowercase `handlerKey` (existing examples: `example.echo`, `example.fail`).
2. Register it in `WorkerModule` providers and add it to the `TaskHandlerRegistry`
   factory in `src/worker/worker.module.ts`. Duplicate keys fail at startup.
3. Return JSON-serializable results (or `undefined`/null). Non-JSON results fail
   terminally with a serialization error.
4. Use `context.idempotencyKey` for downstream idempotency. PostgreSQL fencing
   protects database state, not arbitrary external side effects.
5. For retry intent throw:
   - `RetryableTaskError` / `TaskHandlerError` (retryable by default) with a safe
     message and optional code;
   - `NonRetryableTaskError` for terminal failure;
   - `TaskConfigurationError` for invalid configuration (terminal).
   Unknown errors are treated as retryable; failures are persisted sanitized
   with name/message/category/retryability/attempt/maxAttempts.
6. Check cancellation between safe units of work for cooperative cancellation.

A published workflow may reference an unregistered handler: the worker checks
handler compatibility inside the claim transaction and leaves the task QUEUED,
delaying the BullMQ job for retry. Always run workers with the handlers their
queued workflows need.

## Execution lifecycle, controls, and approvals

### States

- Workflow execution: `PENDING`, `RUNNING`, `PAUSED`, `CANCELLING`, `COMPLETED`,
  `FAILED`, `CANCELLED`.
- Task execution: `BLOCKED`, `READY`, `QUEUED`, `RUNNING`, `RETRY_WAIT`,
  `WAITING_APPROVAL`, terminal `COMPLETED`, `FAILED`, `SKIPPED`, `CANCELLED`.
- Attempt: `RUNNING`, `COMPLETED`, `FAILED`, `TIMED_OUT`, `CANCELLED`.

Creation transactionally inserts the execution, BLOCKED task executions pinned
to the version, initial events, and an outbox row. Scheduler reconciliation
locks the workflow execution row (`FOR UPDATE SKIP LOCKED`), initializes PENDING
runs to RUNNING, releases ready tasks/dependents, and creates dispatch outbox
records.

### Dependencies and branching

`src/dependency/evaluators/dependency-evaluator.ts` evaluates each dependency edge:

- `SUCCESS`: satisfied only by `COMPLETED` predecessor.
- `FAILURE`: satisfied only by `FAILED` predecessor.
- `ALWAYS`: satisfied by any terminal predecessor (`COMPLETED`, `FAILED`,
  `SKIPPED`, `CANCELLED`).

Multiple edges are AND-combined and a task is evaluated only after every
predecessor is terminal. Unsatisfied tasks become `SKIPPED` with reason
`DEPENDENCY_CONDITION_NOT_MET`, zero attempts, and no outbox row; skip paths
cascade. A workflow becomes `FAILED` if any task fails; otherwise all
`COMPLETED`/`SKIPPED` tasks yield `COMPLETED`.

### Pause, resume, cancel

OWNER/ADMIN control routes under `.../executions/:executionId/{pause,resume,cancel}`:

- Pause only from `RUNNING`; locks workflow row, sets `PAUSED`, preserves
  attempts/results, stops scheduler dispatch/dependent release/retry promotion.
  Publisher defers pending dispatch rows and worker delays claimed-for-paused
  jobs.
- Resume only from `PAUSED`; sets `RUNNING`, clears pause deferral, re-evaluates
  readiness without duplicating dispatches/attempts or resetting `nextRetryAt`.
- Cancel from `RUNNING`/`PAUSED` is idempotent while `CANCELLING`/`CANCELLED`.
  Non-active tasks and dispatch rows are cancelled; active attempts may finish
  and are preserved. Workflow becomes `CANCELLED` once no active RUNNING task
  remains. Handlers should check cooperative cancellation checkpoints; long
  CPU-bound handlers are not forcibly interrupted.

### Approval gates

Handler key `approval.gate` transitions a ready task to `WAITING_APPROVAL` and
creates one persistent `ApprovalRequest` per task execution, without a worker
lease, outbox dispatch, or open transaction while waiting.

- Any member can list approvals via `GET .../approvals?status=PENDING`.
- OWNER/ADMIN can approve/reject with optional trimmed `comment` up to 2000
  chars. Decisions work while execution is `RUNNING` or `PAUSED`.
- Approve completes the gate task with approval metadata and selects `SUCCESS`
  dependents; reject fails the gate with non-retryable `APPROVAL_REJECTED`,
  selects `FAILURE`/`ALWAYS` branches, skips `SUCCESS` branches.
- First decision is immutable: same decision repeats return 200 with original
  comment/decider/timestamp; conflicting decision returns 409. Deciding on a
  cancelled execution returns 409. Approvals have no automatic expiry.

## Retries, leases, fencing, recovery, and idempotency

### Retry policy

Task definitions configure `maxAttempts` (1–100),
`retryInitialDelaySeconds`, `retryMaxDelaySeconds`, `retryBackoffMultiplier`
(1–10), and `retryJitterRatio` (0–1, default 0.2). Values are snapshotted onto
`TaskExecution` at dispatch, so later draft edits do not affect running tasks.
Delays grow exponentially up to the max and jitter reduces capped delay up to
the ratio. PostgreSQL time (`statement_timestamp()`) decides when `nextRetryAt`
is due. Failed retryable attempts with attempts remaining enter `RETRY_WAIT`;
exhausted/non-retryable attempts become terminal `FAILED`.

### Leases and fencing

Each task execution has at most one retained `ExecutionLease` row
(`taskExecutionId` unique). Every claim/takeover:

1. Locks workflow execution then task execution rows in PostgreSQL.
2. Verifies the task is `QUEUED`, workflow is `RUNNING`, and no active lease
   exists (or prior lease expired for recovery).
3. Atomically creates the next `TaskAttempt`, sets `RUNNING`, rotates
   `leaseToken`, increments monotonic `fencingToken`, and sets mandatory
   `expiresAt`.

Renewal/heartbeat/completion/failure require matching worker ID, lease token,
fencing token, and an unexpired lease using PostgreSQL time. Renewals extend
expiry without changing token/generation. A stale or expired worker cannot
renew, complete, or fail after takeover. The worker renews every
`WORKER_HEARTBEAT_INTERVAL_MS` (non-overlapping) and lets lease expiry trigger
scheduler recovery:

- Scheduler locks task + lease with `SKIP LOCKED`, marks stale attempt
  `TIMED_OUT` with sanitized metadata, then either schedules `RETRY_WAIT` if
  attempts remain or fails the task terminally.
- No attempt row is reused; every claim increments attempt number and preserves
  history.
- Manual exact-attempt recovery:
  `npm run worker:reconcile-attempt -- <taskExecutionId> <attemptNumber> "reason"`
  marks that matching running task `FAILED` and attempt `TIMED_OUT` (refuses on
  mismatch) without re-running the handler.

### Outbox and atomicity

Domain mutations write `Outbox` rows in the same database transaction. The
standalone scheduler publisher claims due `PENDING`/`FAILED`/stale
`PROCESSING` rows atomically with `lockedAt`, bounded `OUTBOX_PUBLISH_TIMEOUT_MS`,
and attempts counter, publishes with stable BullMQ `jobId = Outbox.id`, and
acknowledges only its own claim. Delivery is at-least-once; duplicate jobs are
safe because workers conditionally claim tasks. Redis outage leaves committed
outbox rows recoverable; connectivity restoration republishes due rows.

### Idempotency and limits

- Handlers receive stable `idempotencyKey` per logical task execution; use it
  or derive downstream keys for external calls.
- PostgreSQL fencing prevents stale workers from mutating task/workflow state,
  but cannot prevent duplicate external side effects from at-least-once delivery
  or retries. External systems need their own idempotency/fencing.
- Rollback note: before rolling back to a release without the task outbox
  publisher, keep a publisher-capable instance running until all
  `task.execution.dispatch` outbox rows are `PUBLISHED`; also account for every
  `QUEUED` task. Outbox publication confirms transport handoff, not execution.

## Observability

### Structured logs and correlation

Each process uses Nest's standard human-readable logger during bootstrap, then
installs the structured logger for runtime output. Runtime logs are
JSON-compatible and include timestamp, severity, service
(`api`/`scheduler`/`worker`), environment, correlation/request IDs, trace/span
IDs, and safe identifiers. The API accepts/generates `x-request-id`,
`x-correlation-id`, and W3C `traceparent`. Creation persists correlation/trace
IDs; scheduler/outbox/BullMQ job payloads/worker events propagate them.
Successful `/health*` and `/metrics` probes do not emit access-log noise but are
counted in metrics. Optional tracing exports spans through a pluggable exporter;
default is no-op.

### Health and metrics

- API: `GET /health/live` (`/health/liveness`), `/health/ready`
  (`/health/readiness`), `/health/dependencies` (`/health/deps`), `/health`.
- Scheduler/worker: same routes on `SCHEDULER_HEALTH_PORT` (3031) and
  `WORKER_HEALTH_PORT` (3032), bound to `HEALTH_HOST` (default `127.0.0.1`);
  disable with `HEALTH_HTTP_ENABLED=false`.
- Liveness is dependency-independent and stays 200 during graceful shutdown.
  Readiness returns 503 while draining or when required dependencies fail (API:
  PostgreSQL; scheduler/worker: PostgreSQL + Redis). Dependency checks are
  cached `HEALTH_CACHE_TTL_MS` and bounded by `HEALTH_CHECK_TIMEOUT_MS`.
- `GET /metrics` on all processes renders bounded Prometheus text format with
  fixed label allowlists and series caps; no IDs/payloads/user/task labels.
  `Cache-Control: no-store`. Set `METRICS_TOKEN` to require Bearer or
  `x-metrics-token`; set `METRICS_ENABLED=false` to return 404.
- Operational health/metrics endpoints intentionally bypass the JSON envelope.

## Testing and Postman

From `backend/`:

```bash
npm run prisma:generate
npm test                 # unit tests (Vitest)
npm run test:e2e         # E2E tests (Vitest E2E config; requires PostgreSQL + Redis)
npm run lint             # oxlint type-aware
npm run build
npx prisma validate
npx prisma migrate status
npm run benchmark:phase9 # optional local benchmark harness
```

E2E suites use real PostgreSQL/Redis from `.env`, create isolated temporary
users/organizations/executions, and clean up or use unique names. Run E2E
serially if your environment needs it (`--no-file-parallelism`). The Phase 10
suite `test/e2e/phase10-security-docs.e2e-spec.ts` covers security headers, safe
errors, cookie flags/CSRF/rotation/throttling, role/tenant/validation
enforcement, execution inspection/controls/approvals without lease-token leaks,
health/metrics safety, Swagger toggle, and OpenAPI route/schema parity.

### Manual Postman collection

The canonical generator is `postman/build-manual-collection.mjs`; run
`npm run postman:build` after editing it. It writes
`postman/FlowForge Manual API.postman_collection.json` and creates a fresh run
with the seeded environment in `test-data/manual-api.postman_environment.json`.

Start API, scheduler, worker, PostgreSQL, and Redis, then:

```bash
npm run seed:manual
npm run postman:build   # optional rebuild
npm run postman:test    # Newman --bail
```

The environment defaults to API `http://localhost:3030` (override `PORT=3030`
or edit environment), scheduler health `http://127.0.0.1:3031`, worker health
`http://127.0.0.1:3032`, and `noCookieBaseUrl` `http://127.0.0.1:3030`
(different host so negative auth requests do not inherit the Postman cookie
jar). Update URLs after seeding if ports/hosts differ. The sequential collection
creates temporary resources each run and does not delete them; it also mutates
then restores seeded Acme/Globex memberships, so rerun `npm run seed:manual`
before repeating. Coverage includes auth/refresh rotation/logout, organization
roles/cross-tenant checks, workflows/tasks/dependencies/publishing/execution,
worker pipeline success/failure/dependencies, Phase 8 controls/approvals/
branching, Phase 9 health/metrics/inspection, and Phase 10 Swagger, headers,
safe error envelopes, and validation.

## Security notes and known limits

- `.env` must stay untracked; `.env.example` contains placeholders only. Rotate
  any secret that has ever been committed or shared.
- Without `METRICS_TOKEN`, `/metrics` is readable by anyone who can reach the
  port. Set `METRICS_TOKEN` and restrict network exposure in production.
- Rate limiting uses in-memory per-process storage by default; multi-replica
  deployments need shared storage and correct reverse-proxy trust settings.
- CORS/CSRF checks rely on exact `CORS_ORIGINS`; production rejects non-HTTPS
  origins and `COOKIE_SAME_SITE=none` outside production.
- Runtime dependency audit (`npm audit --omit=dev`) may report advisories in the
  Prisma/config SQL tooling chain and `cross-spawn`; automatic fixes may require
  a breaking Prisma major upgrade. Review advisories before upgrading and do not
  apply blind `npm audit fix --force`.
- Cancellation is cooperative; approvals do not expire automatically; external
  handler side effects are not exactly-once; PostgreSQL/Redis are availability
  single points (work resumes after recovery); BullMQ delivery is at-least-once;
  metrics/traces are process-local unless scraped/exported.
- Swagger UI and `/docs-json` are enabled by default for developer experience;
  set `SWAGGER_ENABLED=false` in environments where schema/docs exposure is not
  desired.

## Troubleshooting

| Symptom | Checks |
| --- | --- |
| Startup fails with env validation error | Compare `.env` with `.env.example`; check `DATABASE_URL` scheme, JWT secrets ≥32 bytes and distinct, refresh lifetime > access lifetime, production `CORS_ORIGINS` HTTPS and non-empty, and worker heartbeat < lease duration. |
| `Can't reach database server` / Prisma errors | Ensure PostgreSQL is running (`docker compose ps`), `DATABASE_URL` matches host/port/credentials, and migrations are applied (`npx prisma migrate deploy`). `npm run build`/`npm test` regenerate the Prisma client. |
| Executions stay `PENDING` or tasks `READY`/`QUEUED` | Start the scheduler (`npm run start:scheduler`) and worker (`npm run start:worker`); verify Redis connectivity (`REDIS_*`). Check `/health/ready` on ports 3031/3032. |
| Tasks stay `QUEUED` with no attempts | Confirm a worker process is running and its registry contains the task's `handlerKey`; unregistered handlers delay jobs instead of failing. |
| `401` after refresh/login | Cookies are HttpOnly; ensure the client sends cookies (`credentials: 'include'`). Check `COOKIE_SAME_SITE`/`COOKIE_DOMAIN`/Secure settings and that JWT secrets did not change. A reused old refresh token revokes the session. |
| `403` on mutations from browser/Postman | In non-development `NODE_ENV`, send an `Origin` header matching an entry in `CORS_ORIGINS` exactly (scheme/host/port). |
| `429 Too Many Requests` | Global limit 100/min/IP; auth routes 30/min/IP. Wait for the window or restart local API; use shared throttler storage/cluster-aware limits for replicas. |
| Postman fails on health/metrics flows | Ensure API, scheduler, and worker are all running and seeded; update `baseUrl`, `noCookieBaseUrl`, `schedulerHealthUrl`, `workerHealthUrl` in the environment after `seed:manual` if ports differ. |
| Docker build/runtime issues | See `README.Docker.md`; `.dockerignore` excludes `.env`, node_modules, and dist. Pass secrets/env at runtime rather than baking `.env` into images. |
| Ports 3031/3032 already in use | Set `SCHEDULER_HEALTH_PORT`/`WORKER_HEALTH_PORT` (and Postman env URLs), or stop stale local scheduler/worker processes. |
| Swagger `/docs` returns 404 | Ensure `SWAGGER_ENABLED` is not `false`; Swagger is registered before app init in tests and before `listen` in the API. |

Further manual fixture details are in [`test-data/README.md`](../test-data/README.md).
Docker instructions are in [`README.Docker.md`](./README.Docker.md).

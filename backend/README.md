<p align="center">
  <a href="http://nestjs.com/" target="blank"><img src="https://nestjs.com/img/logo-small.svg" width="120" alt="Nest Logo" /></a>
</p>

[circleci-image]: https://img.shields.io/circleci/build/github/nestjs/nest/master?token=abc123def456
[circleci-url]: https://circleci.com/gh/nestjs/nest

  <p align="center">A progressive <a href="http://nodejs.org" target="_blank">Node.js</a> framework for building efficient and scalable server-side applications.</p>
    <p align="center">
<a href="https://www.npmjs.com/~nestjscore" target="_blank"><img src="https://img.shields.io/npm/v/@nestjs/core.svg" alt="NPM Version" /></a>
<a href="https://www.npmjs.com/~nestjscore" target="_blank"><img src="https://img.shields.io/npm/l/@nestjs/core.svg" alt="Package License" /></a>
<a href="https://www.npmjs.com/~nestjscore" target="_blank"><img src="https://img.shields.io/npm/dm/@nestjs/common.svg" alt="NPM Downloads" /></a>
<a href="https://circleci.com/gh/nestjs/nest" target="_blank"><img src="https://img.shields.io/circleci/build/github/nestjs/nest/master" alt="CircleCI" /></a>
<a href="https://discord.gg/G7Qnnhy" target="_blank"><img src="https://img.shields.io/badge/discord-online-brightgreen.svg" alt="Discord"/></a>
<a href="https://opencollective.com/nest#backer" target="_blank"><img src="https://opencollective.com/nest/backers/badge.svg" alt="Backers on Open Collective" /></a>
<a href="https://opencollective.com/nest#sponsor" target="_blank"><img src="https://opencollective.com/nest/sponsors/badge.svg" alt="Sponsors on Open Collective" /></a>
  <a href="https://paypal.me/kamilmysliwiec" target="_blank"><img src="https://img.shields.io/badge/Donate-PayPal-ff3f59.svg" alt="Donate us"/></a>
    <a href="https://opencollective.com/nest#sponsor"  target="_blank"><img src="https://img.shields.io/badge/Support%20us-Open%20Collective-41B883.svg" alt="Support us"></a>
  <a href="https://twitter.com/nestframework" target="_blank"><img src="https://img.shields.io/twitter/follow/nestframework.svg?style=social&label=Follow" alt="Follow us on Twitter"></a>
</p>
  <!--[![Backers on Open Collective](https://opencollective.com/nest/backers/badge.svg)](https://opencollective.com/nest#backer)
  [![Sponsors on Open Collective](https://opencollective.com/nest/sponsors/badge.svg)](https://opencollective.com/nest#sponsor)-->

## Description

[Nest](https://github.com/nestjs/nest) framework TypeScript starter repository.

## Project setup

```bash
$ npm install
```

## Database configuration

Set `DATABASE_URL` to a PostgreSQL connection URL before starting the API. The
application validates environment variables during bootstrap and exits with a
configuration error before accepting requests if the URL or any provided port
is invalid. `PORT` defaults to `3000`; `NODE_ENV` defaults to `development`.
Observe credentials are optional, but must be configured together.

The schema in `prisma/schema.prisma` separates immutable-version references,
logical task executions, individual attempts, explicit worker ownership
leases, and durable events/outbox rows. Its initial migration also adds
database checks for self-dependencies and monotonic lease fencing. Lease
reassignment must rotate `leaseToken` and increase `fencingToken` atomically;
renewals keep both unchanged. Every ownership lease has a mandatory
`expiresAt`; renewals extend it using PostgreSQL time, while takeover of an
expired lease rotates `leaseToken`, increments `fencingToken`, and records the
new worker on the same retained lease row. The expiration migration treats any
legacy row with a missing expiration as already expired so recovery can
reassign it safely.

Generate the Prisma Client and apply the checked-in migration to a development
database only after confirming `DATABASE_URL` points to the intended database:

```bash
$ npx prisma generate
$ npx prisma migrate dev
```

Do not use `prisma migrate reset` on a database with data. Published workflow
versions must be treated as immutable by application code. The Graph Module
performs dependency-cycle detection during publication. Task and dependency
mutations and version publishing lock the scoped `WorkflowVersion` row before
checking its status.
Write each domain change and its `Outbox` row in one
database transaction. Outbox delivery is at-least-once, so consumers should
deduplicate by outbox ID; arbitrary external side effects are not exactly-once.
Before rolling the backend back to a release without the task outbox publisher,
keep a publisher-capable instance running until all `task.execution.dispatch`
outbox rows are `PUBLISHED`. This confirms transport handoff only; it does not
mean a task ran. A rollback must also account for every `QUEUED` task.

The Phase 5.2 worker validates and logs a job, then BullMQ marks that job
completed while the database task remains `QUEUED`. Do not run this
validation-only worker against a shared queue containing work that must execute.
Before rolling back to a release without the outbox publisher, or recovering
jobs consumed by this validation-only worker, stop all workers and
scheduler/publisher processes. Find affected dispatches with:

```sql
SELECT DISTINCT task."id" AS "taskExecutionId", outbox."id" AS "outboxId"
FROM "TaskExecution" AS task
JOIN "Outbox" AS outbox
  ON outbox."aggregateType" = 'TaskExecution'
 AND outbox."aggregateId" = task."id"
WHERE task."status" = 'QUEUED'
  AND outbox."eventType" = 'task.execution.dispatch';
```

With all consumers stopped, remove each affected BullMQ job by both its
`outboxId` (current publisher) and `taskExecutionId` (older publisher), ignoring
IDs that do not exist. Then set those task execution rows from `QUEUED` to
`READY` and update `updatedAt` to the current time. Start the scheduler again;
it will claim the tasks and create fresh outbox records. Do not start an
execution-capable worker until it has the atomic `QUEUED` to `RUNNING` claim.
`npm run build` generates the Prisma Client automatically. Add models to the
Prisma schema and generate a new migration before applying schema changes.

## Scheduler process

Run the scheduler independently from the API and worker with
`npm run start:scheduler`, or use `npm run start:scheduler:dev` during
development. It is a standalone NestJS application context that owns the
outbox publisher and execution reconciliation cron jobs, using the shared
PostgreSQL and Redis settings. The API only records executions and outbox rows;
it does not register scheduler cron jobs or import the scheduler module, so
each process can be started, scaled, and restarted separately. The scheduler
does not require API secrets; configure `DATABASE_URL`, the `REDIS_*` settings,
and optionally `SCHEDULER_POLL_INTERVAL_MS`, `SCHEDULER_BATCH_SIZE`, and
`SCHEDULER_SHUTDOWN_GRACE_PERIOD_MS` (default `30000`, allowed range `1000` to
`300000`). SIGTERM and SIGINT stop new cron cycles, wait for the active cycle to
drain within the grace period, and then close database and Redis connections.

Multiple scheduler processes can run against the same database and queue. Each
`WorkflowExecution` row is the PostgreSQL coordination unit: initialization,
reconciliation, and dispatch transactions lock it with `FOR UPDATE SKIP
LOCKED`, so only one process works on an execution at a time while other
processes skip it and continue with other work. The lock is owned by the
database transaction and is released automatically on commit, rollback, or a
process crash, so restarts do not leave stale scheduler ownership behind. The
loop flags and cursors are local efficiency guards only. Outbox publication is
similarly coordinated by an atomic `PENDING`/`FAILED`/stale-`PROCESSING`
update guarded by the per-claim `lockedAt` timestamp and incremented `attempts`
counter, so a publisher that lost its claim cannot acknowledge or record a
failure over a newer publisher's claim.

## Distributed coordination invariants

The scheduler, API, and worker processes rely on PostgreSQL, not in-memory
state or Redis, for coordination:

1. PostgreSQL is the authoritative source of workflow execution, task
   execution, attempt, outbox, worker ownership, and lease state.
2. Redis/BullMQ is transport only. Losing, duplicating, or delaying a queue job
   never changes authoritative task state by itself.
3. Job delivery is at-least-once. A task or workflow may be dispatched more than
   once.
4. Duplicate queue deliveries are safe: conditional PostgreSQL claims ensure
   only one worker owns a task execution at a time and stale deliveries become
   no-ops.
5. A task execution has at most one current lease owner, enforced by the unique
   `ExecutionLease.taskExecutionId` row.
6. Ownership generations use monotonically increasing fencing tokens. Takeover
   atomically rotates `leaseToken`, increments `fencingToken`, and records the
   new owner; renewals keep the same generation.
7. Expired ownership cannot be renewed or used to persist results. Renewal,
   heartbeat, completion, and failure all require the matching worker identity,
   lease token, fencing generation, and an unexpired lease checked with
   PostgreSQL time.
8. Old ownership generations cannot mutate current task state, even if the
   previous worker resumes after a newer owner takes over.
9. Task attempts preserve execution history. Every claim creates a new
   `TaskAttempt`; recovery marks the abandoned attempt `TIMED_OUT` and worker
   failures mark the failed attempt `FAILED`. No attempt row is reused.
10. Scheduler coordination works across independently running processes through
    transaction-scoped workflow row locks, retained lease/attempt locks,
    conditional updates, and the durable outbox.
11. A retry is not dispatched until PostgreSQL time reaches `nextRetryAt`.
    Retries reuse the task lifecycle `RUNNING -> RETRY_WAIT -> READY -> QUEUED
-> RUNNING`, and a scheduler promotes due retries and creates the dispatch
    outbox row in the same transaction as the workflow row lock.
12. PostgreSQL remains the authority for workflow aggregation and conditional
    branching. `RETRY_WAIT`, `READY`, `QUEUED`, `RUNNING`, `WAITING_APPROVAL`,
    and `BLOCKED` tasks keep a workflow `RUNNING`. Aggregation waits until every
    task execution is terminal (`COMPLETED`, `FAILED`, `SKIPPED`, or
    `CANCELLED`); any `FAILED` task makes the workflow `FAILED`, and only all
    `COMPLETED`/`SKIPPED` tasks make it `COMPLETED`. Each dependent is
    evaluated against every persisted predecessor outcome with AND semantics,
    so failed prerequisites skip `SUCCESS` branches unless a `FAILURE` or
    `ALWAYS` edge selects them.

PostgreSQL fencing and lease checks protect authoritative database state; they
cannot automatically prevent arbitrary external side effects. A handler that
calls an external system still needs idempotency keys or downstream fencing
support to avoid duplicate external operations when delivery or recovery
replays work. This system does not claim exactly-once execution or exactly-once
external side effects.

## Worker process

Run the BullMQ consumer independently from the API with `npm run start:worker`
or use `npm run start:worker:dev` during development. The worker only requires
the PostgreSQL and Redis connection settings. It atomically claims queued task
executions, creates a running task attempt, runs the registered handler, and
persists its result or error. Each process gets a unique worker ID by default;
set `WORKER_ID` to override it, using a different value for each running
process. Every claimed lease receives a fixed expiration duration from
`WORKER_LEASE_DURATION_MS` (default `30000`, allowed range `3000` to
`3600000`). While a handler runs, the worker renews the lease and updates the
task attempt and worker heartbeats every `WORKER_HEARTBEAT_INTERVAL_MS`
(default `10000`, allowed range `1000` to `3600000`, and it must be shorter
than the lease duration). Renewals never overlap: the next tick is scheduled
only after the previous transaction settles, and cleanup waits for an in-flight
renewal before completion or failure is persisted. SIGTERM and SIGINT ask Nest
to stop taking jobs and drain active handlers.
`WORKER_SHUTDOWN_GRACE_PERIOD_MS` sets the shutdown deadline in milliseconds
(default `30000`, allowed range `1000` to `300000`). If a handler exceeds the
deadline, the process exits without persisting a false task result.

The worker checks handler compatibility inside the claim transaction before
creating an attempt. If no registered handler matches the job's `handlerKey`,
the claim rolls back, the task remains `QUEUED`, and the BullMQ job is delayed
for retry so it can resume after a worker with the handler starts. This is
enforced per claim rather than at worker startup, so a published workflow that
references an unregistered handler does not prevent the worker from consuming
compatible work.

The claim transaction locks the `TaskExecution` row and establishes explicit
PostgreSQL worker ownership: only a `QUEUED` task with no active lease (or a
retained expired lease from a prior generation) is claimable; then the
conditional update, worker registration, retained `ExecutionLease` row with
its expiration and fencing generation, and running `TaskAttempt` commit
atomically. Duplicate deliveries lose the claim and cannot create a second
lease or attempt. Expired running tasks are not taken over directly by queue
deliveries; the scheduler retires them first according to the retry policy.
Claiming a requeued retry increments `fencingToken` in PostgreSQL, rotates
`leaseToken`, and starts the next attempt number while preserving attempt
history. Heartbeats, lease renewals, completion, and failure all require the
matching worker identity, lease token, fencing generation, and an unexpired
lease. An expired or superseded worker cannot renew, complete, or fail the
task even if it resumes after a newer worker takes ownership.

When an active lease expires, the scheduler reconciliation transaction locks both
the task execution and its lease row with `SKIP LOCKED` (so a concurrent
renewal is never overwritten), marks the stale attempt `TIMED_OUT`, records
structured timeout metadata, and either moves the task to `RETRY_WAIT` with a
PostgreSQL-time `nextRetryAt` when attempts remain or fails the task
terminally when attempts are exhausted. Delivery remains at-least-once and
external handler side effects are not exactly-once.

Automatic handler retries and automatic recovery of abandoned attempts are
implemented through the retry policy described below. To terminate the exact
abandoned attempt manually instead of letting the lease expire and retry,
reconcile it without re-running its handler:

```bash
npm run worker:reconcile-attempt -- <taskExecutionId> <attemptNumber> "reason"
```

This atomically marks the matching running task `FAILED` and its attempt
`TIMED_OUT` with an `OrphanedTaskAttemptError`; the scheduler then fails the
workflow execution on its next cycle. It refuses to act if the task or attempt
no longer matches, so late terminal writes cannot overwrite a completed task.

## Reliability and recovery (Phase 7)

Retry policy is configured per task definition and snapshotted onto each task
execution at dispatch: `maxAttempts` (1-100), `retryInitialDelaySeconds`,
`retryMaxDelaySeconds`, `retryBackoffMultiplier` (1-10), and `retryJitterRatio`
(0-1, default 0.2). The first retry waits for the initial delay; each later
retry multiplies the previous delay by the backoff multiplier until
`retryMaxDelaySeconds` is reached. Jitter reduces the capped delay by up to the
configured ratio, so actual delays stay bounded and spread out. PostgreSQL
database time decides when `nextRetryAt` is due; schedulers never dispatch a
retry early.

Handlers can signal failure intent by throwing `TaskHandlerError` (retryable by
default), `RetryableTaskError`, `NonRetryableTaskError`, or
`TaskConfigurationError`. Unknown handler errors are treated as retryable;
configuration and non-JSON result serialization errors are terminal. A failed
attempt is preserved as `FAILED`; a retryable failure with attempts remaining
moves the task to `RETRY_WAIT` with a structured, sanitized error object
(name, message, category, retryability, optional code, attempt, maxAttempts,
and `retryExhausted` when terminal). Exhausted retries become terminal `FAILED`
and are never automatically dispatched again. Handler failures are persisted as
task outcomes; PostgreSQL persistence, transaction, and heartbeat failures are
surfaced to BullMQ instead of being recorded as handler failures.

Workers receive a `TaskHandlerContext` as the second `handle` argument with
`taskExecutionId`, `workflowExecutionId`, `taskKey`, `attemptId`,
`attemptNumber`, and a stable logical `idempotencyKey`
(`task-execution:<taskExecutionId>`). That key is stable across retries of the
same logical task execution and is intended for downstream idempotency use.
PostgreSQL fencing prevents stale workers from mutating database state, and
outbox publisher retries keep a stable `jobId` (`Outbox.id`) so duplicate
publication is deduplicated by BullMQ. These are not exactly-once guarantees:
at-least-once queue delivery, crash recovery, and handler retries can replay
work, so external side effects still require idempotency or fencing at the
downstream system.

Redis is transport only. If Redis is unavailable, dispatch outbox rows stay
`PENDING`; failed or timed-out queue publication (bounded per attempt by
`OUTBOX_PUBLISH_TIMEOUT_MS`, default 5000ms) is recorded as `FAILED` with
sanitized, bounded `lastError` and a retry time, while committed task dispatch
state remains recoverable from PostgreSQL. When connectivity returns, the
publisher reclaims due `FAILED` or stale `PROCESSING` rows, republishes with
the same `jobId`, and acknowledges only its own claim. PostgreSQL outage during worker or
scheduler work rolls back the transaction; a completion is acknowledged to
BullMQ only after PostgreSQL commits. If a heartbeat cannot persist, ownership
is not extended, the worker treats the job as an infrastructure failure, and
an expired lease can be recovered after connectivity returns. Stale workers
still holding old lease tokens/fencing generations cannot complete or fail the
new attempt.

Workflow status stays `RUNNING` while tasks are `RETRY_WAIT`, `READY`,
`QUEUED`, `RUNNING`, or `BLOCKED`. A permanent task failure (non-retryable
error or exhausted retries) fails the workflow on the next reconciliation.
Dependents of a failed prerequisite remain `BLOCKED` and are never dispatched;
already completed independent tasks keep their results. Concurrent
reconciliations are serialized by the workflow row lock and conditional
workflow updates, so an older observation cannot overwrite a newer terminal
state.

Structured logs use bounded, safe identifiers and sanitized error text (control
characters removed, credentials redacted, length capped) without raw
configuration payloads or stack traces. Events include `task.retry.scheduled`,
`task.retry.eligible`, `task.retry.dispatched`, `task.retry.exhausted`,
`task.failure.non_retryable`, `task.attempt.timed_out`,
`task.ownership.lost`, `outbox.publish.failed`, `outbox.publish.recovered`,
`outbox.claim.lost`, `outbox.connectivity.failure`,
`scheduler.database.failure`, and `worker.database.failure`.

Known limits: BullMQ delivery is at-least-once; PostgreSQL and Redis remain
single points of availability during an outage (work resumes after recovery,
but dispatch is paused while either is down); there is no cross-system
distributed transaction for external side effects; retry policy changes only
apply to future executions or new snapshots, not already-running tasks; and
jitter is best-effort randomized rather than a strict per-task schedule.

## Advanced workflows (Phase 8)

Phase 8 builds on the same PostgreSQL row locks, transactional outbox rows,
BullMQ transport jobs, worker leases, fencing tokens, and retry snapshots used
by Phases 3-7. It adds nullable/reversible schema additions and one migration
(`20261229130000_phase8_advanced_workflows`) rather than changing or resetting
earlier migrations. PostgreSQL remains the only coordination authority; no
Redis lock or external workflow engine is used.

### Pause, resume, and cancel

OWNER and ADMIN organization members can control executions through:

- `POST /organizations/:organizationId/workflows/:workflowId/executions/:executionId/pause`
- `POST /organizations/:organizationId/workflows/:workflowId/executions/:executionId/resume`
- `POST /organizations/:organizationId/workflows/:workflowId/executions/:executionId/cancel`

All control routes validate UUIDs, scope the execution to the organization and
workflow, require an authenticated member, and return `403` for non-privileged
members, `404` for another tenant's execution, and `409` for invalid state
transitions.

Pause is allowed only while an execution is `RUNNING`. The pause transaction
locks the workflow row, transitions atomically to `PAUSED`, and leaves existing
task attempts and results intact. While paused, the scheduler does not release
dependents, promote due retries, or dispatch `READY` work. The outbox publisher
does not publish dispatch rows for paused workflows; it defers pending rows by
moving `nextAttemptAt` into the future and recording
`PAUSED_OUTBOX_DEFER_REASON`, and it marks non-dispatchable rows cancelled.
BullMQ jobs consumed for a paused task are delayed with `moveToDelayed` and
`DelayedError` without creating another outbox row or attempt. A handler that
was already claimed before pause may still complete or fail; a failure may
persist `RETRY_WAIT` and `nextRetryAt`, but that retry is never promoted while
paused.

Resume is allowed only from `PAUSED`. The resume transaction locks the workflow
row, transitions back to `RUNNING`, clears the pause deferral on still-dispatchable
outbox rows (`nextAttemptAt = null`, `lastError = null`), and re-evaluates
dependency readiness. It does not create duplicate dispatch rows, attempts, or
reset `nextRetryAt`; concurrent resume requests are serialized by the workflow
row lock, and only one transition succeeds.

Cancel accepts `RUNNING` or `PAUSED` (and repeated cancellation requests while
`CANCELLING`/`CANCELLED` are idempotent). While active `RUNNING` work exists,
cancellation transitions atomically to `CANCELLING`, marks all non-active tasks
(`BLOCKED`, `READY`, `QUEUED`, `RETRY_WAIT`, `WAITING_APPROVAL`) `CANCELLED`
with a `WORKFLOW_CANCELLED` error, and cancels their pending/failed/processing
dispatch outbox rows so no new attempt can be dispatched. Completed results and
attempt history are preserved. Active handler attempts may finish (or fail);
their results are preserved, but failures during cancellation are recorded as a
cancelled attempt rather than scheduling a retry. When no active `RUNNING` task
remains, the scheduler transitions `CANCELLING` to `CANCELLED` with `completedAt`
and re-sweeps any non-active tasks or dispatch outbox rows that raced with the
initial cancellation transaction. Lease recovery during cancellation retires an
expired attempt as `TIMED_OUT` without retry, and stale fencing tokens can never
overwrite cancellation or a newer state.

Cancellation is cooperative. The worker passes a cooperative cancellation
context to handlers and exposes a checkpoint; handlers that call it can stop
early when cancellation is requested. Long-running or CPU-bound handlers that
never check the cancellation signal are not forcibly interrupted: their attempt
still holds its lease until completion, failure, or lease expiry, and the
workflow remains `CANCELLING` until that active work resolves. External side
effects still require idempotency or downstream fencing.

### Conditional dependencies and branching

Task dependencies accept `SUCCESS`, `FAILURE`, and `ALWAYS` conditions (also
accepted on task-dependency create/update DTOs). The central evaluator in
`src/dependency/dependency-evaluator.ts` evaluates each edge against persisted
predecessor task outcomes:

- `SUCCESS` is satisfied only by a `COMPLETED` predecessor.
- `FAILURE` is satisfied only by a `FAILED` predecessor.
- `ALWAYS` is satisfied by any terminal predecessor (`COMPLETED`, `FAILED`,
  `SKIPPED`, or `CANCELLED`).
- Unknown/unsupported conditions fail closed and never satisfy an edge, so a
  task with one is skipped rather than executed.

Multiple dependencies are combined with AND semantics: every edge must be
satisfied. A task is finalized only once every predecessor is terminal, which
keeps branching deterministic when schedulers and workers update different
predecessors concurrently. Unsatisfied tasks transition to the new `SKIPPED`
status with a `DEPENDENCY_CONDITION_NOT_MET` error, `completedAt`, zero attempts,
and no dispatch outbox row. Skipped paths cascade in the same locked scheduler
transaction, so unselected branches can never deadlock or execute.

A branching definition can model alternative success/failure paths. For
example, given a `root` task with edges:

- `root -> success-handler` with `condition: SUCCESS`
- `root -> failure-handler` with `condition: FAILURE`
- `root -> cleanup-handler` with `condition: ALWAYS`

When `root` completes, `success-handler` and `cleanup-handler` run and
`failure-handler` is `SKIPPED`. When `root` fails, `success-handler` is
`SKIPPED`, while `failure-handler` and `cleanup-handler` run. A join task with
`SUCCESS` edges from both `failure-handler` and `cleanup-handler` waits for both
(AND) before executing. If a branch that was skipped feeds another `SUCCESS`
branch, that downstream branch is also `SKIPPED`, as verified by the Phase 8
integration tests and manual fixtures.

Workflow aggregation waits for all tasks to reach a terminal state before
finalizing. If any task is `FAILED`, the workflow becomes `FAILED` even when
failure/always branches completed successfully; otherwise all
`COMPLETED`/`SKIPPED` tasks yield `COMPLETED`. In particular, rejecting an
approval gate makes the gate task `FAILED`, so the workflow ends `FAILED` after
its selected failure branches settle, while the gate's `SUCCESS` branch is
`SKIPPED`.

### Approval gates

A task definition with handler key `approval.gate` is an approval gate. When a
gate is a ready root task (or becomes ready through dependency evaluation), the
scheduler transitions the task execution to `WAITING_APPROVAL` and creates a
persistent `ApprovalRequest` row tied to the execution and task execution
(unique per task execution). The gate does not create a dispatch outbox row and
never holds a worker lease or open database transaction while waiting; all
scheduler/worker transactions commit and release their locks, so approval can
wait indefinitely without consuming worker capacity.

OWNER and ADMIN members can decide requests with:

- `GET /organizations/:organizationId/workflows/:workflowId/executions/:executionId/approvals?status=PENDING&page=1&limit=20` (any member; filter by `PENDING`, `APPROVED`, or `REJECTED`)
- `POST /organizations/:organizationId/workflows/:workflowId/executions/:executionId/approvals/:approvalId/approve`
- `POST /organizations/:organizationId/workflows/:workflowId/executions/:executionId/approvals/:approvalId/reject`

Decision bodies may include an optional trimmed `comment` up to 2000
characters. Decisions are transactional under the workflow row lock and are
allowed while the execution is `RUNNING` or `PAUSED`. Approving moves the gate
task to `COMPLETED` with a result storing the approval ID, decision, decider,
timestamp, and comment; rejecting marks the gate task `FAILED` with error code
`APPROVAL_REJECTED` (non-retryable, zero worker attempts), which selects
`FAILURE` branches, skips `SUCCESS` branches, and eventually fails the workflow.
The first decision is immutable: repeating the same decision returns `200` with
the original decider/timestamp/comment (ignoring later comments), while a
conflicting decision returns `409`. Decisions on a cancelled execution return
`409`, and pending requests remain historical records when cancellation cancels
the waiting task. Dependency readiness is re-evaluated when the execution is
resumed or on the next scheduler reconciliation. No approval expiry is
implemented in this phase; requests remain pending until decided or cancelled.

### API documentation and schema notes

Swagger is enabled on the API process at `/docs` (generated from controller
decorators). The Phase 8 migration adds `DependencyCondition.FAILURE`/`ALWAYS`,
`TaskExecutionStatus.WAITING_APPROVAL`/`SKIPPED`,
`OutboxStatus.CANCELLED`, the `ApprovalStatus` enum, and the
`ApprovalRequest` model with foreign keys to the workflow execution and task
execution. Existing Phase 3-7 execution snapshots, immutable published
versions, outbox IDs, lease fencing, retry timing, and event history remain
unchanged.

Known Phase 8 limits: cancellation cannot interrupt a handler that ignores
cooperative checkpoints; approvals have no automatic expiry/escalation; branch
conditions are evaluated from task status only (no expression language or
payload-based conditions); skipped tasks are terminal and cannot be manually
re-run through an API; and there is no bulk approval or notification delivery
beyond REST listing and events.

## Observability and performance (Phase 9)

Phase 9 adds local, dependency-light observability to the existing API,
scheduler, and worker processes. It does not change the Phase 3-8 execution
authority: PostgreSQL remains the source of truth, BullMQ remains transport,
and telemetry failures are caught so they cannot fail business operations.
The migration `20261230120000_phase9_observability` only adds nullable
`WorkflowExecution.correlationId` and `traceId` columns plus composite
`WorkflowEvent` indexes on `(workflowExecutionId, occurredAt, id)` and
`(workflowExecutionId, eventType, occurredAt, id)`.

### Structured logging and correlation

All three processes emit JSON-compatible structured logs with `timestamp`,
`severity`, `service`, `environment`, request/`correlationId`, trace/`spanId`,
and optional workflow/task/attempt/worker IDs and `errorCategory`/`errorCode`.
Strings are bounded and sensitive keys/values are redacted; legacy Nest log
messages are normalized into the same shape. Successful probe requests for
`/health*` and `/metrics` do not emit access-log noise, though they are still
counted in metrics.

The API accepts or generates `x-request-id`, `x-correlation-id`, and W3C
`traceparent` headers. Creation persists the execution's `correlationId` and
`traceId`; scheduler initialization/dispatch, transactional outbox rows,
BullMQ jobs (`{ taskExecutionId, workflowExecutionId, correlationId, traceId }`),
worker claims/attempts, retries, and lease recovery carry the same logical
context. Lifecycle `WorkflowEvent` rows store correlation/trace metadata in
their payload transactionally. W3C `traceparent` values can be propagated and
lightweight spans can be exported through a pluggable `SpanExporter`; the
default is a no-op exporter, so no paid tracing service is required. The
tracing context is optional and degrades to no-ops on failure.

### Execution history and inspection APIs

`WorkflowEvent` remains the durable execution history and is written in the
same transactions as state transitions. Events are ordered deterministically
and exposed with limit/page/cursor pagination; keyset cursors use the event ID
and reject malformed or unknown cursors. Payloads are sanitized before
persistence/read so secrets, tokens, headers, and oversized fields are not
exposed.

Tenant-isolated inspection endpoints live under the existing execution route
and use fixed batched queries rather than per-task/per-event N+1 reads:

- `GET /organizations/:organizationId/workflows/:workflowId/executions/:executionId/summary`
- `GET .../executions/:executionId/tasks?page=1&limit=50&status=RUNNING`
- `GET .../executions/:executionId/tasks/:taskExecutionId/attempts`
- `GET .../executions/:executionId/branches`
- `GET .../executions/:executionId/events?page=1&limit=50&order=asc&cursor=<eventId>`

Summaries aggregate task/attempt/approval/retry/skip state and correlation
metadata. Task reads expose safe worker and lease status (worker ID/status,
heartbeat, expiry, fencing token as a string) but never lease tokens or raw
payloads. Branch reads show skip reasons and dependency condition outcomes.
Every operation first enforces organization membership and workflow/execution
scoping, returning `404` for another tenant's records.

### Metrics

`GET /metrics` on the API and on the standalone scheduler/worker health ports
renders Prometheus text format. Metrics cover HTTP requests, dependency checks,
workflow/task transitions, scheduler cycles/operations, outbox publication and
row age, worker jobs/failures, terminal executions, and process up/memory
state. Labels come from a fixed allowlist (method, route, status class,
outcome, operation, dependency, process, transition, retry, reason, result),
and each metric has a bounded series cap with dropped observations counted;
IDs, payloads, and per-user/task labels are never used. Set `METRICS_TOKEN` to
require `Authorization: Bearer <token>` or `x-metrics-token`, or set
`METRICS_ENABLED=false` to return `404`. Scrape each process separately; this
is not a cross-replica aggregation layer.

### Health, readiness, and shutdown

The API serves `/health/live` (alias `/health/liveness`), `/health/ready`
(alias `/health/readiness`), `/health/dependencies` (alias `/health/deps`),
and `/health`. The scheduler and worker serve the same health/metrics routes on
standalone ports (`SCHEDULER_HEALTH_PORT`, default `3031`; `WORKER_HEALTH_PORT`,
default `3032`; disabled with `HEALTH_HTTP_ENABLED=false`; host overridden with
`HEALTH_HOST`). Liveness is independent of external dependencies and remains
`200` during graceful shutdown, while readiness returns `503` when shutting
down or when a dependency check fails. Dependency checks cache results for
`HEALTH_CACHE_TTL_MS`, use a timeout of `HEALTH_CHECK_TIMEOUT_MS`, and are
bounded: the API checks PostgreSQL; the scheduler and worker check PostgreSQL
and Redis. Failures return structured degraded reports without exposing stack
traces or credentials. Shutdown hooks mark readiness draining before process
exit.

### Performance checks

`npm run benchmark:phase9` runs the repeatable benchmark harness in
`benchmarks/phase9-benchmarks.ts` against a temporary PostgreSQL database
created and migrated for the run and unique BullMQ queues obliterated
afterwards. It measures polling, graph builds, execution creation, scheduler
dispatch/reconciliation, lock contention, outbox publication, BullMQ bulk add,
inspection query counts, and query plans, and writes
`test-data/phase9-benchmarks.json`. Results are local single-process samples,
not production SLOs; unit tests avoid wall-clock thresholds. Phase 9
optimizations include batched blocked-dependency evaluation, batched
scheduler READY dispatch/outbox/events, batched outbox row loading and
transactional publication acknowledgements, and fixed-query inspection reads.

Known Phase 9 limits: metrics and traces are process-local unless scraped or
exported; the default trace exporter is a no-op; there is no log shipping or
retention policy; event cursor continuation uses a composite `OR` predicate
whose query plan may filter rows until a dedicated seek expression is added;
and observability intentionally avoids payload capture, so debugging relies on
IDs, sanitized errors, events, and metrics rather than raw task data.

## Manual API checks

The checked-in Postman collection is generated from
`postman/build-manual-collection.mjs`. Run `npm run postman:build` after editing
the generator. Start PostgreSQL, Redis, and the API, scheduler, and worker
processes in separate terminals (`npm run start`, `npm run start:scheduler`,
and `npm run start:worker`, or their `:dev` variants), then run
`npm run seed:manual` followed by `npm run postman:test` to run the collection
with Newman. The collection includes a Phase 8 folder covering execution
pause/resume/cancel, approval gates, approval decisions, and conditional
branching, plus a Phase 9 folder covering liveness/readiness/dependency health,
metrics on all three processes, execution summary/tasks/attempts/branches/events
inspection, cursor pagination, sanitization, validation, and tenant isolation.
It runs while the API, scheduler, and worker are all live because the collection
polls scheduler and worker execution outcomes and checks their standalone health
ports. The environment defaults to API port `3030`, scheduler health port
`3031` (`schedulerHealthUrl`), and worker health port `3032` (`workerHealthUrl`);
after seeding, update `baseUrl`, `noCookieBaseUrl`, `schedulerHealthUrl`, and
`workerHealthUrl` in `test-data/manual-api.postman_environment.json` if those
ports differ. Keep `localhost` and `127.0.0.1` as distinct hosts so
cookie-dependent and cookie-isolated checks remain separate. Each run creates
fresh temporary users, organizations, workflows, and executions, and does not
delete them.

## Authentication configuration

The browser auth routes require distinct `JWT_ACCESS_SECRET` and
`JWT_REFRESH_SECRET` values of at least 32 bytes. Generate independent values
with `openssl rand -base64 48`; never commit them. Set
`JWT_ACCESS_TOKEN_EXPIRATION=15m` and `JWT_REFRESH_TOKEN_EXPIRATION=7d` to configure
token lifetimes. Durations use seconds, minutes, hours, or days (`s`, `m`, `h`,
`d`); defaults are `15m` and `30d`. `COOKIE_DOMAIN` is optional, and
`COOKIE_SAME_SITE` defaults to `lax`.

Set `CORS_ORIGINS` to a comma-separated list of exact frontend origins (for
example, `http://localhost:5173`). Wildcards are rejected. Production requires
HTTPS origins and uses Secure cookies. State-changing requests must include an
allowed `Origin`; this origin check plus SameSite cookies is the CSRF defense.
Credentials are never returned in JSON. Refresh-token reuse revokes the
associated session.

The API also applies a process-local rate limit of 100 requests per client IP
per minute through Nest's throttler guard. When running behind a reverse proxy,
configure Express to trust only that proxy so client IP tracking is accurate.
The default in-memory storage is per application instance; use shared storage
if limits must be consistent across multiple replicas.

## Organizations

Organization operations require an authenticated access cookie. Membership is
resolved from PostgreSQL for every organization-scoped request; JWT claims do
not grant organization roles.

- `POST /organizations`
- `GET /organizations`
- `GET /organizations/:organizationId`
- `PATCH /organizations/:organizationId`
- `GET /organizations/:organizationId/members`
- `PATCH /organizations/:organizationId/members/:memberId/role`
- `DELETE /organizations/:organizationId/members/:memberId`
- `DELETE /organizations/:organizationId/members/me`

Organization updates and member management require OWNER or ADMIN access.
Only an OWNER can assign the OWNER role or perform ownership transfer. The
system prevents removing or demoting the final OWNER.

## Workflow definitions

Workflow definition routes are scoped to an organization and require an
authenticated user who is a member of that organization. Any member can list
and view workflows; OWNER and ADMIN can create, update, and archive them.
Creating a workflow also creates its first DRAFT version. Workflow metadata
updates do not modify version contents.

- `POST /organizations/:organizationId/workflows`
- `GET /organizations/:organizationId/workflows?page=1&limit=20&search=report`
- `GET /organizations/:organizationId/workflows/:workflowId`
- `PATCH /organizations/:organizationId/workflows/:workflowId`
- `DELETE /organizations/:organizationId/workflows/:workflowId` (archives)

Archived workflows are omitted from listings and cannot be updated through
these routes. Archived workflows cannot start new executions.

OWNER and ADMIN can create a new DRAFT version with
`POST /organizations/:organizationId/workflows/:workflowId/versions`. The
highest-numbered existing version is copied, including task definitions and
dependencies; copied tasks receive new IDs and dependencies are rewired. Version
status does not affect the source selection, so archived versions remain in
history and can be used as the source for a new draft. A workflow with no
versions starts at version 1. Version creation is serialized per workflow;
archived workflows cannot receive new versions.

OWNER and ADMIN can publish a DRAFT version with
`POST /organizations/:organizationId/workflows/:workflowId/versions/:versionId/publish`.
Publishing checks the exact organization/workflow/version scope, requires each
task to have a nonblank key, name, and handler key plus object configuration,
and rejects dependency cycles. PUBLISHED and ARCHIVED versions cannot be
published. The version row is locked throughout validation and the status
change; successful publishing sets `publishedAt` and does not modify tasks.

Any organization member can start a workflow execution with
`POST /organizations/:organizationId/workflows/:workflowId/executions`. The
server chooses the highest-numbered PUBLISHED version; clients cannot select a
version ID. The workflow row is locked while the version is selected and the
execution is created, serializing this operation with publishing, draft
creation, and workflow archiving. The workflow execution and its initial
BLOCKED task executions are created transactionally and pinned to the same
version. An Outbox event is recorded in that transaction for future processing.

## Task definitions

Task definitions are scoped to a workflow version and its organization.
Members can list and read tasks; OWNER and ADMIN can create, update, and delete
them, and writes are allowed only while the version is DRAFT. Task keys are
lowercase kebab-case; handler keys are lowercase identifiers. Configuration
must be a JSON object. Deletion returns a conflict while a task is referenced
by dependencies or task executions.

- `POST /organizations/:organizationId/workflows/:workflowId/versions/:versionId/tasks`
- `GET /organizations/:organizationId/workflows/:workflowId/versions/:versionId/tasks?page=1&limit=20`
- `GET /organizations/:organizationId/workflows/:workflowId/versions/:versionId/tasks/:taskId`
- `PATCH /organizations/:organizationId/workflows/:workflowId/versions/:versionId/tasks/:taskId`
- `DELETE /organizations/:organizationId/workflows/:workflowId/versions/:versionId/tasks/:taskId`

`handlerKey` identifies the handler the worker resolves at claim time; jobs
whose key is unregistered remain queued and are retried without creating a
failed attempt. Task definitions also store the retry policy (`maxAttempts`,
`retryInitialDelaySeconds`, `retryMaxDelaySeconds`, `retryBackoffMultiplier`,
and `retryJitterRatio`); published versions snapshot those values onto each
`TaskExecution` so later draft edits cannot change a running execution's
policy. Dependency graph validation runs when a version is published.

OWNER and ADMIN can also create, update, and delete task dependencies in a
DRAFT version. Both referenced tasks must belong to that version; duplicate
edges return a conflict. Dependency mutations do not perform DAG validation.

- `POST /organizations/:organizationId/workflows/:workflowId/versions/:versionId/dependencies`
- `PATCH /organizations/:organizationId/workflows/:workflowId/versions/:versionId/dependencies/:dependencyId`
- `DELETE /organizations/:organizationId/workflows/:workflowId/versions/:versionId/dependencies/:dependencyId`

## Compile and run the project

```bash
# development
$ npm run start

# watch mode
$ npm run start:dev

# production mode
$ npm run start:prod
```

## Run tests

```bash
# unit tests
$ npm run test

# e2e tests
$ npm run test:e2e

# test coverage
$ npm run test:cov
```

## Deployment

When you're ready to deploy your NestJS application to production, there are some key steps you can take to ensure it runs as efficiently as possible. Check out the [deployment documentation](https://docs.nestjs.com/deployment) for more information.

If you are looking for a cloud-based platform to deploy your NestJS application, check out [Mau](https://mau.nestjs.com), our official platform for deploying NestJS applications on AWS. Mau makes deployment straightforward and fast, requiring just a few simple steps:

```bash
$ npm install -g @nestjs/mau
$ mau deploy
```

With Mau, you can deploy your application in just a few clicks, allowing you to focus on building features rather than managing infrastructure.

## Observability

Phase 9's built-in, local observability (structured JSON logs, correlation and
lightweight no-op-optional tracing, transactional execution history, bounded
`/metrics`, and independent liveness/readiness/dependency health endpoints) is
documented above and requires no external service. The project also remains
compatible with the optional third-party NestJS Observe integration described
below.

[NestJS Observe](https://observe.nestjs.com) automatically instruments your NestJS application, giving you deep visibility into your system with minimal setup:

- **Distributed tracing:** Follow requests across services and understand how they flow through your system.
- **Waterfall analysis:** Visualize request execution and identify slow operations, bottlenecks, and unexpected delays.
- **Performance analysis:** Analyze application performance in real time and quickly pinpoint areas that need optimization.
- **Metrics:** Track key application and infrastructure metrics to understand system health and performance trends.
- **Logging:** Centralize and correlate logs with traces and other telemetry to make debugging easier.
- **Error tracking:** Detect errors quickly and investigate their root causes with the surrounding context.
- **SLA monitoring:** Track service-level objectives and identify when your application is approaching or exceeding defined thresholds.
- **Alarms and alerts:** Set up alerts for critical errors, performance degradation, SLA violations, and other anomalies so your team can react quickly.

The `@nestjs/observe` package remains an optional integration. To connect it, run this and approve the code it prints at [observe.nestjs.com/link](https://observe.nestjs.com/link) - signing up for free if you have no account:

```bash
$ npx @nestjs/observe link
```

It writes the app key and secret into `.env` and makes every `nest start` script (`start`, `start:dev`, `start:debug`) load it. In production, set `OBSERVE_APP_KEY` and `OBSERVE_APP_SECRET` in the environment instead.

Or do it by hand: create an application and an API key at [observe.nestjs.com](https://observe.nestjs.com), and set the pair as `OBSERVE_APP_KEY` and `OBSERVE_APP_SECRET` in the environment the app runs in.

The free plan needs no payment details and covers 300,000 events a month. You can also browse the [live demo](https://www.observe-demo.nestjs.com/dashboard) first - the whole dashboard over a busy service's data, with nothing to install.

## Resources

Check out a few resources that may come in handy when working with NestJS:

- Visit the [NestJS Documentation](https://docs.nestjs.com) to learn more about the framework.
- For questions and support, please visit our [Discord channel](https://discord.gg/G7Qnnhy).
- To dive deeper and get more hands-on experience, check out our official video [courses](https://courses.nestjs.com/).
- Deploy your application to AWS with the help of [NestJS Mau](https://mau.nestjs.com) in just a few clicks.
- Auto-instrument your application with [NestJS Observe](https://observe.nestjs.com). Distributed tracing, metrics, and logging made easy. Error tracking and performance monitoring for your NestJS applications.
- Visualize your application graph and interact with the NestJS application in real-time using [NestJS Devtools](https://devtools.nestjs.com).
- Need help with your project (part-time to full-time)? Check out our official [enterprise support](https://enterprise.nestjs.com).
- To stay in the loop and get updates, follow us on [X](https://x.com/nestframework) and [LinkedIn](https://linkedin.com/company/nestjs).
- Looking for a job, or have a job to offer? Check out our official [Jobs board](https://jobs.nestjs.com).

## Support

Nest is an MIT-licensed open source project. It can grow thanks to the sponsors and support by the amazing backers. If you'd like to join them, please [read more here](https://docs.nestjs.com/support).

## Stay in touch

- Author - [Kamil Myśliwiec](https://twitter.com/kammysliwiec)
- Website - [https://nestjs.com](https://nestjs.com/)
- Twitter - [@nestframework](https://twitter.com/nestframework)

## License

Nest is [MIT licensed](https://github.com/nestjs/nest/blob/master/LICENSE).

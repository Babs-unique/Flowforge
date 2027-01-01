# Manual API Test Data

The seed script creates or reuses local development fixtures only. It does not
delete existing records.

## Generate the data

```bash
cd backend
npm run seed:manual
```

The script prints all generated resource IDs and writes:

- `test-data/manual-api-seed-output.json`
- `test-data/manual-api.postman_environment.json`

Import the JSON environment into Postman. It contains the local API URL,
standalone scheduler/worker health URLs (`schedulerHealthUrl` port `3031` and
`workerHealthUrl` port `3032` by default), test-account credentials,
organization IDs, workflow IDs, and version IDs.

## Test accounts

| Account  | Email                   | Password        | Membership                      |
| -------- | ----------------------- | --------------- | ------------------------------- |
| Owner A  | `owner-a@example.test`  | `FlowForge123!` | OWNER in Acme, MEMBER in Globex |
| Member A | `member-a@example.test` | `FlowForge123!` | MEMBER in Acme                  |
| Owner B  | `owner-b@example.test`  | `FlowForge123!` | OWNER in Globex                 |

## Seeded workflows

- **Order Processing**: PUBLISHED v1 linear DAG, DRAFT v2 diamond DAG,
  PUBLISHED v3 linear DAG, and ARCHIVED v4 on an active workflow for isolated
  archived-version mutation checks.
- **Inventory Synchronization**: PUBLISHED version with disconnected/parallel
  tasks.
- **Cyclic Publishing Rejection**: DRAFT version with `cycle-a -> cycle-b` and
  `cycle-b -> cycle-a`.
- **Legacy Billing**: Workflow with `archivedAt` set, PUBLISHED v1 with tasks,
  and ARCHIVED v2 for status-level immutability testing.
- **Globex Incident Response**: PUBLISHED linear workflow owned by Globex.
- **Worker Echo Verification**: PUBLISHED parallel tasks using the registered
  `example.echo` handler; the worker completes both tasks and the workflow.
- **Worker Failure Verification**: PUBLISHED task using the registered
  `example.fail` handler; the worker fails the task and the workflow.
- **Worker Dependency Verification**: PUBLISHED two-task linear workflow using
  the registered `example.echo` handler; the collection verifies the successor
  starts only after its predecessor completes.
- **Worker Approval Verification**: PUBLISHED approval gate using the
  `approval.gate` handler with a `SUCCESS` follow-up branch and a `FAILURE`
  rejection branch. It supports pause/resume/cancel and approve/reject checks;
  approving completes the workflow after the follow-up runs, while rejecting
  marks the gate `FAILED` (`APPROVAL_REJECTED`), skips the success branch, runs
  the failure branch, and fails the workflow.
- **Worker Branching Verification**: PUBLISHED conditional branching workflow
  whose `example.fail` root selects `FAILURE` and `ALWAYS` branches, skips the
  `SUCCESS` branch (`SKIPPED`, no attempts), and joins the two selected branches
  with an AND dependency before the workflow fails.
- The worker verification fixtures use registered handlers. Because published
  versions are immutable, the seed script creates and publishes the next version
  when an older fixture version no longer matches the expected task specs.

No execution records are seeded.

## Suggested Postman order

1. Register/login test accounts through `/auth/login`.
2. Call `/auth/me`.
3. Create/list/get organizations and verify OWNER/MEMBER visibility.
4. Use Acme organization routes to:
   - list workflows;
   - get and update workflow metadata;
   - list tasks and dependencies;
   - get exact workflow versions.
5. Use Owner A to create a new DRAFT from Order Processing v3.
   Confirm the copied task IDs differ from v3.
6. Mutate the new draft:
   - add/update/delete a task;
   - add/update/delete a dependency.
7. Try the same mutations on Order v1/v3 and Legacy Billing.
8. Publish the cyclic workflow and expect a 422 cycle error.
9. Publish a valid draft and verify `publishedAt`.
10. Start executions only for PUBLISHED workflows.
11. Attempt draft, archived, cross-organization, malformed UUID, and unauthenticated requests.

## Run the full Postman collection

The sequential collection is `postman/FlowForge Manual API.postman_collection.json`.
Its builder is `postman/build-manual-collection.mjs`; from `backend/`, rebuild it
with:

```bash
node postman/build-manual-collection.mjs
```

Before each run, start PostgreSQL, Redis, the API at the environment's
configured URL, the scheduler process (`npm run start:scheduler:dev`), and the
worker process (`npm run start:worker:dev`), then refresh the seeded fixtures:

```bash
npm run seed:manual
npm run postman:test
```

Import both `postman/FlowForge Manual API.postman_collection.json` and
`test-data/manual-api.postman_environment.json` into Postman. Select the
**FlowForge Manual API** environment, open the collection's **Run** action,
select all requests, and run one iteration. Collection Runner executes requests
in the listed order and checks expected status codes and important response
data. It captures newly created resource IDs automatically.

The collection covers every currently implemented HTTP route:

- Authentication: register, login, refresh, logout, logout-all, and current user.
- Organizations: create, list, get, update, member listing, role changes, leave,
  and member removal. Membership invitation/addition is not an implemented
  endpoint.
- Workflows: create/list/get/update/archive, version creation and exact-version
  retrieval, and publishing.
- Tasks and dependencies: create/list/get/update/delete tasks and
  create/update/delete dependencies.
- Executions: creation, automatic pinning to the latest published version,
  rejection when no published version exists, rejection for archived
  workflows, and reading execution details scoped to the organization and
  workflow.
- Scheduler and worker pipeline: the scheduler initializes pending executions,
  dispatches ready tasks through outbox rows, releases a blocked successor only
  after its predecessor completes, the worker claims tasks and creates attempts,
  successful handlers complete tasks with echoed results, and a registered
  handler failure fails both the task and workflow. The collection polls the
  execution endpoint until these transitions reach a terminal status.
- Phase 8 advanced workflows: pause/resume/cancel authorization and state
  transitions, idempotent repeated cancel, approval listing as a member and
  forbidden pause/approval as a member, persistent approval request waiting
  without a worker lease, approve/reject decisions with idempotency and
  conflicting-decision `409`, approved and rejected branch outcomes, cancelled
  waiting-approval cleanup with late-approval `409`, and conditional
  `FAILURE`/`ALWAYS` branches with `SKIPPED` success branch and AND join.
- Phase 9 observability and inspection: API liveness/readiness/dependency health,
  scheduler and worker standalone readiness and process-identifying metrics,
  bounded Prometheus `/metrics` output, execution summary/tasks/attempts/branches/
  events endpoints, safe worker/lease fields without lease tokens, sanitized
  event payloads, keyset cursor continuation without duplicates, invalid/unknown
  cursor and filter validation, and cross-tenant `404` isolation. The Phase 9
  folder inspects the completed Phase 8 branching execution and requires the
  scheduler and worker health servers running alongside the API.
- Phase 10 API security and documentation: baseline security headers, no-store
  cache policy and restrictive CSP on root/error responses, Swagger UI HTML and
  `/docs-json` route/security/summary/response/schema checks, safe validation
  error envelopes with echoed `x-request-id`, safe unauthenticated 401 envelopes,
  and JSON 404 envelopes for unknown routes. Cookie path/HttpOnly/SameSite
  assertions and no-token/no-hash response checks are also exercised during
  registration. Rate-limit 429 and production-only CSRF rejection are covered by
  the E2E security suite rather than mutating the live default NODE_ENV during
  the manual collection.

It also exercises invalid DTOs and UUIDs, authentication failures, membership
authorization and tenant isolation, cyclic publishing rejection, draft,
published, and archived mutation restrictions, and execution-version pinning.
Access-token expiry is not time-waited; the collection checks invalid-token and
revoked-session behavior instead.

The collection creates a uniquely named user, organization, workflow, versions,
tasks, and executions on each run. It does not delete records, so test data
accumulates intentionally rather than risking deletion of development data.
It also changes and removes seeded memberships during authorization checks.
Rerun `npm run seed:manual` before repeating the collection; this restores the
seeded roles and memberships. The seed output and environment include generated
IDs, so re-import/refresh the environment after reseeding if those fixture IDs
changed.

`noCookieBaseUrl` uses `127.0.0.1` while normal requests use `localhost`, keeping
the negative-auth requests isolated from Postman's cookie jar for the normal API
host. `schedulerHealthUrl` and `workerHealthUrl` point at the standalone health
servers started by the scheduler and worker processes; update them if
`SCHEDULER_HEALTH_PORT`, `WORKER_HEALTH_PORT`, or `HEALTH_HOST` differ. Update
all URLs if the services run on different ports or hosts.

## Phase 9 benchmark data

`npm run benchmark:phase9` runs against a temporary PostgreSQL database and
isolated Redis/BullMQ queues, then writes local single-process samples to
`test-data/phase9-benchmarks.json`. Those measurements are comparative
engineering data, not production SLOs, and are not asserted by unit tests.

## Example task bodies

Create:

```json
{
  "taskKey": "notify-finance",
  "name": "Notify Finance",
  "description": "Notify the finance team after payment capture.",
  "handlerKey": "finance.notify",
  "configuration": {
    "channel": "email",
    "recipient": "finance@example.test"
  },
  "timeoutSeconds": 120,
  "maxAttempts": 4,
  "retryInitialDelaySeconds": 10,
  "retryMaxDelaySeconds": 300,
  "retryBackoffMultiplier": 1.5
}
```

Update:

```json
{
  "name": "Notify Finance Team",
  "timeoutSeconds": 180,
  "retryMaxDelaySeconds": 600
}
```

Create dependency:

```json
{
  "predecessorTaskId": "<task-id>",
  "dependentTaskId": "<task-id>",
  "condition": "SUCCESS"
}
```

Update dependency:

```json
{
  "condition": "SUCCESS"
}
```

Start execution:

```json
{
  "input": {
    "orderId": "order-001",
    "customerId": "customer-001"
  }
}
```

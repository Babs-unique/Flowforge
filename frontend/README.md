# FlowForge Frontend Brief

This is a codebase-grounded handoff for designing a future FlowForge frontend.
There is no frontend application or selected frontend framework in this
repository yet. This document describes the backend that exists today and
separates it from suggested UI presentation.

## Product

FlowForge is developer infrastructure for coordinating complete, multi-step
background workflows. A workflow is a versioned directed graph of task
definitions. Dependencies control when tasks are eligible; the scheduler
coordinates readiness and dispatch, and workers run registered handlers.

The product is not a generic job queue, cron manager, no-code automation
builder, or collection of unrelated workers. The user-facing value is durable
coordination of complex background processes: versioned definitions,
dependency-aware execution, parallel work, conditional paths, retries,
approvals, and recovery.

Product promise: **“Define the workflow. FlowForge handles its execution,
coordination, and recovery.”**

## What exists in this repository

The backend is a NestJS 12 / TypeScript application with three independently
executable processes:

- **API** — authentication, organization and membership management, workflow
  definitions, execution controls, approvals, inspection, health, metrics, and
  OpenAPI.
- **Scheduler** — reconciles workflow/task state, evaluates dependencies and
  branches, promotes retries, publishes transactional outbox messages, and
  recovers expired leases.
- **Worker** — consumes BullMQ messages, claims tasks with PostgreSQL leases
  and fencing tokens, runs registered handlers, renews heartbeats, and records
  results.

PostgreSQL through Prisma is authoritative for workflow and execution state.
Redis/BullMQ is at-least-once message transport, not the source of truth.
The repository also includes task-handler examples, test suites, manual seed
fixtures, and a sequential Postman collection.

## Domain model and lifecycle

- **Organization** — tenant boundary. Users have `OWNER`, `ADMIN`, or `MEMBER`
  memberships.
- **Workflow** — organization-scoped name/description and archive state.
- **Workflow version** — numbered `DRAFT`, `PUBLISHED`, or `ARCHIVED` snapshot.
  Draft contents can be edited; published versions are immutable. Creating a
  version copies the latest version. Execution creation selects the latest
  published version on the server; clients do not choose a version.
- **Task definition** — version-scoped key, display name, registered
  `handlerKey`, JSON configuration, timeout and retry settings.
- **Dependency** — directed edge within a version with condition `SUCCESS`,
  `FAILURE`, or `ALWAYS`. Publishing validates the graph and rejects cycles.
- **Workflow execution** — pinned to one published `workflowVersionId`.
  Workflow states: `PENDING`, `RUNNING`, `PAUSED`, `CANCELLING`, `COMPLETED`,
  `FAILED`, `CANCELLED`.
- **Task execution** — states: `BLOCKED`, `READY`, `QUEUED`, `RUNNING`,
  `RETRY_WAIT`, `WAITING_APPROVAL`, `COMPLETED`, `FAILED`, `SKIPPED`,
  `CANCELLED`. Attempts and safe worker/lease metadata are inspectable; lease
  secrets are not returned.
- **Approval request** — created by the registered `approval.gate` handler.
  Members can view requests; owners/admins can approve or reject.

The scheduler interprets `SUCCESS` as predecessor completion, `FAILURE` as
predecessor failure, and `ALWAYS` as any terminal predecessor. Multiple incoming
dependencies are combined. Tasks whose conditions are not met can be skipped;
execution status is aggregated from task outcomes.

## Existing HTTP API

The API base URL defaults to `http://localhost:3000`. The exact request and
response schemas, status codes, and route list are generated at
`GET /docs-json`; Swagger UI is at `/docs`. Prefer that OpenAPI document as the
integration contract instead of duplicating DTO assumptions in the frontend.

| Area             | Existing routes                                                                                                                                                          |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Auth             | `POST /auth/register`, `/auth/login`, `/auth/refresh`, `/auth/logout`, `/auth/logout-all`; `GET /auth/me`                                                                |
| Organizations    | `POST/GET /organizations`; `GET/PATCH /organizations/:organizationId`; `GET /organizations/:organizationId/members`; member role update and member leave/removal routes  |
| Workflows        | Under `/organizations/:organizationId/workflows`: list/create, get/update/archive; create a version, get an exact known version, and publish a draft                     |
| Task definitions | Under `/organizations/:organizationId/workflows/:workflowId/versions/:versionId/tasks`: list/create/get/update/delete                                                    |
| Dependencies     | Under the same version scope at `/dependencies`: create/update/delete                                                                                                    |
| Executions       | Under `/organizations/:organizationId/workflows/:workflowId/executions`: create; get details, summary, tasks, task attempts, branches, and events; pause, resume, cancel |
| Approvals        | Under `/organizations/:organizationId/workflows/:workflowId/executions/:executionId/approvals`: list, approve, reject                                                    |
| Operations       | `GET /health/live`, `/health/ready`, `/health/dependencies`, `/health`; `GET /metrics`                                                                                   |

Important current API limitations to account for:

- There is no endpoint to list workflow executions.
- There is no endpoint to list all versions of a workflow; the API exposes
  workflow version count/latest summary, creation of the next version, and
  retrieval by a known version ID.
- Execution creation chooses the latest published version; no client-supplied
  version override exists.

All normal JSON API responses use `{ statusCode, success, data }`; errors use
`{ statusCode, success, error, message, requestId? }`. Health and metrics
responses intentionally use their operational response shapes. List endpoints
are paginated; execution events additionally support cursor pagination.

## Authentication and permissions

Register/login set HttpOnly `flowforge_access` and `flowforge_refresh` cookies.
The refresh cookie is scoped to `/auth` and rotates on refresh. Responses do not
contain access or refresh tokens. Reusing a rotated refresh token revokes the
session. For a browser client:

- Send requests with credentials enabled (for example, `credentials: 'include'`
  or the chosen HTTP client's equivalent).
- Never read, copy, or store auth tokens in local storage, session storage, or
  JavaScript-managed state.
- Use `GET /auth/me` to restore the current user's public profile.
- Coordinate frontend origin with the backend `CORS_ORIGINS`; state-changing
  requests in production require a trusted `Origin`.
- Treat 401 as an expired/invalid session; attempt refresh according to a
  deliberate single-flight policy, then return to sign-in if refresh fails.
- Handle 403 as an authenticated permission denial. Organization non-members
  receive 404 to avoid tenant enumeration.

Server-side role rules:

- `MEMBER`: read organization resources and start executions.
- `ADMIN`: member capabilities plus edit/publish definitions, manage eligible
  memberships, control executions, and decide approvals.
- `OWNER`: admin capabilities plus owner membership management.

The frontend should use server responses for permissions, but can use the
organization role to hide or disable unavailable controls. The backend remains
the authority and may still reject a request.

## Suggested frontend areas

These are UI organization ideas, not additional backend features:

1. **Sign in / register** and authenticated application shell.
2. **Organization switcher and members** with role-aware membership management.
3. **Workflow catalog** with search, create, update, archive, and status/version
   summaries.
4. **Workflow version editor** for draft task definitions and dependency
   edges; show validation errors from publish. A DAG canvas is a possible
   presentation, but the backend API remains the source of truth.
5. **Execution launch and live inspection** using the create response and
   execution detail/summary/tasks/events/branches/attempts endpoints.
6. **Execution controls and approvals**, shown only when role and current
   lifecycle state permit them.
7. **Operational status** using health endpoints if appropriate for an
   operator-facing view; metrics are primarily for monitoring systems.

Because there is no execution-list route, do not promise a complete historical
execution catalog without first adding a backend capability. A frontend can
show the execution returned from a launch and navigate to it by ID, but durable
cross-session discovery is not currently available through the API.

## Integration guidance

- Obtain endpoint paths, DTOs, optional fields, enums, and response schemas from
  `/docs-json`.
- Keep organization, workflow, version, execution, task execution, and approval
  IDs distinct in client state; all are server-generated UUIDs.
- Preserve server status values; do not infer success merely from a successful
  HTTP response if the response is an in-progress lifecycle state.
- Poll execution inspection deliberately; no WebSocket or server-sent-event
  endpoint is currently exposed.
- Render errors from the normalized `message` field, which can be a string or
  array. Avoid exposing internal server details.
- Respect pagination metadata and event `nextCursor`/`hasMore`.
- Never expose lease tokens, handler configuration secrets, or raw credentials.
- No frontend language/framework, component library, or visual design system
  has been selected in this repository; choose those explicitly when
  bootstrapping the app.

## Local backend workflow

See [the backend guide](../backend/README.md) for installation, environment
configuration, database setup, and process startup. Run the API, scheduler,
worker, PostgreSQL, and Redis for end-to-end execution behavior. The UI can use
`/docs` and `/docs-json` against a running local API to verify its integration.

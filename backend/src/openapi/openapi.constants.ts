export const ACCESS_COOKIE_SECURITY_NAME = 'accessCookie';
export const REFRESH_COOKIE_SECURITY_NAME = 'refreshCookie';

export const OPENAPI_DOCS_PATH = 'docs';

export const OPENAPI_TAGS = [
  { name: 'system', description: 'Service smoke check and metadata.' },
  {
    name: 'auth',
    description:
      'Cookie-based registration, login, refresh rotation, logout, and current-user profile.',
  },
  {
    name: 'organizations',
    description:
      'Tenant organizations and membership/role administration. Non-members receive 404 to avoid tenant enumeration.',
  },
  {
    name: 'workflows',
    description:
      'Workflow metadata and immutable published version lifecycle. Definition edits require DRAFT versions.',
  },
  {
    name: 'tasks',
    description:
      'Task definitions stored inside DRAFT workflow versions.',
  },
  {
    name: 'dependencies',
    description:
      'Dependency edges between task definitions inside DRAFT workflow versions.',
  },
  {
    name: 'executions',
    description:
      'Workflow executions, OWNER/ADMIN lifecycle controls, and tenant-scoped inspection.',
  },
  {
    name: 'approvals',
    description:
      'Approval gates that pause waiting tasks until an OWNER or ADMIN decides.',
  },
  {
    name: 'observability',
    description:
      'Process liveness/readiness, dependency health, and optional-token Prometheus metrics.',
  },
];

export const UUID_EXAMPLE = '3f9d0c56-7a91-4c1a-9c4d-5c3a6f1e2b70';
export const ORGANIZATION_ID_EXAMPLE = UUID_EXAMPLE;
export const WORKFLOW_ID_EXAMPLE = '5e6f7a8b-9c0d-4e1f-8a2b-3c4d5e6f7a8b';
export const VERSION_ID_EXAMPLE = '6f7a8b9c-0d1e-4f2a-9b3c-4d5e6f7a8b9c';
export const TASK_ID_EXAMPLE = '7a8b9c0d-1e2f-4a3b-8c4d-5e6f7a8b9c0d';
export const DEPENDENCY_ID_EXAMPLE = '8b9c0d1e-2f3a-4b4c-9d5e-6f7a8b9c0d1e';
export const EXECUTION_ID_EXAMPLE = '9c0d1e2f-3a4b-4c5d-8e6f-7a8b9c0d1e2f';
export const TASK_EXECUTION_ID_EXAMPLE = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';
export const APPROVAL_ID_EXAMPLE = 'b2c3d4e5-f6a7-4b8c-9d0e-1f2a3b4c5d6e';

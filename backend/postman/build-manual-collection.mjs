import { mkdir, writeFile } from 'node:fs/promises';

// This source is the canonical collection: requests capture variables as they
// create resources, so keep its folders and requests in runner order.
const collectionPath = 'postman/FlowForge Manual API.postman_collection.json';
const ok = (status, assertions = '') => `
pm.test("HTTP ${status}", () => pm.response.to.have.status(${status}));
${assertions}`;
const fail = (status, assertions = '') => `
pm.test("Expected HTTP ${status}", () => pm.response.to.have.status(${status}));
${assertions}`;
const captureData = (script) => `
pm.test("Response payload", () => {
const envelope = pm.response.json();
pm.expect(envelope.success).to.eql(true);
const data = envelope.data;
${script}
});`;
const cookies = `
const setCookieHeaders = pm.response.headers.all()
  .filter((header) => header.key.toLowerCase() === "set-cookie")
  .map((header) => header.value);
function cookieValue(name) {
  const header = setCookieHeaders.find((value) => value.startsWith(name + "="));
  return header ? header.split(";", 1)[0].slice(name.length + 1) : undefined;
}
`;
const jsonBody = (raw) => ({
  mode: 'raw',
  raw: JSON.stringify(raw, null, 2),
  options: { raw: { language: 'json' } },
});
// Poll with pm.sendRequest until the scheduler and worker reach a terminal
// execution status; the API worker must be running for this to pass.
const pollExecutionScript = ({
  workflowVariable,
  executionVariable,
  expectedStatus,
  testName,
}) => `
pm.test("HTTP 200", () => pm.response.to.have.status(200));
const accessCookie = pm.collectionVariables.get("workerAccessCookie");
const executionId = pm.collectionVariables.get(${JSON.stringify(executionVariable)});
const workflowId = pm.environment.get(${JSON.stringify(workflowVariable)});
const organizationId = pm.environment.get("acmeOrganizationId");
const url = pm.environment.get("baseUrl") + "/organizations/" + organizationId + "/workflows/" + workflowId + "/executions/" + executionId;
let attempts = 0;
const maxAttempts = 45;
function poll() {
  attempts += 1;
  pm.sendRequest({
    url: url,
    method: "GET",
    header: { Cookie: "flowforge_access=" + accessCookie },
  }, (error, response) => {
    if (error) {
      pm.test("Execution polling request succeeds", () => {
        throw error;
      });
      return;
    }
    const envelope = response.json();
    const data = envelope && envelope.success === true ? envelope.data : undefined;
    const terminal = data && ["COMPLETED", "FAILED", "CANCELLED"].includes(data.status);
    if (terminal || attempts >= maxAttempts) {
      pm.test(${JSON.stringify(testName)}, () => {
        pm.expect(response.code).to.eql(200);
        pm.expect(envelope.success).to.eql(true);
        pm.expect(data).to.exist;
        pm.expect(data.status).to.eql(${JSON.stringify(expectedStatus)});
      });
      return;
    }
    setTimeout(poll, 1000);
  });
}
poll();
`;
const pollApprovalScript = ({
  workflowVariable,
  executionVariable,
  approvalVariable,
  testName,
}) => `
pm.test("HTTP 200", () => pm.response.to.have.status(200));
const accessCookie = pm.collectionVariables.get("workerAccessCookie");
const executionId = pm.collectionVariables.get(${JSON.stringify(executionVariable)});
const workflowId = pm.environment.get(${JSON.stringify(workflowVariable)});
const organizationId = pm.environment.get("acmeOrganizationId");
const url = pm.environment.get("baseUrl") + "/organizations/" + organizationId + "/workflows/" + workflowId + "/executions/" + executionId + "/approvals?status=PENDING";
let attempts = 0;
const maxAttempts = 30;
function poll() {
  attempts += 1;
  pm.sendRequest({
    url: url,
    method: "GET",
    header: { Cookie: "flowforge_access=" + accessCookie },
  }, (error, response) => {
    if (error) {
      pm.test("Approval polling request succeeds", () => {
        throw error;
      });
      return;
    }
    const envelope = response.json();
    const page = envelope && envelope.success === true ? envelope.data : undefined;
    const approval = page && Array.isArray(page.data)
      ? page.data.find((item) => item.status === "PENDING")
      : undefined;
    if (approval || attempts >= maxAttempts) {
      pm.test(${JSON.stringify(testName)}, () => {
        pm.expect(response.code).to.eql(200);
        pm.expect(envelope.success).to.eql(true);
        pm.expect(approval, "expected a pending approval request").to.exist;
        if (approval) {
          pm.collectionVariables.set(${JSON.stringify(approvalVariable)}, approval.id);
        }
      });
      return;
    }
    setTimeout(poll, 500);
  });
}
poll();
`;
const wrapScript = (script) => [
  '(() => {',
  ...script.trim().split('\n'),
  '})();',
];
const request = (
  name,
  method,
  path,
  { status, body, test = '', headers = [], preRequest = '' } = {},
) => ({
  name,
  request: {
    method,
    header: [
      ...headers,
      ...(body !== undefined
        ? [{ key: 'Content-Type', value: 'application/json' }]
        : []),
    ],
    ...(body !== undefined ? { body: jsonBody(body) } : {}),
    url: `{{baseUrl}}${path}`,
  },
  ...(preRequest
    ? {
        event: [
          {
            listen: 'prerequest',
            script: {
              type: 'text/javascript',
              exec: wrapScript(preRequest),
            },
          },
          {
            listen: 'test',
            script: { type: 'text/javascript', exec: wrapScript(test) },
          },
        ],
      }
    : {
        event: [
          {
            listen: 'test',
            script: { type: 'text/javascript', exec: wrapScript(test) },
          },
        ],
      }),
});
// Bypass Postman's cookie jar so auth rejection checks cannot inherit a valid
// cookie from a previous request in the sequential run.
const noCookieRequest = (
  name,
  method,
  path,
  { status, body, test = '', headers = [] } = {},
) => {
  const item = request(name, method, path, {
    status,
    body,
    test,
    headers,
  });
  item.request.url = `{{noCookieBaseUrl}}${path}`;
  return item;
};
const absoluteRequest = (name, method, url, options = {}) => {
  const item = request(name, method, '', options);
  item.request.url = url;
  return item;
};
const folder = (name, item) => ({ name, item });

const collection = {
  info: {
    name: 'FlowForge - Full Manual API Run',
    description:
      'Sequential Postman Collection Runner checks for the implemented FlowForge API, including scheduler and worker execution through the separate API, scheduler, and worker processes, Phase 8 controls/approvals, Phase 9 observability/inspection, and Phase 10 security headers, safe errors, and Swagger coverage. Seed fixtures first with npm run seed:manual and keep the API, scheduler, worker, PostgreSQL, and Redis running. Creates fresh temporary API resources each run; it does not clean them up.',
    schema:
      'https://schema.getpostman.com/json/collection/v2.1.0/collection.json',
  },
  variable: [
    'runId',
    'runEmail',
    'runOrgName',
    'runOrgSlug',
    'runWorkflowName',
    'runUserId',
    'ownerAId',
    'runOrganizationId',
    'acmeMemberAId',
    'acmeOwnerAId',
    'globexOwnerAMembershipId',
    'runAdminWorkflowId',
    'runWorkflowId',
    'runVersion1Id',
    'runTaskAId',
    'runTaskBId',
    'runDisposableTaskId',
    'runDependencyId',
    'runVersion2Id',
    'runTaskV2AId',
    'runExecution1Id',
    'runExecution2Id',
    'workerEchoExecutionId',
    'workerFailureExecutionId',
    'workerDependencyExecutionId',
    'workerApprovalExecutionId',
    'workerApprovalRequestId',
    'workerRejectedExecutionId',
    'workerRejectedApprovalRequestId',
    'workerCancelExecutionId',
    'workerCancelApprovalRequestId',
    'workerBranchingExecutionId',
    'workerAccessCookie',
    'oldRefreshToken',
    'rotatedRefreshToken',
    'phase9RootTaskExecutionId',
    'phase9EventCursor',
    'phase9EventLastId',
    'phase9EventLastOccurredAt',
  ].map((key) => ({ key, value: '' })),
  item: [
    folder('00 - Setup', [
      request('API health and initialize run', 'GET', '/', {
        status: 200,
        preRequest: `
const runId = Date.now().toString();
pm.collectionVariables.set("runId", runId);
pm.collectionVariables.set("runEmail", "postman-" + runId + "@example.test");
pm.collectionVariables.set("runOrgName", "Postman Run " + runId);
pm.collectionVariables.set("runOrgSlug", "postman-run-" + runId);
pm.collectionVariables.set("runWorkflowName", "Runner Workflow " + runId);
`,
        test: ok(
          200,
          captureData('pm.expect(data).to.eql("Welcome to flowforge API!");'),
        ),
      }),
    ]),
    folder('01 - Authentication', [
      request('Register a fresh runner user', 'POST', '/auth/register', {
        status: 201,
        body: {
          email: '{{runEmail}}',
          password: 'FlowForge123!',
          name: 'Postman Runner',
        },
        test: ok(
          201,
          cookies +
            captureData(`
pm.collectionVariables.set("runUserId", data.id);
pm.expect(data.email).to.eql(pm.collectionVariables.get("runEmail"));
pm.expect(data).not.to.have.property("passwordHash");
pm.expect(data).not.to.have.property("tokens");
const accessCookie = cookieValue("flowforge_access");
const refreshCookie = cookieValue("flowforge_refresh");
const accessSetCookie = setCookieHeaders.find((header) => header.startsWith("flowforge_access="));
const refreshSetCookie = setCookieHeaders.find((header) => header.startsWith("flowforge_refresh="));
pm.expect(accessCookie).to.be.a("string");
pm.expect(refreshCookie).to.be.a("string");
pm.expect(accessSetCookie).to.be.a("string");
pm.expect(refreshSetCookie).to.be.a("string");
pm.expect(accessSetCookie).to.match(/;\\s*HttpOnly/i);
pm.expect(refreshSetCookie).to.match(/;\\s*HttpOnly/i);
pm.expect(accessSetCookie).to.match(/;\\s*Path=\\//i);
pm.expect(refreshSetCookie).to.match(/;\\s*Path=\\/auth/i);
pm.expect(setCookieHeaders.join(" ")).to.match(/SameSite=Lax/i);
pm.expect(data).not.to.have.property("accessToken");
pm.expect(data).not.to.have.property("refreshToken");
pm.expect(JSON.stringify(data)).not.to.match(/passwordHash|refreshTokenHash|leaseToken/i);
pm.collectionVariables.set("oldRefreshToken", refreshCookie);
`),
        ),
      }),
      request('Reject duplicate registration', 'POST', '/auth/register', {
        status: 409,
        body: {
          email: '{{runEmail}}',
          password: 'FlowForge123!',
          name: 'Duplicate User',
        },
        test: fail(409),
      }),
      request('Reject missing registration fields', 'POST', '/auth/register', {
        status: 400,
        body: { email: 'not-an-email' },
        test: fail(400),
      }),
      request(
        'Reject login with incorrect credentials',
        'POST',
        '/auth/login',
        {
          status: 401,
          body: { email: '{{runEmail}}', password: 'incorrect-password' },
          test: fail(401),
        },
      ),
      request('Read authenticated profile', 'GET', '/auth/me', {
        status: 200,
        test: ok(
          200,
          captureData(`
pm.expect(data.id).to.eql(pm.collectionVariables.get("runUserId"));
pm.expect(data.email).to.eql(pm.collectionVariables.get("runEmail"));
`),
        ),
      }),
      noCookieRequest(
        'Reject protected profile without authentication',
        'GET',
        '/auth/me',
        {
          status: 401,
          test: fail(401),
        },
      ),
      noCookieRequest('Reject invalid access token', 'GET', '/auth/me', {
        status: 401,
        headers: [{ key: 'Cookie', value: 'flowforge_access=invalid-token' }],
        test: fail(401),
      }),
      noCookieRequest('Rotate refresh token', 'POST', '/auth/refresh', {
        status: 200,
        headers: [
          {
            key: 'Cookie',
            value: 'flowforge_refresh={{oldRefreshToken}}',
          },
        ],
        test: ok(
          200,
          cookies +
            captureData(`
pm.expect(data.id).to.eql(pm.collectionVariables.get("runUserId"));
const rotatedRefreshToken = cookieValue("flowforge_refresh");
pm.expect(rotatedRefreshToken).to.be.a("string");
pm.expect(rotatedRefreshToken).not.to.eql(pm.collectionVariables.get("oldRefreshToken"));
pm.collectionVariables.set("rotatedRefreshToken", rotatedRefreshToken);
`),
        ),
      }),
      noCookieRequest(
        'Reject reuse of old refresh token',
        'POST',
        '/auth/refresh',
        {
          status: 401,
          headers: [
            {
              key: 'Cookie',
              value: 'flowforge_refresh={{oldRefreshToken}}',
            },
          ],
          test: fail(401),
        },
      ),
      request(
        'Reject access after refresh-token reuse revokes session',
        'GET',
        '/auth/me',
        {
          status: 401,
          test: fail(401),
        },
      ),
      request(
        'Login runner user after session revocation',
        'POST',
        '/auth/login',
        {
          status: 200,
          body: { email: '{{runEmail}}', password: 'FlowForge123!' },
          test: ok(
            200,
            captureData(
              'pm.expect(data.id).to.eql(pm.collectionVariables.get("runUserId"));',
            ),
          ),
        },
      ),
      request('Logout current session', 'POST', '/auth/logout', {
        status: 204,
        test: fail(204),
      }),
      request(
        'Verify current logout invalidates access session',
        'GET',
        '/auth/me',
        {
          status: 401,
          test: fail(401),
        },
      ),
      request('Login before logout-all', 'POST', '/auth/login', {
        status: 200,
        body: { email: '{{runEmail}}', password: 'FlowForge123!' },
        test: ok(200),
      }),
      request('Logout all sessions', 'POST', '/auth/logout-all', {
        status: 204,
        test: fail(204),
      }),
      request(
        'Verify logout-all invalidates access session',
        'GET',
        '/auth/me',
        {
          status: 401,
          test: fail(401),
        },
      ),
    ]),
    folder(
      '02 - Phase 8 advanced workflow controls, approvals, and branching',
      [
        request(
          'Login seeded Owner A for Phase 8 execution setup',
          'POST',
          '/auth/login',
          {
            status: 200,
            body: { email: '{{ownerAEmail}}', password: '{{password}}' },
            test: ok(
              200,
              cookies +
                captureData(
                  'pm.collectionVariables.set("ownerAId", data.id);',
                ) +
                `
pm.collectionVariables.set("workerAccessCookie", cookieValue("flowforge_access"));
`,
            ),
          },
        ),
        request(
          'Start execution on approval workflow',
          'POST',
          '/organizations/{{acmeOrganizationId}}/workflows/{{workerApprovalWorkflowId}}/executions',
          {
            status: 201,
            body: { input: { requestId: 'worker-approval-{{runId}}' } },
            test: ok(
              201,
              captureData(`
pm.collectionVariables.set("workerApprovalExecutionId", data.id);
pm.expect(data.status).to.eql("PENDING");
pm.expect(data.workflowVersionId).to.eql(pm.environment.get("workerApprovalV1Id"));
pm.expect(data.taskExecutions).to.have.length(3);
pm.expect(data.taskExecutions.every((item) => item.status === "BLOCKED" && item.attemptCount === 0)).to.eql(true);
`),
            ),
          },
        ),
        request(
          'Poll approvals until approval gate is waiting without a worker lease',
          'GET',
          '/organizations/{{acmeOrganizationId}}/workflows/{{workerApprovalWorkflowId}}/executions/{{workerApprovalExecutionId}}/approvals?status=PENDING',
          {
            status: 200,
            test: pollApprovalScript({
              workflowVariable: 'workerApprovalWorkflowId',
              executionVariable: 'workerApprovalExecutionId',
              approvalVariable: 'workerApprovalRequestId',
              testName:
                'Scheduler creates a pending approval request for the approval gate',
            }),
          },
        ),
        request(
          'Login seeded Member A for approval authorization checks',
          'POST',
          '/auth/login',
          {
            status: 200,
            body: { email: '{{memberAEmail}}', password: '{{password}}' },
            test: ok(200),
          },
        ),
        request(
          'Member can list execution approvals',
          'GET',
          '/organizations/{{acmeOrganizationId}}/workflows/{{workerApprovalWorkflowId}}/executions/{{workerApprovalExecutionId}}/approvals?status=PENDING',
          {
            status: 200,
            test: ok(
              200,
              captureData(`
pm.expect(data.total).to.eql(1);
pm.expect(data.data).to.have.length(1);
const approval = data.data[0];
pm.expect(approval.id).to.eql(pm.collectionVariables.get("workerApprovalRequestId"));
pm.expect(approval.status).to.eql("PENDING");
pm.expect(approval.taskExecution.status).to.eql("WAITING_APPROVAL");
pm.expect(approval.taskExecution.taskDefinition.handlerKey).to.eql("approval.gate");
`),
            ),
          },
        ),
        request(
          'Member cannot pause an execution',
          'POST',
          '/organizations/{{acmeOrganizationId}}/workflows/{{workerApprovalWorkflowId}}/executions/{{workerApprovalExecutionId}}/pause',
          {
            status: 403,
            test: fail(403),
          },
        ),
        request(
          'Member cannot approve an approval request',
          'POST',
          '/organizations/{{acmeOrganizationId}}/workflows/{{workerApprovalWorkflowId}}/executions/{{workerApprovalExecutionId}}/approvals/{{workerApprovalRequestId}}/approve',
          {
            status: 403,
            body: { comment: 'member attempt' },
            test: fail(403),
          },
        ),
        request(
          'Reject malformed approval status filter',
          'GET',
          '/organizations/{{acmeOrganizationId}}/workflows/{{workerApprovalWorkflowId}}/executions/{{workerApprovalExecutionId}}/approvals?status=NOT_A_STATUS',
          {
            status: 400,
            test: fail(400),
          },
        ),
        request(
          'Login seeded Owner A for Phase 8 controls',
          'POST',
          '/auth/login',
          {
            status: 200,
            body: { email: '{{ownerAEmail}}', password: '{{password}}' },
            test: ok(
              200,
              cookies +
                `
pm.collectionVariables.set("workerAccessCookie", cookieValue("flowforge_access"));
`,
            ),
          },
        ),
        request(
          'Pause running execution',
          'POST',
          '/organizations/{{acmeOrganizationId}}/workflows/{{workerApprovalWorkflowId}}/executions/{{workerApprovalExecutionId}}/pause',
          {
            status: 200,
            test: ok(
              200,
              captureData(`
pm.expect(data.status).to.eql("PAUSED");
pm.expect(data.completedAt).to.eql(null);
`),
            ),
          },
        ),
        request(
          'Reject repeated pause of a paused execution',
          'POST',
          '/organizations/{{acmeOrganizationId}}/workflows/{{workerApprovalWorkflowId}}/executions/{{workerApprovalExecutionId}}/pause',
          {
            status: 409,
            test: fail(409),
          },
        ),
        request(
          'Resume paused execution',
          'POST',
          '/organizations/{{acmeOrganizationId}}/workflows/{{workerApprovalWorkflowId}}/executions/{{workerApprovalExecutionId}}/resume',
          {
            status: 200,
            test: ok(
              200,
              captureData(`
pm.expect(data.status).to.eql("RUNNING");
`),
            ),
          },
        ),
        request(
          'Reject repeated resume of a running execution',
          'POST',
          '/organizations/{{acmeOrganizationId}}/workflows/{{workerApprovalWorkflowId}}/executions/{{workerApprovalExecutionId}}/resume',
          {
            status: 409,
            test: fail(409),
          },
        ),
        request(
          'Approve pending approval request',
          'POST',
          '/organizations/{{acmeOrganizationId}}/workflows/{{workerApprovalWorkflowId}}/executions/{{workerApprovalExecutionId}}/approvals/{{workerApprovalRequestId}}/approve',
          {
            status: 200,
            body: { comment: 'Approved by manual API run' },
            test: ok(
              200,
              captureData(`
pm.expect(data.status).to.eql("APPROVED");
pm.expect(data.decisionComment).to.eql("Approved by manual API run");
pm.expect(data.decidedByUserId).to.eql(pm.collectionVariables.get("ownerAId"));
pm.expect(data.decidedAt).to.be.a("string");
pm.collectionVariables.set("workerApprovedAt", data.decidedAt);
`),
            ),
          },
        ),
        request(
          'Repeat approval is idempotent',
          'POST',
          '/organizations/{{acmeOrganizationId}}/workflows/{{workerApprovalWorkflowId}}/executions/{{workerApprovalExecutionId}}/approvals/{{workerApprovalRequestId}}/approve',
          {
            status: 200,
            body: { comment: 'Ignored repeat comment' },
            test: ok(
              200,
              captureData(`
pm.expect(data.status).to.eql("APPROVED");
pm.expect(data.decidedAt).to.eql(pm.collectionVariables.get("workerApprovedAt"));
pm.expect(data.decisionComment).to.eql("Approved by manual API run");
`),
            ),
          },
        ),
        request(
          'Reject conflicting decision on approved request',
          'POST',
          '/organizations/{{acmeOrganizationId}}/workflows/{{workerApprovalWorkflowId}}/executions/{{workerApprovalExecutionId}}/approvals/{{workerApprovalRequestId}}/reject',
          {
            status: 409,
            body: { comment: 'conflict' },
            test: fail(409),
          },
        ),
        request(
          'Poll execution until approved branch completes',
          'GET',
          '/organizations/{{acmeOrganizationId}}/workflows/{{workerApprovalWorkflowId}}/executions/{{workerApprovalExecutionId}}',
          {
            status: 200,
            test: pollExecutionScript({
              workflowVariable: 'workerApprovalWorkflowId',
              executionVariable: 'workerApprovalExecutionId',
              expectedStatus: 'COMPLETED',
              testName: 'Approved branch executes and completes the workflow',
            }),
          },
        ),
        request(
          'Verify approved execution branches and skipped failure path',
          'GET',
          '/organizations/{{acmeOrganizationId}}/workflows/{{workerApprovalWorkflowId}}/executions/{{workerApprovalExecutionId}}',
          {
            status: 200,
            test: ok(
              200,
              captureData(`
pm.expect(data.status).to.eql("COMPLETED");
pm.expect(data.taskExecutions).to.have.length(3);
const gate = data.taskExecutions.find((task) => task.taskDefinition.taskKey === "approval-gate");
const approved = data.taskExecutions.find((task) => task.taskDefinition.taskKey === "approval-follow-up");
const rejected = data.taskExecutions.find((task) => task.taskDefinition.taskKey === "approval-rejected-path");
pm.expect(gate.status).to.eql("COMPLETED");
pm.expect(gate.attemptCount).to.eql(0);
pm.expect(gate.result.decision).to.eql("APPROVED");
pm.expect(gate.result.decisionComment).to.eql("Approved by manual API run");
pm.expect(approved.status).to.eql("COMPLETED");
pm.expect(approved.attemptCount).to.eql(1);
pm.expect(approved.result).to.eql({ message: "approved", sequence: 3 });
pm.expect(rejected.status).to.eql("SKIPPED");
pm.expect(rejected.attemptCount).to.eql(0);
pm.expect(rejected.error.code).to.eql("DEPENDENCY_CONDITION_NOT_MET");
pm.expect(rejected.completedAt).to.be.a("string");
const dispatchOutbox = data.outbox.filter((item) => item.eventType === "task.execution.dispatch");
pm.expect(dispatchOutbox).to.have.length(1);
pm.expect(dispatchOutbox[0].aggregateId).to.eql(approved.id);
pm.expect(dispatchOutbox[0].status).to.eql("PUBLISHED");
`),
            ),
          },
        ),
        request(
          'List approved approval requests for execution',
          'GET',
          '/organizations/{{acmeOrganizationId}}/workflows/{{workerApprovalWorkflowId}}/executions/{{workerApprovalExecutionId}}/approvals?status=APPROVED',
          {
            status: 200,
            test: ok(
              200,
              captureData(`
pm.expect(data.total).to.eql(1);
pm.expect(data.data[0].id).to.eql(pm.collectionVariables.get("workerApprovalRequestId"));
pm.expect(data.data[0].status).to.eql("APPROVED");
`),
            ),
          },
        ),
        request(
          'Start execution for approval rejection flow',
          'POST',
          '/organizations/{{acmeOrganizationId}}/workflows/{{workerApprovalWorkflowId}}/executions',
          {
            status: 201,
            body: { input: { requestId: 'worker-rejection-{{runId}}' } },
            test: ok(
              201,
              captureData(`
pm.collectionVariables.set("workerRejectedExecutionId", data.id);
pm.expect(data.status).to.eql("PENDING");
`),
            ),
          },
        ),
        request(
          'Poll approvals for rejection execution',
          'GET',
          '/organizations/{{acmeOrganizationId}}/workflows/{{workerApprovalWorkflowId}}/executions/{{workerRejectedExecutionId}}/approvals?status=PENDING',
          {
            status: 200,
            test: pollApprovalScript({
              workflowVariable: 'workerApprovalWorkflowId',
              executionVariable: 'workerRejectedExecutionId',
              approvalVariable: 'workerRejectedApprovalRequestId',
              testName: 'Approval request exists for rejection execution',
            }),
          },
        ),
        request(
          'Reject pending approval request',
          'POST',
          '/organizations/{{acmeOrganizationId}}/workflows/{{workerApprovalWorkflowId}}/executions/{{workerRejectedExecutionId}}/approvals/{{workerRejectedApprovalRequestId}}/reject',
          {
            status: 200,
            body: { comment: 'Denied by manual API run' },
            test: ok(
              200,
              captureData(`
pm.expect(data.status).to.eql("REJECTED");
pm.expect(data.decisionComment).to.eql("Denied by manual API run");
pm.expect(data.decidedAt).to.be.a("string");
pm.collectionVariables.set("workerRejectedAt", data.decidedAt);
`),
            ),
          },
        ),
        request(
          'Repeat rejection is idempotent',
          'POST',
          '/organizations/{{acmeOrganizationId}}/workflows/{{workerApprovalWorkflowId}}/executions/{{workerRejectedExecutionId}}/approvals/{{workerRejectedApprovalRequestId}}/reject',
          {
            status: 200,
            test: ok(
              200,
              captureData(`
pm.expect(data.status).to.eql("REJECTED");
pm.expect(data.decidedAt).to.eql(pm.collectionVariables.get("workerRejectedAt"));
`),
            ),
          },
        ),
        request(
          'Reject conflicting approval after rejection',
          'POST',
          '/organizations/{{acmeOrganizationId}}/workflows/{{workerApprovalWorkflowId}}/executions/{{workerRejectedExecutionId}}/approvals/{{workerRejectedApprovalRequestId}}/approve',
          {
            status: 409,
            test: fail(409),
          },
        ),
        request(
          'Poll rejected execution until failure branch completes',
          'GET',
          '/organizations/{{acmeOrganizationId}}/workflows/{{workerApprovalWorkflowId}}/executions/{{workerRejectedExecutionId}}',
          {
            status: 200,
            test: pollExecutionScript({
              workflowVariable: 'workerApprovalWorkflowId',
              executionVariable: 'workerRejectedExecutionId',
              expectedStatus: 'FAILED',
              testName:
                'Rejected gate fails the workflow after its failure branch settles',
            }),
          },
        ),
        request(
          'Verify rejected execution marks gate FAILED and runs failure branch',
          'GET',
          '/organizations/{{acmeOrganizationId}}/workflows/{{workerApprovalWorkflowId}}/executions/{{workerRejectedExecutionId}}',
          {
            status: 200,
            test: ok(
              200,
              captureData(`
pm.expect(data.status).to.eql("FAILED");
pm.expect(data.taskExecutions).to.have.length(3);
const gate = data.taskExecutions.find((task) => task.taskDefinition.taskKey === "approval-gate");
const approved = data.taskExecutions.find((task) => task.taskDefinition.taskKey === "approval-follow-up");
const rejected = data.taskExecutions.find((task) => task.taskDefinition.taskKey === "approval-rejected-path");
pm.expect(gate.status).to.eql("FAILED");
pm.expect(gate.attemptCount).to.eql(0);
pm.expect(gate.error.code).to.eql("APPROVAL_REJECTED");
pm.expect(gate.error.retryable).to.eql(false);
pm.expect(approved.status).to.eql("SKIPPED");
pm.expect(approved.attemptCount).to.eql(0);
pm.expect(rejected.status).to.eql("COMPLETED");
pm.expect(rejected.attemptCount).to.eql(1);
pm.expect(rejected.result).to.eql({ message: "rejected-path", sequence: 4 });
const dispatchOutbox = data.outbox.filter((item) => item.eventType === "task.execution.dispatch");
pm.expect(dispatchOutbox).to.have.length(1);
pm.expect(dispatchOutbox[0].aggregateId).to.eql(rejected.id);
pm.expect(dispatchOutbox[0].status).to.eql("PUBLISHED");
`),
            ),
          },
        ),
        request(
          'Start execution for paused cancellation flow',
          'POST',
          '/organizations/{{acmeOrganizationId}}/workflows/{{workerApprovalWorkflowId}}/executions',
          {
            status: 201,
            body: { input: { requestId: 'worker-cancel-{{runId}}' } },
            test: ok(
              201,
              captureData(`
pm.collectionVariables.set("workerCancelExecutionId", data.id);
pm.expect(data.status).to.eql("PENDING");
`),
            ),
          },
        ),
        request(
          'Poll approvals for cancellation execution',
          'GET',
          '/organizations/{{acmeOrganizationId}}/workflows/{{workerApprovalWorkflowId}}/executions/{{workerCancelExecutionId}}/approvals?status=PENDING',
          {
            status: 200,
            test: pollApprovalScript({
              workflowVariable: 'workerApprovalWorkflowId',
              executionVariable: 'workerCancelExecutionId',
              approvalVariable: 'workerCancelApprovalRequestId',
              testName: 'Approval request exists for cancellation execution',
            }),
          },
        ),
        request(
          'Pause execution waiting for approval',
          'POST',
          '/organizations/{{acmeOrganizationId}}/workflows/{{workerApprovalWorkflowId}}/executions/{{workerCancelExecutionId}}/pause',
          {
            status: 200,
            test: ok(
              200,
              captureData('pm.expect(data.status).to.eql("PAUSED");'),
            ),
          },
        ),
        request(
          'Cancel paused execution without active tasks',
          'POST',
          '/organizations/{{acmeOrganizationId}}/workflows/{{workerApprovalWorkflowId}}/executions/{{workerCancelExecutionId}}/cancel',
          {
            status: 200,
            test: ok(
              200,
              captureData(`
pm.expect(data.status).to.eql("CANCELLED");
pm.expect(data.completedAt).to.be.a("string");
pm.collectionVariables.set("workerCancelCompletedAt", data.completedAt);
`),
            ),
          },
        ),
        request(
          'Repeat cancellation is idempotent',
          'POST',
          '/organizations/{{acmeOrganizationId}}/workflows/{{workerApprovalWorkflowId}}/executions/{{workerCancelExecutionId}}/cancel',
          {
            status: 200,
            test: ok(
              200,
              captureData(`
pm.expect(data.status).to.eql("CANCELLED");
pm.expect(data.completedAt).to.eql(pm.collectionVariables.get("workerCancelCompletedAt"));
`),
            ),
          },
        ),
        request(
          'Reject late approval after cancellation',
          'POST',
          '/organizations/{{acmeOrganizationId}}/workflows/{{workerApprovalWorkflowId}}/executions/{{workerCancelExecutionId}}/approvals/{{workerCancelApprovalRequestId}}/approve',
          {
            status: 409,
            test: fail(409),
          },
        ),
        request(
          'Reject resume of a cancelled execution',
          'POST',
          '/organizations/{{acmeOrganizationId}}/workflows/{{workerApprovalWorkflowId}}/executions/{{workerCancelExecutionId}}/resume',
          {
            status: 409,
            test: fail(409),
          },
        ),
        request(
          'Verify cancelled execution tasks preserve no attempts',
          'GET',
          '/organizations/{{acmeOrganizationId}}/workflows/{{workerApprovalWorkflowId}}/executions/{{workerCancelExecutionId}}',
          {
            status: 200,
            test: ok(
              200,
              captureData(`
pm.expect(data.status).to.eql("CANCELLED");
pm.expect(data.taskExecutions).to.have.length(3);
for (const task of data.taskExecutions) {
  pm.expect(task.status).to.eql("CANCELLED");
  pm.expect(task.attemptCount).to.eql(0);
  pm.expect(task.error.code).to.eql("WORKFLOW_CANCELLED");
  pm.expect(task.completedAt).to.be.a("string");
  pm.expect(task.attempts).to.have.length(0);
}
const dispatchOutbox = data.outbox.filter((item) => item.eventType === "task.execution.dispatch");
pm.expect(dispatchOutbox).to.have.length(0);
const pendingApproval = data.approvalRequests === undefined ? undefined : data.approvalRequests;
pm.expect(pendingApproval === undefined || pendingApproval.every((item) => item.status === "PENDING")).to.eql(true);
`),
            ),
          },
        ),
        request(
          'Reject malformed execution UUID on pause',
          'POST',
          '/organizations/{{acmeOrganizationId}}/workflows/{{workerApprovalWorkflowId}}/executions/not-a-uuid/pause',
          {
            status: 400,
            test: fail(400),
          },
        ),
        request(
          'Start execution on conditional branching workflow',
          'POST',
          '/organizations/{{acmeOrganizationId}}/workflows/{{workerBranchingWorkflowId}}/executions',
          {
            status: 201,
            body: { input: { requestId: 'worker-branch-{{runId}}' } },
            test: ok(
              201,
              captureData(`
pm.collectionVariables.set("workerBranchingExecutionId", data.id);
pm.expect(data.status).to.eql("PENDING");
pm.expect(data.taskExecutions).to.have.length(5);
`),
            ),
          },
        ),
        request(
          'Poll branching execution until selected branches settle',
          'GET',
          '/organizations/{{acmeOrganizationId}}/workflows/{{workerBranchingWorkflowId}}/executions/{{workerBranchingExecutionId}}',
          {
            status: 200,
            test: pollExecutionScript({
              workflowVariable: 'workerBranchingWorkflowId',
              executionVariable: 'workerBranchingExecutionId',
              expectedStatus: 'FAILED',
              testName:
                'Scheduler runs failure and always branches, skips success branch, and joins both branches',
            }),
          },
        ),
        request(
          'Verify conditional branch outcomes, SKIPPED cascade, and AND join',
          'GET',
          '/organizations/{{acmeOrganizationId}}/workflows/{{workerBranchingWorkflowId}}/executions/{{workerBranchingExecutionId}}',
          {
            status: 200,
            test: ok(
              200,
              captureData(`
pm.expect(data.status).to.eql("FAILED");
pm.expect(data.taskExecutions).to.have.length(5);
const byKey = (key) => data.taskExecutions.find((task) => task.taskDefinition.taskKey === key);
const root = byKey("branch-root");
const success = byKey("branch-success");
const failure = byKey("branch-failure");
const always = byKey("branch-always");
const join = byKey("branch-join");
pm.expect(root.status).to.eql("FAILED");
pm.expect(success.status).to.eql("SKIPPED");
pm.expect(success.attemptCount).to.eql(0);
pm.expect(success.error.code).to.eql("DEPENDENCY_CONDITION_NOT_MET");
pm.expect(failure.status).to.eql("COMPLETED");
pm.expect(failure.attemptCount).to.eql(1);
pm.expect(failure.result).to.eql({ message: "failure-selected", sequence: 6 });
pm.expect(always.status).to.eql("COMPLETED");
pm.expect(always.attemptCount).to.eql(1);
pm.expect(always.result).to.eql({ message: "always-selected", sequence: 7 });
pm.expect(join.status).to.eql("COMPLETED");
pm.expect(join.attemptCount).to.eql(1);
pm.expect(join.result).to.eql({ message: "join-completed", sequence: 8 });
pm.expect(Date.parse(join.startedAt)).to.be.at.least(Date.parse(failure.completedAt));
pm.expect(Date.parse(join.startedAt)).to.be.at.least(Date.parse(always.completedAt));
const dispatchOutbox = data.outbox.filter((item) => item.eventType === "task.execution.dispatch");
pm.expect(dispatchOutbox).to.have.length(4);
pm.expect(dispatchOutbox.every((item) => item.status === "PUBLISHED")).to.eql(true);
pm.expect(dispatchOutbox.some((item) => item.aggregateId === success.id)).to.eql(false);
`),
            ),
          },
        ),
      ],
    ),
    folder('03 - Organizations and membership', [
      request('Login seeded Owner A', 'POST', '/auth/login', {
        status: 200,
        body: {
          email: '{{ownerAEmail}}',
          password: '{{password}}',
        },
        test: ok(
          200,
          captureData('pm.collectionVariables.set("ownerAId", data.id);'),
        ),
      }),
      request('Create temporary organization', 'POST', '/organizations', {
        status: 201,
        body: {
          name: '{{runOrgName}}',
          slug: '{{runOrgSlug}}',
        },
        test: ok(
          201,
          captureData(`
pm.collectionVariables.set("runOrganizationId", data.id);
pm.expect(data.role).to.eql("OWNER");
pm.expect(data.slug).to.eql(pm.collectionVariables.get("runOrgSlug"));
`),
        ),
      }),
      request('List organizations for current user', 'GET', '/organizations', {
        status: 200,
        test: ok(
          200,
          captureData(`
pm.expect(data.some((item) => item.id === pm.collectionVariables.get("runOrganizationId"))).to.eql(true);
`),
        ),
      }),
      request(
        'Get temporary organization',
        'GET',
        '/organizations/{{runOrganizationId}}',
        {
          status: 200,
          test: ok(
            200,
            captureData(
              'pm.expect(data.id).to.eql(pm.collectionVariables.get("runOrganizationId"));',
            ),
          ),
        },
      ),
      request(
        'Update temporary organization',
        'PATCH',
        '/organizations/{{runOrganizationId}}',
        {
          status: 200,
          body: { name: '{{runOrgName}} Updated' },
          test: ok(
            200,
            captureData(
              'pm.expect(data.name).to.eql(pm.collectionVariables.get("runOrgName") + " Updated");',
            ),
          ),
        },
      ),
      request(
        'List temporary organization members',
        'GET',
        '/organizations/{{runOrganizationId}}/members',
        {
          status: 200,
          test: ok(
            200,
            captureData(
              'pm.expect(data).to.have.length(1); pm.expect(data[0].role).to.eql("OWNER");',
            ),
          ),
        },
      ),
      request(
        'Reject malformed organization UUID',
        'GET',
        '/organizations/not-a-uuid',
        {
          status: 400,
          test: fail(400),
        },
      ),
      request('Reject malformed organization body', 'POST', '/organizations', {
        status: 400,
        body: { name: '' },
        test: fail(400),
      }),
      request('Login seeded Member A', 'POST', '/auth/login', {
        status: 200,
        body: { email: '{{memberAEmail}}', password: '{{password}}' },
        test: ok(200),
      }),
      request(
        'Member cannot update temporary organization',
        'PATCH',
        '/organizations/{{runOrganizationId}}',
        {
          status: 404,
          body: { name: 'Unauthorized Update' },
          test: fail(404),
        },
      ),
      request(
        'MEMBER cannot update Acme organization',
        'PATCH',
        '/organizations/{{acmeOrganizationId}}',
        {
          status: 403,
          body: { name: 'Unauthorized Member Update' },
          test: fail(403),
        },
      ),
      request(
        'MEMBER cannot create Acme workflow',
        'POST',
        '/organizations/{{acmeOrganizationId}}/workflows',
        {
          status: 403,
          body: { name: 'Unauthorized Member Workflow' },
          test: fail(403),
        },
      ),
      request(
        'Non-member cannot read Globex organization',
        'GET',
        '/organizations/{{globexOrganizationId}}',
        {
          status: 404,
          test: fail(404),
        },
      ),
      request(
        'Non-member cannot read Globex workflow',
        'GET',
        '/organizations/{{globexOrganizationId}}/workflows/{{globexWorkflowId}}',
        {
          status: 404,
          test: fail(404),
        },
      ),
      request(
        'Non-member cannot create workflow in temporary organization',
        'POST',
        '/organizations/{{runOrganizationId}}/workflows',
        {
          status: 404,
          body: { name: 'Forbidden Workflow' },
          test: fail(404),
        },
      ),
      request(
        'Login seeded Owner A for Acme membership checks',
        'POST',
        '/auth/login',
        {
          status: 200,
          body: { email: '{{ownerAEmail}}', password: '{{password}}' },
          test: ok(200),
        },
      ),
      request(
        'List Acme members and save member identifiers',
        'GET',
        '/organizations/{{acmeOrganizationId}}/members',
        {
          status: 200,
          test: ok(
            200,
            captureData(`
const member = data.find((item) => item.user.email === pm.environment.get("memberAEmail"));
const owner = data.find((item) => item.user.email === pm.environment.get("ownerAEmail"));
pm.expect(member).to.exist;
pm.expect(owner).to.exist;
pm.collectionVariables.set("acmeMemberAId", member.id);
pm.collectionVariables.set("acmeOwnerAId", owner.id);
`),
          ),
        },
      ),
      request(
        'Promote Member A to ADMIN',
        'PATCH',
        '/organizations/{{acmeOrganizationId}}/members/{{acmeMemberAId}}/role',
        {
          status: 200,
          body: { role: 'ADMIN' },
          test: ok(200, captureData('pm.expect(data.role).to.eql("ADMIN");')),
        },
      ),
      request('Login as ADMIN Member A', 'POST', '/auth/login', {
        status: 200,
        body: { email: '{{memberAEmail}}', password: '{{password}}' },
        test: ok(200),
      }),
      request(
        'Admin can update organization metadata',
        'PATCH',
        '/organizations/{{acmeOrganizationId}}',
        {
          status: 200,
          body: { name: 'Acme API Runner Admin Update' },
          test: ok(
            200,
            captureData(
              'pm.expect(data.name).to.eql("Acme API Runner Admin Update");',
            ),
          ),
        },
      ),
      request(
        'Admin cannot grant OWNER role',
        'PATCH',
        '/organizations/{{acmeOrganizationId}}/members/{{acmeMemberAId}}/role',
        {
          status: 403,
          body: { role: 'OWNER' },
          test: fail(403),
        },
      ),
      request(
        'Admin cannot remove OWNER',
        'DELETE',
        '/organizations/{{acmeOrganizationId}}/members/{{acmeOwnerAId}}',
        {
          status: 403,
          test: fail(403),
        },
      ),
      request(
        'Admin can create workflow',
        'POST',
        '/organizations/{{acmeOrganizationId}}/workflows',
        {
          status: 201,
          body: { name: 'Admin Restricted Workflow {{runId}}' },
          test: ok(
            201,
            captureData(`
pm.collectionVariables.set("runAdminWorkflowId", data.id);
pm.expect(data.name).to.eql("Admin Restricted Workflow " + pm.collectionVariables.get("runId"));
`),
          ),
        },
      ),
      request(
        'Login Owner A to restore membership fixture',
        'POST',
        '/auth/login',
        {
          status: 200,
          body: { email: '{{ownerAEmail}}', password: '{{password}}' },
          test: ok(200),
        },
      ),
      request(
        'Archive workflow created by the ADMIN test',
        'DELETE',
        '/organizations/{{acmeOrganizationId}}/workflows/{{runAdminWorkflowId}}',
        {
          status: 200,
          test: ok(
            200,
            captureData('pm.expect(data.archivedAt).to.be.a("string");'),
          ),
        },
      ),
      request(
        'Restore Acme organization name',
        'PATCH',
        '/organizations/{{acmeOrganizationId}}',
        {
          status: 200,
          body: { name: 'Acme Operations' },
          test: ok(
            200,
            captureData('pm.expect(data.name).to.eql("Acme Operations");'),
          ),
        },
      ),
      request(
        'Restore Member A role to MEMBER',
        'PATCH',
        '/organizations/{{acmeOrganizationId}}/members/{{acmeMemberAId}}/role',
        {
          status: 200,
          body: { role: 'MEMBER' },
          test: ok(200, captureData('pm.expect(data.role).to.eql("MEMBER");')),
        },
      ),
      request(
        'Remove Member A from Acme',
        'DELETE',
        '/organizations/{{acmeOrganizationId}}/members/{{acmeMemberAId}}',
        {
          status: 204,
          test: fail(204),
        },
      ),
      request(
        'Login Owner B to test leaving an organization',
        'POST',
        '/auth/login',
        {
          status: 200,
          body: { email: '{{ownerBEmail}}', password: '{{password}}' },
          test: ok(200),
        },
      ),
      request(
        'List Globex members and capture Owner A membership ID',
        'GET',
        '/organizations/{{globexOrganizationId}}/members',
        {
          status: 200,
          test: ok(
            200,
            captureData(`
const ownerA = data.find((item) => item.user.email === pm.environment.get("ownerAEmail"));
pm.expect(ownerA).to.exist;
pm.collectionVariables.set("globexOwnerAMembershipId", ownerA.id);
`),
          ),
        },
      ),
      request(
        'Promote Owner A membership in Globex to OWNER',
        'PATCH',
        '/organizations/{{globexOrganizationId}}/members/{{globexOwnerAMembershipId}}/role',
        {
          status: 200,
          body: { role: 'OWNER' },
          test: ok(200, captureData('pm.expect(data.role).to.eql("OWNER");')),
        },
      ),
      request('Login Owner A to leave Globex', 'POST', '/auth/login', {
        status: 200,
        body: { email: '{{ownerAEmail}}', password: '{{password}}' },
        test: ok(200),
      }),
      request(
        'Leave Globex with multiple owners',
        'DELETE',
        '/organizations/{{globexOrganizationId}}/members/me',
        {
          status: 204,
          test: fail(204),
        },
      ),
      request('Login Owner A for workflow API checks', 'POST', '/auth/login', {
        status: 200,
        body: { email: '{{ownerAEmail}}', password: '{{password}}' },
        test: ok(200),
      }),
    ]),
    folder('04 - Workflows, tasks, dependencies, publishing and executions', [
      request(
        'Create workflow and initial DRAFT version',
        'POST',
        '/organizations/{{runOrganizationId}}/workflows',
        {
          status: 201,
          body: {
            name: '{{runWorkflowName}}',
            description: 'Created by sequential Postman API run',
          },
          test: ok(
            201,
            captureData(`
pm.collectionVariables.set("runWorkflowId", data.id);
pm.collectionVariables.set("runVersion1Id", data.initialVersion.id);
pm.expect(data.initialVersion.versionNumber).to.eql(1);
pm.expect(data.initialVersion.status).to.eql("DRAFT");
`),
          ),
        },
      ),
      request(
        'List workflows',
        'GET',
        '/organizations/{{runOrganizationId}}/workflows?page=1&limit=20',
        {
          status: 200,
          test: ok(
            200,
            captureData(
              'pm.expect(data.data.some((item) => item.id === pm.collectionVariables.get("runWorkflowId"))).to.eql(true);',
            ),
          ),
        },
      ),
      request(
        'Get workflow details',
        'GET',
        '/organizations/{{runOrganizationId}}/workflows/{{runWorkflowId}}',
        {
          status: 200,
          test: ok(
            200,
            captureData(
              'pm.expect(data.id).to.eql(pm.collectionVariables.get("runWorkflowId"));',
            ),
          ),
        },
      ),
      request(
        'Get exact DRAFT version',
        'GET',
        '/organizations/{{runOrganizationId}}/workflows/{{runWorkflowId}}/versions/{{runVersion1Id}}',
        {
          status: 200,
          test: ok(200, captureData('pm.expect(data.status).to.eql("DRAFT");')),
        },
      ),
      request(
        'Update workflow metadata',
        'PATCH',
        '/organizations/{{runOrganizationId}}/workflows/{{runWorkflowId}}',
        {
          status: 200,
          body: { name: '{{runWorkflowName}} Updated' },
          test: ok(
            200,
            captureData(
              'pm.expect(data.name).to.eql(pm.collectionVariables.get("runWorkflowName") + " Updated");',
            ),
          ),
        },
      ),
      request(
        'Reject malformed workflow UUID',
        'GET',
        '/organizations/{{runOrganizationId}}/workflows/not-a-uuid',
        {
          status: 400,
          test: fail(400),
        },
      ),
      request(
        'Reject task mutations on ARCHIVED version',
        'POST',
        '/organizations/{{acmeOrganizationId}}/workflows/{{orderWorkflowId}}/versions/{{orderV4Id}}/tasks',
        {
          status: 409,
          body: {
            taskKey: 'archived-version-task',
            name: 'Archived Version Task',
            handlerKey: 'task.archived',
            configuration: {},
          },
          test: fail(409),
        },
      ),
      request(
        'Reject task updates on ARCHIVED version',
        'PATCH',
        '/organizations/{{acmeOrganizationId}}/workflows/{{orderWorkflowId}}/versions/{{orderV4Id}}/tasks/{{archivedWorkflowId}}',
        {
          status: 409,
          body: { name: 'Should Not Update' },
          test: fail(409),
        },
      ),
      request(
        'Reject task deletes on ARCHIVED version',
        'DELETE',
        '/organizations/{{acmeOrganizationId}}/workflows/{{orderWorkflowId}}/versions/{{orderV4Id}}/tasks/{{archivedWorkflowId}}',
        {
          status: 409,
          test: fail(409),
        },
      ),
      request(
        'Reject dependency creation on ARCHIVED version',
        'POST',
        '/organizations/{{acmeOrganizationId}}/workflows/{{orderWorkflowId}}/versions/{{orderV4Id}}/dependencies',
        {
          status: 409,
          body: {
            predecessorTaskId: '{{archivedWorkflowId}}',
            dependentTaskId: '{{archivedWorkflowId}}',
            condition: 'SUCCESS',
          },
          test: fail(409),
        },
      ),
      request(
        'Reject dependency updates on ARCHIVED version',
        'PATCH',
        '/organizations/{{acmeOrganizationId}}/workflows/{{orderWorkflowId}}/versions/{{orderV4Id}}/dependencies/{{archivedWorkflowId}}',
        {
          status: 409,
          body: { condition: 'SUCCESS' },
          test: fail(409),
        },
      ),
      request(
        'Reject dependency deletes on ARCHIVED version',
        'DELETE',
        '/organizations/{{acmeOrganizationId}}/workflows/{{orderWorkflowId}}/versions/{{orderV4Id}}/dependencies/{{archivedWorkflowId}}',
        {
          status: 409,
          test: fail(409),
        },
      ),
      request(
        'Create first task',
        'POST',
        '/organizations/{{runOrganizationId}}/workflows/{{runWorkflowId}}/versions/{{runVersion1Id}}/tasks',
        {
          status: 201,
          body: {
            taskKey: 'validate-request',
            name: 'Validate Request',
            description: 'Check the request payload.',
            handlerKey: 'example.echo',
            configuration: { schema: 'order-v1' },
            timeoutSeconds: 30,
            maxAttempts: 3,
            retryInitialDelaySeconds: 5,
            retryMaxDelaySeconds: 300,
            retryBackoffMultiplier: 2,
          },
          test: ok(
            201,
            captureData('pm.collectionVariables.set("runTaskAId", data.id);'),
          ),
        },
      ),
      request(
        'Create second task',
        'POST',
        '/organizations/{{runOrganizationId}}/workflows/{{runWorkflowId}}/versions/{{runVersion1Id}}/tasks',
        {
          status: 201,
          body: {
            taskKey: 'process-request',
            name: 'Process Request',
            handlerKey: 'example.echo',
            configuration: { mode: 'safe' },
            timeoutSeconds: 90,
            maxAttempts: 5,
            retryInitialDelaySeconds: 10,
            retryMaxDelaySeconds: 600,
            retryBackoffMultiplier: 1.5,
          },
          test: ok(
            201,
            captureData('pm.collectionVariables.set("runTaskBId", data.id);'),
          ),
        },
      ),
      request(
        'Create disposable task for delete test',
        'POST',
        '/organizations/{{runOrganizationId}}/workflows/{{runWorkflowId}}/versions/{{runVersion1Id}}/tasks',
        {
          status: 201,
          body: {
            taskKey: 'temporary-task',
            name: 'Temporary Task',
            handlerKey: 'test.temporary',
            configuration: { remove: true },
          },
          test: ok(
            201,
            captureData(
              'pm.collectionVariables.set("runDisposableTaskId", data.id);',
            ),
          ),
        },
      ),
      request(
        'Reject invalid task DTO',
        'POST',
        '/organizations/{{runOrganizationId}}/workflows/{{runWorkflowId}}/versions/{{runVersion1Id}}/tasks',
        {
          status: 400,
          body: { taskKey: 'INVALID KEY' },
          test: fail(400),
        },
      ),
      request(
        'List tasks and verify count',
        'GET',
        '/organizations/{{runOrganizationId}}/workflows/{{runWorkflowId}}/versions/{{runVersion1Id}}/tasks?page=1&limit=20',
        {
          status: 200,
          test: ok(200, captureData('pm.expect(data.data).to.have.length(3);')),
        },
      ),
      request(
        'Get first task',
        'GET',
        '/organizations/{{runOrganizationId}}/workflows/{{runWorkflowId}}/versions/{{runVersion1Id}}/tasks/{{runTaskAId}}',
        {
          status: 200,
          test: ok(
            200,
            captureData('pm.expect(data.taskKey).to.eql("validate-request");'),
          ),
        },
      ),
      request(
        'Update first task',
        'PATCH',
        '/organizations/{{runOrganizationId}}/workflows/{{runWorkflowId}}/versions/{{runVersion1Id}}/tasks/{{runTaskAId}}',
        {
          status: 200,
          body: { name: 'Validate Incoming Request', timeoutSeconds: 45 },
          test: ok(
            200,
            captureData(
              'pm.expect(data.name).to.eql("Validate Incoming Request");',
            ),
          ),
        },
      ),
      request(
        'Delete unused task',
        'DELETE',
        '/organizations/{{runOrganizationId}}/workflows/{{runWorkflowId}}/versions/{{runVersion1Id}}/tasks/{{runDisposableTaskId}}',
        {
          status: 204,
          test: fail(204),
        },
      ),
      request(
        'Create dependency A to B',
        'POST',
        '/organizations/{{runOrganizationId}}/workflows/{{runWorkflowId}}/versions/{{runVersion1Id}}/dependencies',
        {
          status: 201,
          body: {
            predecessorTaskId: '{{runTaskAId}}',
            dependentTaskId: '{{runTaskBId}}',
            condition: 'SUCCESS',
          },
          test: ok(
            201,
            captureData(
              'pm.collectionVariables.set("runDependencyId", data.id);',
            ),
          ),
        },
      ),
      request(
        'Reject duplicate dependency',
        'POST',
        '/organizations/{{runOrganizationId}}/workflows/{{runWorkflowId}}/versions/{{runVersion1Id}}/dependencies',
        {
          status: 409,
          body: {
            predecessorTaskId: '{{runTaskAId}}',
            dependentTaskId: '{{runTaskBId}}',
            condition: 'SUCCESS',
          },
          test: fail(409),
        },
      ),
      request(
        'Reject invalid dependency DTO',
        'POST',
        '/organizations/{{runOrganizationId}}/workflows/{{runWorkflowId}}/versions/{{runVersion1Id}}/dependencies',
        {
          status: 400,
          body: { predecessorTaskId: 'not-a-uuid' },
          test: fail(400),
        },
      ),
      request(
        'Reject malformed dependency route UUID',
        'PATCH',
        '/organizations/{{runOrganizationId}}/workflows/{{runWorkflowId}}/versions/{{runVersion1Id}}/dependencies/not-a-uuid',
        {
          status: 400,
          body: { condition: 'SUCCESS' },
          test: fail(400),
        },
      ),
      request(
        'Update dependency',
        'PATCH',
        '/organizations/{{runOrganizationId}}/workflows/{{runWorkflowId}}/versions/{{runVersion1Id}}/dependencies/{{runDependencyId}}',
        {
          status: 200,
          body: { condition: 'SUCCESS' },
          test: ok(200),
        },
      ),
      request(
        'Delete dependency before rebuilding publishable DAG',
        'DELETE',
        '/organizations/{{runOrganizationId}}/workflows/{{runWorkflowId}}/versions/{{runVersion1Id}}/dependencies/{{runDependencyId}}',
        {
          status: 204,
          test: fail(204),
        },
      ),
      request(
        'Recreate dependency for valid DAG',
        'POST',
        '/organizations/{{runOrganizationId}}/workflows/{{runWorkflowId}}/versions/{{runVersion1Id}}/dependencies',
        {
          status: 201,
          body: {
            predecessorTaskId: '{{runTaskAId}}',
            dependentTaskId: '{{runTaskBId}}',
            condition: 'SUCCESS',
          },
          test: ok(
            201,
            captureData(
              'pm.collectionVariables.set("runDependencyId", data.id);',
            ),
          ),
        },
      ),
      request(
        'Reject cyclic seeded draft on publish',
        'POST',
        '/organizations/{{acmeOrganizationId}}/workflows/{{cyclicWorkflowId}}/versions/{{cyclicV1Id}}/publish',
        {
          status: 422,
          test: fail(422),
        },
      ),
      request(
        'Reject execution when workflow has no PUBLISHED version',
        'POST',
        '/organizations/{{runOrganizationId}}/workflows/{{runWorkflowId}}/executions',
        {
          status: 409,
          body: { input: { requestId: 'draft-only' } },
          test: fail(409),
        },
      ),
      request(
        'Publish valid version 1',
        'POST',
        '/organizations/{{runOrganizationId}}/workflows/{{runWorkflowId}}/versions/{{runVersion1Id}}/publish',
        {
          status: 200,
          test: ok(
            200,
            captureData(
              'pm.expect(data.status).to.eql("PUBLISHED"); pm.expect(data.publishedAt).to.be.a("string");',
            ),
          ),
        },
      ),
      request(
        'Reject creating tasks in published version',
        'POST',
        '/organizations/{{runOrganizationId}}/workflows/{{runWorkflowId}}/versions/{{runVersion1Id}}/tasks',
        {
          status: 409,
          body: {
            taskKey: 'late-task',
            name: 'Late Task',
            handlerKey: 'task.late',
            configuration: {},
          },
          test: fail(409),
        },
      ),
      request(
        'Reject updating tasks in published version',
        'PATCH',
        '/organizations/{{runOrganizationId}}/workflows/{{runWorkflowId}}/versions/{{runVersion1Id}}/tasks/{{runTaskAId}}',
        {
          status: 409,
          body: { name: 'Mutation Attempt' },
          test: fail(409),
        },
      ),
      request(
        'Reject deleting tasks in published version',
        'DELETE',
        '/organizations/{{runOrganizationId}}/workflows/{{runWorkflowId}}/versions/{{runVersion1Id}}/tasks/{{runTaskBId}}',
        {
          status: 409,
          test: fail(409),
        },
      ),
      request(
        'Reject creating dependencies in published version',
        'POST',
        '/organizations/{{runOrganizationId}}/workflows/{{runWorkflowId}}/versions/{{runVersion1Id}}/dependencies',
        {
          status: 409,
          body: {
            predecessorTaskId: '{{runTaskBId}}',
            dependentTaskId: '{{runTaskAId}}',
            condition: 'SUCCESS',
          },
          test: fail(409),
        },
      ),
      request(
        'Reject updating dependencies in published version',
        'PATCH',
        '/organizations/{{runOrganizationId}}/workflows/{{runWorkflowId}}/versions/{{runVersion1Id}}/dependencies/{{runDependencyId}}',
        {
          status: 409,
          body: { condition: 'SUCCESS' },
          test: fail(409),
        },
      ),
      request(
        'Reject deleting dependencies in published version',
        'DELETE',
        '/organizations/{{runOrganizationId}}/workflows/{{runWorkflowId}}/versions/{{runVersion1Id}}/dependencies/{{runDependencyId}}',
        {
          status: 409,
          test: fail(409),
        },
      ),
      request(
        'Reject client-selected workflow version for execution',
        'POST',
        '/organizations/{{runOrganizationId}}/workflows/{{runWorkflowId}}/executions',
        {
          status: 400,
          body: {
            workflowVersionId: '{{runVersion1Id}}',
            input: { requestId: 'client-selected-version' },
          },
          test: fail(400),
        },
      ),
      request(
        'Create execution pinned to published version 1',
        'POST',
        '/organizations/{{runOrganizationId}}/workflows/{{runWorkflowId}}/executions',
        {
          status: 201,
          body: { input: { requestId: 'postman-run-001' } },
          test: ok(
            201,
            captureData(`
pm.collectionVariables.set("runExecution1Id", data.id);
pm.expect(data.workflowVersionId).to.eql(pm.collectionVariables.get("runVersion1Id"));
pm.expect(data.taskExecutions.length).to.eql(2);
pm.expect(data.taskExecutions.every((item) => item.workflowVersionId === data.workflowVersionId)).to.eql(true);
pm.expect(data.status).to.eql("PENDING");
pm.expect(data.taskExecutions.every((item) => item.status === "BLOCKED" && item.attemptCount === 0)).to.eql(true);
`),
          ),
        },
      ),
      request(
        'Create draft version 2 copied from published version 1',
        'POST',
        '/organizations/{{runOrganizationId}}/workflows/{{runWorkflowId}}/versions',
        {
          status: 201,
          test: ok(
            201,
            captureData(`
pm.collectionVariables.set("runVersion2Id", data.id);
pm.expect(data.versionNumber).to.eql(2);
pm.expect(data.status).to.eql("DRAFT");
pm.expect(data.taskDefinitions).to.have.length(2);
const copiedTask = data.taskDefinitions.find((task) => task.taskKey === "validate-request");
pm.expect(copiedTask).to.exist;
pm.expect(copiedTask.id).not.to.eql(pm.collectionVariables.get("runTaskAId"));
pm.collectionVariables.set("runTaskV2AId", copiedTask.id);
pm.expect(data.dependencies).to.have.length(1);
`),
          ),
        },
      ),
      request(
        'Update copied task in draft version 2',
        'PATCH',
        '/organizations/{{runOrganizationId}}/workflows/{{runWorkflowId}}/versions/{{runVersion2Id}}/tasks/{{runTaskV2AId}}',
        {
          status: 200,
          body: { name: 'Updated Copied Task' },
          test: ok(
            200,
            captureData('pm.expect(data.name).to.eql("Updated Copied Task");'),
          ),
        },
      ),
      request(
        'Publish version 2',
        'POST',
        '/organizations/{{runOrganizationId}}/workflows/{{runWorkflowId}}/versions/{{runVersion2Id}}/publish',
        {
          status: 200,
          test: ok(
            200,
            captureData('pm.expect(data.status).to.eql("PUBLISHED");'),
          ),
        },
      ),
      request(
        'Create execution pinned to newer published version 2',
        'POST',
        '/organizations/{{runOrganizationId}}/workflows/{{runWorkflowId}}/executions',
        {
          status: 201,
          body: { input: { requestId: 'postman-run-002' } },
          test: ok(
            201,
            captureData(`
pm.collectionVariables.set("runExecution2Id", data.id);
pm.expect(data.workflowVersionId).to.eql(pm.collectionVariables.get("runVersion2Id"));
pm.expect(data.taskExecutions.every((item) => item.workflowVersionId === data.workflowVersionId)).to.eql(true);
pm.expect(data.taskExecutions.length).to.eql(2);
pm.expect(data.status).to.eql("PENDING");
pm.expect(data.taskExecutions.every((item) => item.status === "BLOCKED" && item.attemptCount === 0)).to.eql(true);
`),
          ),
        },
      ),
      request(
        'Archive temporary workflow',
        'DELETE',
        '/organizations/{{runOrganizationId}}/workflows/{{runWorkflowId}}',
        {
          status: 200,
          test: ok(
            200,
            captureData('pm.expect(data.archivedAt).to.be.a("string");'),
          ),
        },
      ),
      request(
        'Reject execution creation for archived workflow',
        'POST',
        '/organizations/{{runOrganizationId}}/workflows/{{runWorkflowId}}/executions',
        {
          status: 409,
          body: { input: { requestId: 'archived-workflow' } },
          test: fail(409),
        },
      ),
      request(
        'Reject workflow metadata update after archive',
        'PATCH',
        '/organizations/{{runOrganizationId}}/workflows/{{runWorkflowId}}',
        {
          status: 409,
          body: { name: 'Should Not Update' },
          test: fail(409),
        },
      ),
    ]),
    folder('05 - Scheduler and worker execution pipeline', [
      request(
        'Login seeded Owner A for execution pipeline checks',
        'POST',
        '/auth/login',
        {
          status: 200,
          body: {
            email: '{{ownerAEmail}}',
            password: '{{password}}',
          },
          test: ok(
            200,
            cookies +
              captureData(`
pm.expect(data.id).to.be.a("string");
pm.collectionVariables.set("workerAccessCookie", cookieValue("flowforge_access"));
`),
          ),
        },
      ),
      request(
        'Start execution on worker echo workflow',
        'POST',
        '/organizations/{{acmeOrganizationId}}/workflows/{{workerEchoWorkflowId}}/executions',
        {
          status: 201,
          body: {
            input: {
              requestId: 'worker-pipeline-{{runId}}',
              source: 'postman-runner',
            },
          },
          test: ok(
            201,
            captureData(`
pm.collectionVariables.set("workerEchoExecutionId", data.id);
pm.expect(data.status).to.eql("PENDING");
pm.expect(data.workflowVersionId).to.eql(pm.environment.get("workerEchoV1Id"));
pm.expect(data.taskExecutions).to.have.length(2);
pm.expect(data.taskExecutions.every((item) => item.status === "BLOCKED" && item.attemptCount === 0)).to.eql(true);
`),
          ),
        },
      ),
      request(
        'Reject malformed execution UUID',
        'GET',
        '/organizations/{{acmeOrganizationId}}/workflows/{{workerEchoWorkflowId}}/executions/not-a-uuid',
        {
          status: 400,
          test: fail(400),
        },
      ),
      request(
        'Poll execution until scheduler and worker complete all tasks',
        'GET',
        '/organizations/{{acmeOrganizationId}}/workflows/{{workerEchoWorkflowId}}/executions/{{workerEchoExecutionId}}',
        {
          status: 200,
          test: pollExecutionScript({
            workflowVariable: 'workerEchoWorkflowId',
            executionVariable: 'workerEchoExecutionId',
            expectedStatus: 'COMPLETED',
            testName:
              'Scheduler initializes, dispatches, and completes the workflow execution',
          }),
        },
      ),
      request(
        'Read completed execution, attempts, and outbox results',
        'GET',
        '/organizations/{{acmeOrganizationId}}/workflows/{{workerEchoWorkflowId}}/executions/{{workerEchoExecutionId}}',
        {
          status: 200,
          test: ok(
            200,
            captureData(`
pm.expect(data.status).to.eql("COMPLETED");
pm.expect(data.startedAt).to.be.a("string");
pm.expect(data.completedAt).to.be.a("string");
pm.expect(data.taskExecutions).to.have.length(2);
for (const task of data.taskExecutions) {
  pm.expect(task.status).to.eql("COMPLETED");
  pm.expect(task.attemptCount).to.eql(1);
  pm.expect(task.error).to.eql(null);
  pm.expect(task.startedAt).to.be.a("string");
  pm.expect(task.completedAt).to.be.a("string");
  pm.expect(task.taskDefinition.handlerKey).to.eql("example.echo");
  pm.expect(task.attempts).to.have.length(1);
  const attempt = task.attempts[0];
  pm.expect(attempt.attemptNumber).to.eql(1);
  pm.expect(attempt.status).to.eql("COMPLETED");
  pm.expect(attempt.workerId).to.be.a("string");
  pm.expect(attempt.lastHeartbeatAt).to.be.a("string");
  pm.expect(attempt.completedAt).to.be.a("string");
  pm.expect(attempt.error).to.eql(null);
}
const alpha = data.taskExecutions.find((task) => task.taskDefinition.taskKey === "echo-alpha");
const beta = data.taskExecutions.find((task) => task.taskDefinition.taskKey === "echo-beta");
pm.expect(alpha).to.exist;
pm.expect(beta).to.exist;
pm.expect(alpha.result).to.eql({ message: "alpha", sequence: 1 });
pm.expect(beta.result).to.eql({ message: "beta", sequence: 2 });
pm.expect(alpha.attempts[0].result).to.eql({ message: "alpha", sequence: 1 });
const dispatchOutbox = data.outbox.filter((item) => item.eventType === "task.execution.dispatch");
pm.expect(dispatchOutbox).to.have.length(2);
pm.expect(dispatchOutbox.every((item) => item.status === "PUBLISHED" && item.attempts >= 1 && item.publishedAt !== null)).to.eql(true);
const creationOutbox = data.outbox.find((item) => item.eventType === "workflow.execution.created");
pm.expect(creationOutbox).to.exist;
`),
          ),
        },
      ),
      request(
        'Reject reading an unknown execution',
        'GET',
        '/organizations/{{acmeOrganizationId}}/workflows/{{workerEchoWorkflowId}}/executions/00000000-0000-4000-8000-000000000000',
        {
          status: 404,
          test: fail(404),
        },
      ),
      request(
        'Login seeded Owner B for execution isolation check',
        'POST',
        '/auth/login',
        {
          status: 200,
          body: { email: '{{ownerBEmail}}', password: '{{password}}' },
          test: ok(200),
        },
      ),
      request(
        'Non-member cannot read another organization execution',
        'GET',
        '/organizations/{{acmeOrganizationId}}/workflows/{{workerEchoWorkflowId}}/executions/{{workerEchoExecutionId}}',
        {
          status: 404,
          test: fail(404),
        },
      ),
      request(
        'Login seeded Owner A for failure pipeline check',
        'POST',
        '/auth/login',
        {
          status: 200,
          body: {
            email: '{{ownerAEmail}}',
            password: '{{password}}',
          },
          test: ok(200),
        },
      ),
      request(
        'Start execution on worker failure workflow',
        'POST',
        '/organizations/{{acmeOrganizationId}}/workflows/{{workerFailureWorkflowId}}/executions',
        {
          status: 201,
          body: { input: { requestId: 'worker-failure-{{runId}}' } },
          test: ok(
            201,
            captureData(`
pm.collectionVariables.set("workerFailureExecutionId", data.id);
pm.expect(data.status).to.eql("PENDING");
pm.expect(data.workflowVersionId).to.eql(pm.environment.get("workerFailureV1Id"));
pm.expect(data.taskExecutions).to.have.length(1);
pm.expect(data.taskExecutions.every((item) => item.status === "BLOCKED" && item.attemptCount === 0)).to.eql(true);
`),
          ),
        },
      ),
      request(
        'Poll execution until failed task marks the workflow FAILED',
        'GET',
        '/organizations/{{acmeOrganizationId}}/workflows/{{workerFailureWorkflowId}}/executions/{{workerFailureExecutionId}}',
        {
          status: 200,
          test: pollExecutionScript({
            workflowVariable: 'workerFailureWorkflowId',
            executionVariable: 'workerFailureExecutionId',
            expectedStatus: 'FAILED',
            testName:
              'Scheduler marks the workflow execution FAILED after a task failure',
          }),
        },
      ),
      request(
        'Read failed execution, failed attempt, and published outbox results',
        'GET',
        '/organizations/{{acmeOrganizationId}}/workflows/{{workerFailureWorkflowId}}/executions/{{workerFailureExecutionId}}',
        {
          status: 200,
          test: ok(
            200,
            captureData(`
pm.expect(data.status).to.eql("FAILED");
pm.expect(data.startedAt).to.be.a("string");
pm.expect(data.completedAt).to.be.a("string");
pm.expect(data.taskExecutions).to.have.length(1);
const task = data.taskExecutions[0];
pm.expect(task.taskDefinition.taskKey).to.eql("missing-handler");
pm.expect(task.status).to.eql("FAILED");
pm.expect(task.attemptCount).to.eql(1);
pm.expect(task.result).to.eql(null);
pm.expect(task.taskDefinition.handlerKey).to.eql("example.fail");
pm.expect(task.error.name).to.eql("ExampleTaskFailureError");
pm.expect(task.error.message).to.include("failed as configured");
pm.expect(task.startedAt).to.be.a("string");
pm.expect(task.completedAt).to.be.a("string");
pm.expect(task.attempts).to.have.length(1);
const attempt = task.attempts[0];
pm.expect(attempt.attemptNumber).to.eql(1);
pm.expect(attempt.status).to.eql("FAILED");
pm.expect(attempt.workerId).to.be.a("string");
pm.expect(attempt.lastHeartbeatAt).to.be.a("string");
pm.expect(attempt.completedAt).to.be.a("string");
pm.expect(attempt.result).to.eql(null);
pm.expect(attempt.error.name).to.eql("ExampleTaskFailureError");
pm.expect(attempt.error.message).to.include("failed as configured");
const dispatchOutbox = data.outbox.filter((item) => item.eventType === "task.execution.dispatch");
pm.expect(dispatchOutbox).to.have.length(1);
pm.expect(dispatchOutbox[0].status).to.eql("PUBLISHED");
pm.expect(dispatchOutbox[0].attempts).to.be.at.least(1);
pm.expect(dispatchOutbox[0].publishedAt).to.be.a("string");
`),
          ),
        },
      ),
      request(
        'Start execution on worker dependency workflow',
        'POST',
        '/organizations/{{acmeOrganizationId}}/workflows/{{workerDependencyWorkflowId}}/executions',
        {
          status: 201,
          body: { input: { requestId: 'worker-dependency-{{runId}}' } },
          test: ok(
            201,
            captureData(`
pm.collectionVariables.set("workerDependencyExecutionId", data.id);
pm.expect(data.status).to.eql("PENDING");
pm.expect(data.workflowVersionId).to.eql(pm.environment.get("workerDependencyV1Id"));
pm.expect(data.taskExecutions).to.have.length(2);
pm.expect(data.taskExecutions.every((item) => item.status === "BLOCKED" && item.attemptCount === 0)).to.eql(true);
`),
          ),
        },
      ),
      request(
        'Poll dependency execution until the successor completes',
        'GET',
        '/organizations/{{acmeOrganizationId}}/workflows/{{workerDependencyWorkflowId}}/executions/{{workerDependencyExecutionId}}',
        {
          status: 200,
          test: pollExecutionScript({
            workflowVariable: 'workerDependencyWorkflowId',
            executionVariable: 'workerDependencyExecutionId',
            expectedStatus: 'COMPLETED',
            testName:
              'Scheduler releases the blocked successor after its predecessor completes',
          }),
        },
      ),
      request(
        'Verify successor started only after predecessor completed',
        'GET',
        '/organizations/{{acmeOrganizationId}}/workflows/{{workerDependencyWorkflowId}}/executions/{{workerDependencyExecutionId}}',
        {
          status: 200,
          test: ok(
            200,
            captureData(`
pm.expect(data.status).to.eql("COMPLETED");
pm.expect(data.taskExecutions).to.have.length(2);
const first = data.taskExecutions.find((task) => task.taskDefinition.taskKey === "dependency-first");
const second = data.taskExecutions.find((task) => task.taskDefinition.taskKey === "dependency-second");
pm.expect(first).to.exist;
pm.expect(second).to.exist;
for (const task of data.taskExecutions) {
  pm.expect(task.status).to.eql("COMPLETED");
  pm.expect(task.attemptCount).to.eql(1);
  pm.expect(task.startedAt).to.be.a("string");
  pm.expect(task.completedAt).to.be.a("string");
  pm.expect(task.attempts).to.have.length(1);
  pm.expect(task.attempts[0].status).to.eql("COMPLETED");
}
pm.expect(first.result).to.eql({ message: "first", sequence: 1 });
pm.expect(second.result).to.eql({ message: "second", sequence: 2 });
pm.expect(Date.parse(second.startedAt)).to.be.at.least(Date.parse(first.completedAt));
const dispatchOutbox = data.outbox.filter((item) => item.eventType === "task.execution.dispatch");
pm.expect(dispatchOutbox).to.have.length(2);
pm.expect(dispatchOutbox.every((item) => item.status === "PUBLISHED" && item.attempts >= 1 && item.publishedAt !== null)).to.eql(true);
`),
          ),
        },
      ),
    ]),
    folder('06 - Phase 9 observability, health, metrics, and inspection', [
      request(
        'Login seeded Owner A for Phase 9 inspection checks',
        'POST',
        '/auth/login',
        {
          status: 200,
          body: { email: '{{ownerAEmail}}', password: '{{password}}' },
          test: ok(
            200,
            cookies +
              captureData('pm.expect(data.id).to.be.a("string");') +
              `
pm.collectionVariables.set("workerAccessCookie", cookieValue("flowforge_access"));
`,
          ),
        },
      ),
      request(
        'API liveness is independent of dependency health',
        'GET',
        '/health/live',
        {
          status: 200,
          test: ok(
            200,
            `
pm.test("API liveness payload", () => {
  const body = pm.response.json();
  pm.expect(body.status).to.eql("ok");
  pm.expect(body.service).to.eql("api");
  pm.expect(body.environment).to.be.a("string");
  pm.expect(body.pid).to.be.a("number");
  pm.expect(body.uptimeSeconds).to.be.a("number");
});
`,
          ),
        },
      ),
      request(
        'API readiness reports PostgreSQL dependency health',
        'GET',
        '/health/ready',
        {
          status: 200,
          test: ok(
            200,
            `
pm.test("API readiness payload", () => {
  const body = pm.response.json();
  pm.expect(body.status).to.eql("ready");
  pm.expect(body.service).to.eql("api");
  pm.expect(body.dependencies.status).to.eql("ok");
  pm.expect(
    body.dependencies.checks.some(
      (check) => check.dependency === "postgresql" && check.status === "healthy",
    ),
  ).to.eql(true);
});
`,
          ),
        },
      ),
      request(
        'API dependency health endpoint is structured and bounded',
        'GET',
        '/health/dependencies',
        {
          status: 200,
          test: ok(
            200,
            `
pm.test("API dependency report", () => {
  const body = pm.response.json();
  pm.expect(body.status).to.eql("ok");
  pm.expect(body.cached).to.be.a("boolean");
  pm.expect(body.checkedAt).to.be.a("string");
  pm.expect(body.checks).to.have.length(1);
  pm.expect(body.checks[0]).to.include({
    dependency: "postgresql",
    status: "healthy",
  });
  pm.expect(body.checks[0].latencyMs).to.be.a("number");
});
`,
          ),
        },
      ),
      request(
        'API metrics expose bounded Prometheus text format',
        'GET',
        '/metrics',
        {
          status: 200,
          test: ok(
            200,
            `
pm.test("API metrics content", () => {
  pm.expect(pm.response.headers.get("Content-Type")).to.include("text/plain");
  pm.expect(pm.response.headers.get("Cache-Control")).to.eql("no-store");
  const text = pm.response.text();
  pm.expect(text).to.include('service="api"');
  pm.expect(text).to.include("flowforge_process_uptime_seconds");
  pm.expect(text).to.include("flowforge_http_requests_total");
  pm.expect(text).to.include("flowforge_dependency_checks_total");
  pm.expect(text).to.not.match(/correlationId|password|authorization/i);
});
`,
          ),
        },
      ),
      absoluteRequest(
        'Scheduler liveness and readiness are served on its health port',
        'GET',
        '{{schedulerHealthUrl}}/health/ready',
        {
          status: 200,
          test: ok(
            200,
            `
pm.test("Scheduler readiness payload", () => {
  const body = pm.response.json();
  pm.expect(body.status).to.eql("ready");
  pm.expect(body.service).to.eql("scheduler");
  pm.expect(
    body.dependencies.checks.map((check) => check.dependency).sort(),
  ).to.eql(["postgresql", "redis"]);
  pm.expect(body.dependencies.checks.every((check) => check.status === "healthy")).to.eql(true);
});
`,
          ),
        },
      ),
      absoluteRequest(
        'Scheduler metrics identify the scheduler process',
        'GET',
        '{{schedulerHealthUrl}}/metrics',
        {
          status: 200,
          test: ok(
            200,
            `
pm.test("Scheduler metrics content", () => {
  const text = pm.response.text();
  pm.expect(text).to.include('service="scheduler"');
  pm.expect(text).to.include("flowforge_process_uptime_seconds");
});
`,
          ),
        },
      ),
      absoluteRequest(
        'Worker liveness and readiness are served on its health port',
        'GET',
        '{{workerHealthUrl}}/health/ready',
        {
          status: 200,
          test: ok(
            200,
            `
pm.test("Worker readiness payload", () => {
  const body = pm.response.json();
  pm.expect(body.status).to.eql("ready");
  pm.expect(body.service).to.eql("worker");
  pm.expect(
    body.dependencies.checks.map((check) => check.dependency).sort(),
  ).to.eql(["postgresql", "redis"]);
  pm.expect(body.dependencies.checks.every((check) => check.status === "healthy")).to.eql(true);
});
`,
          ),
        },
      ),
      absoluteRequest(
        'Worker metrics identify the worker process',
        'GET',
        '{{workerHealthUrl}}/metrics',
        {
          status: 200,
          test: ok(
            200,
            `
pm.test("Worker metrics content", () => {
  const text = pm.response.text();
  pm.expect(text).to.include('service="worker"');
  pm.expect(text).to.include("flowforge_process_uptime_seconds");
});
`,
          ),
        },
      ),
      request(
        'Read execution inspection summary with correlation metadata',
        'GET',
        '/organizations/{{acmeOrganizationId}}/workflows/{{workerBranchingWorkflowId}}/executions/{{workerBranchingExecutionId}}/summary',
        {
          status: 200,
          test: ok(
            200,
            captureData(`
pm.expect(data.id).to.eql(pm.collectionVariables.get("workerBranchingExecutionId"));
pm.expect(data.workflowId).to.eql(pm.environment.get("workerBranchingWorkflowId"));
pm.expect(data.status).to.eql("FAILED");
pm.expect(data.tasks.total).to.eql(5);
pm.expect(data.tasks.skipped).to.eql(1);
pm.expect(data.tasks.byStatus).to.include({ COMPLETED: 3, FAILED: 1, SKIPPED: 1 });
pm.expect(data.attempts.total).to.eql(4);
pm.expect(data.approvals.total).to.eql(0);
pm.expect(data.correlationId).to.be.a("string");
pm.expect(data.traceId).to.be.a("string");
`),
          ),
        },
      ),
      request(
        'List paginated execution tasks',
        'GET',
        '/organizations/{{acmeOrganizationId}}/workflows/{{workerBranchingWorkflowId}}/executions/{{workerBranchingExecutionId}}/tasks?page=1&limit=2',
        {
          status: 200,
          test: ok(
            200,
            captureData(`
pm.expect(data.page).to.eql(1);
pm.expect(data.limit).to.eql(2);
pm.expect(data.total).to.eql(5);
pm.expect(data.totalPages).to.eql(3);
pm.expect(data.data).to.have.length(2);
pm.expect(data.data.every((task) => task.worker === null || task.worker.leaseToken === undefined)).to.eql(true);
`),
          ),
        },
      ),
      request(
        'Filter skipped execution tasks',
        'GET',
        '/organizations/{{acmeOrganizationId}}/workflows/{{workerBranchingWorkflowId}}/executions/{{workerBranchingExecutionId}}/tasks?status=SKIPPED',
        {
          status: 200,
          test: ok(
            200,
            captureData(`
pm.expect(data.total).to.eql(1);
pm.expect(data.data).to.have.length(1);
const skipped = data.data[0];
pm.expect(skipped.taskDefinition.taskKey).to.eql("branch-success");
pm.expect(skipped.status).to.eql("SKIPPED");
pm.expect(skipped.attempts.total).to.eql(0);
pm.expect(skipped.worker).to.eql(null);
`),
          ),
        },
      ),
      request(
        'List all execution tasks and capture the root task ID',
        'GET',
        '/organizations/{{acmeOrganizationId}}/workflows/{{workerBranchingWorkflowId}}/executions/{{workerBranchingExecutionId}}/tasks?limit=50',
        {
          status: 200,
          test: ok(
            200,
            captureData(`
pm.expect(data.total).to.eql(5);
pm.expect(data.data).to.have.length(5);
const root = data.data.find((task) => task.taskDefinition.taskKey === "branch-root");
pm.expect(root).to.exist;
pm.collectionVariables.set("phase9RootTaskExecutionId", root.id);
const failed = data.data.find((task) => task.taskDefinition.taskKey === "branch-failure");
pm.expect(failed.worker).to.exist;
pm.expect(failed.worker.workerId).to.be.a("string");
pm.expect(failed.worker.leaseExpired).to.be.a("boolean");
pm.expect(failed.worker).to.not.have.property("leaseToken");
pm.expect(failed.lease).to.eql(undefined);
`),
          ),
        },
      ),
      request(
        'Read task attempts and retry state',
        'GET',
        '/organizations/{{acmeOrganizationId}}/workflows/{{workerBranchingWorkflowId}}/executions/{{workerBranchingExecutionId}}/tasks/{{phase9RootTaskExecutionId}}/attempts',
        {
          status: 200,
          test: ok(
            200,
            captureData(`
pm.expect(data.executionId).to.eql(pm.collectionVariables.get("workerBranchingExecutionId"));
pm.expect(data.task.id).to.eql(pm.collectionVariables.get("phase9RootTaskExecutionId"));
pm.expect(data.task.taskDefinition.taskKey).to.eql("branch-root");
pm.expect(data.task.status).to.eql("FAILED");
pm.expect(data.task.attempts).to.have.length(1);
pm.expect(data.task.attempts[0].attemptNumber).to.eql(1);
pm.expect(data.task.attempts[0].status).to.eql("FAILED");
pm.expect(data.retries).to.eql({
  attemptCount: 1,
  maxAttempts: 1,
  remainingAttempts: 0,
  nextRetryAt: null,
});
`),
          ),
        },
      ),
      request(
        'Inspect skipped branches and dependency conditions',
        'GET',
        '/organizations/{{acmeOrganizationId}}/workflows/{{workerBranchingWorkflowId}}/executions/{{workerBranchingExecutionId}}/branches',
        {
          status: 200,
          test: ok(
            200,
            captureData(`
pm.expect(data.branches).to.have.length(5);
pm.expect(data.skipped).to.have.length(1);
pm.expect(data.skipped[0]).to.include({
  taskKey: "branch-success",
  status: "SKIPPED",
  reason: "DEPENDENCY_CONDITION_NOT_MET",
});
const join = data.branches.find((branch) => branch.taskKey === "branch-join");
pm.expect(join).to.exist;
pm.expect(join.dependencies).to.have.length(2);
pm.expect(
  join.dependencies.every(
    (dependency) =>
      dependency.predecessorStatus === "COMPLETED" &&
      dependency.condition === "SUCCESS",
  ),
).to.eql(true);
`),
          ),
        },
      ),
      request(
        'Read sanitized execution events and capture keyset cursor',
        'GET',
        '/organizations/{{acmeOrganizationId}}/workflows/{{workerBranchingWorkflowId}}/executions/{{workerBranchingExecutionId}}/events?limit=2&order=asc',
        {
          status: 200,
          test: ok(
            200,
            captureData(`
pm.expect(data.order).to.eql("asc");
pm.expect(data.data).to.have.length(2);
pm.expect(data.total).to.be.at.least(4);
pm.expect(data.hasMore).to.eql(true);
pm.expect(data.nextCursor).to.be.a("string");
pm.collectionVariables.set("phase9EventCursor", data.nextCursor);
pm.collectionVariables.set("phase9EventLastId", data.data[1].id);
pm.collectionVariables.set("phase9EventLastOccurredAt", data.data[1].occurredAt);
const serialized = JSON.stringify(data.data);
pm.expect(serialized).to.not.match(/password|authorization|apiKey/i);
for (const event of data.data) {
  pm.expect(event.payload.correlationId).to.be.a("string");
  pm.expect(event.payload.traceId).to.be.a("string");
}
`),
          ),
        },
      ),
      request(
        'Continue execution events with keyset cursor without duplicates',
        'GET',
        '/organizations/{{acmeOrganizationId}}/workflows/{{workerBranchingWorkflowId}}/executions/{{workerBranchingExecutionId}}/events?limit=2&order=asc&cursor={{phase9EventCursor}}',
        {
          status: 200,
          test: ok(
            200,
            captureData(`
pm.expect(data.data).to.have.length(2);
pm.expect(data.data[0].id).to.not.eql(pm.collectionVariables.get("phase9EventLastId"));
pm.expect(Date.parse(data.data[0].occurredAt)).to.be.at.least(
  Date.parse(pm.collectionVariables.get("phase9EventLastOccurredAt")),
);
`),
          ),
        },
      ),
      request(
        'Reject malformed event cursor',
        'GET',
        '/organizations/{{acmeOrganizationId}}/workflows/{{workerBranchingWorkflowId}}/executions/{{workerBranchingExecutionId}}/events?cursor=not-a-uuid',
        {
          status: 400,
          test: fail(400),
        },
      ),
      request(
        'Reject unknown event cursor',
        'GET',
        '/organizations/{{acmeOrganizationId}}/workflows/{{workerBranchingWorkflowId}}/executions/{{workerBranchingExecutionId}}/events?cursor=00000000-0000-4000-8000-000000000000',
        {
          status: 404,
          test: fail(404),
        },
      ),
      request(
        'Reject invalid task status filter',
        'GET',
        '/organizations/{{acmeOrganizationId}}/workflows/{{workerBranchingWorkflowId}}/executions/{{workerBranchingExecutionId}}/tasks?status=NOT_A_STATUS',
        {
          status: 400,
          test: fail(400),
        },
      ),
      request(
        'Reject oversized task page limit',
        'GET',
        '/organizations/{{acmeOrganizationId}}/workflows/{{workerBranchingWorkflowId}}/executions/{{workerBranchingExecutionId}}/tasks?limit=500',
        {
          status: 400,
          test: fail(400),
        },
      ),
      request(
        'Reject cross-tenant execution inspection',
        'GET',
        '/organizations/{{runOrganizationId}}/workflows/{{workerBranchingWorkflowId}}/executions/{{workerBranchingExecutionId}}/summary',
        {
          status: 404,
          test: fail(404),
        },
      ),
    ]),
    folder('07 - Phase 10 API security, safe errors, and Swagger documentation', [
      request('Root response includes baseline security headers and no-store caching', 'GET', '/', {
        status: 200,
        test: ok(
          200,
          captureData('pm.expect(data).to.eql("Welcome to flowforge API!");') +
            `
pm.test("Security and cache headers", () => {
  pm.expect(pm.response.headers.get("X-Powered-By")).to.be.oneOf([undefined, null]);
  pm.expect(pm.response.headers.get("X-Content-Type-Options")).to.eql("nosniff");
  pm.expect(pm.response.headers.get("X-Frame-Options")).to.eql("DENY");
  pm.expect(pm.response.headers.get("Referrer-Policy")).to.eql("no-referrer");
  pm.expect(pm.response.headers.get("Permissions-Policy")).to.include("camera=()");
  pm.expect(pm.response.headers.get("Cache-Control")).to.eql("no-store");
  pm.expect(pm.response.headers.get("Content-Security-Policy")).to.eql(
    "default-src 'none'; frame-ancestors 'none'",
  );
});
`,
        ),
      }),
      request('Swagger UI is served as HTML with security headers', 'GET', '/docs', {
        status: 200,
        test: ok(
          200,
          `
pm.test("Swagger UI headers", () => {
  pm.expect(pm.response.headers.get("Content-Type")).to.include("text/html");
  pm.expect(pm.response.headers.get("X-Powered-By")).to.be.oneOf([undefined, null]);
  pm.expect(pm.response.headers.get("X-Content-Type-Options")).to.eql("nosniff");
  pm.expect(pm.response.headers.get("X-Frame-Options")).to.eql("DENY");
  pm.expect(pm.response.headers.get("Referrer-Policy")).to.eql("no-referrer");
});
`,
        ),
      }),
      request('OpenAPI JSON matches documented routes and security schemes', 'GET', '/docs-json', {
        status: 200,
        test: ok(
          200,
          `
pm.test("OpenAPI document completeness", () => {
  const document = pm.response.json();
  pm.expect(document.openapi).to.match(/^3\./);
  pm.expect(document.info.title).to.eql("FlowForge API");
  pm.expect(document.info.description).to.include("Authentication");
  pm.expect(document.components.securitySchemes.accessCookie).to.include({
    type: "apiKey",
    in: "cookie",
    name: "flowforge_access",
  });
  const requiredPaths = [
    "/auth/login",
    "/auth/refresh",
    "/organizations",
    "/organizations/{organizationId}/workflows",
    "/organizations/{organizationId}/workflows/{workflowId}/versions/{versionId}/publish",
    "/organizations/{organizationId}/workflows/{workflowId}/executions",
    "/organizations/{organizationId}/workflows/{workflowId}/executions/{executionId}/pause",
    "/organizations/{organizationId}/workflows/{workflowId}/executions/{executionId}/approvals/{approvalId}/approve",
    "/organizations/{organizationId}/workflows/{workflowId}/executions/{executionId}/summary",
    "/organizations/{organizationId}/workflows/{workflowId}/executions/{executionId}/events",
    "/health/ready",
    "/metrics",
  ];
  for (const path of requiredPaths) {
    pm.expect(document.paths[path], "missing OpenAPI path " + path).to.exist;
    for (const [method, operation] of Object.entries(document.paths[path])) {
      if (!["get", "post", "put", "patch", "delete"].includes(method)) continue;
      pm.expect(operation.summary, method + " " + path + " summary").to.be.a("string").and.not.eql("");
      pm.expect(operation.description, method + " " + path + " description").to.be.a("string").and.not.eql("");
      pm.expect(operation.tags, method + " " + path + " tags").to.be.an("array").and.not.empty;
      pm.expect(Object.keys(operation.responses || {}), method + " " + path + " responses").to.not.be.empty;
    }
  }
  pm.expect(document.paths["/auth/logout"].post.responses["401"]).to.eql(undefined);
  pm.expect(document.paths["/auth/logout"].post.responses["204"]).to.exist;
  pm.expect(document.paths["/auth/logout"].post.responses["403"]).to.exist;
  const listParams = document.paths["/organizations/{organizationId}/workflows"].get.parameters;
  pm.expect(listParams.find((parameter) => parameter.name === "page").schema.type).to.eql("integer");
  pm.expect(listParams.find((parameter) => parameter.name === "limit").schema.type).to.eql("integer");
  const schemas = JSON.stringify(document.components.schemas);
  pm.expect(schemas).to.not.match(/"leaseToken"|"passwordHash"|"refreshTokenHash"/);
});
`,
        ),
      }),
      request('Invalid auth payload returns safe error envelope with requestId', 'POST', '/auth/login', {
        status: 400,
        headers: [{ key: 'X-Request-Id', value: 'postman-phase10-invalid' }],
        body: { email: 'not-an-email', password: 'short', unexpected: true },
        test: fail(
          400,
          `
pm.test("Safe validation error envelope", () => {
  const body = pm.response.json();
  pm.expect(body.statusCode).to.eql(400);
  pm.expect(body.success).to.eql(false);
  pm.expect(body.error).to.eql("Bad Request");
  pm.expect(body.message).to.be.an("array").and.not.empty;
  pm.expect(body.requestId).to.eql("postman-phase10-invalid");
  pm.expect(JSON.stringify(body)).to.not.match(/stack|prisma|at\s/i);
  pm.expect(pm.response.headers.get("Cache-Control")).to.eql("no-store");
});
`,
        ),
      }),
      noCookieRequest('Missing authentication returns safe 401 envelope', 'GET', '/organizations', {
        status: 401,
        test: fail(
          401,
          `
pm.test("Safe unauthenticated error envelope", () => {
  const body = pm.response.json();
  pm.expect(body.statusCode).to.eql(401);
  pm.expect(body.success).to.eql(false);
  pm.expect(body.error).to.eql("Unauthorized");
  pm.expect(body.message).to.be.a("string").and.not.eql("");
  pm.expect(JSON.stringify(body)).to.not.match(/stack|at\s/i);
});
`,
        ),
      }),
      request('Unknown route returns safe 404 envelope', 'GET', '/definitely-not-a-flowforge-route', {
        status: 404,
        test: fail(
          404,
          `
pm.test("Safe not-found error envelope", () => {
  const body = pm.response.json();
  pm.expect(body.statusCode).to.eql(404);
  pm.expect(body.success).to.eql(false);
  pm.expect(body.error).to.eql("Not Found");
  pm.expect(body.message).to.be.a("string").and.not.eql("");
  pm.expect(JSON.stringify(body)).to.not.match(/stack|prisma|at\s/i);
});
`,
        ),
      }),
    ]),
  ],
};

await mkdir('test-data', { recursive: true });
await writeFile(collectionPath, `${JSON.stringify(collection, null, 2)}\n`);
console.log(`Generated ${collectionPath}`);

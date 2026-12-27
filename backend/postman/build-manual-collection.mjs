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
const folder = (name, item) => ({ name, item });

const collection = {
  info: {
    name: 'FlowForge - Full Manual API Run',
    description:
      'Sequential Postman Collection Runner checks for the implemented FlowForge API. Seed fixtures first with npm run seed:manual. Creates fresh temporary API resources each run; it does not clean them up.',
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
    'oldRefreshToken',
    'rotatedRefreshToken',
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
pm.expect(setCookieHeaders.join(" ")).to.match(/SameSite=Lax/i);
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
    folder('02 - Organizations and membership', [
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
    folder('03 - Workflows, tasks, dependencies, publishing and executions', [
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
            handlerKey: 'request.validate',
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
            handlerKey: 'request.process',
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
  ],
};

await mkdir('test-data', { recursive: true });
await writeFile(collectionPath, `${JSON.stringify(collection, null, 2)}\n`);
console.log(`Generated ${collectionPath}`);

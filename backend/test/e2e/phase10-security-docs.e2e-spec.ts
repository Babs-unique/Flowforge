import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import {
  ApprovalStatus,
  OrganizationRole,
  TaskAttemptStatus,
  TaskExecutionStatus,
  WorkerStatus,
  WorkflowExecutionStatus,
  WorkflowVersionStatus,
} from '../../src/generated/prisma/client.js';
import {
  createE2eContext,
  registerUser,
  type E2eContext,
} from './helpers.js';
import { cleanupOrganizations, cleanupUsers } from './fixtures.js';

function trustedOrigin(): string {
  return (process.env.CORS_ORIGINS ?? 'http://localhost:3030')
    .split(',')[0]!
    .trim()
    .replace(/\/$/, '');
}

function setCookieHeaders(response: request.Response): string[] {
  const raw = response.headers['set-cookie'];
  if (Array.isArray(raw)) return raw;
  return typeof raw === 'string' ? [raw] : [];
}

function cookiePair(response: request.Response, name: string): string {
  const entry = setCookieHeaders(response).find((cookie) =>
    cookie.startsWith(`${name}=`),
  );
  if (!entry) throw new Error(`Missing ${name} cookie`);
  return entry.split(';')[0]!;
}

function cookieAttributes(entry: string): string[] {
  return entry
    .split(';')
    .slice(1)
    .map((attribute) => attribute.trim().toLowerCase());
}

describe('Phase 10 API security, documentation, and contract hardening', () => {
  let context: E2eContext;
  let organizationIds: string[] = [];
  let userIds: string[] = [];
  let workerIds: string[] = [];
  const originalMetricsToken = process.env.METRICS_TOKEN;
  const originalMetricsEnabled = process.env.METRICS_ENABLED;
  const originalSwaggerEnabled = process.env.SWAGGER_ENABLED;

  beforeEach(async () => {
    organizationIds = [];
    userIds = [];
    workerIds = [];
    context = await createE2eContext();
  });

  afterEach(async () => {
    await cleanupOrganizations(context.prisma, organizationIds);
    await cleanupUsers(context.prisma, userIds);
    if (workerIds.length > 0) {
      await context.prisma.worker.deleteMany({
        where: { workerId: { in: workerIds } },
      });
    }
    await context.app.close();
    restoreEnvironment('METRICS_TOKEN', originalMetricsToken);
    restoreEnvironment('METRICS_ENABLED', originalMetricsEnabled);
    restoreEnvironment('SWAGGER_ENABLED', originalSwaggerEnabled);
  });

  async function createOrganization(seed: string) {
    const owner = await registerUser(context.app, seed);
    userIds.push(owner.id);
    const response = await owner.agent
      .post('/organizations')
      .send({
        name: `Phase 10 ${seed}`,
        slug: `phase10-${seed}-${randomUUID()}`,
      })
      .expect(201);
    const organizationId = response.body.data.id as string;
    organizationIds.push(organizationId);
    return { owner, organizationId };
  }

  it('applies security headers, safe error envelopes, input size limits, and docs caching policies', async () => {
    const server = context.app.getHttpServer();

    const root = await request(server).get('/').expect(200);
    expect(root.headers['x-powered-by']).toBeUndefined();
    expect(root.headers['x-content-type-options']).toBe('nosniff');
    expect(root.headers['x-frame-options']).toBe('DENY');
    expect(root.headers['referrer-policy']).toBe('no-referrer');
    expect(root.headers['cache-control']).toBe('no-store');
    expect(root.headers['content-security-policy']).toBe(
      "default-src 'none'; frame-ancestors 'none'",
    );
    expect(root.headers['strict-transport-security']).toBeUndefined();

    const docs = await request(server).get('/docs').expect(200);
    expect(docs.headers['content-type']).toContain('text/html');
    expect(docs.headers['x-powered-by']).toBeUndefined();
    expect(docs.headers['x-content-type-options']).toBe('nosniff');
    expect(docs.headers['x-frame-options']).toBe('DENY');
    expect(docs.headers['content-security-policy']).toBeUndefined();

    const docsJson = await request(server).get('/docs-json').expect(200);
    expect(docsJson.body.openapi).toMatch(/^3\./);

    const invalid = await request(server)
      .post('/auth/register')
      .set('Origin', trustedOrigin())
      .set('X-Request-Id', 'phase10-request-1')
      .send({ email: 'not-an-email', password: 'short', unexpected: true })
      .expect(400);
    expect(invalid.body).toMatchObject({
      statusCode: 400,
      success: false,
      error: 'Bad Request',
      requestId: 'phase10-request-1',
    });
    expect(Array.isArray(invalid.body.message)).toBe(true);
    expect(JSON.stringify(invalid.body)).not.toMatch(/stack|prisma|at\s/i);
    expect(invalid.headers['cache-control']).toBe('no-store');

    const missing = await request(server).get('/does-not-exist').expect(404);
    expect(missing.body).toMatchObject({
      statusCode: 404,
      success: false,
      error: 'Not Found',
    });

    const malformed = await request(server)
      .post('/auth/login')
      .set('Origin', trustedOrigin())
      .set('Content-Type', 'application/json')
      .send('{"email":')
      .expect(400);
    expect(malformed.body).toMatchObject({
      statusCode: 400,
      success: false,
      error: 'Bad Request',
    });
    expect(JSON.stringify(malformed.body)).not.toMatch(/stack/i);

    const oversized = await request(server)
      .post('/auth/login')
      .set('Origin', trustedOrigin())
      .send({ email: 'a'.repeat(200_000), password: 'x' })
      .expect(413);
    expect(oversized.body).toMatchObject({
      statusCode: 413,
      success: false,
      error: 'Payload Too Large',
    });
    expect(JSON.stringify(oversized.body)).not.toMatch(/stack/i);
  });

  it('hardens auth cookies, CSRF origin checks, refresh rotation/reuse, logout, and session revocation', async () => {
    const server = context.app.getHttpServer();
    const owner = request.agent(server);
    owner.set('Origin', trustedOrigin());
    const email = `phase10-auth-${Date.now()}@example.test`;
    const password = 'TestPassword123!';
    const register = await owner
      .post('/auth/register')
      .send({ email, password, name: 'Session Owner' })
      .expect(201);
    userIds.push(register.body.data.id);
    expect(Object.keys(register.body.data).sort()).toEqual([
      'email',
      'id',
      'name',
    ]);
    expect(JSON.stringify(register.body)).not.toMatch(
      /passwordHash|refreshToken|accessToken|tokenUse/i,
    );

    const cookies = setCookieHeaders(register);
    expect(cookies).toHaveLength(2);
    const accessEntry = cookies.find((entry) =>
      entry.startsWith('flowforge_access='),
    )!;
    const refreshEntry = cookies.find((entry) =>
      entry.startsWith('flowforge_refresh='),
    )!;
    expect(accessEntry).toBeDefined();
    expect(refreshEntry).toBeDefined();
    expect(cookieAttributes(accessEntry)).toEqual(
      expect.arrayContaining(['httponly', 'path=/', 'samesite=lax']),
    );
    expect(cookieAttributes(refreshEntry)).toEqual(
      expect.arrayContaining(['httponly', 'path=/auth', 'samesite=lax']),
    );

    const accessPair = cookiePair(register, 'flowforge_access');
    const oldRefreshPair = cookiePair(register, 'flowforge_refresh');

    await owner
      .post('/organizations')
      .set('Origin', 'https://attacker.example')
      .send({ name: 'CSRF Org', slug: `csrf-${randomUUID()}` })
      .expect(403);
    await request(server)
      .post('/organizations')
      .set('Cookie', accessPair)
      .send({ name: 'CSRF Org', slug: `csrf-${randomUUID()}` })
      .expect(403);

    const created = await owner
      .post('/organizations')
      .send({ name: 'Trusted Org', slug: `trusted-${randomUUID()}` })
      .expect(201);
    organizationIds.push(created.body.data.id);

    const firstRefresh = await request(server)
      .post('/auth/refresh')
      .set('Origin', trustedOrigin())
      .set('Cookie', oldRefreshPair)
      .expect(200);
    const secondRefresh = await request(server)
      .post('/auth/refresh')
      .set('Origin', trustedOrigin())
      .set('Cookie', cookiePair(firstRefresh, 'flowforge_refresh'))
      .expect(200);
    expect(cookiePair(secondRefresh, 'flowforge_refresh')).not.toBe(
      oldRefreshPair,
    );

    await request(server)
      .post('/auth/refresh')
      .set('Origin', trustedOrigin())
      .set('Cookie', oldRefreshPair)
      .expect(401);
    await request(server)
      .post('/auth/refresh')
      .set('Origin', trustedOrigin())
      .set('Cookie', cookiePair(secondRefresh, 'flowforge_refresh'))
      .expect(401);

    const login = await request(server)
      .post('/auth/login')
      .set('Origin', trustedOrigin())
      .send({ email, password })
      .expect(200);
    const loginAccessPair = cookiePair(login, 'flowforge_access');
    const logout = await request(server)
      .post('/auth/logout')
      .set('Origin', trustedOrigin())
      .set(
        'Cookie',
        `${cookiePair(login, 'flowforge_access')}; ${cookiePair(login, 'flowforge_refresh')}`,
      )
      .expect(204);
    expect(setCookieHeaders(logout).length).toBeGreaterThanOrEqual(2);
    await request(server)
      .get('/auth/me')
      .set('Cookie', loginAccessPair)
      .expect(401);
    await request(server)
      .post('/auth/logout')
      .set('Origin', trustedOrigin())
      .expect(204);

    const sessionA = request.agent(server);
    const sessionB = request.agent(server);
    sessionA.set('Origin', trustedOrigin());
    sessionB.set('Origin', trustedOrigin());
    await sessionA.post('/auth/login').send({ email, password }).expect(200);
    await sessionB.post('/auth/login').send({ email, password }).expect(200);
    await sessionA.get('/auth/me').expect(200);
    await sessionB.get('/auth/me').expect(200);
    await sessionA.post('/auth/logout-all').expect(204);
    await sessionA.get('/auth/me').expect(401);
    await sessionB.get('/auth/me').expect(401);
  });

  it('throttles login, refresh, and register attempts', async () => {
    const server = context.app.getHttpServer();
    const origin = trustedOrigin();

    for (let attempt = 0; attempt < 30; attempt += 1) {
      await request(server)
        .post('/auth/login')
        .set('Origin', origin)
        .send({ email: 'invalid' })
        .expect(400);
    }
    const loginLimited = await request(server)
      .post('/auth/login')
      .set('Origin', origin)
      .send({ email: 'invalid' })
      .expect(429);
    expect(loginLimited.body).toMatchObject({
      statusCode: 429,
      success: false,
    });

    for (let attempt = 0; attempt < 30; attempt += 1) {
      await request(server)
        .post('/auth/refresh')
        .set('Origin', origin)
        .expect(401);
    }
    const refreshLimited = await request(server)
      .post('/auth/refresh')
      .set('Origin', origin)
      .expect(429);
    expect(refreshLimited.body).toMatchObject({
      statusCode: 429,
      success: false,
    });

    for (let attempt = 0; attempt < 30; attempt += 1) {
      await request(server)
        .post('/auth/register')
        .set('Origin', origin)
        .send({ email: 'invalid', password: 'short' })
        .expect(400);
    }
    const registerLimited = await request(server)
      .post('/auth/register')
      .set('Origin', origin)
      .send({ email: 'invalid', password: 'short' })
      .expect(429);
    expect(registerLimited.body).toMatchObject({
      statusCode: 429,
      success: false,
    });
  }, 15_000);

  it('enforces roles, tenant isolation, validation, and pagination constraints without leaking resources', async () => {
    const { owner, organizationId } = await createOrganization('authz');
    const member = await registerUser(context.app, 'phase10-member');
    userIds.push(member.id);
    await context.prisma.organizationMember.create({
      data: {
        organizationId,
        userId: member.id,
        role: OrganizationRole.MEMBER,
      },
    });
    const other = await createOrganization('other');

    const created = await owner.agent
      .post(`/organizations/${organizationId}/workflows`)
      .send({ name: 'Scoped Workflow', description: 'Tenant A only' })
      .expect(201);
    const workflowId = created.body.data.id as string;
    const versionId = created.body.data.initialVersion.id as string;

    await member.agent
      .get(`/organizations/${organizationId}/workflows`)
      .expect(200);
    await member.agent
      .get(`/organizations/${organizationId}/workflows/${workflowId}`)
      .expect(200);
    await member.agent
      .patch(`/organizations/${organizationId}/workflows/${workflowId}`)
      .send({ name: 'Member Edit' })
      .expect(403);
    await member.agent
      .post(`/organizations/${organizationId}/workflows`)
      .send({ name: 'Member Workflow' })
      .expect(403);
    await member.agent
      .patch(`/organizations/${organizationId}`)
      .send({ name: 'Member Org Edit' })
      .expect(403);

    await other.owner.agent
      .get(`/organizations/${organizationId}/workflows/${workflowId}`)
      .expect(404);
    await other.owner.agent
      .get(
        `/organizations/${other.organizationId}/workflows/${workflowId}`,
      )
      .expect(404);
    await owner.agent
      .get(`/organizations/${organizationId}/workflows/not-a-uuid`)
      .expect(400);
    await request(context.app.getHttpServer())
      .get(`/organizations/${organizationId}/workflows`)
      .expect(401);

    await owner.agent
      .get(`/organizations/${organizationId}/workflows?page=0`)
      .expect(400);
    await owner.agent
      .get(`/organizations/${organizationId}/workflows?limit=101`)
      .expect(400);
    await owner.agent
      .get(`/organizations/${organizationId}/workflows?unknown=true`)
      .expect(400);
    await owner.agent
      .get(
        `/organizations/${organizationId}/workflows?search=${'x'.repeat(256)}`,
      )
      .expect(400);
    await owner.agent
      .post(`/organizations/${organizationId}/workflows`)
      .send({ name: 'A', unexpected: true })
      .expect(400);
    await owner.agent
      .get(
        `/organizations/${organizationId}/workflows/${workflowId}/versions/${versionId}`,
      )
      .expect(200);
  });

  it('protects execution inspection, controls, and approvals while hiding lease tokens and handler configuration', async () => {
    const { owner, organizationId } = await createOrganization('inspect');
    const member = await registerUser(context.app, 'phase10-inspect-member');
    userIds.push(member.id);
    await context.prisma.organizationMember.create({
      data: {
        organizationId,
        userId: member.id,
        role: OrganizationRole.MEMBER,
      },
    });
    const other = await createOrganization('inspect-other');

    const workflow = await context.prisma.workflow.create({
      data: { organizationId, name: 'Inspection Workflow' },
    });
    const version = await context.prisma.workflowVersion.create({
      data: {
        workflowId: workflow.id,
        organizationId,
        versionNumber: 1,
        status: WorkflowVersionStatus.DRAFT,
      },
    });
    const taskDefinition = await context.prisma.taskDefinition.create({
      data: {
        workflowVersionId: version.id,
        taskKey: 'approval-task',
        name: 'Approval Task',
        handlerKey: 'phase10.approval',
        configuration: { internalSecret: 'super-secret-handler-config' },
      },
    });
    const execution = await context.prisma.workflowExecution.create({
      data: {
        organizationId,
        workflowVersionId: version.id,
        status: WorkflowExecutionStatus.RUNNING,
        startedAt: new Date(),
      },
    });
    const taskExecution = await context.prisma.taskExecution.create({
      data: {
        workflowExecutionId: execution.id,
        workflowVersionId: version.id,
        taskDefinitionId: taskDefinition.id,
        status: TaskExecutionStatus.WAITING_APPROVAL,
        maxAttempts: 3,
        startedAt: new Date(),
      },
    });
    const workerId = `phase10-worker-${randomUUID()}`;
    workerIds.push(workerId);
    await context.prisma.worker.create({
      data: {
        workerId,
        status: WorkerStatus.ONLINE,
        lastHeartbeatAt: new Date(),
      },
    });
    const leaseSecret = randomUUID();
    await context.prisma.executionLease.create({
      data: {
        taskExecutionId: taskExecution.id,
        workerId,
        leaseToken: leaseSecret,
        fencingToken: 7n,
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    await context.prisma.taskAttempt.create({
      data: {
        taskExecutionId: taskExecution.id,
        attemptNumber: 1,
        status: TaskAttemptStatus.RUNNING,
        workerId,
        lastHeartbeatAt: new Date(),
      },
    });
    const approval = await context.prisma.approvalRequest.create({
      data: {
        workflowExecutionId: execution.id,
        taskExecutionId: taskExecution.id,
        status: ApprovalStatus.PENDING,
      },
    });

    const base = `/organizations/${organizationId}/workflows/${workflow.id}/executions/${execution.id}`;
    const otherBase = `/organizations/${other.organizationId}/workflows/${workflow.id}/executions/${execution.id}`;

    const detail = await owner.agent.get(base).expect(200);
    expect(detail.body.success).toBe(true);
    expect(detail.body.data.taskExecutions[0]).toMatchObject({
      id: taskExecution.id,
      status: TaskExecutionStatus.WAITING_APPROVAL,
      lease: {
        workerId,
        fencingToken: '7',
        worker: { status: WorkerStatus.ONLINE },
      },
      approvalRequest: {
        id: approval.id,
        status: ApprovalStatus.PENDING,
      },
    });
    expect(detail.body.data.taskExecutions[0].attempts).toHaveLength(1);
    expect(detail.text).not.toContain(leaseSecret);
    expect(detail.text).not.toContain('super-secret-handler-config');
    expect(detail.text).not.toMatch(/leaseToken/i);

    await member.agent.get(base).expect(200);
    await member.agent.get(`${base}/summary`).expect(200);
    await member.agent.get(`${base}/tasks`).expect(200);
    await member.agent
      .get(`${base}/tasks/${taskExecution.id}/attempts`)
      .expect(200);
    await member.agent.post(`${base}/pause`).expect(403);
    await member.agent.post(`${base}/resume`).expect(403);
    await member.agent.post(`${base}/cancel`).expect(403);
    await member.agent
      .post(`${base}/approvals/${approval.id}/approve`)
      .send({ comment: 'Member decision' })
      .expect(403);
    await other.owner.agent.get(base).expect(404);
    await other.owner.agent.get(otherBase).expect(404);
    await other.owner.agent.post(`${base}/pause`).expect(404);
    await other.owner.agent
      .post(`${base}/approvals/${approval.id}/approve`)
      .send({})
      .expect(404);

    await owner.agent
      .post(`${base}/approvals/${approval.id}/approve`)
      .send({ comment: '  Approved for release  ' })
      .expect(200)
      .expect(({ body }) => {
        expect(body.data).toMatchObject({
          id: approval.id,
          status: ApprovalStatus.APPROVED,
          decidedByUserId: owner.id,
          decisionComment: 'Approved for release',
        });
      });
    await owner.agent
      .post(`${base}/approvals/${approval.id}/approve`)
      .send({})
      .expect(200);
    await owner.agent
      .post(`${base}/approvals/${approval.id}/reject`)
      .send({})
      .expect(409);
    await owner.agent
      .post(`${base}/approvals/${approval.id}/approve`)
      .send({ comment: 'x'.repeat(2001) })
      .expect(400);
    await owner.agent.post(`${base}/pause`).expect(200);
    await owner.agent.post(`${base}/resume`).expect(200);
    await owner.agent
      .get(`${base}/tasks/not-a-uuid/attempts`)
      .expect(400);
  });

  it('keeps health and metrics safe and protects metrics with an optional token', async () => {
    const server = context.app.getHttpServer();
    const live = await request(server).get('/health/live').expect(200);
    expect(live.body).toMatchObject({
      status: 'ok',
      service: 'api',
      environment: 'test',
    });
    expect(live.headers['cache-control']).toBe('no-store');
    expect(JSON.stringify(live.body)).not.toMatch(
      /secret|token|postgresql:\/\/|password/i,
    );

    const health = await request(server).get('/health').expect(200);
    expect(health.headers['cache-control']).toBe('no-store');
    const healthText = JSON.stringify(health.body);
    expect(healthText).not.toContain(process.env.JWT_ACCESS_SECRET ?? '');
    expect(healthText).not.toMatch(/postgresql:\/\/|password|leaseToken/i);

    const metrics = await request(server).get('/metrics').expect(200);
    expect(metrics.headers['content-type']).toContain('text/plain');
    expect(metrics.headers['cache-control']).toBe('no-store');
    expect(metrics.text).toContain('flowforge_');

    await context.app.close();
    process.env.METRICS_TOKEN = 'phase10-metrics-secret';
    context = await createE2eContext();
    const protectedServer = context.app.getHttpServer();
    await request(protectedServer).get('/metrics').expect(401);
    await request(protectedServer)
      .get('/metrics')
      .set('Authorization', 'Bearer wrong-token')
      .expect(401);
    const bearer = await request(protectedServer)
      .get('/metrics')
      .set('Authorization', 'Bearer phase10-metrics-secret')
      .expect(200);
    expect(bearer.text).toContain('flowforge_');
    await request(protectedServer)
      .get('/metrics')
      .set('x-metrics-token', 'phase10-metrics-secret')
      .expect(200);

  });

  it('returns an OpenAPI document that matches registered routes, security, and DTO constraints', async () => {
    const server = context.app.getHttpServer();
    const response = await request(server).get('/docs-json').expect(200);
    const document = response.body as {
      openapi: string;
      info: { title: string; description: string };
      tags: Array<{ name: string; description: string }>;
      paths: Record<
        string,
        Record<
          string,
          {
            summary?: string;
            description?: string;
            tags?: string[];
            security?: Array<Record<string, unknown>>;
            parameters?: Array<{
              name: string;
              in: string;
              schema?: { type?: string };
            }>;
            responses?: Record<string, unknown>;
          }
        >
      >;
      components: {
        securitySchemes: Record<string, { type: string; in: string; name: string }>;
        schemas: Record<
          string,
          {
            required?: string[];
            properties?: Record<string, Record<string, unknown>>;
          }
        >;
      };
    };

    expect(document.openapi).toMatch(/^3\./);
    expect(document.info.title).toBe('FlowForge API');
    expect(document.info.description).toContain('Authentication');
    expect(document.info.description).toContain('organization');
    expect(document.components.securitySchemes.accessCookie).toMatchObject({
      type: 'apiKey',
      in: 'cookie',
      name: 'flowforge_access',
    });
    expect(document.tags.map((tag) => tag.name)).toEqual(
      expect.arrayContaining([
        'auth',
        'organizations',
        'workflows',
        'tasks',
        'executions',
        'approvals',
        'observability',
      ]),
    );

    const express = context.app.getHttpAdapter().getInstance() as {
      router?: {
        stack?: Array<{
          route?: { path: string; methods: Record<string, boolean> };
        }>;
      };
    };
    const actual = new Map<string, Set<string>>();
    for (const layer of express.router?.stack ?? []) {
      if (!layer.route) continue;
      if (layer.route.path.startsWith('/docs')) continue;
      const openApiPath = layer.route.path.replace(
        /:([A-Za-z0-9_]+)/g,
        '{$1}',
      );
      const methods = actual.get(openApiPath) ?? new Set<string>();
      for (const method of Object.keys(layer.route.methods)) {
        methods.add(method.toLowerCase());
      }
      actual.set(openApiPath, methods);
    }
    const documented = new Map<string, Set<string>>();
    for (const [path, operations] of Object.entries(document.paths)) {
      documented.set(
        path,
        new Set(
          Object.keys(operations).filter((key) =>
            ['get', 'post', 'put', 'patch', 'delete'].includes(key),
          ),
        ),
      );
    }
    expect([...documented.keys()].sort()).toEqual([...actual.keys()].sort());
    for (const [path, methods] of actual) {
      expect([...(documented.get(path) ?? [])].sort()).toEqual(
        [...methods].sort(),
      );
    }

    for (const [path, operations] of Object.entries(document.paths)) {
      for (const [method, operation] of Object.entries(operations)) {
        if (!['get', 'post', 'put', 'patch', 'delete'].includes(method)) continue;
        expect(operation.summary, `${method} ${path} summary`).toBeTruthy();
        expect(operation.description, `${method} ${path} description`).toBeTruthy();
        expect(operation.tags?.length, `${method} ${path} tags`).toBeGreaterThan(0);
        expect(
          Object.keys(operation.responses ?? {}).length,
          `${method} ${path} responses`,
        ).toBeGreaterThan(0);
        if (
          path.startsWith('/organizations') ||
          path === '/auth/me' ||
          path === '/auth/logout-all'
        ) {
          expect(operation.security, `${method} ${path} security`).toContainEqual({
            accessCookie: [],
          });
        }
      }
    }
    expect(document.paths['/auth/register']!.post!.responses).toHaveProperty('403');
    expect(document.paths['/auth/login']!.post!.responses).toHaveProperty('403');
    expect(document.paths['/auth/logout']!.post!.responses).not.toHaveProperty('401');
    expect(document.paths['/auth/logout']!.post!.responses).toHaveProperty('204');
    expect(document.paths['/auth/logout']!.post!.responses).toHaveProperty('403');

    const workflowList = document.paths['/organizations/{organizationId}/workflows']!.get!;
    const pageParam = workflowList.parameters?.find(
      (parameter) => parameter.name === 'page',
    );
    const limitParam = workflowList.parameters?.find(
      (parameter) => parameter.name === 'limit',
    );
    expect(pageParam?.schema?.type).toBe('integer');
    expect(limitParam?.schema?.type).toBe('integer');

    const schemas = document.components.schemas;
    expect(schemas.CreateWorkflowDto!.properties!.description!.type).toBe('string');
    expect(schemas.CreateWorkflowDto!.properties!.description!.nullable).toBe(true);
    expect(schemas.UpdateWorkflowDto!.properties!.description!.type).toBe('string');
    expect(schemas.CreateTaskDto!.properties!.description!.type).toBe('string');
    expect(schemas.CreateTaskDto!.properties!.timeoutSeconds!.type).toBe('integer');
    expect(schemas.UpdateTaskDto!.properties!.timeoutSeconds!.type).toBe('integer');
    expect(schemas.DecideApprovalDto!.properties!.comment!.type).toBe('string');
    expect(
      schemas.ExecutionDetailDto!.properties!.taskExecutions!,
    ).toEqual({
      type: 'array',
      items: { $ref: '#/components/schemas/ExecutionDetailTaskDto' },
    });
    expect(schemas.ExecutionDetailTaskDto!.properties!.lease).toBeDefined();
    expect(
      JSON.stringify(schemas),
    ).not.toMatch(/"leaseToken"|"passwordHash"|"refreshTokenHash"/);
    expect(schemas.ErrorResponseDto!.required).toEqual(
      expect.arrayContaining(['statusCode', 'success', 'error', 'message']),
    );
    expect(schemas.ErrorResponseDto!.properties!.success!.type).toBe('boolean');

    await request(server)
      .get('/docs-json')
      .expect(200)
      .expect(({ body }) => {
        expect(JSON.stringify(body)).not.toContain(
          process.env.JWT_ACCESS_SECRET ?? '',
        );
      });
  });

  it('can disable Swagger UI and JSON with SWAGGER_ENABLED=false', async () => {
    await context.app.close();
    process.env.SWAGGER_ENABLED = 'false';
    context = await createE2eContext();
    const server = context.app.getHttpServer();
    await request(server)
      .get('/docs-json')
      .expect(404)
      .expect(({ body }) => {
        expect(body).toMatchObject({ statusCode: 404, success: false });
      });
    await request(server).get('/docs').expect(404);
  });
});

function restoreEnvironment(name: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
}

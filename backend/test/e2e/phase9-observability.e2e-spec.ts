import 'dotenv/config';
import { randomBytes, randomUUID } from 'node:crypto';
import request from 'supertest';
import { PrismaPg } from '@prisma/adapter-pg';
import {
  DependencyCondition,
  OrganizationRole,
  PrismaClient,
  TaskExecutionStatus,
  WorkflowExecutionStatus,
  WorkflowVersionStatus,
} from '../../src/generated/prisma/client.js';
import { DependencyService } from '../../src/dependency/services/dependency.service.js';
import { HealthService } from '../../src/observability/health/health.service.js';
import type { PrismaService } from '../../src/prisma/services/prisma.service.js';
import { OutboxPublisherService } from '../../src/scheduler/outbox/outbox-publisher.service.js';
import { SchedulerService } from '../../src/scheduler/engine/scheduler.service.js';
import { NonRetryableTaskError } from '../../src/worker/execution/task-execution.errors.js';
import { TaskExecutionService } from '../../src/worker/execution/task-execution.service.js';
import {
  createE2eContext,
  registerUser,
  type E2eContext,
} from './helpers.js';
import { cleanupUsers } from './fixtures.js';

interface TaskSeed {
  taskKey: string;
  handlerKey?: string;
  maxAttempts?: number;
}

interface DependencySeed {
  predecessor: string;
  dependent: string;
  condition?: DependencyCondition;
}

async function cleanupPhase9Organizations(
  prisma: PrismaService,
  organizationIds: string[],
): Promise<void> {
  if (organizationIds.length === 0) return;
  await prisma.$transaction(async (transaction) => {
    // Phase 9 tests exercise the real published-version API path. Published
    // workflow definitions are protected by immutability triggers, so test
    // cleanup temporarily disables normal user triggers inside this
    // transaction after deleting execution state in dependency order.
    await transaction.$executeRawUnsafe(
      'SET LOCAL session_replication_role = replica',
    );
    const workflows = await transaction.workflow.findMany({
      where: { organizationId: { in: organizationIds } },
      select: { id: true },
    });
    const versions = await transaction.workflowVersion.findMany({
      where: { organizationId: { in: organizationIds } },
      select: { id: true },
    });
    const executions = await transaction.workflowExecution.findMany({
      where: { organizationId: { in: organizationIds } },
      select: { id: true },
    });
    const executionIds = executions.map(({ id }) => id);
    const taskExecutions =
      executionIds.length > 0
        ? await transaction.taskExecution.findMany({
            where: { workflowExecutionId: { in: executionIds } },
            select: { id: true },
          })
        : [];
    const taskExecutionIds = taskExecutions.map(({ id }) => id);
    const aggregateIds = [
      ...workflows.map(({ id }) => id),
      ...versions.map(({ id }) => id),
      ...executionIds,
      ...taskExecutionIds,
    ];
    if (aggregateIds.length > 0) {
      await transaction.outbox.deleteMany({
        where: { aggregateId: { in: aggregateIds } },
      });
    }
    if (taskExecutionIds.length > 0) {
      await transaction.taskAttempt.deleteMany({
        where: { taskExecutionId: { in: taskExecutionIds } },
      });
      await transaction.executionLease.deleteMany({
        where: { taskExecutionId: { in: taskExecutionIds } },
      });
    }
    if (executionIds.length > 0) {
      await transaction.approvalRequest.deleteMany({
        where: { workflowExecutionId: { in: executionIds } },
      });
      await transaction.workflowEvent.deleteMany({
        where: { workflowExecutionId: { in: executionIds } },
      });
      await transaction.taskExecution.deleteMany({
        where: { workflowExecutionId: { in: executionIds } },
      });
      await transaction.workflowExecution.deleteMany({
        where: { id: { in: executionIds } },
      });
    }
    const versionIds = versions.map(({ id }) => id);
    if (versionIds.length > 0) {
      await transaction.taskDependency.deleteMany({
        where: { workflowVersionId: { in: versionIds } },
      });
      await transaction.taskDefinition.deleteMany({
        where: { workflowVersionId: { in: versionIds } },
      });
    }
    await transaction.workflowVersion.deleteMany({
      where: { organizationId: { in: organizationIds } },
    });
    await transaction.workflow.deleteMany({
      where: { organizationId: { in: organizationIds } },
    });
    await transaction.organizationMember.deleteMany({
      where: { organizationId: { in: organizationIds } },
    });
    await transaction.organization.deleteMany({
      where: { id: { in: organizationIds } },
    });
  });
}

function createClient(): PrismaClient {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error('DATABASE_URL is required for phase 9 e2e tests');
  }
  return new PrismaClient({
    adapter: new PrismaPg({ connectionString }),
  });
}

function createScheduler(client: PrismaClient): SchedulerService {
  const prisma = client as unknown as PrismaService;
  return new SchedulerService(prisma, new DependencyService(prisma));
}

function createWorkerService(client: PrismaClient): TaskExecutionService {
  const config = {
    get: (_key: string, fallback: number) => fallback,
  };
  return new TaskExecutionService(
    client as unknown as PrismaService,
    config as never,
  );
}

function createPublisher(
  client: PrismaClient,
  queue: { add: ReturnType<typeof vi.fn> },
): OutboxPublisherService {
  const config = { get: vi.fn((_key: string, fallback: number) => fallback) };
  return new OutboxPublisherService(
    client as unknown as PrismaService,
    queue as never,
    config as never,
  );
}

async function createPublishedWorkflow(
  context: E2eContext,
  organizationId: string,
  tasks: TaskSeed[],
  dependencies: DependencySeed[] = [],
) {
  const workflow = await context.prisma.workflow.create({
    data: {
      organizationId,
      name: `Phase 9 Workflow ${randomUUID()}`,
    },
  });
  const version = await context.prisma.workflowVersion.create({
    data: {
      workflowId: workflow.id,
      organizationId,
      versionNumber: 1,
      status: WorkflowVersionStatus.DRAFT,
    },
  });
  const taskKeys: Record<string, string> = {};
  const definitions: Array<{ id: string; maxAttempts: number }> = [];
  for (const task of tasks) {
    const definition = await context.prisma.taskDefinition.create({
      data: {
        workflowVersionId: version.id,
        taskKey: task.taskKey,
        name: task.taskKey,
        handlerKey: task.handlerKey ?? `test.${task.taskKey}`,
        configuration: {},
        maxAttempts: task.maxAttempts ?? 1,
        retryInitialDelaySeconds: 1,
        retryMaxDelaySeconds: 5,
        retryBackoffMultiplier: 2,
        retryJitterRatio: 0,
      },
      select: { id: true, maxAttempts: true },
    });
    taskKeys[task.taskKey] = definition.id;
    definitions.push(definition);
  }
  for (const dependency of dependencies) {
    const predecessorTaskId = taskKeys[dependency.predecessor];
    const dependentTaskId = taskKeys[dependency.dependent];
    if (!predecessorTaskId || !dependentTaskId) {
      throw new Error('Unknown task key in dependency fixture');
    }
    await context.prisma.taskDependency.create({
      data: {
        workflowVersionId: version.id,
        predecessorTaskId,
        dependentTaskId,
        condition: dependency.condition ?? DependencyCondition.SUCCESS,
      },
    });
  }
  await context.prisma.workflowVersion.update({
    where: { id: version.id },
    data: {
      status: WorkflowVersionStatus.PUBLISHED,
      publishedAt: new Date(),
    },
  });
  return { workflowId: workflow.id, versionId: version.id, taskKeys };
}

async function createOrganization(
  context: E2eContext,
  seed: string,
  userIds: string[],
  organizationIds: string[],
) {
  const owner = await registerUser(context.app, seed);
  userIds.push(owner.id);
  const response = await owner.agent
    .post('/organizations')
    .send({ name: `Phase 9 ${seed}`, slug: `phase9-${seed}-${randomUUID()}` })
    .expect(201);
  const organizationId = response.body.data.id as string;
  organizationIds.push(organizationId);
  return { owner, organizationId };
}

describe('Phase 9 observability, health, and execution inspection', () => {
  let context: E2eContext;
  const clients: PrismaClient[] = [];
  const organizationIds: string[] = [];
  const userIds: string[] = [];
  const workerIds: string[] = [];

  beforeAll(async () => {
    context = await createE2eContext();
  });

  afterAll(async () => {
    await context.app.close();
  });

  function trackClient(client: PrismaClient): PrismaClient {
    clients.push(client);
    return client;
  }

  afterEach(async () => {
    await cleanupPhase9Organizations(context.prisma, organizationIds.splice(0));
    await cleanupUsers(context.prisma, userIds.splice(0));
    if (workerIds.length > 0) {
      await context.prisma.worker.deleteMany({
        where: { workerId: { in: workerIds.splice(0) } },
      });
    }
    while (clients.length > 0) {
      await clients.pop()!.$disconnect();
    }
  });

  it('propagates correlation and trace metadata from API through scheduler, outbox, queue, worker, and history events', async () => {
    const { owner, organizationId } = await createOrganization(
      context,
      'correlation',
      userIds,
      organizationIds,
    );
    const workflow = await createPublishedWorkflow(context, organizationId, [
      { taskKey: 'root' },
    ]);
    const correlationId = `corr-${randomUUID()}`;
    const traceId = randomBytes(16).toString('hex');
    const parentSpanId = randomBytes(8).toString('hex');
    const requestId = `req-${randomUUID()}`;
    const base = `/organizations/${organizationId}/workflows/${workflow.workflowId}/executions`;

    const created = await owner.agent
      .post(base)
      .set('x-correlation-id', correlationId)
      .set('x-request-id', requestId)
      .set('traceparent', `00-${traceId}-${parentSpanId}-01`)
      .send({ input: { orderId: 'phase9-correlation' } })
      .expect(201);
    expect(created.headers['x-correlation-id']).toBe(correlationId);
    expect(created.headers['x-request-id']).toBe(requestId);
    expect(created.headers.traceparent).toMatch(
      new RegExp(`^00-${traceId}-[0-9a-f]{16}-01$`),
    );
    const executionId = created.body.data.id as string;
    expect(created.body.data.correlationId).toBe(correlationId);
    expect(created.body.data.traceId).toBe(traceId);

    const schedulerClient = trackClient(createClient());
    const publisherClient = trackClient(createClient());
    const workerClient = trackClient(createClient());
    const scheduler = createScheduler(schedulerClient);
    const worker = createWorkerService(workerClient);

    const createdOutbox = await schedulerClient.outbox.findFirstOrThrow({
      where: {
        aggregateId: executionId,
        eventType: 'workflow.execution.created',
      },
      select: { payload: true },
    });
    expect(createdOutbox.payload).toMatchObject({
      correlationId,
      traceId,
      requestId,
      workflowExecutionId: executionId,
    });

    await scheduler.initializeExecution(executionId);
    await scheduler.reconcileExecution(executionId);
    const task = await schedulerClient.taskExecution.findFirstOrThrow({
      where: { workflowExecutionId: executionId },
      select: { id: true, status: true },
    });
    expect(task.status).toBe(TaskExecutionStatus.QUEUED);

    const dispatchOutbox = await schedulerClient.outbox.findFirstOrThrow({
      where: {
        aggregateId: task.id,
        eventType: 'task.execution.dispatch',
      },
      select: { id: true, payload: true },
    });
    expect(dispatchOutbox.payload).toMatchObject({
      taskExecutionId: task.id,
      workflowExecutionId: executionId,
      correlationId,
      traceId,
    });

    const queue = { add: vi.fn().mockResolvedValue({}) };
    const publisher = createPublisher(publisherClient, queue);
    await expect(publisher.publishBatch(new Date())).resolves.toEqual({
      published: 1,
      failed: 0,
    });
    expect(queue.add).toHaveBeenCalledWith(
      'execute-task',
      {
        taskExecutionId: task.id,
        workflowExecutionId: executionId,
        correlationId,
        traceId,
      },
      { jobId: dispatchOutbox.id },
    );

    const claim = await worker.claim(task.id, 'phase9-correlation-worker');
    if (!claim.claimed) throw new Error('Expected worker claim to succeed');
    workerIds.push('phase9-correlation-worker');
    expect(claim.correlationId).toBe(correlationId);
    expect(claim.traceId).toBe(traceId);
    await expect(
      worker.complete(
        task.id,
        claim.attempt,
        { ok: true },
        'phase9-correlation-worker',
      ),
    ).resolves.toBe(true);
    await expect(scheduler.reconcileExecution(executionId)).resolves.toBe(
      WorkflowExecutionStatus.COMPLETED,
    );

    const events = await owner.agent
      .get(`${base}/${executionId}/events?limit=100&order=asc`)
      .expect(200);
    const eventTypes = events.body.data.data.map(
      (event: { eventType: string }) => event.eventType,
    );
    expect(eventTypes).toEqual(
      expect.arrayContaining([
        'workflow.execution.created',
        'workflow.execution.started',
        'task.ready',
        'task.queued',
        'task.dispatch_published',
        'task.started',
        'task.completed',
        'workflow.execution.completed',
      ]),
    );
    for (const event of events.body.data.data as Array<{
      payload: Record<string, unknown>;
    }>) {
      expect(event.payload.correlationId).toBe(correlationId);
      expect(event.payload.traceId).toBe(traceId);
    }
  }, 30_000);

  it('exposes tenant-isolated execution inspection, safe worker/lease data, skipped branches, pagination, and sanitized events', async () => {
    const { owner, organizationId } = await createOrganization(
      context,
      'inspection',
      userIds,
      organizationIds,
    );
    const member = await registerUser(context.app, 'inspection-member');
    userIds.push(member.id);
    await context.prisma.organizationMember.create({
      data: {
        organizationId,
        userId: member.id,
        role: OrganizationRole.MEMBER,
      },
    });
    const other = await registerUser(context.app, 'inspection-other');
    userIds.push(other.id);
    const workflow = await createPublishedWorkflow(
      context,
      organizationId,
      [
        { taskKey: 'branch-root' },
        { taskKey: 'branch-success' },
        { taskKey: 'branch-failure' },
        { taskKey: 'branch-always' },
        { taskKey: 'branch-join' },
      ],
      [
        {
          predecessor: 'branch-root',
          dependent: 'branch-success',
          condition: DependencyCondition.SUCCESS,
        },
        {
          predecessor: 'branch-root',
          dependent: 'branch-failure',
          condition: DependencyCondition.FAILURE,
        },
        {
          predecessor: 'branch-root',
          dependent: 'branch-always',
          condition: DependencyCondition.ALWAYS,
        },
        {
          predecessor: 'branch-failure',
          dependent: 'branch-join',
          condition: DependencyCondition.SUCCESS,
        },
        {
          predecessor: 'branch-always',
          dependent: 'branch-join',
          condition: DependencyCondition.SUCCESS,
        },
      ],
    );
    const base = `/organizations/${organizationId}/workflows/${workflow.workflowId}/executions`;
    const created = await owner.agent
      .post(base)
      .send({ input: { orderId: 'phase9-inspection' } })
      .expect(201);
    const executionId = created.body.data.id as string;
    const correlationId = created.body.data.correlationId as string;
    const traceId = created.body.data.traceId as string;

    const schedulerClient = trackClient(createClient());
    const workerClient = trackClient(createClient());
    const scheduler = createScheduler(schedulerClient);
    const worker = createWorkerService(workerClient);
    await scheduler.initializeExecution(executionId);
    await scheduler.reconcileExecution(executionId);

    const findTask = (taskKey: string) =>
      schedulerClient.taskExecution.findFirstOrThrow({
        where: {
          workflowExecutionId: executionId,
          taskDefinitionId: workflow.taskKeys[taskKey],
        },
        select: { id: true, status: true },
      });
    const root = await findTask('branch-root');
    const rootClaim = await worker.claim(root.id, 'phase9-root-worker');
    if (!rootClaim.claimed) throw new Error('Expected root claim');
    workerIds.push('phase9-root-worker');
    await expect(
      worker.fail(
        root.id,
        rootClaim.attempt,
        new NonRetryableTaskError('root failed as configured'),
        'phase9-root-worker',
      ),
    ).resolves.toBe(true);

    await scheduler.reconcileExecution(executionId);
    const failureTask = await findTask('branch-failure');
    const alwaysTask = await findTask('branch-always');
    const successTask = await findTask('branch-success');
    expect(failureTask.status).toBe(TaskExecutionStatus.QUEUED);
    expect(alwaysTask.status).toBe(TaskExecutionStatus.QUEUED);
    expect(successTask.status).toBe(TaskExecutionStatus.SKIPPED);

    for (const [taskId, workerId, result] of [
      [failureTask.id, 'phase9-failure-worker', { branch: 'failure' }],
      [alwaysTask.id, 'phase9-always-worker', { branch: 'always' }],
    ] as const) {
      const claim = await worker.claim(taskId, workerId);
      if (!claim.claimed) throw new Error(`Expected claim for ${workerId}`);
      workerIds.push(workerId);
      await expect(
        worker.complete(taskId, claim.attempt, result, workerId),
      ).resolves.toBe(true);
    }
    await scheduler.reconcileExecution(executionId);
    const joinTask = await findTask('branch-join');
    const joinClaim = await worker.claim(joinTask.id, 'phase9-join-worker');
    if (!joinClaim.claimed) throw new Error('Expected join claim');
    workerIds.push('phase9-join-worker');
    await expect(
      worker.complete(
        joinTask.id,
        joinClaim.attempt,
        { joined: true },
        'phase9-join-worker',
      ),
    ).resolves.toBe(true);
    await expect(scheduler.reconcileExecution(executionId)).resolves.toBe(
      WorkflowExecutionStatus.FAILED,
    );

    const rawSecretEvent = await context.prisma.workflowEvent.create({
      data: {
        workflowExecutionId: executionId,
        eventType: 'test.sensitive_payload',
        payload: {
          safe: 'visible',
          password: 'do-not-leak',
          token: 'secret-token',
          authorization: 'Bearer secret',
          nested: { apiKey: 'key', value: 1 },
        },
        occurredAt: new Date(),
      },
      select: { id: true },
    });

    const summary = await owner.agent
      .get(`${base}/${executionId}/summary`)
      .expect(200);
    expect(summary.body.data).toMatchObject({
      id: executionId,
      workflowId: workflow.workflowId,
      status: WorkflowExecutionStatus.FAILED,
      correlationId,
      traceId,
      tasks: {
        total: 5,
        retrying: 0,
        skipped: 1,
        byStatus: {
          COMPLETED: 3,
          FAILED: 1,
          SKIPPED: 1,
        },
      },
      attempts: { total: 4 },
      approvals: { total: 0, byStatus: {} },
    });
    await member.agent.get(`${base}/${executionId}/summary`).expect(200);
    await other.agent.get(`${base}/${executionId}/summary`).expect(404);

    const tasksPage1 = await owner.agent
      .get(`${base}/${executionId}/tasks?page=1&limit=2`)
      .expect(200);
    expect(tasksPage1.body.data).toMatchObject({
      page: 1,
      limit: 2,
      total: 5,
      totalPages: 3,
    });
    expect(tasksPage1.body.data.data).toHaveLength(2);
    const tasksPage3 = await owner.agent
      .get(`${base}/${executionId}/tasks?page=3&limit=2`)
      .expect(200);
    expect(tasksPage3.body.data.data).toHaveLength(1);
    const skippedTasks = await owner.agent
      .get(`${base}/${executionId}/tasks?status=SKIPPED`)
      .expect(200);
    expect(skippedTasks.body.data.total).toBe(1);
    expect(skippedTasks.body.data.data[0]).toMatchObject({
      taskDefinition: { taskKey: 'branch-success' },
      status: TaskExecutionStatus.SKIPPED,
      attempts: { total: 0 },
      worker: null,
    });
    const allTasks = await owner.agent
      .get(`${base}/${executionId}/tasks?limit=50`)
      .expect(200);
    const failedTaskView = allTasks.body.data.data.find(
      (task: { taskDefinition: { taskKey: string } }) =>
        task.taskDefinition.taskKey === 'branch-failure',
    );
    expect(failedTaskView.worker).toMatchObject({
      workerId: 'phase9-failure-worker',
      status: 'ONLINE',
      leaseExpired: false,
    });
    expect(failedTaskView.worker).not.toHaveProperty('leaseToken');
    expect(failedTaskView.lease).toBeUndefined();
    await other.agent.get(`${base}/${executionId}/tasks`).expect(404);
    await owner.agent.get(`${base}/${executionId}/tasks?limit=500`).expect(400);
    await owner.agent
      .get(`${base}/${executionId}/tasks?status=NOT_A_STATUS`)
      .expect(400);

    const attempts = await owner.agent
      .get(`${base}/${executionId}/tasks/${root.id}/attempts`)
      .expect(200);
    expect(attempts.body.data).toMatchObject({
      executionId,
      task: {
        id: root.id,
        status: TaskExecutionStatus.FAILED,
        attemptCount: 1,
        maxAttempts: 1,
      },
      retries: {
        attemptCount: 1,
        maxAttempts: 1,
        remainingAttempts: 0,
        nextRetryAt: null,
      },
    });
    expect(attempts.body.data.task.attempts).toHaveLength(1);
    expect(attempts.body.data.task.attempts[0]).toMatchObject({
      attemptNumber: 1,
      status: 'FAILED',
      workerId: 'phase9-root-worker',
    });
    await other.agent
      .get(`${base}/${executionId}/tasks/${root.id}/attempts`)
      .expect(404);

    const branches = await owner.agent
      .get(`${base}/${executionId}/branches`)
      .expect(200);
    expect(branches.body.data.branches).toHaveLength(5);
    expect(branches.body.data.skipped).toHaveLength(1);
    expect(branches.body.data.skipped[0]).toMatchObject({
      taskKey: 'branch-success',
      status: TaskExecutionStatus.SKIPPED,
      reason: 'DEPENDENCY_CONDITION_NOT_MET',
    });
    const joinBranch = branches.body.data.branches.find(
      (branch: { taskKey: string }) => branch.taskKey === 'branch-join',
    );
    expect(joinBranch.dependencies).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          predecessorTaskKey: 'branch-failure',
          predecessorStatus: TaskExecutionStatus.COMPLETED,
          condition: DependencyCondition.SUCCESS,
        }),
        expect.objectContaining({
          predecessorTaskKey: 'branch-always',
          predecessorStatus: TaskExecutionStatus.COMPLETED,
          condition: DependencyCondition.SUCCESS,
        }),
      ]),
    );
    await other.agent.get(`${base}/${executionId}/branches`).expect(404);

    const firstEventsPage = await owner.agent
      .get(`${base}/${executionId}/events?limit=2&order=asc`)
      .expect(200);
    expect(firstEventsPage.body.data).toMatchObject({
      page: 1,
      limit: 2,
      hasMore: true,
      order: 'asc',
    });
    const firstIds = firstEventsPage.body.data.data.map(
      (event: { id: string }) => event.id,
    );
    const nextCursor = firstEventsPage.body.data.nextCursor as string;
    const secondEventsPage = await owner.agent
      .get(
        `${base}/${executionId}/events?limit=2&order=asc&cursor=${nextCursor}`,
      )
      .expect(200);
    const secondIds = secondEventsPage.body.data.data.map(
      (event: { id: string }) => event.id,
    );
    expect(secondIds).toHaveLength(2);
    expect(secondIds.some((id: string) => firstIds.includes(id))).toBe(false);
    expect(secondEventsPage.body.data.total).toBe(
      firstEventsPage.body.data.total,
    );
    const descEvents = await owner.agent
      .get(`${base}/${executionId}/events?limit=100&order=desc`)
      .expect(200);
    const eventTimes = descEvents.body.data.data.map(
      (event: { occurredAt: string }) => Date.parse(event.occurredAt),
    );
    expect(eventTimes).toEqual([...eventTimes].sort((a, b) => b - a));
    const secretEventView = descEvents.body.data.data.find(
      (event: { id: string }) => event.id === rawSecretEvent.id,
    );
    expect(secretEventView.payload).toEqual({
      safe: 'visible',
      nested: { value: 1 },
    });
    expect(JSON.stringify(descEvents.body.data)).not.toContain('do-not-leak');
    await other.agent.get(`${base}/${executionId}/events`).expect(404);
    await owner.agent
      .get(`${base}/${executionId}/events?order=sideways`)
      .expect(400);
    await owner.agent
      .get(`${base}/${executionId}/events?cursor=not-a-uuid`)
      .expect(400);
    await owner.agent
      .get(
        `${base}/${executionId}/events?cursor=00000000-0000-4000-8000-000000000000`,
      )
      .expect(404);

    const detail = await owner.agent.get(`${base}/${executionId}`).expect(200);
    expect(detail.body.data).toMatchObject({
      id: executionId,
      workflowId: workflow.workflowId,
      correlationId,
      traceId,
      approvals: [],
    });
    expect(detail.body.data.taskExecutions).toHaveLength(5);
    const detailFailure = detail.body.data.taskExecutions.find(
      (task: { taskDefinition: { taskKey: string } }) =>
        task.taskDefinition.taskKey === 'branch-failure',
    );
    expect(detailFailure.lease).toMatchObject({
      workerId: 'phase9-failure-worker',
      expired: false,
    });
    expect(detailFailure.lease).not.toHaveProperty('leaseToken');
    await other.agent.get(`${base}/${executionId}`).expect(404);
    await owner.agent
      .get(
        `/organizations/${organizationId}/workflows/00000000-0000-4000-8000-000000000000/executions/${executionId}/summary`,
      )
      .expect(404);
  }, 45_000);

  it('serves liveness, readiness, dependency health, bounded metrics, and readiness drain on shutdown', async () => {
    const traceId = randomBytes(16).toString('hex');
    const live = await request(context.app.getHttpServer())
      .get('/health/live')
      .set('x-request-id', 'req-phase9-health')
      .set('x-correlation-id', 'corr-phase9-health')
      .set('traceparent', `00-${traceId}-${randomBytes(8).toString('hex')}-01`)
      .expect(200);
    expect(live.body).toMatchObject({
      status: 'ok',
      service: 'api',
      environment: 'test',
    });
    expect(live.headers['x-request-id']).toBe('req-phase9-health');
    expect(live.headers['x-correlation-id']).toBe('corr-phase9-health');
    expect(live.headers.traceparent).toMatch(
      new RegExp(`^00-${traceId}-[0-9a-f]{16}-01$`),
    );

    const ready = await request(context.app.getHttpServer())
      .get('/health/ready')
      .expect(200);
    expect(ready.body).toMatchObject({
      status: 'ready',
      service: 'api',
      dependencies: {
        status: 'ok',
        checks: [
          expect.objectContaining({
            dependency: 'postgresql',
            status: 'healthy',
          }),
        ],
      },
    });
    const dependencies = await request(context.app.getHttpServer())
      .get('/health/dependencies')
      .expect(200);
    expect(dependencies.body).toMatchObject({
      status: 'ok',
      service: 'api',
    });

    const metrics = await request(context.app.getHttpServer())
      .get('/metrics')
      .expect(200);
    expect(metrics.headers['content-type']).toContain('text/plain');
    expect(metrics.text).toContain(
      '# TYPE flowforge_process_uptime_seconds gauge',
    );
    expect(metrics.text).toContain('flowforge_http_requests_total');
    expect(metrics.text).toContain('flowforge_dependency_checks_total');
    expect(metrics.text).not.toMatch(
      /[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/i,
    );
    expect(metrics.text).not.toContain('corr-phase9-health');

    const health = context.module.get(HealthService);
    health.markShuttingDown();
    const draining = await request(context.app.getHttpServer())
      .get('/health/ready')
      .expect(503);
    expect(draining.body).toMatchObject({
      status: 'not_ready',
      service: 'api',
    });
    const stillAlive = await request(context.app.getHttpServer())
      .get('/health/live')
      .expect(200);
    expect(stillAlive.body.status).toBe('ok');
  });
});

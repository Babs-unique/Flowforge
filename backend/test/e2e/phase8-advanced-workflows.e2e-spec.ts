import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { ConflictException } from '@nestjs/common';
import request from 'supertest';
import { PrismaPg } from '@prisma/adapter-pg';
import {
  ApprovalStatus,
  DependencyCondition,
  OrganizationRole,
  PrismaClient,
  TaskAttemptStatus,
  TaskExecutionStatus,
  WorkflowExecutionStatus,
  WorkflowVersionStatus,
} from '../../src/generated/prisma/client.js';
import { ApprovalsService } from '../../src/approvals/services/approvals.service.js';
import { DependencyService } from '../../src/dependency/services/dependency.service.js';
import { ExecutionsService } from '../../src/executions/services/executions.service.js';
import type { PrismaService } from '../../src/prisma/services/prisma.service.js';
import { OutboxPublisherService } from '../../src/scheduler/outbox/outbox-publisher.service.js';
import { PAUSED_OUTBOX_DEFER_REASON } from '../../src/scheduler/constants/scheduler.constants.js';
import { SchedulerService } from '../../src/scheduler/engine/scheduler.service.js';
import { RetryableTaskError } from '../../src/worker/execution/task-execution.errors.js';
import { TaskExecutionService } from '../../src/worker/execution/task-execution.service.js';
import {
  createE2eContext,
  registerUser,
  type E2eContext,
} from './helpers.js';
import { cleanupOrganizations, cleanupUsers } from './fixtures.js';

interface TaskSeed {
  taskKey: string;
  handlerKey?: string;
  maxAttempts?: number;
  retryInitialDelaySeconds?: number;
  retryMaxDelaySeconds?: number;
  retryBackoffMultiplier?: number;
  retryJitterRatio?: number;
}

interface DependencySeed {
  predecessor: string;
  dependent: string;
  condition?: DependencyCondition;
}

interface Fixture {
  client: PrismaClient;
  organizationId: string;
  workflowId: string;
  workflowVersionId: string;
  workflowExecutionId: string;
  taskDefinitionIds: string[];
  taskKeys: Record<string, string>;
  userIds: string[];
  workerIds: string[];
}

function createClient(): PrismaClient {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error('DATABASE_URL is required for phase 8 e2e tests');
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

function createExecutionsService(client: PrismaClient): ExecutionsService {
  const prisma = client as unknown as PrismaService;
  return new ExecutionsService(prisma, new DependencyService(prisma));
}

function createApprovalsService(client: PrismaClient): ApprovalsService {
  return new ApprovalsService(client as unknown as PrismaService);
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

async function createOwner(
  client: PrismaClient,
  organizationId: string,
  seed: string,
): Promise<string> {
  const user = await client.user.create({
    data: {
      email: `phase8-${seed}-${randomUUID()}@example.test`,
      name: seed,
    },
    select: { id: true },
  });
  await client.organizationMember.create({
    data: {
      organizationId,
      userId: user.id,
      role: OrganizationRole.OWNER,
    },
  });
  return user.id;
}

async function createFixture(
  client: PrismaClient,
  tasks: TaskSeed[],
  dependencies: DependencySeed[] = [],
): Promise<Fixture> {
  const suffix = randomUUID();
  const organization = await client.organization.create({
    data: {
      name: `Phase 8 Advanced ${suffix}`,
      slug: `phase8-advanced-${suffix}`,
    },
  });
  const workflow = await client.workflow.create({
    data: {
      organizationId: organization.id,
      name: 'Advanced workflow',
    },
  });
  const version = await client.workflowVersion.create({
    data: {
      workflowId: workflow.id,
      organizationId: organization.id,
      versionNumber: 1,
      status: WorkflowVersionStatus.DRAFT,
    },
  });

  const taskKeys: Record<string, string> = {};
  const taskDefinitionIds: string[] = [];
  for (const task of tasks) {
    const definition = await client.taskDefinition.create({
      data: {
        workflowVersionId: version.id,
        taskKey: task.taskKey,
        name: task.taskKey,
        handlerKey: task.handlerKey ?? `test.${task.taskKey}`,
        configuration: {},
        maxAttempts: task.maxAttempts ?? 3,
        retryInitialDelaySeconds: task.retryInitialDelaySeconds ?? 5,
        retryMaxDelaySeconds: task.retryMaxDelaySeconds ?? 60,
        retryBackoffMultiplier: task.retryBackoffMultiplier ?? 2,
        retryJitterRatio: task.retryJitterRatio ?? 0,
      },
      select: { id: true },
    });
    taskDefinitionIds.push(definition.id);
    taskKeys[task.taskKey] = definition.id;
  }
  for (const dependency of dependencies) {
    const predecessorTaskId = taskKeys[dependency.predecessor];
    const dependentTaskId = taskKeys[dependency.dependent];
    if (!predecessorTaskId || !dependentTaskId) {
      throw new Error('Unknown task key in dependency fixture');
    }
    await client.taskDependency.create({
      data: {
        workflowVersionId: version.id,
        predecessorTaskId,
        dependentTaskId,
        condition: dependency.condition ?? DependencyCondition.SUCCESS,
      },
    });
  }
  const execution = await client.workflowExecution.create({
    data: {
      organizationId: organization.id,
      workflowVersionId: version.id,
      status: WorkflowExecutionStatus.PENDING,
    },
  });

  return {
    client,
    organizationId: organization.id,
    workflowId: workflow.id,
    workflowVersionId: version.id,
    workflowExecutionId: execution.id,
    taskDefinitionIds,
    taskKeys,
    userIds: [],
    workerIds: [],
  };
}

async function cleanupFixture(fixture: Fixture): Promise<void> {
  const { client } = fixture;
  const taskExecutions = await client.taskExecution.findMany({
    where: { workflowExecutionId: fixture.workflowExecutionId },
    select: { id: true },
  });
  const taskExecutionIds = taskExecutions.map(({ id }) => id);
  const aggregateIds = [fixture.workflowExecutionId, ...taskExecutionIds];
  await client.$transaction(async (transaction) => {
    await transaction.approvalRequest.deleteMany({
      where: { workflowExecutionId: fixture.workflowExecutionId },
    });
    await transaction.outbox.deleteMany({
      where: { aggregateId: { in: aggregateIds } },
    });
    await transaction.taskAttempt.deleteMany({
      where: { taskExecutionId: { in: taskExecutionIds } },
    });
    await transaction.executionLease.deleteMany({
      where: { taskExecutionId: { in: taskExecutionIds } },
    });
    await transaction.workflowEvent.deleteMany({
      where: { workflowExecutionId: fixture.workflowExecutionId },
    });
    await transaction.taskExecution.deleteMany({
      where: { workflowExecutionId: fixture.workflowExecutionId },
    });
    await transaction.workflowExecution.deleteMany({
      where: { id: fixture.workflowExecutionId },
    });
    const versions = await transaction.workflowVersion.findMany({
      where: { organizationId: fixture.organizationId },
      select: { id: true },
    });
    const versionIds = versions.map(({ id }) => id);
    await transaction.taskDependency.deleteMany({
      where: { workflowVersionId: { in: versionIds } },
    });
    await transaction.taskDefinition.deleteMany({
      where: { workflowVersionId: { in: versionIds } },
    });
    await transaction.workflowVersion.deleteMany({
      where: { organizationId: fixture.organizationId },
    });
    await transaction.workflow.deleteMany({
      where: { organizationId: fixture.organizationId },
    });
    await transaction.organizationMember.deleteMany({
      where: { organizationId: fixture.organizationId },
    });
    await transaction.organization.deleteMany({
      where: { id: fixture.organizationId },
    });
    if (fixture.userIds.length > 0) {
      await transaction.user.deleteMany({
        where: { id: { in: fixture.userIds } },
      });
    }
    if (fixture.workerIds.length > 0) {
      await transaction.worker.deleteMany({
        where: { workerId: { in: fixture.workerIds } },
      });
    }
  });
}

async function createApiWorkflowFixture(
  context: E2eContext,
  organizationId: string,
  tasks: TaskSeed[],
  dependencies: DependencySeed[] = [],
) {
  const suffix = randomUUID();
  const workflow = await context.prisma.workflow.create({
    data: {
      organizationId,
      name: `Phase 8 API Workflow ${suffix}`,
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
  const definitions: Array<{
    id: string;
    maxAttempts: number;
    retryInitialDelaySeconds: number;
    retryMaxDelaySeconds: number;
    retryBackoffMultiplier: number;
    retryJitterRatio: number;
  }> = [];
  for (const task of tasks) {
    const definition = await context.prisma.taskDefinition.create({
      data: {
        workflowVersionId: version.id,
        taskKey: task.taskKey,
        name: task.taskKey,
        handlerKey: task.handlerKey ?? `test.${task.taskKey}`,
        configuration: {},
        maxAttempts: task.maxAttempts ?? 3,
        retryInitialDelaySeconds: task.retryInitialDelaySeconds ?? 5,
        retryMaxDelaySeconds: task.retryMaxDelaySeconds ?? 60,
        retryBackoffMultiplier: task.retryBackoffMultiplier ?? 2,
        retryJitterRatio: task.retryJitterRatio ?? 0,
      },
      select: {
        id: true,
        maxAttempts: true,
        retryInitialDelaySeconds: true,
        retryMaxDelaySeconds: true,
        retryBackoffMultiplier: true,
        retryJitterRatio: true,
      },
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
  return {
    workflowId: workflow.id,
    workflowVersionId: version.id,
    taskKeys,
    definitions,
  };
}

async function createApiPendingExecution(
  context: E2eContext,
  organizationId: string,
  workflow: Awaited<ReturnType<typeof createApiWorkflowFixture>>,
): Promise<string> {
  const execution = await context.prisma.workflowExecution.create({
    data: {
      organizationId,
      workflowVersionId: workflow.workflowVersionId,
      status: WorkflowExecutionStatus.PENDING,
    },
    select: { id: true },
  });
  await context.prisma.taskExecution.createMany({
    data: workflow.definitions.map((definition) => ({
      workflowExecutionId: execution.id,
      workflowVersionId: workflow.workflowVersionId,
      taskDefinitionId: definition.id,
      status: TaskExecutionStatus.BLOCKED,
      maxAttempts: definition.maxAttempts,
      retryInitialDelaySeconds: definition.retryInitialDelaySeconds,
      retryMaxDelaySeconds: definition.retryMaxDelaySeconds,
      retryBackoffMultiplier: definition.retryBackoffMultiplier,
      retryJitterRatio: definition.retryJitterRatio,
    })),
  });
  return execution.id;
}

async function createApiOrganization(
  context: E2eContext,
  seed: string,
  organizationIds: string[],
  userIds: string[],
) {
  const owner = await registerUser(context.app, seed);
  userIds.push(owner.id);
  const slug = `phase8-${seed}-${randomUUID()}`;
  const response = await owner.agent
    .post('/organizations')
    .send({ name: `Phase 8 ${seed}`, slug })
    .expect(201);
  const organizationId = response.body.data.id as string;
  organizationIds.push(organizationId);
  return { owner, organizationId };
}

describe('Phase 8 advanced workflow capabilities', () => {
  let context: E2eContext;
  const fixtures: Fixture[] = [];
  const clients: PrismaClient[] = [];
  const apiOrganizationIds: string[] = [];
  const apiUserIds: string[] = [];
  const apiWorkerIds: string[] = [];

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

  async function trackFixture(
    ...args: Parameters<typeof createFixture>
  ): Promise<Fixture> {
    const fixture = await createFixture(...args);
    fixtures.push(fixture);
    return fixture;
  }

  async function findTask(
    client: PrismaClient,
    fixture: Fixture,
    taskKey: string,
  ) {
    return client.taskExecution.findFirstOrThrow({
      where: {
        workflowExecutionId: fixture.workflowExecutionId,
        taskDefinitionId: fixture.taskKeys[taskKey],
      },
      select: {
        id: true,
        status: true,
        attemptCount: true,
        result: true,
        error: true,
        nextRetryAt: true,
        completedAt: true,
      },
    });
  }

  async function makeRetryDue(
    client: PrismaClient,
    taskExecutionId: string,
  ): Promise<void> {
    await client.$executeRaw`
      UPDATE "TaskExecution"
      SET "nextRetryAt" = statement_timestamp() - INTERVAL '1 second'
      WHERE "id" = ${taskExecutionId}::uuid
    `;
  }

  async function expireLease(
    client: PrismaClient,
    taskExecutionId: string,
  ): Promise<void> {
    await client.$executeRaw`
      UPDATE "ExecutionLease"
      SET "expiresAt" = statement_timestamp() - INTERVAL '1 minute'
      WHERE "taskExecutionId" = ${taskExecutionId}::uuid
    `;
  }

  afterEach(async () => {
    while (fixtures.length > 0) {
      const fixture = fixtures.pop()!;
      await cleanupFixture(fixture);
    }
    await cleanupOrganizations(context.prisma, apiOrganizationIds.splice(0));
    await cleanupUsers(context.prisma, apiUserIds.splice(0));
    if (apiWorkerIds.length > 0) {
      await context.prisma.worker.deleteMany({
        where: { workerId: { in: apiWorkerIds.splice(0) } },
      });
    }
    while (clients.length > 0) {
      await clients.pop()!.$disconnect();
    }
  });

  it('enforces pause/resume/cancel authorization, tenant isolation, validation, and idempotency over HTTP', async () => {
    const { owner, organizationId } = await createApiOrganization(
      context,
      'control-owner',
      apiOrganizationIds,
      apiUserIds,
    );
    const member = await registerUser(context.app, 'control-member');
    apiUserIds.push(member.id);
    await context.prisma.organizationMember.create({
      data: {
        organizationId,
        userId: member.id,
        role: OrganizationRole.MEMBER,
      },
    });
    const other = await createApiOrganization(
      context,
      'control-other',
      apiOrganizationIds,
      apiUserIds,
    );
    const workflow = await createApiWorkflowFixture(context, organizationId, [
      { taskKey: 'control-task' },
    ]);
    const workflowId = workflow.workflowId;
    const executionId = await createApiPendingExecution(
      context,
      organizationId,
      workflow,
    );
    const base = `/organizations/${organizationId}/workflows/${workflowId}/executions/${executionId}`;

    // PENDING executions are not running yet.
    await owner.agent.post(`${base}/pause`).expect(409);

    const schedulerClient = trackClient(createClient());
    const scheduler = createScheduler(schedulerClient);
    await scheduler.initializeExecution(executionId);
    await scheduler.reconcileExecution(executionId);

    await member.agent.post(`${base}/pause`).expect(403);
    await member.agent.post(`${base}/resume`).expect(403);
    await member.agent.post(`${base}/cancel`).expect(403);
    await other.owner.agent.post(`${base}/pause`).expect(404);
    await request(context.app.getHttpServer())
      .post(`${base}/pause`)
      .set(
        'Origin',
        process.env.CORS_ORIGINS?.split(',')[0]?.trim() ??
          'http://localhost:3030',
      )
      .expect(401);
    await owner.agent
      .post(
        `/organizations/${organizationId}/workflows/${workflowId}/executions/not-a-uuid/pause`,
      )
      .expect(400);

    const paused = await owner.agent.post(`${base}/pause`).expect(200);
    expect(paused.body.data.status).toBe(WorkflowExecutionStatus.PAUSED);
    await owner.agent.post(`${base}/pause`).expect(409);
    await member.agent.post(`${base}/resume`).expect(403);

    const resumed = await owner.agent.post(`${base}/resume`).expect(200);
    expect(resumed.body.data.status).toBe(WorkflowExecutionStatus.RUNNING);
    await owner.agent.post(`${base}/resume`).expect(409);

    const cancelled = await owner.agent.post(`${base}/cancel`).expect(200);
    expect(cancelled.body.data.status).toBe(WorkflowExecutionStatus.CANCELLED);
    expect(cancelled.body.data.completedAt).toEqual(expect.any(String));
    const repeated = await owner.agent.post(`${base}/cancel`).expect(200);
    expect(repeated.body.data.status).toBe(WorkflowExecutionStatus.CANCELLED);
    expect(repeated.body.data.completedAt).toBe(
      cancelled.body.data.completedAt,
    );
    await owner.agent.post(`${base}/pause`).expect(409);

    const task = await schedulerClient.taskExecution.findFirstOrThrow({
      where: { workflowExecutionId: executionId },
      select: { status: true, completedAt: true, error: true },
    });
    expect(task.status).toBe(TaskExecutionStatus.CANCELLED);
    expect(task.completedAt).toBeInstanceOf(Date);
    expect(task.error).toMatchObject({ code: 'WORKFLOW_CANCELLED' });
    const outbox = await schedulerClient.outbox.findFirstOrThrow({
      where: {
        aggregateType: 'TaskExecution',
        eventType: 'task.execution.dispatch',
        aggregateId: {
          in: (
            await schedulerClient.taskExecution.findMany({
              where: { workflowExecutionId: executionId },
              select: { id: true },
            })
          ).map(({ id }) => id),
        },
      },
      select: { status: true },
    });
    expect(outbox.status).toBe('CANCELLED');
  }, 30_000);

  it('pauses dispatch and claims, clears deferred outbox on resume, and preserves retry timing and dependency release', async () => {
    const schedulerClient = trackClient(createClient());
    const workerClient = trackClient(createClient());
    const publisherClient = trackClient(createClient());
    const fixture = await trackFixture(
      schedulerClient,
      [
        {
          taskKey: 'root',
          maxAttempts: 2,
          retryInitialDelaySeconds: 60,
          retryMaxDelaySeconds: 120,
        },
        {
          taskKey: 'dependent',
          maxAttempts: 1,
        },
        {
          taskKey: 'active-root',
          maxAttempts: 2,
          retryInitialDelaySeconds: 60,
          retryMaxDelaySeconds: 120,
        },
      ],
      [
        { predecessor: 'root', dependent: 'dependent' },
        { predecessor: 'active-root', dependent: 'dependent' },
      ],
    );
    const ownerId = await createOwner(
      schedulerClient,
      fixture.organizationId,
      'pause-owner',
    );
    fixture.userIds.push(ownerId);
    const scheduler = createScheduler(schedulerClient);
    const worker = createWorkerService(workerClient);
    const executions = createExecutionsService(schedulerClient);
    await scheduler.initializeExecution(fixture.workflowExecutionId);
    await scheduler.reconcileExecution(fixture.workflowExecutionId);

    const rootById = await schedulerClient.taskExecution.findFirstOrThrow({
      where: {
        workflowExecutionId: fixture.workflowExecutionId,
        taskDefinitionId: fixture.taskKeys.root,
      },
      select: { id: true, status: true },
    });
    const activeById = await schedulerClient.taskExecution.findFirstOrThrow({
      where: {
        workflowExecutionId: fixture.workflowExecutionId,
        taskDefinitionId: fixture.taskKeys['active-root'],
      },
      select: { id: true, status: true },
    });
    expect(rootById.status).toBe(TaskExecutionStatus.QUEUED);
    expect(activeById.status).toBe(TaskExecutionStatus.QUEUED);
    const activeClaim = await worker.claim(
      activeById.id,
      'paused-active-worker',
    );
    if (!activeClaim.claimed) throw new Error('Expected active claim');
    fixture.workerIds.push('paused-active-worker');
    const outbox = await schedulerClient.outbox.findFirstOrThrow({
      where: { aggregateId: rootById.id },
      select: { id: true, status: true },
    });

    const paused = await executions.pause(
      fixture.organizationId,
      fixture.workflowId,
      fixture.workflowExecutionId,
      ownerId,
    );
    expect(paused.status).toBe(WorkflowExecutionStatus.PAUSED);
    await expect(
      executions.pause(
        fixture.organizationId,
        fixture.workflowId,
        fixture.workflowExecutionId,
        ownerId,
      ),
    ).rejects.toBeInstanceOf(ConflictException);

    const queue = { add: vi.fn().mockResolvedValue({}) };
    const publisher = createPublisher(publisherClient, queue);
    await expect(publisher.publishBatch(new Date())).resolves.toEqual({
      published: 0,
      failed: 0,
    });
    expect(queue.add).not.toHaveBeenCalled();
    const deferred = await schedulerClient.outbox.findUniqueOrThrow({
      where: { id: outbox.id },
      select: { status: true, nextAttemptAt: true, lastError: true },
    });
    expect(deferred.status).toBe('PENDING');
    expect(deferred.nextAttemptAt).toBeInstanceOf(Date);
    expect(deferred.lastError).toBe(PAUSED_OUTBOX_DEFER_REASON);
    await expect(worker.claim(rootById.id, 'paused-worker')).resolves.toEqual({
      claimed: false,
      reason: 'workflow-paused',
    });
    await expect(
      workerClient.taskAttempt.count({
        where: { taskExecutionId: rootById.id },
      }),
    ).resolves.toBe(0);
    await expect(
      scheduler.reconcileExecution(fixture.workflowExecutionId),
    ).resolves.toBe(WorkflowExecutionStatus.PAUSED);

    // An active handler claimed before pause may fail while paused; its
    // retry schedule is persisted but never promoted until resume.
    await expect(
      worker.fail(
        activeById.id,
        activeClaim.attempt,
        new RetryableTaskError('temporary while paused'),
        'paused-active-worker',
      ),
    ).resolves.toBe(true);
    const waiting = await schedulerClient.taskExecution.findUniqueOrThrow({
      where: { id: activeById.id },
      select: { status: true, nextRetryAt: true },
    });
    expect(waiting.status).toBe(TaskExecutionStatus.RETRY_WAIT);
    expect(waiting.nextRetryAt).toBeInstanceOf(Date);
    const preservedRetryAt = waiting.nextRetryAt!;
    await expect(
      scheduler.reconcileExecution(fixture.workflowExecutionId),
    ).resolves.toBe(WorkflowExecutionStatus.PAUSED);
    await expect(
      schedulerClient.taskExecution.findUniqueOrThrow({
        where: { id: activeById.id },
        select: { status: true, nextRetryAt: true },
      }),
    ).resolves.toEqual({
      status: TaskExecutionStatus.RETRY_WAIT,
      nextRetryAt: preservedRetryAt,
    });

    const resumed = await executions.resume(
      fixture.organizationId,
      fixture.workflowId,
      fixture.workflowExecutionId,
      ownerId,
    );
    expect(resumed.status).toBe(WorkflowExecutionStatus.RUNNING);
    await expect(
      executions.resume(
        fixture.organizationId,
        fixture.workflowId,
        fixture.workflowExecutionId,
        ownerId,
      ),
    ).rejects.toBeInstanceOf(ConflictException);
    const resumedOutbox = await schedulerClient.outbox.findUniqueOrThrow({
      where: { id: outbox.id },
      select: { status: true, nextAttemptAt: true, lastError: true },
    });
    expect(resumedOutbox).toEqual({
      status: 'PENDING',
      nextAttemptAt: null,
      lastError: null,
    });
    await expect(
      schedulerClient.taskExecution.findUniqueOrThrow({
        where: { id: activeById.id },
        select: { status: true, nextRetryAt: true },
      }),
    ).resolves.toEqual({
      status: TaskExecutionStatus.RETRY_WAIT,
      nextRetryAt: preservedRetryAt,
    });

    const now = new Date();
    await expect(publisher.publishBatch(now)).resolves.toEqual({
      published: 1,
      failed: 0,
    });
    expect(queue.add).toHaveBeenLastCalledWith(
      'execute-task',
      {
        taskExecutionId: rootById.id,
        workflowExecutionId: fixture.workflowExecutionId,
      },
      { jobId: outbox.id },
    );
    await expect(publisher.publishBatch(now)).resolves.toEqual({
      published: 0,
      failed: 0,
    });
    expect(queue.add).toHaveBeenCalledTimes(1);

    await makeRetryDue(schedulerClient, activeById.id);
    await expect(
      scheduler.reconcileExecution(fixture.workflowExecutionId),
    ).resolves.toBe(WorkflowExecutionStatus.RUNNING);

    const retryClaim = await worker.claim(
      activeById.id,
      'paused-active-worker',
    );
    if (!retryClaim.claimed) throw new Error('Expected retry claim');
    expect(retryClaim.attempt.attemptNumber).toBe(2);
    await expect(
      worker.complete(
        activeById.id,
        retryClaim.attempt,
        { retried: true },
        'paused-active-worker',
      ),
    ).resolves.toBe(true);

    const rootClaim = await worker.claim(rootById.id, 'resumed-worker');
    if (!rootClaim.claimed) throw new Error('Expected root claim');
    fixture.workerIds.push('resumed-worker');
    await expect(
      worker.complete(
        rootById.id,
        rootClaim.attempt,
        { root: 'done' },
        'resumed-worker',
      ),
    ).resolves.toBe(true);
    await expect(
      scheduler.reconcileExecution(fixture.workflowExecutionId),
    ).resolves.toBe(WorkflowExecutionStatus.RUNNING);
    const dependent = await findTask(schedulerClient, fixture, 'dependent');
    expect(dependent.status).toBe(TaskExecutionStatus.QUEUED);
    const dependentClaim = await worker.claim(dependent.id, 'resumed-worker');
    if (!dependentClaim.claimed) throw new Error('Expected dependent claim');
    await expect(
      worker.complete(
        dependent.id,
        dependentClaim.attempt,
        { dependent: 'done' },
        'resumed-worker',
      ),
    ).resolves.toBe(true);
    await expect(
      scheduler.reconcileExecution(fixture.workflowExecutionId),
    ).resolves.toBe(WorkflowExecutionStatus.COMPLETED);
    await expect(
      schedulerClient.taskExecution.findUniqueOrThrow({
        where: { id: activeById.id },
        select: { result: true, attemptCount: true },
      }),
    ).resolves.toEqual({
      result: { retried: true },
      attemptCount: 2,
    });
  }, 30_000);

  it('releases dependents completed during pause on resume and prevents duplicate attempts', async () => {
    const clientA = trackClient(createClient());
    const clientB = trackClient(createClient());
    const fixture = await trackFixture(
      clientA,
      [{ taskKey: 'first' }, { taskKey: 'second' }],
      [{ predecessor: 'first', dependent: 'second' }],
    );
    const ownerId = await createOwner(
      clientA,
      fixture.organizationId,
      'pause-finish-owner',
    );
    fixture.userIds.push(ownerId);
    const scheduler = createScheduler(clientA);
    const worker = createWorkerService(clientB);
    const executions = createExecutionsService(clientA);
    await scheduler.initializeExecution(fixture.workflowExecutionId);
    await scheduler.reconcileExecution(fixture.workflowExecutionId);
    const first = await findTask(clientA, fixture, 'first');
    const claim = await worker.claim(first.id, 'paused-finisher');
    if (!claim.claimed) throw new Error('Expected first claim');
    fixture.workerIds.push('paused-finisher');

    await executions.pause(
      fixture.organizationId,
      fixture.workflowId,
      fixture.workflowExecutionId,
      ownerId,
    );
    await expect(
      worker.complete(
        first.id,
        claim.attempt,
        { finished: 'while-paused' },
        'paused-finisher',
      ),
    ).resolves.toBe(true);
    await expect(
      scheduler.reconcileExecution(fixture.workflowExecutionId),
    ).resolves.toBe(WorkflowExecutionStatus.PAUSED);
    await expect(findTask(clientA, fixture, 'second')).resolves.toMatchObject({
      status: TaskExecutionStatus.BLOCKED,
      attemptCount: 0,
    });

    await executions.resume(
      fixture.organizationId,
      fixture.workflowId,
      fixture.workflowExecutionId,
      ownerId,
    );
    expect((await findTask(clientA, fixture, 'second')).status).toBe(
      TaskExecutionStatus.READY,
    );
    await scheduler.reconcileExecution(fixture.workflowExecutionId);
    const second = await findTask(clientA, fixture, 'second');
    expect(second.status).toBe(TaskExecutionStatus.QUEUED);
    await expect(
      worker.claim(second.id, 'paused-finisher'),
    ).resolves.toMatchObject({ claimed: true });
    await expect(worker.claim(second.id, 'paused-finisher')).resolves.toEqual({
      claimed: false,
      reason: 'task-not-claimable',
    });
    await expect(
      clientB.taskAttempt.count({
        where: { taskExecutionId: second.id },
      }),
    ).resolves.toBe(1);
  }, 30_000);

  it('cancels queued and blocked tasks from a paused execution, preserves active completion, and idempotently finalizes', async () => {
    const clientA = trackClient(createClient());
    const clientB = trackClient(createClient());
    const fixture = await trackFixture(
      clientA,
      [{ taskKey: 'active' }, { taskKey: 'queued' }, { taskKey: 'blocked' }],
      [{ predecessor: 'active', dependent: 'blocked' }],
    );
    const ownerId = await createOwner(
      clientA,
      fixture.organizationId,
      'cancel-owner',
    );
    fixture.userIds.push(ownerId);
    const scheduler = createScheduler(clientA);
    const worker = createWorkerService(clientB);
    const executions = createExecutionsService(clientA);
    await scheduler.initializeExecution(fixture.workflowExecutionId);
    await scheduler.reconcileExecution(fixture.workflowExecutionId);

    const active = await findTask(clientA, fixture, 'active');
    const queued = await findTask(clientA, fixture, 'queued');
    const blocked = await findTask(clientA, fixture, 'blocked');
    expect(active.status).toBe(TaskExecutionStatus.QUEUED);
    expect(queued.status).toBe(TaskExecutionStatus.QUEUED);
    expect(blocked.status).toBe(TaskExecutionStatus.BLOCKED);
    const activeClaim = await worker.claim(active.id, 'cancel-worker');
    if (!activeClaim.claimed) throw new Error('Expected active claim');
    fixture.workerIds.push('cancel-worker');
    await executions.pause(
      fixture.organizationId,
      fixture.workflowId,
      fixture.workflowExecutionId,
      ownerId,
    );

    const cancelling = await executions.cancel(
      fixture.organizationId,
      fixture.workflowId,
      fixture.workflowExecutionId,
      ownerId,
    );
    expect(cancelling.status).toBe(WorkflowExecutionStatus.CANCELLING);
    expect(cancelling.completedAt).toBeNull();
    const repeated = await executions.cancel(
      fixture.organizationId,
      fixture.workflowId,
      fixture.workflowExecutionId,
      ownerId,
    );
    expect(repeated.status).toBe(WorkflowExecutionStatus.CANCELLING);
    await expect(findTask(clientA, fixture, 'queued')).resolves.toMatchObject({
      status: TaskExecutionStatus.CANCELLED,
      completedAt: expect.any(Date),
      error: { code: 'WORKFLOW_CANCELLED' },
    });
    await expect(findTask(clientA, fixture, 'blocked')).resolves.toMatchObject({
      status: TaskExecutionStatus.CANCELLED,
      completedAt: expect.any(Date),
      error: { code: 'WORKFLOW_CANCELLED' },
    });
    await expect(findTask(clientA, fixture, 'active')).resolves.toMatchObject({
      status: TaskExecutionStatus.RUNNING,
      completedAt: null,
    });
    const queuedOutbox = await clientA.outbox.findFirstOrThrow({
      where: { aggregateId: queued.id, eventType: 'task.execution.dispatch' },
      select: { status: true },
    });
    expect(queuedOutbox.status).toBe('CANCELLED');
    const queue = { add: vi.fn().mockResolvedValue({}) };
    const publisher = createPublisher(clientB, queue);
    await expect(publisher.publishBatch(new Date())).resolves.toEqual({
      published: 0,
      failed: 0,
    });
    expect(queue.add).not.toHaveBeenCalled();
    const activeOutbox = await clientA.outbox.findFirstOrThrow({
      where: { aggregateId: active.id, eventType: 'task.execution.dispatch' },
      select: { status: true },
    });
    expect(activeOutbox.status).toBe('CANCELLED');

    await expect(worker.claim(queued.id, 'cancel-worker')).resolves.toEqual({
      claimed: false,
      reason: 'task-not-claimable',
    });
    await expect(
      worker.complete(
        active.id,
        activeClaim.attempt,
        { preserved: 'active-result' },
        'cancel-worker',
      ),
    ).resolves.toBe(true);
    await expect(
      scheduler.reconcileExecution(fixture.workflowExecutionId),
    ).resolves.toBe(WorkflowExecutionStatus.CANCELLED);
    const execution = await clientA.workflowExecution.findUniqueOrThrow({
      where: { id: fixture.workflowExecutionId },
      select: { status: true, completedAt: true },
    });
    expect(execution.status).toBe(WorkflowExecutionStatus.CANCELLED);
    expect(execution.completedAt).toBeInstanceOf(Date);
    await expect(findTask(clientA, fixture, 'active')).resolves.toMatchObject({
      status: TaskExecutionStatus.COMPLETED,
      result: { preserved: 'active-result' },
    });
    const eventCount = await clientA.workflowEvent.count({
      where: { workflowExecutionId: fixture.workflowExecutionId },
    });
    await executions.cancel(
      fixture.organizationId,
      fixture.workflowId,
      fixture.workflowExecutionId,
      ownerId,
    );
    await expect(
      clientA.workflowEvent.count({
        where: { workflowExecutionId: fixture.workflowExecutionId },
      }),
    ).resolves.toBe(eventCount);
  }, 30_000);

  it('cancels active failure without retry and rejects stale worker writes after lease recovery during cancellation', async () => {
    const clientA = trackClient(createClient());
    const clientB = trackClient(createClient());
    const fixture = await trackFixture(clientA, [
      {
        taskKey: 'active-fail',
        maxAttempts: 3,
        retryInitialDelaySeconds: 5,
      },
    ]);
    const ownerId = await createOwner(
      clientA,
      fixture.organizationId,
      'cancel-fail-owner',
    );
    fixture.userIds.push(ownerId);
    const scheduler = createScheduler(clientA);
    const worker = createWorkerService(clientB);
    const executions = createExecutionsService(clientA);
    await scheduler.initializeExecution(fixture.workflowExecutionId);
    await scheduler.reconcileExecution(fixture.workflowExecutionId);
    const task = await findTask(clientA, fixture, 'active-fail');
    const claim = await worker.claim(task.id, 'cancel-failing-worker');
    if (!claim.claimed) throw new Error('Expected claim');
    fixture.workerIds.push('cancel-failing-worker');
    await executions.cancel(
      fixture.organizationId,
      fixture.workflowId,
      fixture.workflowExecutionId,
      ownerId,
    );
    await expect(
      worker.fail(
        task.id,
        claim.attempt,
        new RetryableTaskError('fails during cancel'),
        'cancel-failing-worker',
      ),
    ).resolves.toBe(true);
    const cancelledTask = await clientA.taskExecution.findUniqueOrThrow({
      where: { id: task.id },
      select: {
        status: true,
        attemptCount: true,
        nextRetryAt: true,
        error: true,
      },
    });
    expect(cancelledTask).toMatchObject({
      status: TaskExecutionStatus.CANCELLED,
      attemptCount: 1,
      nextRetryAt: null,
      error: { code: 'WORKFLOW_CANCELLED', retryable: false },
    });
    await expect(
      clientA.taskAttempt.findUniqueOrThrow({
        where: { id: claim.attempt.id },
        select: { status: true, error: true },
      }),
    ).resolves.toMatchObject({
      status: TaskAttemptStatus.CANCELLED,
      error: { code: 'WORKFLOW_CANCELLED' },
    });
    await expect(
      scheduler.reconcileExecution(fixture.workflowExecutionId),
    ).resolves.toBe(WorkflowExecutionStatus.CANCELLED);
    await expect(
      worker.complete(
        task.id,
        claim.attempt,
        { stale: true },
        'cancel-failing-worker',
      ),
    ).resolves.toBe(false);
    await expect(
      clientA.outbox.count({
        where: {
          aggregateId: task.id,
          eventType: 'task.execution.dispatch',
        },
      }),
    ).resolves.toBe(1);

    // Separate execution: lease expiry during CANCELLING is retired as a
    // timed-out attempt without scheduling a retry, and the stale owner loses.
    const recoveryFixture = await trackFixture(clientA, [
      { taskKey: 'expired-active', maxAttempts: 3 },
    ]);
    const recoveryOwner = await createOwner(
      clientA,
      recoveryFixture.organizationId,
      'cancel-recovery-owner',
    );
    recoveryFixture.userIds.push(recoveryOwner);
    await scheduler.initializeExecution(recoveryFixture.workflowExecutionId);
    await scheduler.reconcileExecution(recoveryFixture.workflowExecutionId);
    const recoveryTask = await findTask(
      clientA,
      recoveryFixture,
      'expired-active',
    );
    const recoveryClaim = await createWorkerService(clientA).claim(
      recoveryTask.id,
      'cancel-expired-worker',
    );
    if (!recoveryClaim.claimed) throw new Error('Expected recovery claim');
    recoveryFixture.workerIds.push('cancel-expired-worker');
    await executions.cancel(
      recoveryFixture.organizationId,
      recoveryFixture.workflowId,
      recoveryFixture.workflowExecutionId,
      recoveryOwner,
    );
    await expireLease(clientA, recoveryTask.id);
    await expect(
      createScheduler(clientA).reconcileExecution(
        recoveryFixture.workflowExecutionId,
      ),
    ).resolves.toBe(WorkflowExecutionStatus.CANCELLED);
    await expect(
      clientA.taskExecution.findUniqueOrThrow({
        where: { id: recoveryTask.id },
        select: { status: true, attemptCount: true, error: true },
      }),
    ).resolves.toMatchObject({
      status: TaskExecutionStatus.CANCELLED,
      attemptCount: 1,
      error: { code: 'WORKFLOW_CANCELLED' },
    });
    await expect(
      clientA.taskAttempt.findUniqueOrThrow({
        where: { id: recoveryClaim.attempt.id },
        select: { status: true },
      }),
    ).resolves.toEqual({ status: TaskAttemptStatus.TIMED_OUT });
    await expect(
      createWorkerService(clientA).complete(
        recoveryTask.id,
        recoveryClaim.attempt,
        { staleAfterRecovery: true },
        'cancel-expired-worker',
      ),
    ).resolves.toBe(false);
    await expect(
      clientA.taskAttempt.count({
        where: { taskExecutionId: recoveryTask.id },
      }),
    ).resolves.toBe(1);
  }, 30_000);

  it('evaluates SUCCESS, FAILURE, and ALWAYS branches with AND dependencies and cascades SKIPPED paths on success', async () => {
    const clientA = trackClient(createClient());
    const clientB = trackClient(createClient());
    const fixture = await trackFixture(
      clientA,
      [
        { taskKey: 'root' },
        { taskKey: 'success-branch' },
        { taskKey: 'failure-branch' },
        { taskKey: 'always-branch' },
        { taskKey: 'joined' },
        { taskKey: 'skipped-cascade' },
      ],
      [
        {
          predecessor: 'root',
          dependent: 'success-branch',
          condition: DependencyCondition.SUCCESS,
        },
        {
          predecessor: 'root',
          dependent: 'failure-branch',
          condition: DependencyCondition.FAILURE,
        },
        {
          predecessor: 'root',
          dependent: 'always-branch',
          condition: DependencyCondition.ALWAYS,
        },
        {
          predecessor: 'success-branch',
          dependent: 'joined',
          condition: DependencyCondition.SUCCESS,
        },
        {
          predecessor: 'always-branch',
          dependent: 'joined',
          condition: DependencyCondition.SUCCESS,
        },
        {
          predecessor: 'failure-branch',
          dependent: 'skipped-cascade',
          condition: DependencyCondition.SUCCESS,
        },
      ],
    );
    const scheduler = createScheduler(clientA);
    const worker = createWorkerService(clientB);
    await scheduler.initializeExecution(fixture.workflowExecutionId);
    await scheduler.reconcileExecution(fixture.workflowExecutionId);
    const root = await findTask(clientA, fixture, 'root');
    const rootClaim = await worker.claim(root.id, 'branch-worker');
    if (!rootClaim.claimed) throw new Error('Expected root claim');
    fixture.workerIds.push('branch-worker');
    await expect(
      worker.complete(
        root.id,
        rootClaim.attempt,
        { ok: true },
        'branch-worker',
      ),
    ).resolves.toBe(true);
    await expect(
      scheduler.reconcileExecution(fixture.workflowExecutionId),
    ).resolves.toBe(WorkflowExecutionStatus.RUNNING);

    const successBranch = await findTask(clientA, fixture, 'success-branch');
    const failureBranch = await findTask(clientA, fixture, 'failure-branch');
    const alwaysBranch = await findTask(clientA, fixture, 'always-branch');
    const joined = await findTask(clientA, fixture, 'joined');
    const cascade = await findTask(clientA, fixture, 'skipped-cascade');
    expect(successBranch.status).toBe(TaskExecutionStatus.QUEUED);
    expect(alwaysBranch.status).toBe(TaskExecutionStatus.QUEUED);
    expect(failureBranch).toMatchObject({
      status: TaskExecutionStatus.SKIPPED,
      attemptCount: 0,
      error: { code: 'DEPENDENCY_CONDITION_NOT_MET' },
    });
    expect(failureBranch.completedAt).toBeInstanceOf(Date);
    expect(cascade).toMatchObject({
      status: TaskExecutionStatus.SKIPPED,
      attemptCount: 0,
      error: { code: 'DEPENDENCY_CONDITION_NOT_MET' },
    });
    expect(joined.status).toBe(TaskExecutionStatus.BLOCKED);
    await expect(
      clientA.taskAttempt.count({
        where: {
          taskExecutionId: { in: [failureBranch.id, cascade.id] },
        },
      }),
    ).resolves.toBe(0);
    await expect(
      clientA.outbox.count({
        where: { aggregateId: { in: [failureBranch.id, cascade.id] } },
      }),
    ).resolves.toBe(0);
    await expect(
      worker.claim(failureBranch.id, 'branch-worker'),
    ).resolves.toEqual({ claimed: false, reason: 'task-not-claimable' });

    const alwaysClaim = await worker.claim(alwaysBranch.id, 'branch-worker');
    if (!alwaysClaim.claimed) throw new Error('Expected always claim');
    await expect(
      worker.complete(
        alwaysBranch.id,
        alwaysClaim.attempt,
        { always: true },
        'branch-worker',
      ),
    ).resolves.toBe(true);
    await expect(
      scheduler.reconcileExecution(fixture.workflowExecutionId),
    ).resolves.toBe(WorkflowExecutionStatus.RUNNING);
    expect((await findTask(clientA, fixture, 'joined')).status).toBe(
      TaskExecutionStatus.BLOCKED,
    );

    const successClaim = await worker.claim(successBranch.id, 'branch-worker');
    if (!successClaim.claimed) throw new Error('Expected success claim');
    await expect(
      worker.complete(
        successBranch.id,
        successClaim.attempt,
        { success: true },
        'branch-worker',
      ),
    ).resolves.toBe(true);
    await expect(
      scheduler.reconcileExecution(fixture.workflowExecutionId),
    ).resolves.toBe(WorkflowExecutionStatus.RUNNING);
    const joinedReady = await findTask(clientA, fixture, 'joined');
    expect(joinedReady.status).toBe(TaskExecutionStatus.QUEUED);
    const joinedClaim = await worker.claim(joinedReady.id, 'branch-worker');
    if (!joinedClaim.claimed) throw new Error('Expected joined claim');
    await expect(
      worker.complete(
        joinedReady.id,
        joinedClaim.attempt,
        { joined: true },
        'branch-worker',
      ),
    ).resolves.toBe(true);
    await expect(
      scheduler.reconcileExecution(fixture.workflowExecutionId),
    ).resolves.toBe(WorkflowExecutionStatus.COMPLETED);
  }, 30_000);

  it('runs FAILURE and ALWAYS branches on predecessor failure, skips SUCCESS branches, and preserves branch results while workflow fails', async () => {
    const clientA = trackClient(createClient());
    const clientB = trackClient(createClient());
    const fixture = await trackFixture(
      clientA,
      [
        { taskKey: 'root', maxAttempts: 1 },
        { taskKey: 'success-branch' },
        { taskKey: 'failure-branch' },
        { taskKey: 'always-branch' },
        { taskKey: 'failure-cascade' },
      ],
      [
        {
          predecessor: 'root',
          dependent: 'success-branch',
          condition: DependencyCondition.SUCCESS,
        },
        {
          predecessor: 'root',
          dependent: 'failure-branch',
          condition: DependencyCondition.FAILURE,
        },
        {
          predecessor: 'root',
          dependent: 'always-branch',
          condition: DependencyCondition.ALWAYS,
        },
        {
          predecessor: 'failure-branch',
          dependent: 'failure-cascade',
          condition: DependencyCondition.SUCCESS,
        },
      ],
    );
    const scheduler = createScheduler(clientA);
    const worker = createWorkerService(clientB);
    await scheduler.initializeExecution(fixture.workflowExecutionId);
    await scheduler.reconcileExecution(fixture.workflowExecutionId);
    const root = await findTask(clientA, fixture, 'root');
    const rootClaim = await worker.claim(root.id, 'failure-branch-worker');
    if (!rootClaim.claimed) throw new Error('Expected root claim');
    fixture.workerIds.push('failure-branch-worker');
    await expect(
      worker.fail(
        root.id,
        rootClaim.attempt,
        new Error('root failed'),
        'failure-branch-worker',
      ),
    ).resolves.toBe(true);
    await expect(
      scheduler.reconcileExecution(fixture.workflowExecutionId),
    ).resolves.toBe(WorkflowExecutionStatus.RUNNING);
    const successBranch = await findTask(clientA, fixture, 'success-branch');
    const failureBranch = await findTask(clientA, fixture, 'failure-branch');
    const alwaysBranch = await findTask(clientA, fixture, 'always-branch');
    expect(successBranch.status).toBe(TaskExecutionStatus.SKIPPED);
    expect(failureBranch.status).toBe(TaskExecutionStatus.QUEUED);
    expect(alwaysBranch.status).toBe(TaskExecutionStatus.QUEUED);
    expect((await findTask(clientA, fixture, 'failure-cascade')).status).toBe(
      TaskExecutionStatus.BLOCKED,
    );

    const failureClaim = await worker.claim(
      failureBranch.id,
      'failure-branch-worker',
    );
    if (!failureClaim.claimed) throw new Error('Expected failure claim');
    await expect(
      worker.complete(
        failureBranch.id,
        failureClaim.attempt,
        { handledFailure: true },
        'failure-branch-worker',
      ),
    ).resolves.toBe(true);
    const alwaysClaim = await worker.claim(
      alwaysBranch.id,
      'failure-branch-worker',
    );
    if (!alwaysClaim.claimed) throw new Error('Expected always claim');
    await expect(
      worker.complete(
        alwaysBranch.id,
        alwaysClaim.attempt,
        { always: true },
        'failure-branch-worker',
      ),
    ).resolves.toBe(true);
    await expect(
      scheduler.reconcileExecution(fixture.workflowExecutionId),
    ).resolves.toBe(WorkflowExecutionStatus.RUNNING);
    const cascade = await findTask(clientA, fixture, 'failure-cascade');
    expect(cascade.status).toBe(TaskExecutionStatus.QUEUED);
    const cascadeClaim = await worker.claim(
      cascade.id,
      'failure-branch-worker',
    );
    if (!cascadeClaim.claimed) throw new Error('Expected cascade claim');
    await expect(
      worker.complete(
        cascade.id,
        cascadeClaim.attempt,
        { cascade: true },
        'failure-branch-worker',
      ),
    ).resolves.toBe(true);
    await expect(
      scheduler.reconcileExecution(fixture.workflowExecutionId),
    ).resolves.toBe(WorkflowExecutionStatus.FAILED);
    await expect(
      findTask(clientA, fixture, 'failure-branch'),
    ).resolves.toMatchObject({
      status: TaskExecutionStatus.COMPLETED,
      result: { handledFailure: true },
    });
    await expect(
      findTask(clientA, fixture, 'always-branch'),
    ).resolves.toMatchObject({
      status: TaskExecutionStatus.COMPLETED,
      result: { always: true },
    });
  }, 30_000);

  it('creates persistent approval gates, authorizes decisions, approves while paused, and resumes downstream branches', async () => {
    const { owner, organizationId } = await createApiOrganization(
      context,
      'approval-owner',
      apiOrganizationIds,
      apiUserIds,
    );
    const member = await registerUser(context.app, 'approval-member');
    apiUserIds.push(member.id);
    await context.prisma.organizationMember.create({
      data: {
        organizationId,
        userId: member.id,
        role: OrganizationRole.MEMBER,
      },
    });
    const other = await createApiOrganization(
      context,
      'approval-other',
      apiOrganizationIds,
      apiUserIds,
    );
    const workflow = await createApiWorkflowFixture(
      context,
      organizationId,
      [
        { taskKey: 'gate', handlerKey: 'approval.gate', maxAttempts: 1 },
        { taskKey: 'approved-next' },
        { taskKey: 'rejected-next' },
        { taskKey: 'always-next' },
      ],
      [
        {
          predecessor: 'gate',
          dependent: 'approved-next',
          condition: DependencyCondition.SUCCESS,
        },
        {
          predecessor: 'gate',
          dependent: 'rejected-next',
          condition: DependencyCondition.FAILURE,
        },
        {
          predecessor: 'gate',
          dependent: 'always-next',
          condition: DependencyCondition.ALWAYS,
        },
      ],
    );
    const executionId = await createApiPendingExecution(
      context,
      organizationId,
      workflow,
    );
    const schedulerClient = trackClient(createClient());
    const scheduler = createScheduler(schedulerClient);
    await scheduler.initializeExecution(executionId);
    await expect(scheduler.reconcileExecution(executionId)).resolves.toBe(
      WorkflowExecutionStatus.RUNNING,
    );
    const gate = await schedulerClient.taskExecution.findFirstOrThrow({
      where: {
        workflowExecutionId: executionId,
        taskDefinitionId: workflow.taskKeys.gate,
      },
      select: { id: true, status: true },
    });
    expect(gate.status).toBe(TaskExecutionStatus.WAITING_APPROVAL);
    const approval = await schedulerClient.approvalRequest.findUniqueOrThrow({
      where: { taskExecutionId: gate.id },
    });
    expect(approval.status).toBe(ApprovalStatus.PENDING);
    await expect(
      schedulerClient.outbox.count({ where: { aggregateId: gate.id } }),
    ).resolves.toBe(0);
    await expect(
      schedulerClient.executionLease.count({
        where: { taskExecutionId: gate.id },
      }),
    ).resolves.toBe(0);

    const base = `/organizations/${organizationId}/workflows/${workflow.workflowId}/executions/${executionId}`;
    const listed = await member.agent.get(`${base}/approvals`).expect(200);
    expect(listed.body.data).toMatchObject({
      total: 1,
      page: 1,
      limit: 20,
    });
    expect(listed.body.data.data[0]).toMatchObject({
      id: approval.id,
      status: ApprovalStatus.PENDING,
      taskExecutionId: gate.id,
      taskExecution: {
        status: TaskExecutionStatus.WAITING_APPROVAL,
        taskDefinition: {
          taskKey: 'gate',
          handlerKey: 'approval.gate',
        },
      },
    });
    await member.agent.get(`${base}/approvals?status=PENDING`).expect(200);
    await member.agent.get(`${base}/approvals?status=NOT_A_STATUS`).expect(400);
    await other.owner.agent.get(`${base}/approvals`).expect(404);
    await request(context.app.getHttpServer())
      .get(`${base}/approvals`)
      .expect(401);
    await member.agent
      .post(`${base}/approvals/${approval.id}/approve`)
      .send({})
      .expect(403);
    await other.owner.agent
      .post(`${base}/approvals/${approval.id}/approve`)
      .send({})
      .expect(404);

    await owner.agent.post(`${base}/pause`).expect(200);
    const approved = await owner.agent
      .post(`${base}/approvals/${approval.id}/approve`)
      .send({ comment: 'Looks good' })
      .expect(200);
    expect(approved.body.data).toMatchObject({
      id: approval.id,
      status: ApprovalStatus.APPROVED,
      decidedByUserId: owner.id,
      decisionComment: 'Looks good',
    });
    expect(approved.body.data.decidedAt).toEqual(expect.any(String));
    const repeated = await owner.agent
      .post(`${base}/approvals/${approval.id}/approve`)
      .send({ comment: 'Different comment ignored' })
      .expect(200);
    expect(repeated.body.data.decidedAt).toBe(approved.body.data.decidedAt);
    expect(repeated.body.data.decisionComment).toBe('Looks good');
    await owner.agent
      .post(`${base}/approvals/${approval.id}/reject`)
      .send({})
      .expect(409);
    const gateAfter = await schedulerClient.taskExecution.findUniqueOrThrow({
      where: { id: gate.id },
      select: { status: true, result: true },
    });
    expect(gateAfter.status).toBe(TaskExecutionStatus.COMPLETED);
    expect(gateAfter.result).toMatchObject({
      approvalId: approval.id,
      decision: ApprovalStatus.APPROVED,
      decidedByUserId: owner.id,
      decisionComment: 'Looks good',
    });
    await expect(scheduler.reconcileExecution(executionId)).resolves.toBe(
      WorkflowExecutionStatus.PAUSED,
    );

    await owner.agent.post(`${base}/resume`).expect(200);
    const tasks = await schedulerClient.taskExecution.findMany({
      where: { workflowExecutionId: executionId },
      select: { id: true, taskDefinitionId: true, status: true },
    });
    const byKey = (key: string) =>
      tasks.find((task) => task.taskDefinitionId === workflow.taskKeys[key]);
    expect(byKey('approved-next')?.status).toBe(TaskExecutionStatus.READY);
    expect(byKey('always-next')?.status).toBe(TaskExecutionStatus.READY);
    expect(byKey('rejected-next')?.status).toBe(TaskExecutionStatus.SKIPPED);
    await expect(scheduler.reconcileExecution(executionId)).resolves.toBe(
      WorkflowExecutionStatus.RUNNING,
    );
    const worker = createWorkerService(schedulerClient);
    const approvalWorkerId = `approval-worker-${randomUUID()}`;
    apiWorkerIds.push(approvalWorkerId);
    for (const key of ['approved-next', 'always-next']) {
      const task = await schedulerClient.taskExecution.findFirstOrThrow({
        where: {
          workflowExecutionId: executionId,
          taskDefinitionId: workflow.taskKeys[key],
        },
        select: { id: true },
      });
      const claim = await worker.claim(task.id, approvalWorkerId);
      if (!claim.claimed) throw new Error(`Expected ${key} claim`);
      await expect(
        worker.complete(
          task.id,
          claim.attempt,
          { branch: key },
          approvalWorkerId,
        ),
      ).resolves.toBe(true);
    }
    await expect(scheduler.reconcileExecution(executionId)).resolves.toBe(
      WorkflowExecutionStatus.COMPLETED,
    );
  }, 30_000);

  it('rejects approval gates, skips SUCCESS branches, runs FAILURE branches, and fails the workflow without retries', async () => {
    const { owner, organizationId } = await createApiOrganization(
      context,
      'reject-owner',
      apiOrganizationIds,
      apiUserIds,
    );
    const workflow = await createApiWorkflowFixture(
      context,
      organizationId,
      [
        { taskKey: 'gate', handlerKey: 'approval.gate', maxAttempts: 1 },
        { taskKey: 'success-next' },
        { taskKey: 'failure-next' },
        { taskKey: 'failure-cascade' },
      ],
      [
        {
          predecessor: 'gate',
          dependent: 'success-next',
          condition: DependencyCondition.SUCCESS,
        },
        {
          predecessor: 'gate',
          dependent: 'failure-next',
          condition: DependencyCondition.FAILURE,
        },
        {
          predecessor: 'failure-next',
          dependent: 'failure-cascade',
          condition: DependencyCondition.SUCCESS,
        },
      ],
    );
    const executionId = await createApiPendingExecution(
      context,
      organizationId,
      workflow,
    );
    const schedulerClient = trackClient(createClient());
    const scheduler = createScheduler(schedulerClient);
    await scheduler.initializeExecution(executionId);
    const gate = await schedulerClient.taskExecution.findFirstOrThrow({
      where: {
        workflowExecutionId: executionId,
        taskDefinitionId: workflow.taskKeys.gate,
      },
      select: { id: true },
    });
    const approval = await schedulerClient.approvalRequest.findUniqueOrThrow({
      where: { taskExecutionId: gate.id },
      select: { id: true },
    });
    const base = `/organizations/${organizationId}/workflows/${workflow.workflowId}/executions/${executionId}`;
    const rejected = await owner.agent
      .post(`${base}/approvals/${approval.id}/reject`)
      .send({ comment: 'Denied' })
      .expect(200);
    expect(rejected.body.data).toMatchObject({
      status: ApprovalStatus.REJECTED,
      decidedByUserId: owner.id,
      decisionComment: 'Denied',
    });
    const repeated = await owner.agent
      .post(`${base}/approvals/${approval.id}/reject`)
      .send({})
      .expect(200);
    expect(repeated.body.data.decidedAt).toBe(rejected.body.data.decidedAt);
    await owner.agent
      .post(`${base}/approvals/${approval.id}/approve`)
      .send({})
      .expect(409);
    await expect(
      schedulerClient.taskExecution.findUniqueOrThrow({
        where: { id: gate.id },
        select: {
          status: true,
          attemptCount: true,
          error: true,
          completedAt: true,
        },
      }),
    ).resolves.toMatchObject({
      status: TaskExecutionStatus.FAILED,
      attemptCount: 0,
      error: { code: 'APPROVAL_REJECTED', retryable: false },
      completedAt: expect.any(Date),
    });
    await expect(
      schedulerClient.taskAttempt.count({
        where: { taskExecutionId: gate.id },
      }),
    ).resolves.toBe(0);
    await expect(
      schedulerClient.outbox.count({ where: { aggregateId: gate.id } }),
    ).resolves.toBe(0);
    await expect(scheduler.reconcileExecution(executionId)).resolves.toBe(
      WorkflowExecutionStatus.RUNNING,
    );
    const worker = createWorkerService(schedulerClient);
    const successNext = await schedulerClient.taskExecution.findFirstOrThrow({
      where: {
        workflowExecutionId: executionId,
        taskDefinitionId: workflow.taskKeys['success-next'],
      },
      select: { id: true, status: true },
    });
    const failureNext = await schedulerClient.taskExecution.findFirstOrThrow({
      where: {
        workflowExecutionId: executionId,
        taskDefinitionId: workflow.taskKeys['failure-next'],
      },
      select: { id: true, status: true },
    });
    const failureCascade = await schedulerClient.taskExecution.findFirstOrThrow(
      {
        where: {
          workflowExecutionId: executionId,
          taskDefinitionId: workflow.taskKeys['failure-cascade'],
        },
        select: { id: true, status: true },
      },
    );
    expect(successNext.status).toBe(TaskExecutionStatus.SKIPPED);
    expect(failureNext.status).toBe(TaskExecutionStatus.QUEUED);
    expect(failureCascade.status).toBe(TaskExecutionStatus.BLOCKED);
    const rejectWorkerId = `reject-worker-${randomUUID()}`;
    apiWorkerIds.push(rejectWorkerId);
    const failureClaim = await worker.claim(failureNext.id, rejectWorkerId);
    if (!failureClaim.claimed) throw new Error('Expected failure branch claim');
    await expect(
      worker.complete(
        failureNext.id,
        failureClaim.attempt,
        { handledRejection: true },
        rejectWorkerId,
      ),
    ).resolves.toBe(true);
    await expect(scheduler.reconcileExecution(executionId)).resolves.toBe(
      WorkflowExecutionStatus.RUNNING,
    );
    const cascade = await schedulerClient.taskExecution.findUniqueOrThrow({
      where: { id: failureCascade.id },
      select: { id: true, status: true },
    });
    expect(cascade.status).toBe(TaskExecutionStatus.QUEUED);
    const cascadeClaim = await worker.claim(cascade.id, rejectWorkerId);
    if (!cascadeClaim.claimed) throw new Error('Expected cascade claim');
    await expect(
      worker.complete(
        cascade.id,
        cascadeClaim.attempt,
        { cascade: true },
        rejectWorkerId,
      ),
    ).resolves.toBe(true);
    await expect(scheduler.reconcileExecution(executionId)).resolves.toBe(
      WorkflowExecutionStatus.FAILED,
    );
    await expect(
      schedulerClient.taskExecution.findUniqueOrThrow({
        where: { id: failureNext.id },
        select: { status: true, result: true },
      }),
    ).resolves.toEqual({
      status: TaskExecutionStatus.COMPLETED,
      result: { handledRejection: true },
    });
  }, 30_000);

  it('serializes conflicting approval decisions, keeps first decision immutable, and blocks late decisions after cancellation', async () => {
    const clientA = trackClient(createClient());
    const clientB = trackClient(createClient());
    const fixture = await trackFixture(
      clientA,
      [
        { taskKey: 'gate', handlerKey: 'approval.gate', maxAttempts: 1 },
        { taskKey: 'next' },
      ],
      [
        {
          predecessor: 'gate',
          dependent: 'next',
          condition: DependencyCondition.SUCCESS,
        },
      ],
    );
    const ownerId = await createOwner(
      clientA,
      fixture.organizationId,
      'concurrent-approval-owner',
    );
    fixture.userIds.push(ownerId);
    const scheduler = createScheduler(clientA);
    await scheduler.initializeExecution(fixture.workflowExecutionId);
    const gate = await findTask(clientA, fixture, 'gate');
    const approval = await clientA.approvalRequest.findUniqueOrThrow({
      where: { taskExecutionId: gate.id },
      select: { id: true },
    });
    const approvalsA = createApprovalsService(clientA);
    const approvalsB = createApprovalsService(clientB);
    const results = await Promise.allSettled([
      approvalsA.approve(
        fixture.organizationId,
        fixture.workflowId,
        fixture.workflowExecutionId,
        approval.id,
        ownerId,
        { comment: 'approve wins' },
      ),
      approvalsB.reject(
        fixture.organizationId,
        fixture.workflowId,
        fixture.workflowExecutionId,
        approval.id,
        ownerId,
        { comment: 'reject races' },
      ),
    ]);
    const fulfilled = results.filter(
      (
        result,
      ): result is PromiseFulfilledResult<
        Awaited<ReturnType<ApprovalsService['approve']>>
      > => result.status === 'fulfilled',
    );
    const rejected = results.filter(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    );
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toBeInstanceOf(ConflictException);
    const finalApproval = await clientA.approvalRequest.findUniqueOrThrow({
      where: { id: approval.id },
      select: {
        status: true,
        decidedByUserId: true,
        decisionComment: true,
        decidedAt: true,
      },
    });
    expect(finalApproval.status).toBe(fulfilled[0].value.status);
    expect(finalApproval.decidedByUserId).toBe(ownerId);
    expect(finalApproval.decidedAt).toBeInstanceOf(Date);
    const finalTask = await findTask(clientA, fixture, 'gate');
    expect(finalTask.status).toBe(
      finalApproval.status === ApprovalStatus.APPROVED
        ? TaskExecutionStatus.COMPLETED
        : TaskExecutionStatus.FAILED,
    );
    await expect(
      clientA.workflowEvent.count({
        where: {
          workflowExecutionId: fixture.workflowExecutionId,
          eventType: { in: ['approval.approved', 'approval.rejected'] },
        },
      }),
    ).resolves.toBe(1);
    const repeated =
      finalApproval.status === ApprovalStatus.APPROVED
        ? await approvalsA.approve(
            fixture.organizationId,
            fixture.workflowId,
            fixture.workflowExecutionId,
            approval.id,
            ownerId,
            { comment: 'repeat' },
          )
        : await approvalsA.reject(
            fixture.organizationId,
            fixture.workflowId,
            fixture.workflowExecutionId,
            approval.id,
            ownerId,
            { comment: 'repeat' },
          );
    expect(repeated.decisionComment).toBe(finalApproval.decisionComment);

    const cancelFixture = await trackFixture(
      clientA,
      [
        { taskKey: 'gate', handlerKey: 'approval.gate', maxAttempts: 1 },
        { taskKey: 'next' },
      ],
      [
        {
          predecessor: 'gate',
          dependent: 'next',
          condition: DependencyCondition.SUCCESS,
        },
      ],
    );
    const cancelOwner = await createOwner(
      clientA,
      cancelFixture.organizationId,
      'cancel-approval-owner',
    );
    cancelFixture.userIds.push(cancelOwner);
    await scheduler.initializeExecution(cancelFixture.workflowExecutionId);
    const cancelGate = await findTask(clientA, cancelFixture, 'gate');
    const pendingApproval = await clientA.approvalRequest.findUniqueOrThrow({
      where: { taskExecutionId: cancelGate.id },
      select: { id: true },
    });
    const executions = createExecutionsService(clientA);
    const cancelled = await executions.cancel(
      cancelFixture.organizationId,
      cancelFixture.workflowId,
      cancelFixture.workflowExecutionId,
      cancelOwner,
    );
    expect(cancelled.status).toBe(WorkflowExecutionStatus.CANCELLED);
    await expect(
      findTask(clientA, cancelFixture, 'gate'),
    ).resolves.toMatchObject({ status: TaskExecutionStatus.CANCELLED });
    await expect(
      findTask(clientA, cancelFixture, 'next'),
    ).resolves.toMatchObject({ status: TaskExecutionStatus.CANCELLED });
    await expect(
      approvalsA.approve(
        cancelFixture.organizationId,
        cancelFixture.workflowId,
        cancelFixture.workflowExecutionId,
        pendingApproval.id,
        cancelOwner,
        {},
      ),
    ).rejects.toMatchObject({ status: 409 });
  }, 30_000);
});

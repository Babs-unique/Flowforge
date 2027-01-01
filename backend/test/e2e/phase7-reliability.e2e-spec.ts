import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { PrismaPg } from '@prisma/adapter-pg';
import {
  PrismaClient,
  TaskAttemptStatus,
  TaskExecutionStatus,
  WorkflowExecutionStatus,
  WorkflowVersionStatus,
} from '../../src/generated/prisma/client.js';
import { DependencyService } from '../../src/dependency/services/dependency.service.js';
import type { PrismaService } from '../../src/prisma/services/prisma.service.js';
import { OutboxPublisherService } from '../../src/scheduler/outbox/outbox-publisher.service.js';
import { SchedulerService } from '../../src/scheduler/engine/scheduler.service.js';
import {
  NonRetryableTaskError,
  RetryableTaskError,
} from '../../src/worker/execution/task-execution.errors.js';
import { TaskExecutionService } from '../../src/worker/execution/task-execution.service.js';

interface Fixture {
  organizationId: string;
  workflowExecutionId: string;
  taskDefinitionIds: string[];
  taskKeys: Record<string, string>;
}

interface TaskSeed {
  taskKey: string;
  maxAttempts?: number;
  retryInitialDelaySeconds?: number;
  retryMaxDelaySeconds?: number;
  retryBackoffMultiplier?: number;
  retryJitterRatio?: number;
}

interface DependencySeed {
  predecessor: string;
  dependent: string;
}

function createClient(): PrismaClient {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error('DATABASE_URL is required for reliability e2e tests');
  }
  return new PrismaClient({
    adapter: new PrismaPg({ connectionString }),
  });
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function createScheduler(client: PrismaClient): SchedulerService {
  const prisma = client as unknown as PrismaService;
  return new SchedulerService(prisma, new DependencyService(prisma));
}

function createWorkerService(
  client: PrismaClient,
  leaseDurationMs = 30_000,
): TaskExecutionService {
  const config = {
    get: (key: string, fallback: number) =>
      key === 'WORKER_LEASE_DURATION_MS' ? leaseDurationMs : fallback,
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

function createInterruptibleClient(client: PrismaClient): {
  prisma: PrismaService;
  failNextTransactions: (count?: number) => void;
} {
  let failuresRemaining = 0;
  const prisma = new Proxy(client, {
    get(target, property) {
      if (property === '$transaction') {
        return async (...args: unknown[]) => {
          if (failuresRemaining > 0) {
            failuresRemaining -= 1;
            throw new Error(
              'connect ECONNREFUSED postgresql://flowforge:supersecret@localhost:5432/flowforge',
            );
          }
          return (target.$transaction as (...inner: unknown[]) => unknown)(
            ...args,
          );
        };
      }
      const value: unknown = Reflect.get(target, property);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as unknown as PrismaService;
  return {
    prisma,
    failNextTransactions(count = 1) {
      failuresRemaining += count;
    },
  };
}

async function createFixture(
  client: PrismaClient,
  tasks: TaskSeed[] = [
    {
      taskKey: 'reliable-task',
      maxAttempts: 3,
      retryInitialDelaySeconds: 5,
      retryMaxDelaySeconds: 60,
      retryBackoffMultiplier: 2,
      retryJitterRatio: 0,
    },
  ],
  dependencies: DependencySeed[] = [],
): Promise<Fixture> {
  const suffix = randomUUID();
  const organization = await client.organization.create({
    data: {
      name: `Phase 7 Reliability ${suffix}`,
      slug: `phase7-reliability-${suffix}`,
    },
  });
  const workflow = await client.workflow.create({
    data: {
      organizationId: organization.id,
      name: 'Reliable workflow',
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
        handlerKey: `test.${task.taskKey}`,
        configuration: {},
        maxAttempts: task.maxAttempts ?? 3,
        retryInitialDelaySeconds: task.retryInitialDelaySeconds ?? 5,
        retryMaxDelaySeconds: task.retryMaxDelaySeconds ?? 60,
        retryBackoffMultiplier: task.retryBackoffMultiplier ?? 2,
        retryJitterRatio: task.retryJitterRatio ?? 0,
      },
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
    organizationId: organization.id,
    workflowExecutionId: execution.id,
    taskDefinitionIds,
    taskKeys,
  };
}

async function cleanupFixture(
  client: PrismaClient,
  fixture: Fixture,
  workerIds: string[],
): Promise<void> {
  const taskExecutions = await client.taskExecution.findMany({
    where: { workflowExecutionId: fixture.workflowExecutionId },
    select: { id: true },
  });
  const taskExecutionIds = taskExecutions.map(({ id }) => id);
  const aggregateIds = [fixture.workflowExecutionId, ...taskExecutionIds];
  await client.$transaction(async (transaction) => {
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
    await transaction.organization.deleteMany({
      where: { id: fixture.organizationId },
    });
    if (workerIds.length > 0) {
      await transaction.worker.deleteMany({
        where: { workerId: { in: workerIds } },
      });
    }
  });
}

describe('Phase 7 retries, recovery, idempotency, and outage handling', () => {
  const clients: PrismaClient[] = [];
  const fixtures: Fixture[] = [];
  const workerIds: string[] = [];

  function trackClient(client: PrismaClient): PrismaClient {
    clients.push(client);
    return client;
  }

  async function trackFixture(
    client: PrismaClient,
    ...args: Parameters<typeof createFixture> extends [
      PrismaClient,
      ...infer Rest,
    ]
      ? Rest
      : never
  ): Promise<Fixture> {
    const fixture = await createFixture(client, ...args);
    fixtures.push(fixture);
    return fixture;
  }

  async function prepareQueuedTask(
    client: PrismaClient,
    fixture: Fixture,
    taskKey = 'reliable-task',
  ): Promise<string> {
    const scheduler = createScheduler(client);
    await scheduler.initializeExecution(fixture.workflowExecutionId);
    await scheduler.reconcileExecution(fixture.workflowExecutionId);
    const task = await client.taskExecution.findFirstOrThrow({
      where: {
        workflowExecutionId: fixture.workflowExecutionId,
        taskDefinitionId: fixture.taskKeys[taskKey],
      },
      select: { id: true, status: true },
    });
    expect(task.status).toBe(TaskExecutionStatus.QUEUED);
    return task.id;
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

  afterEach(async () => {
    if (fixtures.length === 0) return;
    const cleanupClient = clients[0];
    if (!cleanupClient) return;
    for (const fixture of fixtures.splice(0)) {
      await cleanupFixture(cleanupClient, fixture, workerIds.splice(0));
    }
  });

  afterAll(async () => {
    await Promise.all(clients.map((client) => client.$disconnect()));
  });

  it('applies exponential backoff, delays eligibility, and creates a new attempt for each retry', async () => {
    const clientA = trackClient(createClient());
    const clientB = trackClient(createClient());
    const fixture = await trackFixture(clientA, [
      {
        taskKey: 'reliable-task',
        maxAttempts: 3,
        retryInitialDelaySeconds: 5,
        retryMaxDelaySeconds: 60,
        retryBackoffMultiplier: 2,
        retryJitterRatio: 0,
      },
    ]);
    const taskExecutionId = await prepareQueuedTask(clientA, fixture);
    const workerA = `phase7-backoff-a-${randomUUID()}`;
    const workerB = `phase7-backoff-b-${randomUUID()}`;
    const workerC = `phase7-backoff-c-${randomUUID()}`;
    workerIds.push(workerA, workerB, workerC);
    const serviceA = createWorkerService(clientA);
    const schedulerA = createScheduler(clientA);
    const schedulerB = createScheduler(clientB);

    const firstClaim = await serviceA.claim(taskExecutionId, workerA);
    if (!firstClaim.claimed) throw new Error('Expected first claim');

    await expect(
      serviceA.fail(
        taskExecutionId,
        firstClaim.attempt,
        new RetryableTaskError('temporary dependency outage', {
          code: 'TEMP_OUTAGE',
        }),
        workerA,
      ),
    ).resolves.toBe(true);

    const waiting = await clientA.taskExecution.findUniqueOrThrow({
      where: { id: taskExecutionId },
      select: {
        status: true,
        attemptCount: true,
        nextRetryAt: true,
        completedAt: true,
        error: true,
      },
    });
    expect(waiting.status).toBe(TaskExecutionStatus.RETRY_WAIT);
    expect(waiting.attemptCount).toBe(1);
    expect(waiting.completedAt).toBeNull();
    expect(waiting.error).toEqual({
      name: 'RetryableTaskError',
      message: 'temporary dependency outage',
      category: 'handler',
      retryable: true,
      code: 'TEMP_OUTAGE',
      attempt: 1,
      maxAttempts: 3,
    });
    const firstAttempt = await clientA.taskAttempt.findUniqueOrThrow({
      where: { id: firstClaim.attempt.id },
    });
    expect(waiting.nextRetryAt).toBeInstanceOf(Date);
    expect(firstAttempt.status).toBe(TaskAttemptStatus.FAILED);
    expect(firstAttempt.completedAt).toBeInstanceOf(Date);
    expect(
      waiting.nextRetryAt!.getTime() - firstAttempt.completedAt!.getTime(),
    ).toBe(5_000);
    await expect(
      clientA.workflowExecution.findUniqueOrThrow({
        where: { id: fixture.workflowExecutionId },
        select: { status: true, completedAt: true },
      }),
    ).resolves.toEqual({
      status: WorkflowExecutionStatus.RUNNING,
      completedAt: null,
    });

    // Before PostgreSQL time reaches nextRetryAt the scheduler leaves the task
    // waiting, and duplicate queue deliveries cannot claim it.
    const outboxBefore = await clientA.outbox.count({
      where: { aggregateId: taskExecutionId },
    });
    await expect(
      schedulerA.reconcileExecution(fixture.workflowExecutionId),
    ).resolves.toBe(WorkflowExecutionStatus.RUNNING);
    await expect(
      clientA.taskExecution.findUniqueOrThrow({
        where: { id: taskExecutionId },
        select: { status: true, attemptCount: true, nextRetryAt: true },
      }),
    ).resolves.toEqual({
      status: TaskExecutionStatus.RETRY_WAIT,
      attemptCount: 1,
      nextRetryAt: expect.any(Date),
    });
    await expect(serviceA.claim(taskExecutionId, workerB)).resolves.toEqual({
      claimed: false,
      reason: 'task-not-claimable',
    });
    await expect(
      clientA.outbox.count({ where: { aggregateId: taskExecutionId } }),
    ).resolves.toBe(outboxBefore);

    await makeRetryDue(clientA, taskExecutionId);
    await Promise.all([
      schedulerA.reconcileExecution(fixture.workflowExecutionId),
      schedulerB.reconcileExecution(fixture.workflowExecutionId),
    ]);
    await expect(
      clientA.taskExecution.findUniqueOrThrow({
        where: { id: taskExecutionId },
        select: { status: true, attemptCount: true, nextRetryAt: true },
      }),
    ).resolves.toEqual({
      status: TaskExecutionStatus.QUEUED,
      attemptCount: 1,
      nextRetryAt: null,
    });
    await expect(
      clientA.outbox.count({ where: { aggregateId: taskExecutionId } }),
    ).resolves.toBe(outboxBefore + 1);

    const secondClaim = await createWorkerService(clientB).claim(
      taskExecutionId,
      workerB,
    );
    if (!secondClaim.claimed) throw new Error('Expected second claim');
    expect(secondClaim.attempt.attemptNumber).toBe(2);
    expect(secondClaim.lease.fencingToken).toBe(2n);
    await expect(
      serviceA.complete(
        taskExecutionId,
        firstClaim.attempt,
        { stale: true },
        workerA,
      ),
    ).resolves.toBe(false);

    await expect(
      createWorkerService(clientB).fail(
        taskExecutionId,
        secondClaim.attempt,
        new RetryableTaskError('still unavailable'),
        workerB,
      ),
    ).resolves.toBe(true);
    const secondWaiting = await clientA.taskExecution.findUniqueOrThrow({
      where: { id: taskExecutionId },
      select: { status: true, nextRetryAt: true },
    });
    const secondAttempt = await clientA.taskAttempt.findUniqueOrThrow({
      where: { id: secondClaim.attempt.id },
      select: { completedAt: true },
    });
    expect(secondWaiting.status).toBe(TaskExecutionStatus.RETRY_WAIT);
    expect(
      secondWaiting.nextRetryAt!.getTime() -
        secondAttempt.completedAt!.getTime(),
    ).toBe(10_000);

    await makeRetryDue(clientA, taskExecutionId);
    await expect(
      schedulerA.reconcileExecution(fixture.workflowExecutionId),
    ).resolves.toBe(WorkflowExecutionStatus.RUNNING);
    const thirdClaim = await createWorkerService(clientA).claim(
      taskExecutionId,
      workerC,
    );
    if (!thirdClaim.claimed) throw new Error('Expected third claim');
    expect(thirdClaim.attempt.attemptNumber).toBe(3);
    expect(thirdClaim.lease.fencingToken).toBe(3n);

    await expect(
      createWorkerService(clientA).fail(
        taskExecutionId,
        thirdClaim.attempt,
        new RetryableTaskError('final failure'),
        workerC,
      ),
    ).resolves.toBe(true);
    await expect(
      clientA.taskExecution.findUniqueOrThrow({
        where: { id: taskExecutionId },
        select: {
          status: true,
          attemptCount: true,
          nextRetryAt: true,
          error: true,
        },
      }),
    ).resolves.toEqual({
      status: TaskExecutionStatus.FAILED,
      attemptCount: 3,
      nextRetryAt: null,
      error: {
        name: 'RetryableTaskError',
        message: 'final failure',
        category: 'handler',
        retryable: true,
        code: 'TASK_HANDLER_ERROR',
        attempt: 3,
        maxAttempts: 3,
        retryExhausted: true,
      },
    });
    await expect(
      schedulerA.reconcileExecution(fixture.workflowExecutionId),
    ).resolves.toBe(WorkflowExecutionStatus.FAILED);
    const outboxAfterExhaustion = await clientA.outbox.count({
      where: { aggregateId: taskExecutionId },
    });
    await schedulerA.reconcileExecution(fixture.workflowExecutionId);
    await expect(
      clientA.outbox.count({ where: { aggregateId: taskExecutionId } }),
    ).resolves.toBe(outboxAfterExhaustion);
    await expect(
      createWorkerService(clientA).claim(taskExecutionId, workerA),
    ).resolves.toEqual({ claimed: false, reason: 'task-not-claimable' });
    await expect(
      clientA.taskAttempt.findMany({
        where: { taskExecutionId },
        orderBy: { attemptNumber: 'asc' },
        select: { attemptNumber: true, status: true },
      }),
    ).resolves.toEqual([
      { attemptNumber: 1, status: TaskAttemptStatus.FAILED },
      { attemptNumber: 2, status: TaskAttemptStatus.FAILED },
      { attemptNumber: 3, status: TaskAttemptStatus.FAILED },
    ]);
  }, 30_000);

  it('recovers a crashed worker into a timed-out attempt, retries with backoff, and fails when attempts are exhausted', async () => {
    const clientA = trackClient(createClient());
    const clientB = trackClient(createClient());
    const fixture = await trackFixture(clientA, [
      {
        taskKey: 'reliable-task',
        maxAttempts: 2,
        retryInitialDelaySeconds: 5,
        retryMaxDelaySeconds: 60,
        retryBackoffMultiplier: 2,
        retryJitterRatio: 0,
      },
    ]);
    const taskExecutionId = await prepareQueuedTask(clientA, fixture);
    const crashedWorker = `phase7-crashed-${randomUUID()}`;
    const secondWorker = `phase7-second-${randomUUID()}`;
    workerIds.push(crashedWorker, secondWorker);
    const crashedService = createWorkerService(clientA);
    const firstClaim = await crashedService.claim(
      taskExecutionId,
      crashedWorker,
    );
    if (!firstClaim.claimed) throw new Error('Expected crashed claim');
    await expireLease(clientA, taskExecutionId);

    const schedulerA = createScheduler(clientA);
    const schedulerB = createScheduler(clientB);
    const outboxBefore = await clientA.outbox.count({
      where: { aggregateId: taskExecutionId },
    });
    await Promise.all([
      schedulerA.reconcileExecution(fixture.workflowExecutionId),
      schedulerB.reconcileExecution(fixture.workflowExecutionId),
    ]);

    const firstRecovery = await clientA.taskExecution.findUniqueOrThrow({
      where: { id: taskExecutionId },
      select: {
        status: true,
        attemptCount: true,
        nextRetryAt: true,
        error: true,
      },
    });
    expect(firstRecovery.status).toBe(TaskExecutionStatus.RETRY_WAIT);
    expect(firstRecovery.attemptCount).toBe(1);
    expect(firstRecovery.nextRetryAt).toBeInstanceOf(Date);
    expect(firstRecovery.error).toEqual({
      name: 'TaskLeaseExpiredError',
      message: `Task lease expired for worker ${crashedWorker}`,
      category: 'timeout',
      retryable: true,
      code: 'TASK_LEASE_EXPIRED',
      attempt: 1,
      maxAttempts: 2,
    });
    await expect(
      clientA.taskAttempt.findUniqueOrThrow({
        where: { id: firstClaim.attempt.id },
        select: { status: true, error: true },
      }),
    ).resolves.toEqual({
      status: TaskAttemptStatus.TIMED_OUT,
      error: {
        name: 'TaskLeaseExpiredError',
        message: `Task lease expired for worker ${crashedWorker}`,
        category: 'timeout',
        retryable: true,
        code: 'TASK_LEASE_EXPIRED',
        attempt: 1,
        maxAttempts: 2,
      },
    });
    await expect(
      clientA.outbox.count({ where: { aggregateId: taskExecutionId } }),
    ).resolves.toBe(outboxBefore);
    await expect(
      crashedService.complete(
        taskExecutionId,
        firstClaim.attempt,
        { stale: true },
        crashedWorker,
      ),
    ).resolves.toBe(false);

    await makeRetryDue(clientA, taskExecutionId);
    await expect(
      schedulerA.reconcileExecution(fixture.workflowExecutionId),
    ).resolves.toBe(WorkflowExecutionStatus.RUNNING);
    const secondClaim = await createWorkerService(clientB).claim(
      taskExecutionId,
      secondWorker,
    );
    if (!secondClaim.claimed) throw new Error('Expected retry claim');
    expect(secondClaim.attempt.attemptNumber).toBe(2);
    expect(secondClaim.lease.fencingToken).toBe(2n);

    await expireLease(clientB, taskExecutionId);
    await Promise.all([
      schedulerA.reconcileExecution(fixture.workflowExecutionId),
      schedulerB.reconcileExecution(fixture.workflowExecutionId),
    ]);
    await expect(
      clientA.taskExecution.findUniqueOrThrow({
        where: { id: taskExecutionId },
        select: {
          status: true,
          attemptCount: true,
          nextRetryAt: true,
          completedAt: true,
          error: true,
        },
      }),
    ).resolves.toEqual({
      status: TaskExecutionStatus.FAILED,
      attemptCount: 2,
      nextRetryAt: null,
      completedAt: expect.any(Date),
      error: {
        name: 'TaskLeaseExpiredError',
        message: `Task lease expired for worker ${secondWorker}`,
        category: 'timeout',
        retryable: true,
        code: 'TASK_LEASE_EXPIRED',
        attempt: 2,
        maxAttempts: 2,
        retryExhausted: true,
      },
    });
    await expect(
      clientA.workflowExecution.findUniqueOrThrow({
        where: { id: fixture.workflowExecutionId },
        select: { status: true },
      }),
    ).resolves.toEqual({ status: WorkflowExecutionStatus.FAILED });
    await expect(
      clientA.taskAttempt.findMany({
        where: { taskExecutionId },
        orderBy: { attemptNumber: 'asc' },
        select: { attemptNumber: true, status: true },
      }),
    ).resolves.toEqual([
      { attemptNumber: 1, status: TaskAttemptStatus.TIMED_OUT },
      { attemptNumber: 2, status: TaskAttemptStatus.TIMED_OUT },
    ]);
    const outboxAfterFailure = await clientA.outbox.count({
      where: { aggregateId: taskExecutionId },
    });
    await schedulerA.reconcileExecution(fixture.workflowExecutionId);
    await expect(
      clientA.outbox.count({ where: { aggregateId: taskExecutionId } }),
    ).resolves.toBe(outboxAfterFailure);
    await expect(
      createWorkerService(clientA).claim(taskExecutionId, crashedWorker),
    ).resolves.toEqual({ claimed: false, reason: 'task-not-claimable' });
  }, 30_000);

  it('keeps a valid renewed lease during a recovery race while rejecting expired renewals', async () => {
    const workerClient = trackClient(createClient());
    const schedulerClient = trackClient(createClient());
    const fixture = await trackFixture(workerClient);
    const taskExecutionId = await prepareQueuedTask(workerClient, fixture);
    const workerId = `phase7-renew-race-${randomUUID()}`;
    workerIds.push(workerId);
    const service = createWorkerService(workerClient, 30_000);
    const scheduler = createScheduler(schedulerClient);
    const claim = await service.claim(taskExecutionId, workerId);
    if (!claim.claimed) throw new Error('Expected initial claim');

    const [renewed, status] = await Promise.all([
      service.heartbeat(taskExecutionId, claim.attempt, workerId),
      scheduler.reconcileExecution(fixture.workflowExecutionId),
    ]);
    expect(renewed).toBe(true);
    expect(status).toBe(WorkflowExecutionStatus.RUNNING);
    await expect(
      workerClient.taskExecution.findUniqueOrThrow({
        where: { id: taskExecutionId },
        select: { status: true, attemptCount: true },
      }),
    ).resolves.toEqual({
      status: TaskExecutionStatus.RUNNING,
      attemptCount: 1,
    });
    const lease = await workerClient.executionLease.findUniqueOrThrow({
      where: { taskExecutionId },
    });
    expect(lease.workerId).toBe(workerId);
    expect(lease.renewedAt).toBeInstanceOf(Date);
    expect(lease.expiresAt.getTime()).toBeGreaterThan(Date.now());
    expect(lease.fencingToken).toBe(1n);

    await expireLease(workerClient, taskExecutionId);
    const [expiredRenewal, recoveryStatus] = await Promise.all([
      service.heartbeat(taskExecutionId, claim.attempt, workerId),
      scheduler.reconcileExecution(fixture.workflowExecutionId),
    ]);
    expect(expiredRenewal).toBe(false);
    expect(recoveryStatus).toBe(WorkflowExecutionStatus.RUNNING);
    await expect(
      workerClient.taskExecution.findUniqueOrThrow({
        where: { id: taskExecutionId },
        select: { status: true, attemptCount: true },
      }),
    ).resolves.toEqual({
      status: TaskExecutionStatus.RETRY_WAIT,
      attemptCount: 1,
    });
    await expect(
      service.complete(
        taskExecutionId,
        claim.attempt,
        { staleAfterRecovery: true },
        workerId,
      ),
    ).resolves.toBe(false);
  }, 30_000);

  it('accepts only one duplicate delivery and one terminal completion without duplicate attempts', async () => {
    const clientA = trackClient(createClient());
    const clientB = trackClient(createClient());
    const clientC = trackClient(createClient());
    const fixture = await trackFixture(clientA);
    const taskExecutionId = await prepareQueuedTask(clientA, fixture);
    const workerA = `phase7-dup-a-${randomUUID()}`;
    const workerB = `phase7-dup-b-${randomUUID()}`;
    workerIds.push(workerA, workerB);
    const serviceA = createWorkerService(clientA);
    const serviceB = createWorkerService(clientB);
    const serviceC = createWorkerService(clientC);

    const claims = await Promise.all([
      serviceA.claim(taskExecutionId, workerA),
      serviceB.claim(taskExecutionId, workerB),
    ]);
    const winnerIndex = claims.findIndex((claim) => claim.claimed);
    expect(winnerIndex).toBeGreaterThanOrEqual(0);
    expect(claims.filter((claim) => claim.claimed)).toHaveLength(1);
    expect(claims[1 - winnerIndex]).toEqual({
      claimed: false,
      reason: 'task-not-claimable',
    });
    const winner = claims[winnerIndex];
    if (!winner.claimed) throw new Error('Expected one claim');
    const winnerWorker = winnerIndex === 0 ? workerA : workerB;

    const completions = await Promise.all([
      serviceA.complete(
        taskExecutionId,
        winner.attempt,
        { result: 'first' },
        winnerWorker,
      ),
      serviceC.complete(
        taskExecutionId,
        winner.attempt,
        { result: 'duplicate' },
        winnerWorker,
      ),
    ]);
    expect(completions.filter(Boolean)).toHaveLength(1);
    await expect(
      clientA.taskExecution.findUniqueOrThrow({
        where: { id: taskExecutionId },
        select: { status: true, attemptCount: true, result: true },
      }),
    ).resolves.toEqual({
      status: TaskExecutionStatus.COMPLETED,
      attemptCount: 1,
      result: completions[0] ? { result: 'first' } : { result: 'duplicate' },
    });
    await expect(
      clientA.taskAttempt.count({ where: { taskExecutionId } }),
    ).resolves.toBe(1);
    await expect(serviceC.claim(taskExecutionId, workerB)).resolves.toEqual({
      claimed: false,
      reason: 'task-not-claimable',
    });
    await expect(
      clientA.taskAttempt.count({ where: { taskExecutionId } }),
    ).resolves.toBe(1);
  }, 30_000);

  it('records Redis publication failure safely, retries due outbox rows, and keeps a stable job id across duplicate publication', async () => {
    const client = trackClient(createClient());
    const fixture = await trackFixture(client);
    const taskExecutionId = await prepareQueuedTask(client, fixture);
    const outbox = await client.outbox.findFirstOrThrow({
      where: { aggregateId: taskExecutionId },
      select: { id: true, status: true, attempts: true },
    });
    const now = new Date();
    const queue = {
      add: vi
        .fn()
        .mockRejectedValueOnce(
          new Error(
            'Redis unavailable at redis://user:supersecret@localhost:6379 password=hunter2',
          ),
        )
        .mockResolvedValue({}),
    };
    const publisher = createPublisher(client, queue);

    await expect(publisher.publishBatch(now)).resolves.toEqual({
      published: 0,
      failed: 1,
    });
    const failed = await client.outbox.findUniqueOrThrow({
      where: { id: outbox.id },
      select: {
        status: true,
        attempts: true,
        lastError: true,
        nextAttemptAt: true,
        lockedAt: true,
      },
    });
    expect(failed.status).toBe('FAILED');
    expect(failed.attempts).toBe(1);
    expect(failed.lockedAt).toBeNull();
    expect(failed.nextAttemptAt!.getTime()).toBeGreaterThan(now.getTime());
    expect(failed.lastError).toContain('Redis unavailable');
    expect(failed.lastError).not.toContain('supersecret');
    expect(failed.lastError).not.toContain('hunter2');
    expect(failed.lastError!.length).toBeLessThanOrEqual(1000);
    await expect(
      client.taskExecution.findUniqueOrThrow({
        where: { id: taskExecutionId },
        select: { status: true },
      }),
    ).resolves.toEqual({ status: TaskExecutionStatus.QUEUED });

    // The retry delay prevents an immediate republish.
    await expect(publisher.publishBatch(now)).resolves.toEqual({
      published: 0,
      failed: 0,
    });
    expect(queue.add).toHaveBeenCalledTimes(1);

    const retryAt = new Date(failed.nextAttemptAt!.getTime() + 1_000);
    await expect(publisher.publishBatch(retryAt)).resolves.toEqual({
      published: 1,
      failed: 0,
    });
    expect(queue.add).toHaveBeenLastCalledWith(
      'execute-task',
      { taskExecutionId, workflowExecutionId: fixture.workflowExecutionId },
      { jobId: outbox.id },
    );
    await expect(
      client.outbox.findUniqueOrThrow({
        where: { id: outbox.id },
        select: {
          status: true,
          attempts: true,
          lastError: true,
          nextAttemptAt: true,
          publishedAt: true,
        },
      }),
    ).resolves.toEqual({
      status: 'PUBLISHED',
      attempts: 2,
      lastError: null,
      nextAttemptAt: null,
      publishedAt: expect.any(Date),
    });

    // Simulate a publisher crash after enqueueing but before acknowledging:
    // the row is reclaimed with the same stable job id.
    await client.$executeRaw`
      UPDATE "Outbox"
      SET
        "status" = 'PROCESSING',
        "lockedAt" = statement_timestamp() - INTERVAL '10 minutes',
        "publishedAt" = NULL,
        "attempts" = 2
      WHERE "id" = ${outbox.id}::uuid
    `;
    const recoveryQueue = { add: vi.fn().mockResolvedValue({}) };
    const recoveryPublisher = createPublisher(client, recoveryQueue);
    await expect(recoveryPublisher.publishBatch(new Date())).resolves.toEqual({
      published: 1,
      failed: 0,
    });
    expect(recoveryQueue.add).toHaveBeenCalledWith(
      'execute-task',
      { taskExecutionId, workflowExecutionId: fixture.workflowExecutionId },
      { jobId: outbox.id },
    );
    await expect(
      client.outbox.findUniqueOrThrow({
        where: { id: outbox.id },
        select: { status: true, attempts: true, lockedAt: true },
      }),
    ).resolves.toEqual({
      status: 'PUBLISHED',
      attempts: 3,
      lockedAt: null,
    });
  }, 30_000);

  it('does not acknowledge persistence during a PostgreSQL interruption and recovers after connectivity returns', async () => {
    const client = trackClient(createClient());
    const fixture = await trackFixture(client);
    const taskExecutionId = await prepareQueuedTask(client, fixture);
    const workerA = `phase7-db-a-${randomUUID()}`;
    const workerB = `phase7-db-b-${randomUUID()}`;
    workerIds.push(workerA, workerB);
    const service = createWorkerService(client);
    const claim = await service.claim(taskExecutionId, workerA);
    if (!claim.claimed) throw new Error('Expected initial claim');

    const interruptible = createInterruptibleClient(client);
    const interruptedService = createWorkerService(
      interruptible.prisma as unknown as PrismaClient,
    );
    interruptible.failNextTransactions(1);
    await expect(
      interruptedService.complete(
        taskExecutionId,
        claim.attempt,
        { unacknowledged: true },
        workerA,
      ),
    ).rejects.toThrow('ECONNREFUSED');
    await expect(
      client.taskExecution.findUniqueOrThrow({
        where: { id: taskExecutionId },
        select: { status: true, attemptCount: true, result: true },
      }),
    ).resolves.toEqual({
      status: TaskExecutionStatus.RUNNING,
      attemptCount: 1,
      result: null,
    });
    await expect(
      client.taskAttempt.findUniqueOrThrow({
        where: { id: claim.attempt.id },
        select: { status: true, result: true },
      }),
    ).resolves.toEqual({ status: TaskAttemptStatus.RUNNING, result: null });

    interruptible.failNextTransactions(1);
    await expect(
      interruptedService.heartbeat(taskExecutionId, claim.attempt, workerA),
    ).rejects.toThrow('ECONNREFUSED');
    await expect(
      service.complete(
        taskExecutionId,
        claim.attempt,
        { persistedAfterRecovery: true },
        workerA,
      ),
    ).resolves.toBe(true);
  }, 30_000);

  it('rolls back a partial completion transaction when the attempt write fails mid-flight', async () => {
    const client = trackClient(createClient());
    const fixture = await trackFixture(client);
    const taskExecutionId = await prepareQueuedTask(client, fixture);
    const workerId = `phase7-rollback-${randomUUID()}`;
    workerIds.push(workerId);
    const service = createWorkerService(client);
    const claim = await service.claim(taskExecutionId, workerId);
    if (!claim.claimed) throw new Error('Expected initial claim');

    // Change the attempt row behind the service so the task update succeeds
    // inside the transaction while the guarded attempt update matches no row.
    await client.$executeRaw`
      UPDATE "TaskAttempt"
      SET "status" = 'FAILED'
      WHERE "id" = ${claim.attempt.id}::uuid
    `;
    await expect(
      service.complete(
        taskExecutionId,
        claim.attempt,
        { shouldRollBack: true },
        workerId,
      ),
    ).resolves.toBe(false);
    await expect(
      client.taskExecution.findUniqueOrThrow({
        where: { id: taskExecutionId },
        select: { status: true, attemptCount: true, result: true },
      }),
    ).resolves.toEqual({
      status: TaskExecutionStatus.RUNNING,
      attemptCount: 1,
      result: null,
    });
    await expect(
      client.taskAttempt.findUniqueOrThrow({
        where: { id: claim.attempt.id },
        select: { status: true, result: true },
      }),
    ).resolves.toEqual({ status: TaskAttemptStatus.FAILED, result: null });

    await client.$executeRaw`
      UPDATE "TaskAttempt"
      SET "status" = 'RUNNING'
      WHERE "id" = ${claim.attempt.id}::uuid
    `;
    await expect(
      service.complete(
        taskExecutionId,
        claim.attempt,
        { persistedAfterRollback: true },
        workerId,
      ),
    ).resolves.toBe(true);
  }, 30_000);

  it('renews ownership after transient PostgreSQL failures only when the lease is still valid, and scheduler recovery resumes work', async () => {
    const client = trackClient(createClient());
    const fixture = await trackFixture(client);
    const taskExecutionId = await prepareQueuedTask(client, fixture);
    const workerA = `phase7-transient-a-${randomUUID()}`;
    const workerB = `phase7-transient-b-${randomUUID()}`;
    workerIds.push(workerA, workerB);
    const service = createWorkerService(client);
    const claim = await service.claim(taskExecutionId, workerA);
    if (!claim.claimed) throw new Error('Expected initial claim');

    const interruptible = createInterruptibleClient(client);
    const interruptedService = createWorkerService(
      interruptible.prisma as unknown as PrismaClient,
    );
    interruptible.failNextTransactions(1);
    await expect(
      interruptedService.heartbeat(taskExecutionId, claim.attempt, workerA),
    ).rejects.toThrow('ECONNREFUSED');

    // A failed heartbeat did not extend the lease, so a worker that loses its
    // heartbeat loop must not keep ownership once the lease expires.
    await expireLease(client, taskExecutionId);
    const scheduler = createScheduler(client);
    await expect(
      scheduler.reconcileExecution(fixture.workflowExecutionId),
    ).resolves.toBe(WorkflowExecutionStatus.RUNNING);
    await expect(
      client.taskExecution.findUniqueOrThrow({
        where: { id: taskExecutionId },
        select: { status: true, attemptCount: true },
      }),
    ).resolves.toEqual({
      status: TaskExecutionStatus.RETRY_WAIT,
      attemptCount: 1,
    });
    await expect(
      service.complete(taskExecutionId, claim.attempt, { late: true }, workerA),
    ).resolves.toBe(false);
    await expect(
      service.heartbeat(taskExecutionId, claim.attempt, workerA),
    ).resolves.toBe(false);

    await makeRetryDue(client, taskExecutionId);
    await expect(
      scheduler.reconcileExecution(fixture.workflowExecutionId),
    ).resolves.toBe(WorkflowExecutionStatus.RUNNING);
    const replacement = await service.claim(taskExecutionId, workerB);
    if (!replacement.claimed) throw new Error('Expected recovery claim');
    // Connectivity has returned: a normal transaction can renew and complete.
    await expect(
      service.heartbeat(taskExecutionId, replacement.attempt, workerB),
    ).resolves.toBe(true);
    await expect(
      service.complete(
        taskExecutionId,
        replacement.attempt,
        { recovered: true },
        workerB,
      ),
    ).resolves.toBe(true);
  }, 30_000);

  it('keeps the workflow running during retry wait, fails it on permanent failure, skips dependents, and retains independent completed results', async () => {
    const clientA = trackClient(createClient());
    const clientB = trackClient(createClient());
    const lockClient = trackClient(createClient());
    const fixture = await trackFixture(
      clientA,
      [
        {
          taskKey: 'predecessor',
          maxAttempts: 2,
          retryInitialDelaySeconds: 5,
          retryMaxDelaySeconds: 60,
          retryBackoffMultiplier: 2,
          retryJitterRatio: 0,
        },
        {
          taskKey: 'dependent',
          maxAttempts: 1,
        },
        {
          taskKey: 'independent',
          maxAttempts: 1,
        },
      ],
      [{ predecessor: 'predecessor', dependent: 'dependent' }],
    );
    const schedulerA = createScheduler(clientA);
    const schedulerB = createScheduler(clientB);
    await schedulerA.initializeExecution(fixture.workflowExecutionId);
    await schedulerA.reconcileExecution(fixture.workflowExecutionId);

    const tasks = await clientA.taskExecution.findMany({
      where: { workflowExecutionId: fixture.workflowExecutionId },
      select: { id: true, taskDefinitionId: true, status: true },
    });
    const predecessor = tasks.find(
      (task) => task.taskDefinitionId === fixture.taskKeys.predecessor,
    );
    const dependent = tasks.find(
      (task) => task.taskDefinitionId === fixture.taskKeys.dependent,
    );
    const independent = tasks.find(
      (task) => task.taskDefinitionId === fixture.taskKeys.independent,
    );
    if (!predecessor || !dependent || !independent) {
      throw new Error('Expected all workflow task executions');
    }
    expect(predecessor.status).toBe(TaskExecutionStatus.QUEUED);
    expect(independent.status).toBe(TaskExecutionStatus.QUEUED);
    expect(dependent.status).toBe(TaskExecutionStatus.BLOCKED);

    const predecessorWorker = `phase7-pred-${randomUUID()}`;
    const independentWorker = `phase7-ind-${randomUUID()}`;
    workerIds.push(predecessorWorker, independentWorker);
    const service = createWorkerService(clientA);
    const predecessorClaim = await service.claim(
      predecessor.id,
      predecessorWorker,
    );
    const independentClaim = await service.claim(
      independent.id,
      independentWorker,
    );
    if (!predecessorClaim.claimed || !independentClaim.claimed) {
      throw new Error('Expected both ready tasks to be claimable');
    }
    await expect(
      service.complete(
        independent.id,
        independentClaim.attempt,
        { independent: 'result' },
        independentWorker,
      ),
    ).resolves.toBe(true);

    await expect(
      service.fail(
        predecessor.id,
        predecessorClaim.attempt,
        new RetryableTaskError('temporary failure'),
        predecessorWorker,
      ),
    ).resolves.toBe(true);
    await expect(
      clientA.taskExecution.findUniqueOrThrow({
        where: { id: predecessor.id },
        select: { status: true, attemptCount: true },
      }),
    ).resolves.toEqual({
      status: TaskExecutionStatus.RETRY_WAIT,
      attemptCount: 1,
    });
    const outboxBefore = await clientA.outbox.count({
      where: { aggregateId: { in: [predecessor.id, dependent.id] } },
    });
    await expect(
      schedulerA.reconcileExecution(fixture.workflowExecutionId),
    ).resolves.toBe(WorkflowExecutionStatus.RUNNING);
    await expect(
      clientA.workflowExecution.findUniqueOrThrow({
        where: { id: fixture.workflowExecutionId },
        select: { status: true, completedAt: true },
      }),
    ).resolves.toEqual({
      status: WorkflowExecutionStatus.RUNNING,
      completedAt: null,
    });
    await expect(
      clientA.taskExecution.findUniqueOrThrow({
        where: { id: dependent.id },
        select: { status: true },
      }),
    ).resolves.toEqual({ status: TaskExecutionStatus.BLOCKED });
    await expect(
      clientA.outbox.count({
        where: { aggregateId: { in: [predecessor.id, dependent.id] } },
      }),
    ).resolves.toBe(outboxBefore);

    await makeRetryDue(clientA, predecessor.id);
    await expect(
      schedulerA.reconcileExecution(fixture.workflowExecutionId),
    ).resolves.toBe(WorkflowExecutionStatus.RUNNING);
    const secondClaim = await service.claim(predecessor.id, predecessorWorker);
    if (!secondClaim.claimed) throw new Error('Expected retry claim');
    expect(secondClaim.attempt.attemptNumber).toBe(2);
    await expect(
      service.fail(
        predecessor.id,
        secondClaim.attempt,
        new NonRetryableTaskError('permanent failure'),
        predecessorWorker,
      ),
    ).resolves.toBe(true);
    await expect(
      clientA.taskExecution.findUniqueOrThrow({
        where: { id: predecessor.id },
        select: { status: true, error: true },
      }),
    ).resolves.toEqual({
      status: TaskExecutionStatus.FAILED,
      error: {
        name: 'NonRetryableTaskError',
        message: 'permanent failure',
        category: 'handler',
        retryable: false,
        code: 'TASK_HANDLER_ERROR',
        attempt: 2,
        maxAttempts: 2,
      },
    });

    // Concurrent reconciliation must converge to FAILED without dispatching
    // the unsatisfied dependent task and without altering completed results.
    // Phase 8 finalizes the SUCCESS-only dependent as SKIPPED once its
    // predecessor is terminally FAILED.
    const lockAcquired = deferred();
    const releaseLock = deferred();
    const lockHolder = lockClient
      .$transaction(async (transaction) => {
        await transaction.$queryRaw`
          SELECT "id"
          FROM "WorkflowExecution"
          WHERE "id" = ${fixture.workflowExecutionId}::uuid
          FOR UPDATE
        `;
        lockAcquired.resolve();
        await releaseLock.promise;
      })
      .catch(() => undefined);
    await lockAcquired.promise;
    try {
      await expect(
        schedulerA.reconcileExecution(fixture.workflowExecutionId),
      ).resolves.toBe(WorkflowExecutionStatus.RUNNING);
    } finally {
      releaseLock.resolve();
      await lockHolder;
    }

    await Promise.all([
      schedulerA.reconcileExecution(fixture.workflowExecutionId),
      schedulerB.reconcileExecution(fixture.workflowExecutionId),
    ]);
    await expect(
      clientA.workflowExecution.findUniqueOrThrow({
        where: { id: fixture.workflowExecutionId },
        select: { status: true, completedAt: true },
      }),
    ).resolves.toEqual({
      status: WorkflowExecutionStatus.FAILED,
      completedAt: expect.any(Date),
    });
    await expect(
      clientA.taskExecution.findUniqueOrThrow({
        where: { id: dependent.id },
        select: { status: true, result: true },
      }),
    ).resolves.toEqual({
      status: TaskExecutionStatus.SKIPPED,
      result: null,
    });
    await expect(
      clientA.taskAttempt.count({ where: { taskExecutionId: dependent.id } }),
    ).resolves.toBe(0);
    await expect(
      clientA.outbox.count({ where: { aggregateId: dependent.id } }),
    ).resolves.toBe(0);
    await expect(
      clientA.taskExecution.findUniqueOrThrow({
        where: { id: independent.id },
        select: { status: true, result: true },
      }),
    ).resolves.toEqual({
      status: TaskExecutionStatus.COMPLETED,
      result: { independent: 'result' },
    });
    const outboxAfterFailure = await clientA.outbox.count({
      where: { aggregateId: { in: [predecessor.id, dependent.id] } },
    });
    await schedulerA.reconcileExecution(fixture.workflowExecutionId);
    await expect(
      clientA.outbox.count({
        where: { aggregateId: { in: [predecessor.id, dependent.id] } },
      }),
    ).resolves.toBe(outboxAfterFailure);
  }, 30_000);
});

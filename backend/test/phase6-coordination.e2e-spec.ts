import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { PrismaPg } from '@prisma/adapter-pg';
import {
  PrismaClient,
  TaskAttemptStatus,
  TaskExecutionStatus,
  WorkflowExecutionStatus,
  WorkflowVersionStatus,
} from '../src/generated/prisma/client.js';
import { DependencyService } from '../src/dependency/dependency.service.js';
import type { PrismaService } from '../src/prisma/prisma.service.js';
import { OutboxPublisherService } from '../src/scheduler/outbox-publisher.service.js';
import { SchedulerService } from '../src/scheduler/scheduler.service.js';
import { TaskExecutionService } from '../src/worker/execution/task-execution.service.js';

interface Fixture {
  organizationId: string;
  workflowExecutionId: string;
  taskDefinitionId: string;
}

function createClient(): PrismaClient {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error('DATABASE_URL is required for coordination e2e tests');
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

async function createFixture(client: PrismaClient): Promise<Fixture> {
  const suffix = randomUUID();
  const organization = await client.organization.create({
    data: {
      name: `Phase 6 Coordination ${suffix}`,
      slug: `phase6-coordination-${suffix}`,
    },
  });
  const workflow = await client.workflow.create({
    data: {
      organizationId: organization.id,
      name: 'Coordinated workflow',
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
  const task = await client.taskDefinition.create({
    data: {
      workflowVersionId: version.id,
      taskKey: 'coordinated-task',
      name: 'Coordinated Task',
      handlerKey: 'test.coordinated',
      configuration: {},
    },
  });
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
    taskDefinitionId: task.id,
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

describe('Phase 6 PostgreSQL coordination and worker ownership', () => {
  const clients: PrismaClient[] = [];
  const fixtures: Fixture[] = [];
  const workerIds: string[] = [];

  function trackClient(client: PrismaClient): PrismaClient {
    clients.push(client);
    return client;
  }

  async function trackFixture(client: PrismaClient): Promise<Fixture> {
    const fixture = await createFixture(client);
    fixtures.push(fixture);
    return fixture;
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

  it('coordinates scheduler initialization with PostgreSQL row locks across independent clients', async () => {
    const clientA = trackClient(createClient());
    const clientB = trackClient(createClient());
    const lockClient = trackClient(createClient());
    const fixture = await trackFixture(clientA);
    const schedulerA = createScheduler(clientA);
    const schedulerB = createScheduler(clientB);

    const lockAcquired = deferred();
    const releaseLock = deferred();
    const lockHolder = lockClient.$transaction(async (transaction) => {
      await transaction.$queryRaw`
        SELECT "id"
        FROM "WorkflowExecution"
        WHERE "id" = ${fixture.workflowExecutionId}::uuid
        FOR UPDATE
      `;
      lockAcquired.resolve();
      await releaseLock.promise;
    });

    await lockAcquired.promise;
    try {
      await expect(
        schedulerA.initializeExecution(fixture.workflowExecutionId),
      ).resolves.toBe(false);
      await expect(
        schedulerB.initializeExecution(fixture.workflowExecutionId),
      ).resolves.toBe(false);
    } finally {
      releaseLock.resolve();
      await lockHolder;
    }

    await expect(
      clientA.workflowExecution.findUniqueOrThrow({
        where: { id: fixture.workflowExecutionId },
        select: { status: true },
      }),
    ).resolves.toEqual({ status: WorkflowExecutionStatus.PENDING });
    await expect(
      clientA.taskExecution.count({
        where: { workflowExecutionId: fixture.workflowExecutionId },
      }),
    ).resolves.toBe(0);

    const results = await Promise.all([
      schedulerA.initializeExecution(fixture.workflowExecutionId),
      schedulerB.initializeExecution(fixture.workflowExecutionId),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);

    const execution = await clientA.workflowExecution.findUniqueOrThrow({
      where: { id: fixture.workflowExecutionId },
      select: { status: true },
    });
    expect(execution.status).toBe(WorkflowExecutionStatus.RUNNING);
    const tasks = await clientA.taskExecution.findMany({
      where: { workflowExecutionId: fixture.workflowExecutionId },
      select: { status: true, taskDefinitionId: true },
    });
    expect(tasks).toEqual([
      {
        status: TaskExecutionStatus.READY,
        taskDefinitionId: fixture.taskDefinitionId,
      },
    ]);
  }, 30_000);

  it('skips locked reconciliation, recovers after a rolled-back lock owner, and prevents duplicate dispatch outbox rows', async () => {
    const clientA = trackClient(createClient());
    const clientB = trackClient(createClient());
    const lockClient = trackClient(createClient());
    const fixture = await trackFixture(clientA);
    const schedulerA = createScheduler(clientA);
    const schedulerB = createScheduler(clientB);
    await schedulerA.initializeExecution(fixture.workflowExecutionId);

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
        // A crashed process aborts its open transaction, releasing row locks.
        throw new Error('simulated scheduler process loss');
      })
      .catch((error: unknown) => {
        if (
          !(error instanceof Error) ||
          !error.message.includes('simulated scheduler process loss')
        ) {
          throw error;
        }
      });

    await lockAcquired.promise;
    try {
      await expect(
        schedulerA.reconcileExecution(fixture.workflowExecutionId),
      ).resolves.toBe(WorkflowExecutionStatus.RUNNING);
      await expect(
        clientA.taskExecution.findFirstOrThrow({
          where: { workflowExecutionId: fixture.workflowExecutionId },
          select: { status: true },
        }),
      ).resolves.toEqual({ status: TaskExecutionStatus.READY });
      await expect(
        clientA.outbox.count({
          where: { aggregateId: fixture.workflowExecutionId },
        }),
      ).resolves.toBe(0);
    } finally {
      releaseLock.resolve();
      await lockHolder;
    }

    await Promise.all([
      schedulerA.reconcileExecution(fixture.workflowExecutionId),
      schedulerB.reconcileExecution(fixture.workflowExecutionId),
    ]);
    const task = await clientA.taskExecution.findFirstOrThrow({
      where: { workflowExecutionId: fixture.workflowExecutionId },
      select: { id: true, status: true },
    });
    expect(task.status).toBe(TaskExecutionStatus.QUEUED);
    const outbox = await clientA.outbox.findMany({
      where: { aggregateId: task.id },
      select: { eventType: true, status: true, attempts: true },
    });
    expect(outbox).toEqual([
      {
        eventType: 'task.execution.dispatch',
        status: 'PENDING',
        attempts: 0,
      },
    ]);
  }, 30_000);

  it('establishes one PostgreSQL worker owner for competing claims and rejects duplicate deliveries', async () => {
    const clientA = trackClient(createClient());
    const clientB = trackClient(createClient());
    const fixture = await trackFixture(clientA);
    const scheduler = createScheduler(clientA);
    await scheduler.initializeExecution(fixture.workflowExecutionId);
    await scheduler.reconcileExecution(fixture.workflowExecutionId);
    const task = await clientA.taskExecution.findFirstOrThrow({
      where: { workflowExecutionId: fixture.workflowExecutionId },
      select: { id: true },
    });

    const workerA = `phase6-worker-a-${randomUUID()}`;
    const workerB = `phase6-worker-b-${randomUUID()}`;
    workerIds.push(workerA, workerB);
    const serviceA = new TaskExecutionService(
      clientA as unknown as PrismaService,
    );
    const serviceB = new TaskExecutionService(
      clientB as unknown as PrismaService,
    );

    const claims = await Promise.all([
      serviceA.claim(task.id, workerA),
      serviceB.claim(task.id, workerB),
    ]);
    const winnerIndex = claims.findIndex((claim) => claim.claimed);
    expect(winnerIndex).toBeGreaterThanOrEqual(0);
    expect(claims.filter((claim) => claim.claimed)).toHaveLength(1);
    expect(claims[1 - winnerIndex]).toEqual({
      claimed: false,
      reason: 'task-not-claimable',
    });
    const winner = claims[winnerIndex];
    if (!winner.claimed) throw new Error('Expected one successful claim');
    const winningWorkerId = winnerIndex === 0 ? workerA : workerB;
    const losingWorkerId = winnerIndex === 0 ? workerB : workerA;

    const leases = await clientA.executionLease.findMany({
      where: { taskExecutionId: task.id },
      select: { workerId: true, expiresAt: true, renewedAt: true },
    });
    expect(leases).toEqual([
      {
        workerId: winningWorkerId,
        expiresAt: null,
        renewedAt: null,
      },
    ]);
    await expect(
      clientA.taskAttempt.findMany({
        where: { taskExecutionId: task.id },
        select: { workerId: true, attemptNumber: true, status: true },
      }),
    ).resolves.toEqual([
      {
        workerId: winningWorkerId,
        attemptNumber: winner.attempt.attemptNumber,
        status: TaskAttemptStatus.RUNNING,
      },
    ]);
    await expect(
      clientA.worker.findMany({
        where: { workerId: { in: [workerA, workerB] } },
        select: { workerId: true },
      }),
    ).resolves.toEqual([{ workerId: winningWorkerId }]);

    const duplicateClaims = await Promise.all([
      serviceA.claim(task.id, workerA),
      serviceB.claim(task.id, workerB),
    ]);
    expect(duplicateClaims).toEqual([
      { claimed: false, reason: 'task-not-claimable' },
      { claimed: false, reason: 'task-not-claimable' },
    ]);
    await expect(
      clientA.executionLease.count({
        where: { taskExecutionId: task.id },
      }),
    ).resolves.toBe(1);
    await expect(
      clientA.taskAttempt.count({
        where: { taskExecutionId: task.id },
      }),
    ).resolves.toBe(1);

    const winningService = winnerIndex === 0 ? serviceA : serviceB;
    const losingService = winnerIndex === 0 ? serviceB : serviceA;
    const attemptReference = {
      id: winner.attempt.id,
      attemptNumber: winner.attempt.attemptNumber,
    };
    await expect(
      losingService.heartbeat(task.id, attemptReference, losingWorkerId),
    ).resolves.toBe(false);
    await expect(
      winningService.heartbeat(task.id, attemptReference, winningWorkerId),
    ).resolves.toBe(true);
    await expect(
      losingService.complete(
        task.id,
        attemptReference,
        { ok: true },
        losingWorkerId,
      ),
    ).resolves.toBe(false);
    await expect(
      losingService.fail(
        task.id,
        attemptReference,
        new Error('not the owner'),
        losingWorkerId,
      ),
    ).resolves.toBe(false);
    await expect(
      winningService.complete(
        task.id,
        attemptReference,
        { ok: true },
        winningWorkerId,
      ),
    ).resolves.toBe(true);
    await expect(
      clientA.taskExecution.findUniqueOrThrow({
        where: { id: task.id },
        select: { status: true, attemptCount: true },
      }),
    ).resolves.toEqual({
      status: TaskExecutionStatus.COMPLETED,
      attemptCount: 1,
    });
  }, 30_000);

  it('lets only one outbox publisher across independent clients claim and publish a record', async () => {
    const clientA = trackClient(createClient());
    const clientB = trackClient(createClient());
    const fixture = await trackFixture(clientA);
    const scheduler = createScheduler(clientA);
    await scheduler.initializeExecution(fixture.workflowExecutionId);
    await scheduler.reconcileExecution(fixture.workflowExecutionId);

    const queue = { add: vi.fn().mockResolvedValue({}) };
    const config = { get: vi.fn((_key: string, fallback: number) => fallback) };
    const publisherA = new OutboxPublisherService(
      clientA as unknown as PrismaService,
      queue as never,
      config as never,
    );
    const publisherB = new OutboxPublisherService(
      clientB as unknown as PrismaService,
      queue as never,
      config as never,
    );

    const results = await Promise.all([
      publisherA.publishBatch(new Date(Date.now() + 1000)),
      publisherB.publishBatch(new Date(Date.now() + 1000)),
    ]);
    expect(results.reduce((total, result) => total + result.published, 0)).toBe(
      1,
    );
    expect(results.reduce((total, result) => total + result.failed, 0)).toBe(0);
    expect(queue.add).toHaveBeenCalledOnce();

    const outbox = await clientA.outbox.findFirstOrThrow({
      where: { aggregateType: 'TaskExecution' },
      orderBy: { createdAt: 'desc' },
      select: { status: true, attempts: true, lockedAt: true },
    });
    expect(outbox).toEqual({
      status: 'PUBLISHED',
      attempts: 1,
      lockedAt: null,
    });
  }, 30_000);
});

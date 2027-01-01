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
import { NonRetryableTaskError } from '../../src/worker/execution/task-execution.errors.js';
import { TaskExecutionService } from '../../src/worker/execution/task-execution.service.js';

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
      select: {
        workerId: true,
        expiresAt: true,
        renewedAt: true,
        fencingToken: true,
        leaseToken: true,
      },
    });
    expect(leases).toEqual([
      {
        workerId: winningWorkerId,
        expiresAt: expect.any(Date),
        renewedAt: null,
        fencingToken: 1n,
        leaseToken: winner.lease.leaseToken,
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
      leaseToken: winner.attempt.leaseToken,
      fencingToken: winner.attempt.fencingToken,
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

  async function prepareQueuedTask(
    client: PrismaClient,
    fixture: Fixture,
  ): Promise<string> {
    const scheduler = createScheduler(client);
    await scheduler.initializeExecution(fixture.workflowExecutionId);
    await scheduler.reconcileExecution(fixture.workflowExecutionId);
    const task = await client.taskExecution.findFirstOrThrow({
      where: { workflowExecutionId: fixture.workflowExecutionId },
      select: { id: true },
    });
    return task.id;
  }

  async function expireLease(
    client: PrismaClient,
    taskExecutionId: string,
  ): Promise<Date> {
    const expiredAt = new Date(Date.now() - 60_000);
    await client.executionLease.update({
      where: { taskExecutionId },
      data: { expiresAt: expiredAt },
    });
    return expiredAt;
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

  async function requeueExpiredTask(
    client: PrismaClient,
    fixture: Fixture,
    taskExecutionId: string,
  ): Promise<void> {
    const scheduler = createScheduler(client);
    await expect(
      scheduler.reconcileExecution(fixture.workflowExecutionId),
    ).resolves.toBe(WorkflowExecutionStatus.RUNNING);
    await expect(
      client.taskExecution.findUniqueOrThrow({
        where: { id: taskExecutionId },
        select: { status: true },
      }),
    ).resolves.toEqual({ status: TaskExecutionStatus.RETRY_WAIT });
    await makeRetryDue(client, taskExecutionId);
    await expect(
      scheduler.reconcileExecution(fixture.workflowExecutionId),
    ).resolves.toBe(WorkflowExecutionStatus.RUNNING);
    await expect(
      client.taskExecution.findUniqueOrThrow({
        where: { id: taskExecutionId },
        select: { status: true },
      }),
    ).resolves.toEqual({ status: TaskExecutionStatus.QUEUED });
  }

  it('renews a healthy lease and updates worker and attempt heartbeats', async () => {
    const client = trackClient(createClient());
    const fixture = await trackFixture(client);
    const taskExecutionId = await prepareQueuedTask(client, fixture);
    const workerId = `phase6-renew-${randomUUID()}`;
    workerIds.push(workerId);
    const service = createWorkerService(client, 10_000);

    const claim = await service.claim(taskExecutionId, workerId);
    if (!claim.claimed) throw new Error('Expected initial claim');
    const initialLease = await client.executionLease.findUniqueOrThrow({
      where: { taskExecutionId },
    });

    await new Promise((resolve) => setTimeout(resolve, 20));
    await expect(
      service.renewLease(taskExecutionId, claim.attempt, workerId),
    ).resolves.toBe(true);

    const renewedLease = await client.executionLease.findUniqueOrThrow({
      where: { taskExecutionId },
    });
    expect(renewedLease.workerId).toBe(workerId);
    expect(renewedLease.leaseToken).toBe(initialLease.leaseToken);
    expect(renewedLease.fencingToken).toBe(1n);
    expect(renewedLease.expiresAt.getTime()).toBeGreaterThan(
      initialLease.expiresAt.getTime(),
    );
    expect(renewedLease.renewedAt).toBeInstanceOf(Date);
    const renewedForMs =
      renewedLease.expiresAt.getTime() -
      (renewedLease.renewedAt?.getTime() ?? 0);
    expect(renewedForMs).toBeGreaterThanOrEqual(9_000);
    expect(renewedForMs).toBeLessThanOrEqual(10_100);

    const attempt = await client.taskAttempt.findUniqueOrThrow({
      where: { id: claim.attempt.id },
    });
    expect(attempt.lastHeartbeatAt).toEqual(renewedLease.renewedAt);
    const worker = await client.worker.findUniqueOrThrow({
      where: { workerId },
    });
    expect(worker.lastHeartbeatAt).toEqual(renewedLease.renewedAt);
  }, 30_000);

  it('rejects renewal after lease expiration without extending or resurrecting it', async () => {
    const client = trackClient(createClient());
    const fixture = await trackFixture(client);
    const taskExecutionId = await prepareQueuedTask(client, fixture);
    const workerId = `phase6-expired-${randomUUID()}`;
    workerIds.push(workerId);
    const service = createWorkerService(client, 10_000);
    const claim = await service.claim(taskExecutionId, workerId);
    if (!claim.claimed) throw new Error('Expected initial claim');

    const expiredAt = await expireLease(client, taskExecutionId);
    const before = await client.taskAttempt.findUniqueOrThrow({
      where: { id: claim.attempt.id },
      select: { lastHeartbeatAt: true },
    });

    await expect(
      service.renewLease(taskExecutionId, claim.attempt, workerId),
    ).resolves.toBe(false);
    await expect(
      service.heartbeat(taskExecutionId, claim.attempt, workerId),
    ).resolves.toBe(false);
    await expect(
      service.complete(
        taskExecutionId,
        claim.attempt,
        { expired: true },
        workerId,
      ),
    ).resolves.toBe(false);
    await expect(
      service.fail(
        taskExecutionId,
        claim.attempt,
        new Error('expired failure'),
        workerId,
      ),
    ).resolves.toBe(false);
    await expect(
      client.taskExecution.findUniqueOrThrow({
        where: { id: taskExecutionId },
        select: { status: true, attemptCount: true, result: true, error: true },
      }),
    ).resolves.toEqual({
      status: TaskExecutionStatus.RUNNING,
      attemptCount: 1,
      result: null,
      error: null,
    });

    const lease = await client.executionLease.findUniqueOrThrow({
      where: { taskExecutionId },
    });
    expect(lease.expiresAt).toEqual(expiredAt);
    expect(lease.renewedAt).toBeNull();
    expect(lease.leaseToken).toBe(claim.lease.leaseToken);
    expect(lease.fencingToken).toBe(1n);
    await expect(
      client.taskAttempt.findUniqueOrThrow({
        where: { id: claim.attempt.id },
        select: { lastHeartbeatAt: true },
      }),
    ).resolves.toEqual(before);
  }, 30_000);

  it('lets two independent workers race for a requeued expired lease and fences the old worker out', async () => {
    const clientA = trackClient(createClient());
    const clientB = trackClient(createClient());
    const clientC = trackClient(createClient());
    const fixture = await trackFixture(clientA);
    const taskExecutionId = await prepareQueuedTask(clientA, fixture);
    const oldWorker = `phase6-old-${randomUUID()}`;
    const workerB = `phase6-worker-b-${randomUUID()}`;
    const workerC = `phase6-worker-c-${randomUUID()}`;
    workerIds.push(oldWorker, workerB, workerC);

    const serviceOld = createWorkerService(clientA);
    const serviceB = createWorkerService(clientB);
    const serviceC = createWorkerService(clientC);
    const oldClaim = await serviceOld.claim(taskExecutionId, oldWorker);
    if (!oldClaim.claimed) throw new Error('Expected initial claim');
    const oldAttempt = {
      ...oldClaim.attempt,
      leaseToken: oldClaim.lease.leaseToken,
      fencingToken: oldClaim.lease.fencingToken,
    };
    await expireLease(clientA, taskExecutionId);
    await requeueExpiredTask(clientA, fixture, taskExecutionId);

    const claims = await Promise.all([
      serviceB.claim(taskExecutionId, workerB),
      serviceC.claim(taskExecutionId, workerC),
    ]);
    const winnerIndex = claims.findIndex((claim) => claim.claimed);
    expect(winnerIndex).toBeGreaterThanOrEqual(0);
    expect(claims.filter((claim) => claim.claimed)).toHaveLength(1);
    expect(claims[1 - winnerIndex]).toEqual({
      claimed: false,
      reason: 'task-not-claimable',
    });
    const winner = claims[winnerIndex];
    if (!winner.claimed) throw new Error('Expected expired lease takeover');
    expect(winner.attempt.attemptNumber).toBe(2);
    expect(winner.lease.fencingToken).toBe(2n);
    expect(winner.lease.leaseToken).not.toBe(oldClaim.lease.leaseToken);

    const winningWorkerId = winnerIndex === 0 ? workerB : workerC;
    const winningService = winnerIndex === 0 ? serviceB : serviceC;
    const lease = await clientA.executionLease.findUniqueOrThrow({
      where: { taskExecutionId },
    });
    expect(lease).toMatchObject({
      workerId: winningWorkerId,
      leaseToken: winner.lease.leaseToken,
      fencingToken: 2n,
    });
    await expect(
      clientA.taskAttempt.findMany({
        where: { taskExecutionId },
        orderBy: { attemptNumber: 'asc' },
        select: {
          attemptNumber: true,
          status: true,
          workerId: true,
          error: true,
        },
      }),
    ).resolves.toEqual([
      {
        attemptNumber: 1,
        status: TaskAttemptStatus.TIMED_OUT,
        workerId: oldWorker,
        error: {
          name: 'TaskLeaseExpiredError',
          message: `Task lease expired for worker ${oldWorker}`,
          category: 'timeout',
          retryable: true,
          code: 'TASK_LEASE_EXPIRED',
          attempt: 1,
          maxAttempts: 3,
        },
      },
      {
        attemptNumber: 2,
        status: TaskAttemptStatus.RUNNING,
        workerId: winningWorkerId,
        error: null,
      },
    ]);

    await expect(
      serviceOld.heartbeat(taskExecutionId, oldAttempt, oldWorker),
    ).resolves.toBe(false);
    await expect(
      serviceOld.complete(
        taskExecutionId,
        oldAttempt,
        { stale: true },
        oldWorker,
      ),
    ).resolves.toBe(false);
    await expect(
      serviceOld.fail(
        taskExecutionId,
        oldAttempt,
        new Error('stale failure'),
        oldWorker,
      ),
    ).resolves.toBe(false);
    await expect(
      clientA.taskExecution.findUniqueOrThrow({
        where: { id: taskExecutionId },
        select: { status: true, attemptCount: true, result: true, error: true },
      }),
    ).resolves.toEqual({
      status: TaskExecutionStatus.RUNNING,
      attemptCount: 2,
      result: null,
      error: null,
    });

    await expect(
      winningService.heartbeat(taskExecutionId, winner.attempt, winningWorkerId),
    ).resolves.toBe(true);
    await expect(
      winningService.complete(
        taskExecutionId,
        winner.attempt,
        { recovered: true },
        winningWorkerId,
      ),
    ).resolves.toBe(true);
    await expect(
      serviceOld.complete(taskExecutionId, oldAttempt, { late: true }, oldWorker),
    ).resolves.toBe(false);
  }, 30_000);

  it('increments fencing tokens monotonically across successive ownership generations', async () => {
    const client = trackClient(createClient());
    const fixture = await trackFixture(client);
    const taskExecutionId = await prepareQueuedTask(client, fixture);
    const workerA = `phase6-gen-a-${randomUUID()}`;
    const workerB = `phase6-gen-b-${randomUUID()}`;
    const workerC = `phase6-gen-c-${randomUUID()}`;
    workerIds.push(workerA, workerB, workerC);
    const service = createWorkerService(client);

    const first = await service.claim(taskExecutionId, workerA);
    if (!first.claimed) throw new Error('Expected first claim');
    await expireLease(client, taskExecutionId);
    await requeueExpiredTask(client, fixture, taskExecutionId);
    const second = await createWorkerService(client).claim(
      taskExecutionId,
      workerB,
    );
    if (!second.claimed) throw new Error('Expected second-generation claim');
    await expireLease(client, taskExecutionId);
    await requeueExpiredTask(client, fixture, taskExecutionId);
    const third = await createWorkerService(client).claim(
      taskExecutionId,
      workerC,
    );
    if (!third.claimed) throw new Error('Expected third-generation claim');

    expect(
      [
        first.lease.leaseToken,
        second.lease.leaseToken,
        third.lease.leaseToken,
      ].filter((token, index, tokens) => tokens.indexOf(token) === index),
    ).toHaveLength(3);
    expect([
      first.lease.fencingToken,
      second.lease.fencingToken,
      third.lease.fencingToken,
    ]).toEqual([1n, 2n, 3n]);
    expect(third.attempt.attemptNumber).toBe(3);

    const lease = await client.executionLease.findUniqueOrThrow({
      where: { taskExecutionId },
    });
    expect(lease).toMatchObject({
      workerId: workerC,
      leaseToken: third.lease.leaseToken,
      fencingToken: 3n,
    });
    await expect(
      client.taskAttempt.findMany({
        where: { taskExecutionId },
        orderBy: { attemptNumber: 'asc' },
        select: { attemptNumber: true, status: true, workerId: true },
      }),
    ).resolves.toEqual([
      {
        attemptNumber: 1,
        status: TaskAttemptStatus.TIMED_OUT,
        workerId: workerA,
      },
      {
        attemptNumber: 2,
        status: TaskAttemptStatus.TIMED_OUT,
        workerId: workerB,
      },
      {
        attemptNumber: 3,
        status: TaskAttemptStatus.RUNNING,
        workerId: workerC,
      },
    ]);

    await expect(
      service.heartbeat(taskExecutionId, second.attempt, workerB),
    ).resolves.toBe(false);
    await expect(
      service.fail(
        taskExecutionId,
        second.attempt,
        new Error('superseded worker'),
        workerB,
      ),
    ).resolves.toBe(false);

    // Even with the current lease token and worker identity, an older fencing
    // generation cannot renew, complete, or fail the active task.
    const staleFencingAttempt = {
      ...third.attempt,
      fencingToken: second.lease.fencingToken,
    };
    await expect(
      service.heartbeat(taskExecutionId, staleFencingAttempt, workerC),
    ).resolves.toBe(false);
    await expect(
      service.complete(
        taskExecutionId,
        staleFencingAttempt,
        { staleFence: true },
        workerC,
      ),
    ).resolves.toBe(false);
    await expect(
      service.fail(
        taskExecutionId,
        staleFencingAttempt,
        new Error('stale fence'),
        workerC,
      ),
    ).resolves.toBe(false);
    await expect(
      client.taskExecution.findUniqueOrThrow({
        where: { id: taskExecutionId },
        select: { status: true, attemptCount: true, result: true, error: true },
      }),
    ).resolves.toEqual({
      status: TaskExecutionStatus.RUNNING,
      attemptCount: 3,
      result: null,
      error: null,
    });

    await expect(
      createWorkerService(client).complete(
        taskExecutionId,
        third.attempt,
        { generation: 3 },
        workerC,
      ),
    ).resolves.toBe(true);
  }, 30_000);

  it('recovers an expired crashed worker lease through scheduler requeue and then a new claim', async () => {
    const clientA = trackClient(createClient());
    const clientB = trackClient(createClient());
    const clientC = trackClient(createClient());
    const fixture = await trackFixture(clientA);
    const taskExecutionId = await prepareQueuedTask(clientA, fixture);
    const crashedWorker = `phase6-crashed-${randomUUID()}`;
    const replacementWorker = `phase6-replacement-${randomUUID()}`;
    workerIds.push(crashedWorker, replacementWorker);
    const crashedService = createWorkerService(clientA);
    const crashedClaim = await crashedService.claim(
      taskExecutionId,
      crashedWorker,
    );
    if (!crashedClaim.claimed) throw new Error('Expected crashed claim');
    await expireLease(clientA, taskExecutionId);
    const outboxBefore = await clientA.outbox.count({
      where: { aggregateId: taskExecutionId },
    });
    expect(outboxBefore).toBe(1);

    const schedulerB = createScheduler(clientB);
    const schedulerC = createScheduler(clientC);
    await Promise.all([
      schedulerB.reconcileExecution(fixture.workflowExecutionId),
      schedulerC.reconcileExecution(fixture.workflowExecutionId),
    ]);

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
      status: TaskExecutionStatus.RETRY_WAIT,
      attemptCount: 1,
      nextRetryAt: expect.any(Date),
      error: {
        name: 'TaskLeaseExpiredError',
        message: `Task lease expired for worker ${crashedWorker}`,
        category: 'timeout',
        retryable: true,
        code: 'TASK_LEASE_EXPIRED',
        attempt: 1,
        maxAttempts: 3,
      },
    });
    await expect(
      clientA.taskAttempt.findUniqueOrThrow({
        where: { id: crashedClaim.attempt.id },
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
        maxAttempts: 3,
      },
    });
    await expect(
      clientA.outbox.count({ where: { aggregateId: taskExecutionId } }),
    ).resolves.toBe(outboxBefore);

    await makeRetryDue(clientA, taskExecutionId);
    await Promise.all([
      schedulerB.reconcileExecution(fixture.workflowExecutionId),
      schedulerC.reconcileExecution(fixture.workflowExecutionId),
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
    await expect(
      crashedService.complete(
        taskExecutionId,
        crashedClaim.attempt,
        { crashed: true },
        crashedWorker,
      ),
    ).resolves.toBe(false);

    const replacementService = createWorkerService(clientC);
    const replacementClaim = await replacementService.claim(
      taskExecutionId,
      replacementWorker,
    );
    if (!replacementClaim.claimed) {
      throw new Error('Expected replacement worker claim');
    }
    expect(replacementClaim.attempt.attemptNumber).toBe(2);
    expect(replacementClaim.lease.fencingToken).toBe(2n);
    expect(replacementClaim.lease.leaseToken).not.toBe(
      crashedClaim.lease.leaseToken,
    );
    await expect(
      crashedService.heartbeat(
        taskExecutionId,
        crashedClaim.attempt,
        crashedWorker,
      ),
    ).resolves.toBe(false);
    await expect(
      replacementService.complete(
        taskExecutionId,
        replacementClaim.attempt,
        { recovered: true },
        replacementWorker,
      ),
    ).resolves.toBe(true);
    await expect(
      crashedService.fail(
        taskExecutionId,
        crashedClaim.attempt,
        new Error('late crashed failure'),
        crashedWorker,
      ),
    ).resolves.toBe(false);
  }, 30_000);

  it('skips expired recovery while the lease row is locked by a concurrent renewal', async () => {
    const workerClient = trackClient(createClient());
    const schedulerClient = trackClient(createClient());
    const renewalClient = trackClient(createClient());
    const fixture = await trackFixture(workerClient);
    const taskExecutionId = await prepareQueuedTask(workerClient, fixture);
    const workerId = `phase6-renew-race-${randomUUID()}`;
    workerIds.push(workerId);
    const workerService = createWorkerService(workerClient, 30_000);
    const claim = await workerService.claim(taskExecutionId, workerId);
    if (!claim.claimed) throw new Error('Expected initial claim');
    await expireLease(workerClient, taskExecutionId);
    const outboxBefore = await workerClient.outbox.count({
      where: { aggregateId: taskExecutionId },
    });

    const renewalWritten = deferred();
    const releaseRenewal = deferred();
    const renewalHolder = renewalClient.$transaction(async (transaction) => {
      await transaction.$queryRaw`
        UPDATE "ExecutionLease"
        SET
          "expiresAt" = statement_timestamp() + INTERVAL '30 seconds',
          "renewedAt" = statement_timestamp()
        WHERE "taskExecutionId" = ${taskExecutionId}::uuid
      `;
      renewalWritten.resolve();
      await releaseRenewal.promise;
    });

    await renewalWritten.promise;
    try {
      const scheduler = createScheduler(schedulerClient);
      await expect(
        scheduler.reconcileExecution(fixture.workflowExecutionId),
      ).resolves.toBe(WorkflowExecutionStatus.RUNNING);

      await expect(
        workerClient.taskExecution.findUniqueOrThrow({
          where: { id: taskExecutionId },
          select: { status: true, attemptCount: true },
        }),
      ).resolves.toEqual({
        status: TaskExecutionStatus.RUNNING,
        attemptCount: 1,
      });
      await expect(
        workerClient.taskAttempt.findUniqueOrThrow({
          where: { id: claim.attempt.id },
          select: { status: true },
        }),
      ).resolves.toEqual({ status: TaskAttemptStatus.RUNNING });
      await expect(
        workerClient.outbox.count({
          where: { aggregateId: taskExecutionId },
        }),
      ).resolves.toBe(outboxBefore);
    } finally {
      releaseRenewal.resolve();
      await renewalHolder;
    }

    const lease = await workerClient.executionLease.findUniqueOrThrow({
      where: { taskExecutionId },
    });
    expect(lease.workerId).toBe(workerId);
    expect(lease.expiresAt.getTime()).toBeGreaterThan(Date.now());
    expect(lease.fencingToken).toBe(1n);
  }, 30_000);

  it('lets only one concurrent completion or failure persist for the current owner', async () => {
    const claimClient = trackClient(createClient());
    const completeClient = trackClient(createClient());
    const failClient = trackClient(createClient());
    const fixture = await trackFixture(claimClient);
    const taskExecutionId = await prepareQueuedTask(claimClient, fixture);
    const workerId = `phase6-terminal-race-${randomUUID()}`;
    workerIds.push(workerId);
    const claimService = createWorkerService(claimClient);
    const claim = await claimService.claim(taskExecutionId, workerId);
    if (!claim.claimed) throw new Error('Expected initial claim');

    const completeService = createWorkerService(completeClient);
    const failService = createWorkerService(failClient);
    const results = await Promise.all([
      completeService.complete(
        taskExecutionId,
        claim.attempt,
        { terminal: 'completed' },
        workerId,
      ),
      failService.fail(
        taskExecutionId,
        claim.attempt,
        new NonRetryableTaskError('terminal failure'),
        workerId,
      ),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);

    const completionWon = results[0] === true;
    await expect(
      claimClient.taskExecution.findUniqueOrThrow({
        where: { id: taskExecutionId },
        select: {
          status: true,
          attemptCount: true,
          result: true,
          error: true,
        },
      }),
    ).resolves.toEqual(
      completionWon
        ? {
            status: TaskExecutionStatus.COMPLETED,
            attemptCount: 1,
            result: { terminal: 'completed' },
            error: null,
          }
        : {
            status: TaskExecutionStatus.FAILED,
            attemptCount: 1,
            result: null,
            error: {
              name: 'NonRetryableTaskError',
              message: 'terminal failure',
              category: 'handler',
              retryable: false,
              code: 'TASK_HANDLER_ERROR',
              attempt: 1,
              maxAttempts: 3,
            },
          },
    );
    await expect(
      claimClient.taskAttempt.findUniqueOrThrow({
        where: { id: claim.attempt.id },
        select: { status: true, result: true, error: true, workerId: true },
      }),
    ).resolves.toEqual(
      completionWon
        ? {
            status: TaskAttemptStatus.COMPLETED,
            result: { terminal: 'completed' },
            error: null,
            workerId,
          }
        : {
            status: TaskAttemptStatus.FAILED,
            result: null,
            error: {
              name: 'NonRetryableTaskError',
              message: 'terminal failure',
              category: 'handler',
              retryable: false,
              code: 'TASK_HANDLER_ERROR',
              attempt: 1,
              maxAttempts: 3,
            },
            workerId,
          },
    );
  }, 30_000);

  it('prevents a publisher that lost its outbox claim from acknowledging or overwriting state', async () => {
    const clientA = trackClient(createClient());
    const clientB = trackClient(createClient());
    const adminClient = trackClient(createClient());
    const fixture = await trackFixture(clientA);
    await prepareQueuedTask(clientA, fixture);
    const record = await clientA.outbox.findFirstOrThrow({
      where: { aggregateType: 'TaskExecution' },
      orderBy: { createdAt: 'desc' },
      select: { id: true, aggregateId: true },
    });

    const addAStarted = deferred();
    const releaseAddA = deferred();
    const addBStarted = deferred();
    const releaseAddB = deferred();
    const queueA = {
      add: vi.fn(() => {
        addAStarted.resolve();
        return releaseAddA.promise.then(() => ({}));
      }),
    };
    const queueB = {
      add: vi.fn(() => {
        addBStarted.resolve();
        return releaseAddB.promise.then(() => ({}));
      }),
    };
    const config = { get: vi.fn((_key: string, fallback: number) => fallback) };
    const publisherA = new OutboxPublisherService(
      clientA as unknown as PrismaService,
      queueA as never,
      config as never,
    );
    const publisherB = new OutboxPublisherService(
      clientB as unknown as PrismaService,
      queueB as never,
      config as never,
    );

    const publishingA = publisherA.publishBatch();
    await addAStarted.promise;
    await clientA.outbox.update({
      where: { id: record.id },
      data: { lockedAt: new Date(Date.now() - 6 * 60 * 1000) },
    });
    const publishingB = publisherB.publishBatch();
    await addBStarted.promise;

    releaseAddA.resolve();
    await expect(publishingA).resolves.toEqual({ published: 0, failed: 0 });
    await expect(
      adminClient.outbox.findUniqueOrThrow({
        where: { id: record.id },
        select: { status: true, attempts: true, publishedAt: true },
      }),
    ).resolves.toEqual({
      status: 'PROCESSING',
      attempts: 2,
      publishedAt: null,
    });

    releaseAddB.resolve();
    await expect(publishingB).resolves.toEqual({ published: 1, failed: 0 });
    await expect(
      adminClient.outbox.findUniqueOrThrow({
        where: { id: record.id },
        select: { status: true, attempts: true, lockedAt: true },
      }),
    ).resolves.toEqual({
      status: 'PUBLISHED',
      attempts: 2,
      lockedAt: null,
    });
  }, 30_000);

  it('keeps dependent tasks undispatched and the workflow running until every task completes', async () => {
    const clientA = trackClient(createClient());
    const clientB = trackClient(createClient());
    const clientC = trackClient(createClient());
    const fixture = await trackFixture(clientA);
    const execution = await clientA.workflowExecution.findUniqueOrThrow({
      where: { id: fixture.workflowExecutionId },
      select: { workflowVersionId: true },
    });
    const dependentTask = await clientA.taskDefinition.create({
      data: {
        workflowVersionId: execution.workflowVersionId,
        taskKey: 'dependent-task',
        name: 'Dependent Task',
        handlerKey: 'test.dependent',
        configuration: {},
      },
    });
    await clientA.taskDependency.create({
      data: {
        workflowVersionId: execution.workflowVersionId,
        predecessorTaskId: fixture.taskDefinitionId,
        dependentTaskId: dependentTask.id,
      },
    });
    const rootWorkerId = `phase6-root-${randomUUID()}`;
    const dependentWorkerId = `phase6-dependent-${randomUUID()}`;
    workerIds.push(rootWorkerId, dependentWorkerId);

    const schedulerA = createScheduler(clientA);
    const schedulerB = createScheduler(clientB);
    await schedulerA.initializeExecution(fixture.workflowExecutionId);
    await schedulerB.reconcileExecution(fixture.workflowExecutionId);

    const tasks = await clientA.taskExecution.findMany({
      where: { workflowExecutionId: fixture.workflowExecutionId },
      orderBy: { taskDefinitionId: 'asc' },
      select: { id: true, taskDefinitionId: true, status: true },
    });
    expect(tasks).toHaveLength(2);
    const rootTask = tasks.find(
      (task) => task.taskDefinitionId === fixture.taskDefinitionId,
    );
    const dependentExecution = tasks.find(
      (task) => task.taskDefinitionId === dependentTask.id,
    );
    if (!rootTask || !dependentExecution) {
      throw new Error('Expected both task executions');
    }
    expect(rootTask.status).toBe(TaskExecutionStatus.QUEUED);
    expect(dependentExecution.status).toBe(TaskExecutionStatus.BLOCKED);
    await expect(
      clientA.outbox.count({ where: { aggregateId: dependentExecution.id } }),
    ).resolves.toBe(0);

    const rootClaim = await createWorkerService(clientA).claim(
      rootTask.id,
      rootWorkerId,
    );
    if (!rootClaim.claimed) throw new Error('Expected root claim');
    await expect(
      createWorkerService(clientB).complete(
        rootTask.id,
        rootClaim.attempt,
        { root: true },
        rootWorkerId,
      ),
    ).resolves.toBe(true);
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
        where: { id: dependentExecution.id },
        select: { status: true },
      }),
    ).resolves.toEqual({ status: TaskExecutionStatus.QUEUED });
    await expect(
      clientA.outbox.count({ where: { aggregateId: dependentExecution.id } }),
    ).resolves.toBe(1);

    const dependentClaim = await createWorkerService(clientB).claim(
      dependentExecution.id,
      dependentWorkerId,
    );
    if (!dependentClaim.claimed) throw new Error('Expected dependent claim');
    await expect(
      createWorkerService(clientC).complete(
        dependentExecution.id,
        dependentClaim.attempt,
        { dependent: true },
        dependentWorkerId,
      ),
    ).resolves.toBe(true);
    await expect(
      schedulerB.reconcileExecution(fixture.workflowExecutionId),
    ).resolves.toBe(WorkflowExecutionStatus.COMPLETED);
    await expect(
      clientA.workflowExecution.findUniqueOrThrow({
        where: { id: fixture.workflowExecutionId },
        select: { status: true, completedAt: true },
      }),
    ).resolves.toEqual({
      status: WorkflowExecutionStatus.COMPLETED,
      completedAt: expect.any(Date),
    });
  }, 30_000);

  it('converges when scheduler recovery races a replacement claim for an expired lease', async () => {
    const ownerClient = trackClient(createClient());
    const schedulerClient = trackClient(createClient());
    const replacementClient = trackClient(createClient());
    const fixture = await trackFixture(ownerClient);
    const taskExecutionId = await prepareQueuedTask(ownerClient, fixture);
    const crashedWorker = `phase6-crash-race-${randomUUID()}`;
    const replacementWorker = `phase6-replace-race-${randomUUID()}`;
    workerIds.push(crashedWorker, replacementWorker);
    const crashedClaim = await createWorkerService(ownerClient).claim(
      taskExecutionId,
      crashedWorker,
    );
    if (!crashedClaim.claimed) throw new Error('Expected initial claim');
    await expireLease(ownerClient, taskExecutionId);

    const scheduler = createScheduler(schedulerClient);
    const replacementService = createWorkerService(replacementClient);
    const [status, earlyClaim] = await Promise.all([
      scheduler.reconcileExecution(fixture.workflowExecutionId),
      replacementService.claim(taskExecutionId, replacementWorker),
    ]);
    expect(status).toBe(WorkflowExecutionStatus.RUNNING);
    expect(earlyClaim).toEqual({
      claimed: false,
      reason: 'task-not-claimable',
    });
    await expect(
      ownerClient.taskExecution.findUniqueOrThrow({
        where: { id: taskExecutionId },
        select: { status: true, attemptCount: true },
      }),
    ).resolves.toEqual({
      status: TaskExecutionStatus.RETRY_WAIT,
      attemptCount: 1,
    });
    await makeRetryDue(ownerClient, taskExecutionId);
    await expect(
      scheduler.reconcileExecution(fixture.workflowExecutionId),
    ).resolves.toBe(WorkflowExecutionStatus.RUNNING);
    const replacementClaim = await replacementService.claim(
      taskExecutionId,
      replacementWorker,
    );
    if (!replacementClaim.claimed) {
      throw new Error('Expected replacement claim to converge');
    }
    expect(replacementClaim.attempt.attemptNumber).toBe(2);
    expect(replacementClaim.lease.fencingToken).toBe(2n);
    expect(replacementClaim.lease.leaseToken).not.toBe(
      crashedClaim.lease.leaseToken,
    );
    await expect(
      ownerClient.taskExecution.findUniqueOrThrow({
        where: { id: taskExecutionId },
        select: { status: true, attemptCount: true },
      }),
    ).resolves.toEqual({
      status: TaskExecutionStatus.RUNNING,
      attemptCount: 2,
    });
    await expect(
      ownerClient.taskAttempt.findMany({
        where: { taskExecutionId },
        orderBy: { attemptNumber: 'asc' },
        select: { attemptNumber: true, status: true, workerId: true },
      }),
    ).resolves.toEqual([
      {
        attemptNumber: 1,
        status: TaskAttemptStatus.TIMED_OUT,
        workerId: crashedWorker,
      },
      {
        attemptNumber: 2,
        status: TaskAttemptStatus.RUNNING,
        workerId: replacementWorker,
      },
    ]);
    await expect(
      replacementService.complete(
        taskExecutionId,
        replacementClaim.attempt,
        { converged: true },
        replacementWorker,
      ),
    ).resolves.toBe(true);
    await expect(
      createWorkerService(ownerClient).heartbeat(
        taskExecutionId,
        crashedClaim.attempt,
        crashedWorker,
      ),
    ).resolves.toBe(false);
  }, 30_000);

});

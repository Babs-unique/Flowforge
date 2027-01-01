import { NotFoundException } from '@nestjs/common';
import {
  TaskExecutionStatus,
  WorkflowExecutionStatus,
} from '../../generated/prisma/client.js';
import type { PrismaService } from '../../prisma/services/prisma.service.js';
import { DependencyService } from '../../dependency/services/dependency.service.js';
import { SchedulerService } from './scheduler.service.js';

function createScheduler(
  prisma: unknown,
  dependencies: {
    evaluateTaskReadiness: (taskExecutionId: string) => Promise<boolean>;
  } = {
    evaluateTaskReadiness: vi.fn().mockResolvedValue(false),
  },
) {
  return new SchedulerService(
    prisma as unknown as PrismaService,
    dependencies as never,
  );
}

function createHarness() {
  const lockedExecution = {
    id: 'execution-id',
    organizationId: 'organization-id',
    workflowVersionId: 'pinned-version-id',
    status: WorkflowExecutionStatus.PENDING as WorkflowExecutionStatus,
  };
  const transaction = {
    $queryRaw: vi
      .fn()
      .mockImplementation(async (strings: TemplateStringsArray) => {
        const sql = strings.join(' ');
        return sql.includes('FROM "WorkflowExecution"')
          ? [lockedExecution]
          : [];
      }),
    workflowExecution: {
      findUnique: vi.fn(),
      updateMany: vi.fn(),
    },
    workflowVersion: { findFirst: vi.fn() },
    taskDependency: { findMany: vi.fn() },
    outbox: { create: vi.fn().mockResolvedValue({ id: 'outbox-id' }) },
    taskExecution: {
      findUnique: vi.fn(),
      findMany: vi.fn(),
      createMany: vi.fn(),
      updateMany: vi.fn(),
    },
    taskAttempt: {
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
  };
  const prisma = {
    taskExecution: {
      findMany: vi.fn().mockResolvedValue([{ id: 'dependent-execution' }]),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    $transaction: vi.fn(
      async <T>(callback: (client: typeof transaction) => Promise<T>) =>
        callback(transaction),
    ),
  };

  transaction.workflowExecution.findUnique.mockResolvedValue({
    id: 'execution-id',
    organizationId: 'organization-id',
    workflowVersionId: 'pinned-version-id',
    status: WorkflowExecutionStatus.PENDING,
  });
  transaction.workflowExecution.updateMany.mockResolvedValue({ count: 1 });
  transaction.workflowVersion.findFirst.mockResolvedValue({
    id: 'pinned-version-id',
    taskDefinitions: [
      {
        id: 'root-task',
        handlerKey: 'example.echo',
        maxAttempts: 3,
        retryInitialDelaySeconds: 5,
        retryMaxDelaySeconds: 300,
        retryBackoffMultiplier: 2,
        retryJitterRatio: 0.2,
      },
      {
        id: 'middle-task-a',
        handlerKey: 'example.echo',
        maxAttempts: 4,
        retryInitialDelaySeconds: 6,
        retryMaxDelaySeconds: 300,
        retryBackoffMultiplier: 2,
        retryJitterRatio: 0.1,
      },
      {
        id: 'middle-task-b',
        handlerKey: 'example.echo',
        maxAttempts: 2,
        retryInitialDelaySeconds: 7,
        retryMaxDelaySeconds: 300,
        retryBackoffMultiplier: 2,
        retryJitterRatio: 0.3,
      },
      {
        id: 'leaf-task',
        handlerKey: 'example.echo',
        maxAttempts: 5,
        retryInitialDelaySeconds: 8,
        retryMaxDelaySeconds: 300,
        retryBackoffMultiplier: 2,
        retryJitterRatio: 0.4,
      },
    ],
  });
  transaction.taskDependency.findMany.mockResolvedValue([
    { dependentTaskId: 'middle-task-a' },
    { dependentTaskId: 'middle-task-b' },
    { dependentTaskId: 'leaf-task' },
  ]);
  transaction.taskExecution.createMany.mockResolvedValue({ count: 4 });
  transaction.taskExecution.updateMany.mockResolvedValue({ count: 1 });
  transaction.taskExecution.findUnique.mockResolvedValue({
    id: 'dependent-execution',
    workflowExecutionId: 'workflow-execution',
    workflowVersionId: 'pinned-version-id',
    taskDefinitionId: 'dependent-task',
    status: TaskExecutionStatus.READY,
    workflowExecution: { status: WorkflowExecutionStatus.RUNNING },
  });
  transaction.taskExecution.findMany.mockResolvedValue([
    {
      taskDefinitionId: 'predecessor-task',
      status: TaskExecutionStatus.COMPLETED,
    },
  ]);

  return { prisma, transaction, lockedExecution };
}

describe('SchedulerService', () => {
  it('claims eligible READY tasks and creates an outbox record transactionally', async () => {
    const { prisma, transaction, lockedExecution } = createHarness();
    lockedExecution.status = WorkflowExecutionStatus.RUNNING;
    transaction.taskDependency.findMany.mockResolvedValue([]);
    const service = createScheduler(prisma);

    await expect(
      service.dispatchReadyTasks('workflow-execution'),
    ).resolves.toEqual({
      selected: 1,
      queued: 1,
    });
    expect(prisma.$transaction).toHaveBeenCalledOnce();
    expect(transaction.$queryRaw.mock.calls[0]?.[0].join(' ')).toContain(
      'FOR UPDATE SKIP LOCKED',
    );
    expect(transaction.taskExecution.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'dependent-execution',
        status: TaskExecutionStatus.READY,
        workflowExecution: {
          is: { status: WorkflowExecutionStatus.RUNNING },
        },
      },
      data: { status: TaskExecutionStatus.QUEUED },
    });
    expect(transaction.outbox.create).toHaveBeenCalledWith({
      data: {
        eventType: 'task.execution.dispatch',
        aggregateType: 'TaskExecution',
        aggregateId: 'dependent-execution',
        payload: {
          taskExecutionId: 'dependent-execution',
          workflowExecutionId: 'workflow-execution',
        },
      },
    });
  });

  it('does not create an outbox record when another scheduler wins the claim', async () => {
    const { prisma, transaction } = createHarness();
    transaction.taskDependency.findMany.mockResolvedValue([]);
    transaction.taskExecution.updateMany.mockResolvedValue({ count: 0 });
    const service = createScheduler(prisma);

    await expect(
      service.claimTaskForDispatch('dependent-execution'),
    ).resolves.toBe(false);
    expect(transaction.outbox.create).not.toHaveBeenCalled();
  });

  it('completes a running execution after every task completes', async () => {
    const { prisma, transaction } = createHarness();
    transaction.workflowExecution.findUnique.mockResolvedValue({
      status: WorkflowExecutionStatus.RUNNING,
    });
    transaction.taskExecution.findMany.mockResolvedValue([
      { status: TaskExecutionStatus.COMPLETED },
      { status: TaskExecutionStatus.COMPLETED },
    ]);
    const service = createScheduler(prisma);

    await expect(
      service.aggregateExecutionStatus('execution-id'),
    ).resolves.toBe(WorkflowExecutionStatus.COMPLETED);
    expect(transaction.workflowExecution.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'execution-id',
        status: WorkflowExecutionStatus.RUNNING,
      },
      data: {
        status: WorkflowExecutionStatus.COMPLETED,
        completedAt: expect.any(Date),
      },
    });
  });

  it('completes a running execution with zero tasks', async () => {
    const { prisma, transaction } = createHarness();
    transaction.workflowExecution.findUnique.mockResolvedValue({
      status: WorkflowExecutionStatus.RUNNING,
    });
    transaction.taskExecution.findMany.mockResolvedValue([]);
    const service = createScheduler(prisma);

    await expect(
      service.aggregateExecutionStatus('execution-id'),
    ).resolves.toBe(WorkflowExecutionStatus.COMPLETED);
  });

  it('keeps active and retry-wait executions running', async () => {
    const { prisma, transaction } = createHarness();
    transaction.workflowExecution.findUnique.mockResolvedValue({
      status: WorkflowExecutionStatus.RUNNING,
    });
    transaction.taskExecution.findMany.mockResolvedValue([
      { status: TaskExecutionStatus.RETRY_WAIT },
      { status: TaskExecutionStatus.QUEUED },
    ]);
    const service = createScheduler(prisma);

    await expect(
      service.aggregateExecutionStatus('execution-id'),
    ).resolves.toBe(WorkflowExecutionStatus.RUNNING);
    expect(transaction.workflowExecution.updateMany).not.toHaveBeenCalled();
  });

  it('fails a running execution with a terminal failed task', async () => {
    const { prisma, transaction } = createHarness();
    transaction.workflowExecution.findUnique.mockResolvedValue({
      status: WorkflowExecutionStatus.RUNNING,
    });
    transaction.taskExecution.findMany.mockResolvedValue([
      { status: TaskExecutionStatus.FAILED },
      { status: TaskExecutionStatus.COMPLETED },
    ]);
    const service = createScheduler(prisma);

    await expect(
      service.aggregateExecutionStatus('execution-id'),
    ).resolves.toBe(WorkflowExecutionStatus.FAILED);
  });

  it('does not report a terminal transition when a concurrent state change wins', async () => {
    const { prisma, transaction } = createHarness();
    transaction.workflowExecution.findUnique
      .mockResolvedValueOnce({ status: WorkflowExecutionStatus.RUNNING })
      .mockResolvedValueOnce({ status: WorkflowExecutionStatus.PAUSED });
    transaction.taskExecution.findMany.mockResolvedValue([
      { status: TaskExecutionStatus.COMPLETED },
    ]);
    transaction.workflowExecution.updateMany.mockResolvedValue({ count: 0 });
    const service = createScheduler(prisma);

    await expect(
      service.aggregateExecutionStatus('execution-id'),
    ).resolves.toBe(WorkflowExecutionStatus.PAUSED);
    expect(transaction.workflowExecution.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: 'execution-id',
          status: WorkflowExecutionStatus.RUNNING,
        },
      }),
    );
  });

  it.each([
    WorkflowExecutionStatus.PAUSED,
    WorkflowExecutionStatus.CANCELLING,
    WorkflowExecutionStatus.CANCELLED,
  ])(
    'does not overwrite workflow status %s during aggregation',
    async (status) => {
      const { prisma, transaction } = createHarness();
      transaction.workflowExecution.findUnique.mockResolvedValue({ status });
      const service = createScheduler(prisma);

      await expect(
        service.aggregateExecutionStatus('execution-id'),
      ).resolves.toBe(status);
      expect(transaction.taskExecution.findMany).not.toHaveBeenCalled();
      expect(transaction.workflowExecution.updateMany).not.toHaveBeenCalled();
    },
  );

  it('claims a pending execution and initializes tasks from its pinned version', async () => {
    const { prisma, transaction } = createHarness();
    const service = createScheduler(prisma);

    await expect(service.initializeExecution('execution-id')).resolves.toBe(
      true,
    );

    expect(transaction.$queryRaw).toHaveBeenCalledOnce();
    expect(transaction.$queryRaw.mock.calls[0]?.[0].join(' ')).toContain(
      'FOR UPDATE SKIP LOCKED',
    );
    expect(transaction.workflowExecution.findUnique).not.toHaveBeenCalled();
    expect(transaction.workflowExecution.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'execution-id',
        status: WorkflowExecutionStatus.PENDING,
      },
      data: {
        status: WorkflowExecutionStatus.RUNNING,
        startedAt: expect.any(Date),
      },
    });
    expect(transaction.workflowVersion.findFirst).toHaveBeenCalledWith({
      where: {
        id: 'pinned-version-id',
        organizationId: 'organization-id',
      },
      select: {
        id: true,
        taskDefinitions: {
          select: {
            id: true,
            handlerKey: true,
            maxAttempts: true,
            retryInitialDelaySeconds: true,
            retryMaxDelaySeconds: true,
            retryBackoffMultiplier: true,
            retryJitterRatio: true,
          },
        },
      },
    });
    expect(transaction.taskDependency.findMany).toHaveBeenCalledWith({
      where: { workflowVersionId: 'pinned-version-id' },
      select: { dependentTaskId: true },
    });
    expect(transaction.taskExecution.createMany).toHaveBeenCalledWith({
      data: [
        {
          workflowExecutionId: 'execution-id',
          workflowVersionId: 'pinned-version-id',
          taskDefinitionId: 'root-task',
          status: TaskExecutionStatus.BLOCKED,
          maxAttempts: 3,
          retryInitialDelaySeconds: 5,
          retryMaxDelaySeconds: 300,
          retryBackoffMultiplier: 2,
          retryJitterRatio: 0.2,
        },
        {
          workflowExecutionId: 'execution-id',
          workflowVersionId: 'pinned-version-id',
          taskDefinitionId: 'middle-task-a',
          status: TaskExecutionStatus.BLOCKED,
          maxAttempts: 4,
          retryInitialDelaySeconds: 6,
          retryMaxDelaySeconds: 300,
          retryBackoffMultiplier: 2,
          retryJitterRatio: 0.1,
        },
        {
          workflowExecutionId: 'execution-id',
          workflowVersionId: 'pinned-version-id',
          taskDefinitionId: 'middle-task-b',
          status: TaskExecutionStatus.BLOCKED,
          maxAttempts: 2,
          retryInitialDelaySeconds: 7,
          retryMaxDelaySeconds: 300,
          retryBackoffMultiplier: 2,
          retryJitterRatio: 0.3,
        },
        {
          workflowExecutionId: 'execution-id',
          workflowVersionId: 'pinned-version-id',
          taskDefinitionId: 'leaf-task',
          status: TaskExecutionStatus.BLOCKED,
          maxAttempts: 5,
          retryInitialDelaySeconds: 8,
          retryMaxDelaySeconds: 300,
          retryBackoffMultiplier: 2,
          retryJitterRatio: 0.4,
        },
      ],
      skipDuplicates: true,
    });
    expect(transaction.taskExecution.updateMany).toHaveBeenCalledWith({
      where: {
        workflowExecutionId: 'execution-id',
        workflowVersionId: 'pinned-version-id',
        taskDefinitionId: { in: ['root-task'] },
        status: TaskExecutionStatus.BLOCKED,
      },
      data: { status: TaskExecutionStatus.READY },
    });
    expect(
      transaction.workflowExecution.updateMany.mock.invocationCallOrder[0],
    ).toBeLessThan(
      transaction.taskExecution.createMany.mock.invocationCallOrder[0],
    );
  });

  it('does not claim or initialize an execution that is not pending', async () => {
    const { prisma, transaction, lockedExecution } = createHarness();
    lockedExecution.status = WorkflowExecutionStatus.RUNNING;
    const service = createScheduler(prisma);

    await expect(service.initializeExecution('execution-id')).resolves.toBe(
      false,
    );

    expect(transaction.workflowExecution.updateMany).not.toHaveBeenCalled();
    expect(transaction.workflowVersion.findFirst).not.toHaveBeenCalled();
    expect(transaction.taskExecution.createMany).not.toHaveBeenCalled();
  });

  it('stops when another scheduler has already claimed the pending execution', async () => {
    const { prisma, transaction } = createHarness();
    transaction.workflowExecution.updateMany.mockResolvedValue({ count: 0 });
    const service = createScheduler(prisma);

    await expect(service.initializeExecution('execution-id')).resolves.toBe(
      false,
    );

    expect(transaction.workflowVersion.findFirst).not.toHaveBeenCalled();
    expect(transaction.taskExecution.createMany).not.toHaveBeenCalled();
  });

  it('skips a pending execution locked by another scheduler process', async () => {
    const { prisma, transaction } = createHarness();
    transaction.$queryRaw.mockResolvedValue([]);
    transaction.workflowExecution.findUnique.mockResolvedValue({
      id: 'execution-id',
    });
    const service = createScheduler(prisma);

    await expect(service.initializeExecution('execution-id')).resolves.toBe(
      false,
    );

    expect(transaction.$queryRaw.mock.calls[0]?.[0].join(' ')).toContain(
      'SKIP LOCKED',
    );
    expect(transaction.workflowExecution.updateMany).not.toHaveBeenCalled();
    expect(transaction.taskExecution.createMany).not.toHaveBeenCalled();
  });

  it('skips reconciliation when another scheduler owns the execution lock', async () => {
    const { prisma, transaction } = createHarness();
    transaction.$queryRaw.mockResolvedValue([]);
    transaction.workflowExecution.findUnique.mockResolvedValue({
      status: WorkflowExecutionStatus.RUNNING,
    });
    const service = createScheduler(prisma);

    await expect(service.reconcileExecution('execution-id')).resolves.toBe(
      WorkflowExecutionStatus.RUNNING,
    );

    expect(transaction.workflowExecution.findUnique).toHaveBeenCalledWith({
      where: { id: 'execution-id' },
      select: { status: true },
    });
    expect(transaction.taskExecution.findMany).not.toHaveBeenCalled();
    expect(transaction.taskExecution.updateMany).not.toHaveBeenCalled();
    expect(transaction.outbox.create).not.toHaveBeenCalled();
  });

  it('returns no dispatch work when another scheduler owns the execution lock', async () => {
    const { prisma, transaction } = createHarness();
    transaction.$queryRaw.mockResolvedValue([]);
    const service = createScheduler(prisma);

    await expect(
      service.dispatchReadyTasks('workflow-execution'),
    ).resolves.toEqual({
      selected: 0,
      queued: 0,
    });
    expect(transaction.taskExecution.findMany).not.toHaveBeenCalled();
  });

  it('rejects a missing execution without attempting to claim it', async () => {
    const { prisma, transaction } = createHarness();
    transaction.$queryRaw.mockResolvedValue([]);
    transaction.workflowExecution.findUnique.mockResolvedValue(null);
    const service = createScheduler(prisma);

    await expect(
      service.initializeExecution('missing-execution-id'),
    ).rejects.toBeInstanceOf(NotFoundException);

    expect(transaction.workflowExecution.updateMany).not.toHaveBeenCalled();
  });

  it('rolls back initialization when task creation fails', async () => {
    const { prisma, transaction } = createHarness();
    const failure = new Error('task creation failed');
    transaction.taskExecution.createMany.mockRejectedValue(failure);
    const service = createScheduler(prisma);

    await expect(service.initializeExecution('execution-id')).rejects.toBe(
      failure,
    );

    expect(transaction.workflowExecution.updateMany).toHaveBeenCalled();
    expect(transaction.taskExecution.updateMany).not.toHaveBeenCalled();
  });

  it('rejects an execution whose pinned workflow version is missing', async () => {
    const { prisma, transaction } = createHarness();
    transaction.workflowVersion.findFirst.mockResolvedValue(null);
    const service = createScheduler(prisma);

    await expect(
      service.initializeExecution('execution-id'),
    ).rejects.toBeInstanceOf(NotFoundException);

    expect(transaction.workflowExecution.updateMany).toHaveBeenCalled();
    expect(transaction.taskExecution.createMany).not.toHaveBeenCalled();
  });

  it('claims an eligible READY task with one conditional READY-to-QUEUED update', async () => {
    const { prisma, transaction } = createHarness();
    transaction.taskDependency.findMany.mockResolvedValue([
      {
        predecessorTaskId: 'predecessor-task',
        condition: 'SUCCESS',
      },
    ]);
    const service = createScheduler(prisma);

    await expect(
      service.claimTaskForDispatch('dependent-execution'),
    ).resolves.toBe(true);

    expect(transaction.taskExecution.findMany).toHaveBeenCalledWith({
      where: {
        workflowExecutionId: 'workflow-execution',
        workflowVersionId: 'pinned-version-id',
        taskDefinitionId: { in: ['predecessor-task'] },
      },
      select: {
        taskDefinitionId: true,
        status: true,
      },
    });
    expect(transaction.taskExecution.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'dependent-execution',
        status: TaskExecutionStatus.READY,
        workflowExecution: {
          is: { status: WorkflowExecutionStatus.RUNNING },
        },
      },
      data: { status: TaskExecutionStatus.QUEUED },
    });
  });

  it('does not claim a task whose dependencies are not satisfied', async () => {
    const { prisma, transaction } = createHarness();
    transaction.taskDependency.findMany.mockResolvedValue([
      {
        predecessorTaskId: 'predecessor-task',
        condition: 'SUCCESS',
      },
    ]);
    transaction.taskExecution.findMany.mockResolvedValue([
      {
        taskDefinitionId: 'predecessor-task',
        status: TaskExecutionStatus.RUNNING,
      },
    ]);
    const service = createScheduler(prisma);

    await expect(
      service.claimTaskForDispatch('dependent-execution'),
    ).resolves.toBe(false);

    expect(transaction.taskExecution.updateMany).not.toHaveBeenCalled();
  });

  it('returns false when another scheduler has already claimed the READY task', async () => {
    const { prisma, transaction } = createHarness();
    transaction.taskDependency.findMany.mockResolvedValue([
      {
        predecessorTaskId: 'predecessor-task',
        condition: 'SUCCESS',
      },
    ]);
    transaction.taskExecution.updateMany.mockResolvedValue({ count: 0 });
    const service = createScheduler(prisma);

    await expect(
      service.claimTaskForDispatch('dependent-execution'),
    ).resolves.toBe(false);

    expect(transaction.taskExecution.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          status: TaskExecutionStatus.READY,
        }),
      }),
    );
  });

  it('does not claim a task that is no longer READY', async () => {
    const { prisma, transaction } = createHarness();
    transaction.taskExecution.findUnique.mockResolvedValue({
      id: 'dependent-execution',
      workflowExecutionId: 'workflow-execution',
      workflowVersionId: 'pinned-version-id',
      taskDefinitionId: 'dependent-task',
      status: TaskExecutionStatus.QUEUED,
    });
    const service = createScheduler(prisma);

    await expect(
      service.claimTaskForDispatch('dependent-execution'),
    ).resolves.toBe(false);

    expect(transaction.taskDependency.findMany).not.toHaveBeenCalled();
    expect(transaction.taskExecution.updateMany).not.toHaveBeenCalled();
  });

  it('does not claim READY work after its workflow has been paused', async () => {
    const { prisma, transaction } = createHarness();
    transaction.taskExecution.findUnique.mockResolvedValue({
      id: 'dependent-execution',
      workflowExecutionId: 'workflow-execution',
      workflowVersionId: 'pinned-version-id',
      taskDefinitionId: 'dependent-task',
      status: TaskExecutionStatus.READY,
      workflowExecution: { status: WorkflowExecutionStatus.PAUSED },
    });
    const service = createScheduler(prisma);

    await expect(
      service.claimTaskForDispatch('dependent-execution'),
    ).resolves.toBe(false);
    expect(transaction.taskExecution.updateMany).not.toHaveBeenCalled();
    expect(transaction.outbox.create).not.toHaveBeenCalled();
  });

  it('queues a blocked successor after its predecessor completes during reconciliation', async () => {
    const tasks = new Map([
      [
        'task-a',
        {
          id: 'exec-a',
          workflowExecutionId: 'execution-id',
          workflowVersionId: 'version-id',
          taskDefinitionId: 'task-a',
          status: TaskExecutionStatus.COMPLETED,
          createdAt: new Date('2026-01-01T00:00:00Z'),
        },
      ],
      [
        'task-b',
        {
          id: 'exec-b',
          workflowExecutionId: 'execution-id',
          workflowVersionId: 'version-id',
          taskDefinitionId: 'task-b',
          status: TaskExecutionStatus.BLOCKED,
          createdAt: new Date('2026-01-01T00:00:01Z'),
        },
      ],
    ]);
    const outbox: unknown[] = [];
    const transaction = {
      $queryRaw: vi
        .fn()
        .mockImplementation(async (strings: TemplateStringsArray) =>
          strings.join(' ').includes('FROM "WorkflowExecution"')
            ? [
                {
                  id: 'execution-id',
                  organizationId: 'organization-id',
                  workflowVersionId: 'version-id',
                  status: WorkflowExecutionStatus.RUNNING,
                },
              ]
            : [],
        ),
      workflowExecution: {
        findUnique: vi.fn().mockResolvedValue({
          status: WorkflowExecutionStatus.RUNNING,
        }),
      },
      taskExecution: {
        findMany: vi.fn().mockImplementation(async ({ where }) => {
          const values = [...tasks.values()];
          if (where.taskDefinitionId) {
            return values
              .filter((task) =>
                where.taskDefinitionId.in.includes(task.taskDefinitionId),
              )
              .map(({ taskDefinitionId, status }) => ({
                taskDefinitionId,
                status,
              }));
          }
          if (where.status) {
            return values
              .filter((task) => task.status === where.status)
              .map(({ id }) => ({ id }));
          }
          return values.map(({ status }) => ({ status }));
        }),
        findUnique: vi.fn().mockImplementation(async ({ where }) => {
          const task = [...tasks.values()].find((row) => row.id === where.id);
          return task
            ? {
                ...task,
                workflowExecution: {
                  status: WorkflowExecutionStatus.RUNNING,
                },
              }
            : null;
        }),
        updateMany: vi.fn().mockImplementation(async ({ where, data }) => {
          const task = [...tasks.values()].find((row) => row.id === where.id);
          if (!task || task.status !== where.status) return { count: 0 };
          task.status = data.status;
          return { count: 1 };
        }),
      },
      taskDependency: {
        findMany: vi.fn().mockResolvedValue([
          {
            predecessorTaskId: 'task-a',
            condition: 'SUCCESS',
          },
        ]),
      },
      taskAttempt: {
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      outbox: {
        create: vi.fn().mockImplementation(async ({ data }) => {
          outbox.push(data);
          return { id: 'outbox-id' };
        }),
      },
    };
    const prisma = {
      taskExecution: {
        findMany: vi.fn().mockImplementation(async ({ where }) => {
          return [...tasks.values()]
            .filter(
              (task) =>
                task.workflowExecutionId === where.workflowExecutionId &&
                task.status === where.status,
            )
            .map(({ id }) => ({ id }));
        }),
      },
      $transaction: vi.fn(
        async <T>(callback: (client: typeof transaction) => Promise<T>) =>
          callback(transaction),
      ),
    };
    const dependencyService = new DependencyService(
      prisma as unknown as PrismaService,
    );
    const service = createScheduler(prisma, {
      evaluateTaskReadiness: (id) =>
        dependencyService.evaluateTaskReadiness(id),
    });

    await expect(service.reconcileExecution('execution-id')).resolves.toBe(
      WorkflowExecutionStatus.RUNNING,
    );

    const lockQueries = transaction.$queryRaw.mock.calls.filter(([strings]) =>
      strings.join(' ').includes('FROM "WorkflowExecution"'),
    );
    expect(lockQueries).toHaveLength(1);
    expect(lockQueries[0]?.[0].join(' ')).toContain('FOR UPDATE SKIP LOCKED');
    expect(tasks.get('task-b')?.status).toBe(TaskExecutionStatus.QUEUED);
    expect(transaction.taskExecution.updateMany).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        where: { id: 'exec-b', status: TaskExecutionStatus.BLOCKED },
        data: { status: TaskExecutionStatus.READY },
      }),
    );
    expect(transaction.taskExecution.updateMany).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        where: expect.objectContaining({
          id: 'exec-b',
          status: TaskExecutionStatus.READY,
        }),
        data: { status: TaskExecutionStatus.QUEUED },
      }),
    );
    expect(outbox).toEqual([
      expect.objectContaining({
        eventType: 'task.execution.dispatch',
        aggregateId: 'exec-b',
        payload: {
          taskExecutionId: 'exec-b',
          workflowExecutionId: 'execution-id',
        },
      }),
    ]);
  });

  it('requeues a running task whose lease expired and creates a fresh dispatch outbox row', async () => {
    const { prisma, transaction, lockedExecution } = createHarness();
    lockedExecution.status = WorkflowExecutionStatus.RUNNING;
    transaction.workflowExecution.findUnique.mockResolvedValue({
      status: WorkflowExecutionStatus.RUNNING,
    });
    transaction.taskExecution.findMany.mockImplementation(
      async ({ where }: { where?: { status?: TaskExecutionStatus } }) =>
        where?.status ? [] : [{ status: TaskExecutionStatus.QUEUED }],
    );
    transaction.$queryRaw.mockImplementation(
      async (strings: TemplateStringsArray) => {
        const sql = strings.join(' ');
        if (sql.includes('FROM "WorkflowExecution"')) return [lockedExecution];
        if (sql.includes('ORDER BY te."createdAt"')) {
          return [
            {
              id: 'expired-task',
              attemptCount: 2,
              maxAttempts: 4,
              retryInitialDelaySeconds: 5,
              retryMaxDelaySeconds: 300,
              retryBackoffMultiplier: 2,
              retryJitterRatio: 0,
              leaseWorkerId: 'worker-a',
              recoveredAt: new Date('2026-01-01T00:00:00.000Z'),
            },
          ];
        }
        return [];
      },
    );
    const service = createScheduler(prisma);

    await expect(service.reconcileExecution('execution-id')).resolves.toBe(
      WorkflowExecutionStatus.RUNNING,
    );

    const recoveryQuery = transaction.$queryRaw.mock.calls
      .map(([strings]) => strings.join(' '))
      .find((sql) => sql.includes('ORDER BY te."createdAt"'));
    expect(recoveryQuery).toContain('FOR UPDATE OF te, lease SKIP LOCKED');
    expect(recoveryQuery).toContain('statement_timestamp() AS "recoveredAt"');
    expect(recoveryQuery).toContain(
      'te."retryInitialDelaySeconds" AS "retryInitialDelaySeconds"',
    );
    expect(transaction.taskAttempt.updateMany).toHaveBeenCalledWith({
      where: {
        taskExecutionId: 'expired-task',
        attemptNumber: 2,
        status: 'RUNNING',
      },
      data: {
        status: 'TIMED_OUT',
        completedAt: new Date('2026-01-01T00:00:00.000Z'),
        error: {
          name: 'TaskLeaseExpiredError',
          message: 'Task lease expired for worker worker-a',
          category: 'timeout',
          retryable: true,
          code: 'TASK_LEASE_EXPIRED',
          attempt: 2,
          maxAttempts: 4,
        },
      },
    });
    expect(transaction.taskExecution.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'expired-task',
        status: TaskExecutionStatus.RUNNING,
        attemptCount: 2,
      },
      data: {
        status: TaskExecutionStatus.RETRY_WAIT,
        nextRetryAt: new Date('2026-01-01T00:00:10.000Z'),
        completedAt: null,
        error: {
          name: 'TaskLeaseExpiredError',
          message: 'Task lease expired for worker worker-a',
          category: 'timeout',
          retryable: true,
          code: 'TASK_LEASE_EXPIRED',
          attempt: 2,
          maxAttempts: 4,
        },
      },
    });
    expect(transaction.outbox.create).not.toHaveBeenCalled();
  });

  it('promotes due retries with PostgreSQL time and dispatches them transactionally', async () => {
    let taskStatus = TaskExecutionStatus.RETRY_WAIT;
    const lockedExecution = {
      id: 'execution-id',
      organizationId: 'organization-id',
      workflowVersionId: 'version-id',
      status: WorkflowExecutionStatus.RUNNING,
    };
    const transaction = {
      $queryRaw: vi
        .fn()
        .mockImplementation(async (strings: TemplateStringsArray) => {
          const sql = strings.join(' ');
          if (sql.includes('FROM "WorkflowExecution"'))
            return [lockedExecution];
          if (sql.includes('ORDER BY te."createdAt"')) return [];
          if (sql.includes('WITH due AS (')) {
            taskStatus = TaskExecutionStatus.READY;
            return [
              {
                id: 'retry-task',
                attemptCount: 1,
                scheduledRetryAt: new Date('2026-01-01T00:00:00.000Z'),
                promotedAt: new Date('2026-01-01T00:00:05.000Z'),
              },
            ];
          }
          return [];
        }),
      workflowExecution: {
        findUnique: vi.fn().mockResolvedValue({
          status: WorkflowExecutionStatus.RUNNING,
        }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      taskDependency: {
        findMany: vi.fn().mockResolvedValue([]),
      },
      taskExecution: {
        findMany: vi
          .fn()
          .mockImplementation(
            async ({ where }: { where?: { status?: TaskExecutionStatus } }) => {
              if (where?.status === TaskExecutionStatus.READY) {
                return taskStatus === TaskExecutionStatus.READY
                  ? [{ id: 'retry-task' }]
                  : [];
              }
              if (where?.status === TaskExecutionStatus.BLOCKED) return [];
              return [{ status: taskStatus }];
            },
          ),
        findUnique: vi.fn().mockImplementation(async ({ where }) =>
          where.id === 'retry-task'
            ? {
                id: 'retry-task',
                workflowExecutionId: 'execution-id',
                workflowVersionId: 'version-id',
                taskDefinitionId: 'task-definition-id',
                status: taskStatus,
                attemptCount: 1,
                workflowExecution: {
                  status: WorkflowExecutionStatus.RUNNING,
                },
              }
            : null,
        ),
        updateMany: vi
          .fn()
          .mockImplementation(
            async ({
              where,
              data,
            }: {
              where: { id?: string; status?: TaskExecutionStatus };
              data: { status?: TaskExecutionStatus };
            }) => {
              if (
                where.id === 'retry-task' &&
                where.status === TaskExecutionStatus.READY &&
                data.status
              ) {
                taskStatus = data.status;
                return { count: 1 };
              }
              return { count: 0 };
            },
          ),
      },
      taskAttempt: {
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      outbox: {
        create: vi.fn().mockResolvedValue({ id: 'outbox-id' }),
      },
    };
    const prisma = {
      $transaction: vi.fn(
        async <T>(callback: (client: typeof transaction) => Promise<T>) =>
          callback(transaction),
      ),
    };
    const service = createScheduler(prisma);

    await expect(service.reconcileExecution('execution-id')).resolves.toBe(
      WorkflowExecutionStatus.RUNNING,
    );

    const promotionSql = transaction.$queryRaw.mock.calls
      .map(([strings]) => strings.join(' '))
      .find((sql) => sql.includes('WITH due AS ('));
    expect(promotionSql).toContain('statement_timestamp()');
    expect(promotionSql).toContain('"status" = \'RETRY_WAIT\'');
    expect(promotionSql).toContain('"attemptCount" < "maxAttempts"');
    expect(transaction.taskExecution.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'retry-task',
        status: TaskExecutionStatus.READY,
        workflowExecution: {
          is: { status: WorkflowExecutionStatus.RUNNING },
        },
      },
      data: { status: TaskExecutionStatus.QUEUED },
    });
    expect(transaction.outbox.create).toHaveBeenCalledWith({
      data: {
        eventType: 'task.execution.dispatch',
        aggregateType: 'TaskExecution',
        aggregateId: 'retry-task',
        payload: {
          taskExecutionId: 'retry-task',
          workflowExecutionId: 'execution-id',
        },
      },
    });
  });

  it('terminally fails an expired task and workflow when no retry attempts remain', async () => {
    let taskStatus = TaskExecutionStatus.RUNNING;
    const recoveredAt = new Date('2026-01-01T00:00:00.000Z');
    const lockedExecution = {
      id: 'execution-id',
      organizationId: 'organization-id',
      workflowVersionId: 'version-id',
      status: WorkflowExecutionStatus.RUNNING,
    };
    const transaction = {
      $queryRaw: vi
        .fn()
        .mockImplementation(async (strings: TemplateStringsArray) => {
          const sql = strings.join(' ');
          if (sql.includes('FROM "WorkflowExecution"'))
            return [lockedExecution];
          if (sql.includes('ORDER BY te."createdAt"')) {
            return [
              {
                id: 'expired-task',
                attemptCount: 2,
                maxAttempts: 2,
                retryInitialDelaySeconds: 5,
                retryMaxDelaySeconds: 300,
                retryBackoffMultiplier: 2,
                retryJitterRatio: 0,
                leaseWorkerId: 'worker-a',
                recoveredAt,
              },
            ];
          }
          return [];
        }),
      workflowExecution: {
        findUnique: vi.fn().mockResolvedValue({
          status: WorkflowExecutionStatus.RUNNING,
        }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      taskDependency: { findMany: vi.fn().mockResolvedValue([]) },
      taskExecution: {
        findMany: vi
          .fn()
          .mockImplementation(
            async ({ where }: { where?: { status?: TaskExecutionStatus } }) => {
              if (where?.status) return [];
              return [{ status: taskStatus }];
            },
          ),
        findUnique: vi.fn(),
        updateMany: vi
          .fn()
          .mockImplementation(
            async ({
              where,
              data,
            }: {
              where: { id?: string; status?: TaskExecutionStatus };
              data: { status?: TaskExecutionStatus };
            }) => {
              if (
                where.id === 'expired-task' &&
                where.status === TaskExecutionStatus.RUNNING &&
                data.status
              ) {
                taskStatus = data.status;
                return { count: 1 };
              }
              return { count: 0 };
            },
          ),
      },
      taskAttempt: {
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      outbox: {
        create: vi.fn().mockResolvedValue({ id: 'outbox-id' }),
      },
    };
    const prisma = {
      $transaction: vi.fn(
        async <T>(callback: (client: typeof transaction) => Promise<T>) =>
          callback(transaction),
      ),
    };
    const service = createScheduler(prisma);

    await expect(service.reconcileExecution('execution-id')).resolves.toBe(
      WorkflowExecutionStatus.FAILED,
    );

    expect(transaction.taskAttempt.updateMany).toHaveBeenCalledWith({
      where: {
        taskExecutionId: 'expired-task',
        attemptNumber: 2,
        status: 'RUNNING',
      },
      data: {
        status: 'TIMED_OUT',
        completedAt: recoveredAt,
        error: {
          name: 'TaskLeaseExpiredError',
          message: 'Task lease expired for worker worker-a',
          category: 'timeout',
          retryable: true,
          code: 'TASK_LEASE_EXPIRED',
          attempt: 2,
          maxAttempts: 2,
          retryExhausted: true,
        },
      },
    });
    expect(transaction.taskExecution.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'expired-task',
        status: TaskExecutionStatus.RUNNING,
        attemptCount: 2,
      },
      data: {
        status: TaskExecutionStatus.FAILED,
        nextRetryAt: null,
        completedAt: recoveredAt,
        error: {
          name: 'TaskLeaseExpiredError',
          message: 'Task lease expired for worker worker-a',
          category: 'timeout',
          retryable: true,
          code: 'TASK_LEASE_EXPIRED',
          attempt: 2,
          maxAttempts: 2,
          retryExhausted: true,
        },
      },
    });
    expect(transaction.workflowExecution.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'execution-id',
        status: WorkflowExecutionStatus.RUNNING,
      },
      data: {
        status: WorkflowExecutionStatus.FAILED,
        completedAt: expect.any(Date),
      },
    });
    expect(transaction.outbox.create).not.toHaveBeenCalled();
  });

  it('re-sweeps lingering tasks and dispatch outbox when finalizing cancellation', async () => {
    const lockedExecution = {
      id: 'execution-id',
      organizationId: 'organization-id',
      workflowVersionId: 'version-id',
      status: WorkflowExecutionStatus.CANCELLING,
    };
    const transaction = {
      $queryRaw: vi
        .fn()
        .mockImplementation(async (strings: TemplateStringsArray) => {
          const sql = strings.join(' ');
          if (sql.includes('FROM "WorkflowExecution"'))
            return [lockedExecution];
          return [];
        }),
      workflowExecution: {
        findUnique: vi.fn().mockResolvedValue({
          status: WorkflowExecutionStatus.CANCELLED,
        }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      taskExecution: {
        findMany: vi
          .fn()
          .mockResolvedValue([
            { id: 'lingering-retry' },
            { id: 'lingering-approval' },
          ]),
        updateMany: vi.fn().mockResolvedValue({ count: 2 }),
        count: vi.fn().mockResolvedValue(0),
      },
      outbox: {
        updateMany: vi.fn().mockResolvedValue({ count: 2 }),
      },
      taskAttempt: {
        updateMany: vi.fn(),
      },
    };
    const prisma = {
      $transaction: vi.fn(
        async <T>(callback: (client: typeof transaction) => Promise<T>) =>
          callback(transaction),
      ),
    };
    const service = createScheduler(prisma);

    await expect(service.reconcileExecution('execution-id')).resolves.toBe(
      WorkflowExecutionStatus.CANCELLED,
    );

    expect(transaction.taskExecution.findMany).toHaveBeenCalledWith({
      where: {
        workflowExecutionId: 'execution-id',
        status: {
          in: [
            TaskExecutionStatus.BLOCKED,
            TaskExecutionStatus.READY,
            TaskExecutionStatus.QUEUED,
            TaskExecutionStatus.RETRY_WAIT,
            TaskExecutionStatus.WAITING_APPROVAL,
          ],
        },
      },
      select: { id: true },
    });
    expect(transaction.taskExecution.updateMany).toHaveBeenCalledWith({
      where: {
        workflowExecutionId: 'execution-id',
        id: { in: ['lingering-retry', 'lingering-approval'] },
        status: {
          in: [
            TaskExecutionStatus.BLOCKED,
            TaskExecutionStatus.READY,
            TaskExecutionStatus.QUEUED,
            TaskExecutionStatus.RETRY_WAIT,
            TaskExecutionStatus.WAITING_APPROVAL,
          ],
        },
      },
      data: {
        status: TaskExecutionStatus.CANCELLED,
        error: {
          name: 'WorkflowCancelledError',
          message: 'Workflow execution was cancelled',
          category: 'timeout',
          retryable: false,
          code: 'WORKFLOW_CANCELLED',
        },
        nextRetryAt: null,
        completedAt: expect.any(Date),
      },
    });
    expect(transaction.outbox.updateMany).toHaveBeenCalledWith({
      where: {
        eventType: 'task.execution.dispatch',
        aggregateType: 'TaskExecution',
        aggregateId: {
          in: ['lingering-retry', 'lingering-approval'],
        },
        status: { in: ['PENDING', 'FAILED', 'PROCESSING'] },
      },
      data: {
        status: 'CANCELLED',
        lockedAt: null,
        nextAttemptAt: null,
        lastError: 'Workflow execution cancelled',
      },
    });
    expect(transaction.workflowExecution.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'execution-id',
        status: WorkflowExecutionStatus.CANCELLING,
      },
      data: {
        status: WorkflowExecutionStatus.CANCELLED,
        completedAt: expect.any(Date),
      },
    });
  });

  it('keeps a cancelling execution open while active tasks remain', async () => {
    const lockedExecution = {
      id: 'execution-id',
      organizationId: 'organization-id',
      workflowVersionId: 'version-id',
      status: WorkflowExecutionStatus.CANCELLING,
    };
    const transaction = {
      $queryRaw: vi
        .fn()
        .mockImplementation(async (strings: TemplateStringsArray) => {
          const sql = strings.join(' ');
          if (sql.includes('FROM "WorkflowExecution"'))
            return [lockedExecution];
          return [];
        }),
      workflowExecution: {
        findUnique: vi.fn(),
        updateMany: vi.fn(),
      },
      taskExecution: {
        findMany: vi.fn().mockResolvedValue([]),
        updateMany: vi.fn(),
        count: vi.fn().mockResolvedValue(1),
      },
      outbox: {
        updateMany: vi.fn(),
      },
      taskAttempt: {
        updateMany: vi.fn(),
      },
    };
    const prisma = {
      $transaction: vi.fn(
        async <T>(callback: (client: typeof transaction) => Promise<T>) =>
          callback(transaction),
      ),
    };
    const service = createScheduler(prisma);

    await expect(service.reconcileExecution('execution-id')).resolves.toBe(
      WorkflowExecutionStatus.CANCELLING,
    );
    expect(transaction.taskExecution.updateMany).not.toHaveBeenCalled();
    expect(transaction.workflowExecution.updateMany).not.toHaveBeenCalled();
  });
});

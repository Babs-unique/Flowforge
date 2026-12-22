import { NotFoundException } from '@nestjs/common';
import {
  TaskExecutionStatus,
  WorkflowExecutionStatus,
} from '../generated/prisma/client.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { SchedulerService } from './scheduler.service.js';

function createHarness() {
  const transaction = {
    workflowExecution: {
      findUnique: vi.fn(),
      updateMany: vi.fn(),
    },
    workflowVersion: { findFirst: vi.fn() },
    taskDependency: { findMany: vi.fn() },
    taskExecution: {
      findUnique: vi.fn(),
      findMany: vi.fn(),
      createMany: vi.fn(),
      updateMany: vi.fn(),
    },
  };
  const prisma = {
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
      { id: 'root-task', maxAttempts: 3 },
      { id: 'middle-task-a', maxAttempts: 4 },
      { id: 'middle-task-b', maxAttempts: 2 },
      { id: 'leaf-task', maxAttempts: 5 },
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
  });
  transaction.taskExecution.findMany.mockResolvedValue([
    {
      taskDefinitionId: 'predecessor-task',
      status: TaskExecutionStatus.COMPLETED,
    },
  ]);

  return { prisma, transaction };
}

describe('SchedulerService', () => {
  it('claims a pending execution and initializes tasks from its pinned version', async () => {
    const { prisma, transaction } = createHarness();
    const service = new SchedulerService(prisma as unknown as PrismaService);

    await expect(service.initializeExecution('execution-id')).resolves.toBe(
      true,
    );

    expect(transaction.workflowExecution.findUnique).toHaveBeenCalledWith({
      where: { id: 'execution-id' },
      select: {
        id: true,
        organizationId: true,
        workflowVersionId: true,
        status: true,
      },
    });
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
          select: { id: true, maxAttempts: true },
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
          status: TaskExecutionStatus.READY,
          maxAttempts: 3,
        },
        {
          workflowExecutionId: 'execution-id',
          workflowVersionId: 'pinned-version-id',
          taskDefinitionId: 'middle-task-a',
          status: TaskExecutionStatus.BLOCKED,
          maxAttempts: 4,
        },
        {
          workflowExecutionId: 'execution-id',
          workflowVersionId: 'pinned-version-id',
          taskDefinitionId: 'middle-task-b',
          status: TaskExecutionStatus.BLOCKED,
          maxAttempts: 2,
        },
        {
          workflowExecutionId: 'execution-id',
          workflowVersionId: 'pinned-version-id',
          taskDefinitionId: 'leaf-task',
          status: TaskExecutionStatus.BLOCKED,
          maxAttempts: 5,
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
    const { prisma, transaction } = createHarness();
    transaction.workflowExecution.findUnique.mockResolvedValue({
      id: 'execution-id',
      organizationId: 'organization-id',
      workflowVersionId: 'pinned-version-id',
      status: WorkflowExecutionStatus.RUNNING,
    });
    const service = new SchedulerService(prisma as unknown as PrismaService);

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
    const service = new SchedulerService(prisma as unknown as PrismaService);

    await expect(service.initializeExecution('execution-id')).resolves.toBe(
      false,
    );

    expect(transaction.workflowVersion.findFirst).not.toHaveBeenCalled();
    expect(transaction.taskExecution.createMany).not.toHaveBeenCalled();
  });

  it('rejects a missing execution without attempting to claim it', async () => {
    const { prisma, transaction } = createHarness();
    transaction.workflowExecution.findUnique.mockResolvedValue(null);
    const service = new SchedulerService(prisma as unknown as PrismaService);

    await expect(
      service.initializeExecution('missing-execution-id'),
    ).rejects.toBeInstanceOf(NotFoundException);

    expect(transaction.workflowExecution.updateMany).not.toHaveBeenCalled();
  });

  it('rolls back initialization when task creation fails', async () => {
    const { prisma, transaction } = createHarness();
    const failure = new Error('task creation failed');
    transaction.taskExecution.createMany.mockRejectedValue(failure);
    const service = new SchedulerService(prisma as unknown as PrismaService);

    await expect(service.initializeExecution('execution-id')).rejects.toBe(
      failure,
    );

    expect(transaction.workflowExecution.updateMany).toHaveBeenCalled();
    expect(transaction.taskExecution.updateMany).not.toHaveBeenCalled();
  });

  it('rejects an execution whose pinned workflow version is missing', async () => {
    const { prisma, transaction } = createHarness();
    transaction.workflowVersion.findFirst.mockResolvedValue(null);
    const service = new SchedulerService(prisma as unknown as PrismaService);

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
    const service = new SchedulerService(prisma as unknown as PrismaService);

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
    const service = new SchedulerService(prisma as unknown as PrismaService);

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
    const service = new SchedulerService(prisma as unknown as PrismaService);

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
    const service = new SchedulerService(prisma as unknown as PrismaService);

    await expect(
      service.claimTaskForDispatch('dependent-execution'),
    ).resolves.toBe(false);

    expect(transaction.taskDependency.findMany).not.toHaveBeenCalled();
    expect(transaction.taskExecution.updateMany).not.toHaveBeenCalled();
  });
});

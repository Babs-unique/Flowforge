import { NotFoundException } from '@nestjs/common';
import {
  DependencyCondition,
  TaskExecutionStatus,
  WorkflowExecutionStatus,
} from '../generated/prisma/client.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { DependencyService } from './dependency.service.js';

function createHarness() {
  const transaction = {
    taskExecution: {
      findUnique: vi.fn(),
      findMany: vi.fn(),
      updateMany: vi.fn(),
    },
    taskDependency: { findMany: vi.fn() },
  };
  const prisma = {
    $transaction: vi.fn(
      async <T>(callback: (client: typeof transaction) => Promise<T>) =>
        callback(transaction),
    ),
  };

  transaction.taskExecution.findUnique.mockResolvedValue({
    id: 'dependent-execution',
    workflowExecutionId: 'workflow-execution',
    workflowVersionId: 'pinned-version',
    taskDefinitionId: 'dependent-task',
    status: TaskExecutionStatus.BLOCKED,
    workflowExecution: { status: WorkflowExecutionStatus.RUNNING },
  });
  transaction.taskDependency.findMany.mockResolvedValue([
    {
      predecessorTaskId: 'predecessor-a',
      condition: DependencyCondition.SUCCESS,
    },
    {
      predecessorTaskId: 'predecessor-b',
      condition: DependencyCondition.SUCCESS,
    },
  ]);
  transaction.taskExecution.findMany.mockResolvedValue([
    {
      taskDefinitionId: 'predecessor-a',
      status: TaskExecutionStatus.COMPLETED,
    },
    {
      taskDefinitionId: 'predecessor-b',
      status: TaskExecutionStatus.COMPLETED,
    },
  ]);
  transaction.taskExecution.updateMany.mockResolvedValue({ count: 1 });

  return { prisma, transaction };
}

describe('DependencyService', () => {
  it('readies a blocked task only after every SUCCESS predecessor completes', async () => {
    const { prisma, transaction } = createHarness();
    const service = new DependencyService(prisma as unknown as PrismaService);

    await expect(
      service.evaluateTaskReadiness('dependent-execution'),
    ).resolves.toBe(true);

    expect(transaction.taskDependency.findMany).toHaveBeenCalledWith({
      where: {
        workflowVersionId: 'pinned-version',
        dependentTaskId: 'dependent-task',
      },
      select: {
        predecessorTaskId: true,
        condition: true,
      },
    });
    expect(transaction.taskExecution.findMany).toHaveBeenCalledWith({
      where: {
        workflowExecutionId: 'workflow-execution',
        workflowVersionId: 'pinned-version',
        taskDefinitionId: { in: ['predecessor-a', 'predecessor-b'] },
      },
      select: {
        taskDefinitionId: true,
        status: true,
      },
    });
    expect(transaction.taskExecution.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'dependent-execution',
        status: TaskExecutionStatus.BLOCKED,
      },
      data: { status: TaskExecutionStatus.READY },
    });
  });

  it.each([
    TaskExecutionStatus.BLOCKED,
    TaskExecutionStatus.READY,
    TaskExecutionStatus.QUEUED,
    TaskExecutionStatus.RUNNING,
    TaskExecutionStatus.RETRY_WAIT,
    TaskExecutionStatus.FAILED,
    TaskExecutionStatus.CANCELLED,
  ])(
    'does not ready a dependent task while a predecessor is %s',
    async (status) => {
      const { prisma, transaction } = createHarness();
      transaction.taskExecution.findMany.mockResolvedValue([
        {
          taskDefinitionId: 'predecessor-a',
          status: TaskExecutionStatus.COMPLETED,
        },
        { taskDefinitionId: 'predecessor-b', status },
      ]);
      const service = new DependencyService(prisma as unknown as PrismaService);

      await expect(
        service.evaluateTaskReadiness('dependent-execution'),
      ).resolves.toBe(false);

      expect(transaction.taskExecution.updateMany).not.toHaveBeenCalled();
    },
  );

  it('does not ready a task when a predecessor execution is missing', async () => {
    const { prisma, transaction } = createHarness();
    transaction.taskExecution.findMany.mockResolvedValue([
      {
        taskDefinitionId: 'predecessor-a',
        status: TaskExecutionStatus.COMPLETED,
      },
    ]);
    const service = new DependencyService(prisma as unknown as PrismaService);

    await expect(
      service.evaluateTaskReadiness('dependent-execution'),
    ).resolves.toBe(false);

    expect(transaction.taskExecution.updateMany).not.toHaveBeenCalled();
  });

  it('does not transition a task that is no longer blocked', async () => {
    const { prisma, transaction } = createHarness();
    transaction.taskExecution.findUnique.mockResolvedValue({
      id: 'dependent-execution',
      workflowExecutionId: 'workflow-execution',
      workflowVersionId: 'pinned-version',
      taskDefinitionId: 'dependent-task',
      status: TaskExecutionStatus.READY,
      workflowExecution: { status: WorkflowExecutionStatus.RUNNING },
    });
    const service = new DependencyService(prisma as unknown as PrismaService);

    await expect(
      service.evaluateTaskReadiness('dependent-execution'),
    ).resolves.toBe(false);

    expect(transaction.taskDependency.findMany).not.toHaveBeenCalled();
    expect(transaction.taskExecution.updateMany).not.toHaveBeenCalled();
  });

  it('does not ready a task while its workflow execution is not running', async () => {
    const { prisma, transaction } = createHarness();
    transaction.taskExecution.findUnique.mockResolvedValue({
      id: 'dependent-execution',
      workflowExecutionId: 'workflow-execution',
      workflowVersionId: 'pinned-version',
      taskDefinitionId: 'dependent-task',
      status: TaskExecutionStatus.BLOCKED,
      workflowExecution: { status: WorkflowExecutionStatus.PAUSED },
    });
    const service = new DependencyService(prisma as unknown as PrismaService);

    await expect(
      service.evaluateTaskReadiness('dependent-execution'),
    ).resolves.toBe(false);

    expect(transaction.taskDependency.findMany).not.toHaveBeenCalled();
    expect(transaction.taskExecution.updateMany).not.toHaveBeenCalled();
  });

  it('returns false when another evaluator wins the conditional transition', async () => {
    const { prisma, transaction } = createHarness();
    transaction.taskExecution.updateMany.mockResolvedValue({ count: 0 });
    const service = new DependencyService(prisma as unknown as PrismaService);

    await expect(
      service.evaluateTaskReadiness('dependent-execution'),
    ).resolves.toBe(false);

    expect(transaction.taskExecution.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          status: TaskExecutionStatus.BLOCKED,
        }),
      }),
    );
  });

  it('readies a blocked task with no dependencies', async () => {
    const { prisma, transaction } = createHarness();
    transaction.taskDependency.findMany.mockResolvedValue([]);
    const service = new DependencyService(prisma as unknown as PrismaService);

    await expect(
      service.evaluateTaskReadiness('dependent-execution'),
    ).resolves.toBe(true);

    expect(transaction.taskExecution.findMany).not.toHaveBeenCalled();
    expect(transaction.taskExecution.updateMany).toHaveBeenCalled();
  });

  it('rejects an unknown task execution', async () => {
    const { prisma, transaction } = createHarness();
    transaction.taskExecution.findUnique.mockResolvedValue(null);
    const service = new DependencyService(prisma as unknown as PrismaService);

    await expect(
      service.evaluateTaskReadiness('missing-task-execution'),
    ).rejects.toBeInstanceOf(NotFoundException);

    expect(transaction.taskDependency.findMany).not.toHaveBeenCalled();
    expect(transaction.taskExecution.updateMany).not.toHaveBeenCalled();
  });
});

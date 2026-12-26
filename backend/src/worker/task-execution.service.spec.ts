import {
  TaskExecutionStatus,
  WorkflowExecutionStatus,
} from '../generated/prisma/client.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { TaskExecutionService } from './task-execution.service.js';

function createService(claimCount = 1) {
  const prisma = {
    taskExecution: {
      updateMany: vi.fn().mockResolvedValue({ count: claimCount }),
    },
  };
  return {
    service: new TaskExecutionService(prisma as unknown as PrismaService),
    prisma,
  };
}

describe('TaskExecutionService', () => {
  it('claims only QUEUED tasks for a RUNNING workflow and marks them RUNNING', async () => {
    const { service, prisma } = createService(1);

    await expect(service.claim('task-execution-id')).resolves.toEqual({
      claimed: true,
    });
    expect(prisma.taskExecution.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'task-execution-id',
        status: TaskExecutionStatus.QUEUED,
        workflowExecution: {
          is: { status: WorkflowExecutionStatus.RUNNING },
        },
      },
      data: {
        status: TaskExecutionStatus.RUNNING,
        startedAt: expect.any(Date),
      },
    });
  });

  it('returns an unsuccessful result when a duplicate delivery loses the atomic claim', async () => {
    const { service, prisma } = createService(0);

    await expect(service.claim('task-execution-id')).resolves.toEqual({
      claimed: false,
      reason: 'task-not-claimable',
    });
    expect(prisma.taskExecution.updateMany).toHaveBeenCalledOnce();
  });

  it('does not claim an already-running task', async () => {
    const { service, prisma } = createService(0);

    await expect(service.claim('already-running-task')).resolves.toMatchObject({
      claimed: false,
    });
    expect(prisma.taskExecution.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          status: TaskExecutionStatus.QUEUED,
        }),
      }),
    );
  });

  it.each([
    TaskExecutionStatus.BLOCKED,
    TaskExecutionStatus.READY,
    TaskExecutionStatus.COMPLETED,
    TaskExecutionStatus.FAILED,
    TaskExecutionStatus.CANCELLED,
  ])('does not claim a task in %s state', async () => {
    const { service, prisma } = createService(0);

    await expect(service.claim('task-execution-id')).resolves.toMatchObject({
      claimed: false,
    });
    expect(prisma.taskExecution.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          status: TaskExecutionStatus.QUEUED,
        }),
      }),
    );
  });

  it('does not claim a task whose workflow is not running', async () => {
    const { service, prisma } = createService(0);

    await expect(service.claim('task-execution-id')).resolves.toMatchObject({
      claimed: false,
    });
    expect(prisma.taskExecution.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: 'task-execution-id',
          status: TaskExecutionStatus.QUEUED,
          workflowExecution: {
            is: { status: WorkflowExecutionStatus.RUNNING },
          },
        },
      }),
    );
  });
});

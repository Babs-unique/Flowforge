import {
  TaskAttemptStatus,
  TaskExecutionStatus,
  WorkflowExecutionStatus,
} from '../generated/prisma/client.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { TaskExecutionService } from './task-execution.service.js';

function createService(
  options: {
    claimCounts?: number[];
    attemptCount?: number;
  } = {},
) {
  const transaction = {
    taskExecution: {
      updateMany: vi.fn().mockImplementation(async () => ({
        count: options.claimCounts?.shift() ?? 1,
      })),
      findUniqueOrThrow: vi.fn().mockResolvedValue({
        attemptCount: (options.attemptCount ?? 0) + 1,
      }),
    },
    taskAttempt: {
      create: vi.fn().mockImplementation(async ({ data }) => ({
        id: `attempt-${data.attemptNumber}`,
        attemptNumber: data.attemptNumber,
        status: data.status,
        startedAt: data.startedAt,
      })),
    },
  };
  const prisma = {
    $transaction: vi.fn(
      async <T>(callback: (client: typeof transaction) => Promise<T>) =>
        callback(transaction),
    ),
  };
  return {
    service: new TaskExecutionService(prisma as unknown as PrismaService),
    prisma,
    transaction,
  };
}

describe('TaskExecutionService', () => {
  it('atomically claims a queued task and creates the next running attempt', async () => {
    const { service, prisma, transaction } = createService({ attemptCount: 4 });

    await expect(service.claim('task-execution-id')).resolves.toMatchObject({
      claimed: true,
      attempt: {
        id: 'attempt-5',
        attemptNumber: 5,
        status: TaskAttemptStatus.RUNNING,
        startedAt: expect.any(Date),
      },
    });

    expect(prisma.$transaction).toHaveBeenCalledOnce();
    expect(transaction.taskExecution.updateMany).toHaveBeenCalledWith({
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
        attemptCount: { increment: 1 },
      },
    });
    expect(transaction.taskExecution.findUniqueOrThrow).toHaveBeenCalledWith({
      where: { id: 'task-execution-id' },
      select: { attemptCount: true },
    });
    expect(transaction.taskAttempt.create).toHaveBeenCalledWith({
      data: {
        taskExecutionId: 'task-execution-id',
        attemptNumber: 5,
        status: TaskAttemptStatus.RUNNING,
        startedAt: expect.any(Date),
      },
      select: {
        id: true,
        attemptNumber: true,
        status: true,
        startedAt: true,
      },
    });
  });

  it('does not create an attempt or increment the count after a duplicate delivery loses the claim', async () => {
    const { service, transaction } = createService({ claimCounts: [0] });

    await expect(service.claim('task-execution-id')).resolves.toEqual({
      claimed: false,
      reason: 'task-not-claimable',
    });

    expect(transaction.taskExecution.findUniqueOrThrow).not.toHaveBeenCalled();
    expect(transaction.taskAttempt.create).not.toHaveBeenCalled();
  });

  it('does not create an attempt when the task is already running', async () => {
    const { service, transaction } = createService({ claimCounts: [0] });

    await expect(service.claim('already-running-task')).resolves.toEqual({
      claimed: false,
      reason: 'task-not-claimable',
    });

    expect(transaction.taskAttempt.create).not.toHaveBeenCalled();
  });

  it.each([
    TaskExecutionStatus.BLOCKED,
    TaskExecutionStatus.READY,
    TaskExecutionStatus.COMPLETED,
    TaskExecutionStatus.FAILED,
    TaskExecutionStatus.CANCELLED,
  ])('does not create an attempt from %s state', async () => {
    const { service, transaction } = createService({ claimCounts: [0] });

    await expect(service.claim('task-execution-id')).resolves.toMatchObject({
      claimed: false,
    });
    expect(transaction.taskAttempt.create).not.toHaveBeenCalled();
  });

  it('allows only the transaction whose conditional update wins to create an attempt', async () => {
    const { service, transaction, prisma } = createService({
      claimCounts: [1, 0],
      attemptCount: 1,
    });

    const results = await Promise.all([
      service.claim('task-execution-id'),
      service.claim('task-execution-id'),
    ]);

    expect(results.filter((result) => result.claimed)).toHaveLength(1);
    expect(results.filter((result) => !result.claimed)).toHaveLength(1);
    expect(prisma.$transaction).toHaveBeenCalledTimes(2);
    expect(transaction.taskAttempt.create).toHaveBeenCalledTimes(1);
  });

  it('rolls back the claim if attempt creation fails', async () => {
    const { service, transaction } = createService({ attemptCount: 1 });
    const failure = new Error('attempt insert failed');
    transaction.taskAttempt.create.mockRejectedValue(failure);

    await expect(service.claim('task-execution-id')).rejects.toBe(failure);
    expect(transaction.taskExecution.updateMany).toHaveBeenCalledOnce();
  });
});

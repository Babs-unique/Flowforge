import {
  TaskAttemptStatus,
  TaskExecutionStatus,
  WorkflowExecutionStatus,
} from '../../generated/prisma/client.js';
import type { PrismaService } from '../../prisma/prisma.service.js';
import { TaskResultSerializationError } from './task-execution.errors.js';
import { TaskExecutionService } from './task-execution.service.js';

function createService(
  options: {
    claimCounts?: number[];
    attemptCount?: number;
    completionCounts?: number[];
    attemptUpdateCounts?: number[];
  } = {},
) {
  const claimCounts = options.claimCounts ?? [];
  const completionCounts = options.completionCounts ?? [];
  const counts = [...claimCounts, ...completionCounts];
  const transaction = {
    taskExecution: {
      updateMany: vi.fn().mockImplementation(async () => ({
        count: counts.shift() ?? 1,
      })),
      findUniqueOrThrow: vi.fn().mockResolvedValue({
        attemptCount: (options.attemptCount ?? 0) + 1,
        taskDefinition: { handlerKey: 'test-handler', configuration: { a: 1 } },
      }),
    },
    taskAttempt: {
      create: vi.fn().mockImplementation(async ({ data }) => ({
        id: `attempt-${data.attemptNumber}`,
        attemptNumber: data.attemptNumber,
        status: data.status,
        startedAt: data.startedAt,
        lastHeartbeatAt: data.lastHeartbeatAt,
        workerId: data.workerId,
      })),
      updateMany: vi.fn().mockImplementation(async () => ({
        count: options.attemptUpdateCounts?.shift() ?? 1,
      })),
    },
    worker: {
      upsert: vi.fn().mockResolvedValue({ workerId: 'worker-1' }),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    executionLease: {
      create: vi.fn().mockResolvedValue({ id: 'lease-id' }),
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

    await expect(
      service.claim('task-execution-id', 'worker-1'),
    ).resolves.toMatchObject({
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
      select: {
        attemptCount: true,
        taskDefinition: { select: { handlerKey: true, configuration: true } },
      },
    });
    expect(transaction.taskAttempt.create).toHaveBeenCalledWith({
      data: {
        taskExecutionId: 'task-execution-id',
        attemptNumber: 5,
        status: TaskAttemptStatus.RUNNING,
        startedAt: expect.any(Date),
        lastHeartbeatAt: expect.any(Date),
        workerId: 'worker-1',
      },
      select: {
        id: true,
        attemptNumber: true,
        status: true,
        startedAt: true,
      },
    });
    expect(transaction.worker.upsert).toHaveBeenCalledWith({
      where: { workerId: 'worker-1' },
      create: {
        workerId: 'worker-1',
        status: 'ONLINE',
        lastHeartbeatAt: expect.any(Date),
      },
      update: { status: 'ONLINE', lastHeartbeatAt: expect.any(Date) },
    });
    expect(transaction.executionLease.create).toHaveBeenCalledWith({
      data: {
        taskExecutionId: 'task-execution-id',
        workerId: 'worker-1',
        acquiredAt: expect.any(Date),
        expiresAt: null,
      },
    });
  });

  it('does not create an attempt or increment the count after a duplicate delivery loses the claim', async () => {
    const { service, transaction } = createService({ claimCounts: [0] });

    await expect(
      service.claim('task-execution-id', 'worker-1'),
    ).resolves.toEqual({
      claimed: false,
      reason: 'task-not-claimable',
    });

    expect(transaction.taskExecution.findUniqueOrThrow).not.toHaveBeenCalled();
    expect(transaction.taskAttempt.create).not.toHaveBeenCalled();
    expect(transaction.worker.upsert).not.toHaveBeenCalled();
    expect(transaction.executionLease.create).not.toHaveBeenCalled();
  });

  it('rolls back the claim and reports an unsupported handler before creating an attempt', async () => {
    const { service, prisma, transaction } = createService({ attemptCount: 1 });

    await expect(
      service.claim('task-execution-id', 'worker-1', () => false),
    ).resolves.toEqual({
      claimed: false,
      reason: 'unsupported-handler',
      handlerKey: 'test-handler',
    });

    expect(prisma.$transaction).toHaveBeenCalledOnce();
    expect(transaction.taskExecution.updateMany).toHaveBeenCalledOnce();
    expect(transaction.taskExecution.findUniqueOrThrow).toHaveBeenCalledOnce();
    expect(transaction.worker.upsert).not.toHaveBeenCalled();
    expect(transaction.executionLease.create).not.toHaveBeenCalled();
    expect(transaction.taskAttempt.create).not.toHaveBeenCalled();
  });

  it('does not create an attempt when the task is already running', async () => {
    const { service, transaction } = createService({ claimCounts: [0] });

    await expect(
      service.claim('already-running-task', 'worker-1'),
    ).resolves.toEqual({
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

    await expect(
      service.claim('task-execution-id', 'worker-1'),
    ).resolves.toMatchObject({
      claimed: false,
    });
    expect(transaction.taskAttempt.create).not.toHaveBeenCalled();
  });

  it('allows only the transaction whose conditional update wins to create an attempt and lease', async () => {
    const { service, transaction, prisma } = createService({
      claimCounts: [1, 0],
      attemptCount: 1,
    });

    const results = await Promise.all([
      service.claim('task-execution-id', 'worker-1'),
      service.claim('task-execution-id', 'worker-2'),
    ]);

    expect(results.filter((result) => result.claimed)).toHaveLength(1);
    expect(results.filter((result) => !result.claimed)).toHaveLength(1);
    expect(prisma.$transaction).toHaveBeenCalledTimes(2);
    expect(transaction.executionLease.create).toHaveBeenCalledTimes(1);
    expect(transaction.taskAttempt.create).toHaveBeenCalledTimes(1);
    expect(
      transaction.executionLease.create.mock.calls[0]?.[0].data.workerId,
    ).toBe('worker-1');
  });

  it('rolls back worker ownership and ownership lease when attempt creation fails', async () => {
    const { service, transaction } = createService({ attemptCount: 1 });
    transaction.taskAttempt.create.mockRejectedValue(
      new Error('attempt insert failed'),
    );

    await expect(
      service.claim('task-execution-id', 'worker-1'),
    ).rejects.toThrow('attempt insert failed');
    expect(transaction.executionLease.create).toHaveBeenCalledOnce();
  });

  it('propagates a unique ownership conflict instead of creating a competing lease', async () => {
    const { service, transaction } = createService({ attemptCount: 1 });
    const conflict = new Error('Unique constraint failed on taskExecutionId');
    transaction.executionLease.create.mockRejectedValue(conflict);

    await expect(service.claim('task-execution-id', 'worker-1')).rejects.toBe(
      conflict,
    );
    expect(transaction.taskAttempt.create).not.toHaveBeenCalled();
  });

  it('rolls back the claim if attempt creation fails', async () => {
    const { service, transaction } = createService({ attemptCount: 1 });
    const failure = new Error('attempt insert failed');
    transaction.taskAttempt.create.mockRejectedValue(failure);

    await expect(service.claim('task-execution-id', 'worker-1')).rejects.toBe(
      failure,
    );
    expect(transaction.taskExecution.updateMany).toHaveBeenCalledOnce();
  });

  it('persists successful task and attempt completion in one transaction', async () => {
    const { service, prisma, transaction } = createService({
      completionCounts: [1],
    });
    const result = { answer: 42 };

    await expect(
      service.complete(
        'task-execution-id',
        { id: 'attempt-2', attemptNumber: 2 },
        result,
        'worker-1',
      ),
    ).resolves.toBe(true);

    expect(prisma.$transaction).toHaveBeenCalledOnce();
    expect(transaction.taskExecution.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'task-execution-id',
        status: TaskExecutionStatus.RUNNING,
        attemptCount: 2,
        lease: { is: { workerId: 'worker-1' } },
      },
      data: {
        status: TaskExecutionStatus.COMPLETED,
        result,
        completedAt: expect.any(Date),
      },
    });
    expect(transaction.taskAttempt.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'attempt-2',
        taskExecutionId: 'task-execution-id',
        attemptNumber: 2,
        workerId: 'worker-1',
        status: TaskAttemptStatus.RUNNING,
      },
      data: {
        status: TaskAttemptStatus.COMPLETED,
        result,
        completedAt: expect.any(Date),
      },
    });
  });

  it('retires an exact orphaned running attempt as failed without re-running the handler', async () => {
    const { service, prisma, transaction } = createService({
      completionCounts: [1],
    });

    await expect(
      service.reconcileOrphanedAttempt(
        'task-execution-id',
        2,
        'worker exited before persisting',
      ),
    ).resolves.toBe(true);

    expect(prisma.$transaction).toHaveBeenCalledOnce();
    expect(transaction.taskExecution.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'task-execution-id',
        status: TaskExecutionStatus.RUNNING,
        attemptCount: 2,
      },
      data: {
        status: TaskExecutionStatus.FAILED,
        error: {
          name: 'OrphanedTaskAttemptError',
          message:
            'Orphaned attempt 2 reconciled: worker exited before persisting',
        },
        completedAt: expect.any(Date),
      },
    });
    expect(transaction.taskAttempt.updateMany).toHaveBeenCalledWith({
      where: {
        taskExecutionId: 'task-execution-id',
        attemptNumber: 2,
        status: TaskAttemptStatus.RUNNING,
      },
      data: {
        status: TaskAttemptStatus.TIMED_OUT,
        error: {
          name: 'OrphanedTaskAttemptError',
          message:
            'Orphaned attempt 2 reconciled: worker exited before persisting',
        },
        completedAt: expect.any(Date),
      },
    });
  });

  it('does not retire an attempt that is no longer the exact running attempt', async () => {
    const { service, transaction } = createService({ completionCounts: [0] });

    await expect(
      service.reconcileOrphanedAttempt('task-execution-id', 1, 'late'),
    ).resolves.toBe(false);

    expect(transaction.taskAttempt.updateMany).not.toHaveBeenCalled();
  });

  it('rolls back orphan reconciliation when the exact attempt is no longer running', async () => {
    const { service, transaction } = createService({
      completionCounts: [1],
      attemptUpdateCounts: [0],
    });

    await expect(
      service.reconcileOrphanedAttempt('task-execution-id', 1, 'late'),
    ).resolves.toBe(false);

    expect(transaction.taskAttempt.updateMany).toHaveBeenCalledOnce();
  });

  it('rejects invalid orphan reconciliation attempt numbers', async () => {
    const { service, prisma } = createService();

    await expect(
      service.reconcileOrphanedAttempt('task-execution-id', 0, 'invalid'),
    ).rejects.toBeInstanceOf(RangeError);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('persists a sanitized handler error and fails both records transactionally', async () => {
    const { service, transaction } = createService({ completionCounts: [1] });
    const circular: { self?: unknown } = {};
    circular.self = circular;

    await expect(
      service.fail(
        'task-execution-id',
        { id: 'attempt-3', attemptNumber: 3 },
        circular,
        'worker-1',
      ),
    ).resolves.toBe(true);

    expect(transaction.taskExecution.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'task-execution-id',
        status: TaskExecutionStatus.RUNNING,
        attemptCount: 3,
        lease: { is: { workerId: 'worker-1' } },
      },
      data: {
        status: TaskExecutionStatus.FAILED,
        error: {
          name: 'TaskHandlerError',
          message: 'Task handler threw a non-Error value',
        },
        completedAt: expect.any(Date),
      },
    });
    expect(transaction.taskAttempt.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'attempt-3',
        taskExecutionId: 'task-execution-id',
        attemptNumber: 3,
        workerId: 'worker-1',
        status: TaskAttemptStatus.RUNNING,
      },
      data: {
        status: TaskAttemptStatus.FAILED,
        error: {
          name: 'TaskHandlerError',
          message: 'Task handler threw a non-Error value',
        },
        completedAt: expect.any(Date),
      },
    });
  });

  it('rejects non-serializable handler results before opening a transaction', async () => {
    const { service, prisma } = createService();
    const circular: { self?: unknown } = {};
    circular.self = circular;

    await expect(
      service.complete(
        'task-execution-id',
        { id: 'attempt-1', attemptNumber: 1 },
        circular,
        'worker-1',
      ),
    ).rejects.toBeInstanceOf(TaskResultSerializationError);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('does not overwrite task state when the execution is no longer running', async () => {
    const { service, transaction } = createService({ completionCounts: [0] });

    await expect(
      service.fail(
        'task-execution-id',
        { id: 'attempt-1', attemptNumber: 1 },
        new Error('late'),
        'worker-1',
      ),
    ).resolves.toBe(false);
    expect(transaction.taskAttempt.updateMany).not.toHaveBeenCalled();
  });

  it('rolls back the task update if the attempt is no longer running', async () => {
    const { service, transaction } = createService({
      completionCounts: [1],
      attemptUpdateCounts: [0],
    });

    await expect(
      service.fail(
        'task-execution-id',
        { id: 'attempt-1', attemptNumber: 1 },
        new Error('late'),
        'worker-1',
      ),
    ).resolves.toBe(false);
    expect(transaction.taskAttempt.updateMany).toHaveBeenCalledOnce();
  });

  it('updates the heartbeat only for the matching active attempt and worker', async () => {
    const { service, prisma, transaction } = createService();

    await expect(
      service.heartbeat(
        'task-execution-id',
        { id: 'attempt-2', attemptNumber: 2 },
        'worker-1',
      ),
    ).resolves.toBe(true);

    expect(prisma.$transaction).toHaveBeenCalledOnce();
    expect(transaction.taskAttempt.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'attempt-2',
        taskExecutionId: 'task-execution-id',
        attemptNumber: 2,
        workerId: 'worker-1',
        status: TaskAttemptStatus.RUNNING,
        taskExecution: {
          is: {
            status: TaskExecutionStatus.RUNNING,
            attemptCount: 2,
            lease: { is: { workerId: 'worker-1' } },
          },
        },
      },
      data: { lastHeartbeatAt: expect.any(Date) },
    });
    expect(transaction.worker.updateMany).toHaveBeenCalledWith({
      where: { workerId: 'worker-1' },
      data: { lastHeartbeatAt: expect.any(Date) },
    });
  });

  it('returns false for completed or otherwise invalid attempts', async () => {
    const { service, transaction } = createService({
      attemptUpdateCounts: [0],
    });

    await expect(
      service.heartbeat(
        'task-execution-id',
        { id: 'attempt-2', attemptNumber: 2 },
        'worker-1',
      ),
    ).resolves.toBe(false);
    expect(transaction.worker.updateMany).not.toHaveBeenCalled();
  });

  it('surfaces database failures from heartbeat updates', async () => {
    const { service, transaction } = createService();
    const failure = new Error('database unavailable');
    transaction.taskAttempt.updateMany.mockRejectedValue(failure);

    await expect(
      service.heartbeat(
        'task-execution-id',
        { id: 'attempt-2', attemptNumber: 2 },
        'worker-1',
      ),
    ).rejects.toBe(failure);
  });
});

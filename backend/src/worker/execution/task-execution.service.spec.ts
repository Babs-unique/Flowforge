import {
  Prisma,
  TaskAttemptStatus,
  TaskExecutionStatus,
  WorkflowExecutionStatus,
} from '../../generated/prisma/client.js';
import type { PrismaService } from '../../prisma/services/prisma.service.js';
import {
  NonRetryableTaskError,
  RetryableTaskError,
  TaskResultSerializationError,
} from './task-execution.errors.js';
import {
  DEFAULT_TASK_LEASE_DURATION_MS,
  TaskExecutionService,
  type TaskAttemptReference,
} from './task-execution.service.js';

const dbNow = new Date('2026-01-01T00:00:00.000Z');
const oldLeaseToken = '11111111-1111-4111-8111-111111111111';
const newLeaseToken = '22222222-2222-4222-8222-222222222222';

function attemptReference(
  overrides: Partial<TaskAttemptReference> = {},
): TaskAttemptReference {
  return {
    id: 'attempt-id',
    attemptNumber: 1,
    leaseToken: oldLeaseToken,
    fencingToken: 1n,
    ...overrides,
  };
}

function taskRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'task-execution-id',
    status: TaskExecutionStatus.QUEUED,
    attemptCount: 1,
    workflowStatus: WorkflowExecutionStatus.RUNNING,
    handlerKey: 'test-handler',
    configuration: { a: 1 },
    leaseWorkerId: null as string | null,
    leaseToken: null as string | null,
    fencingToken: null as bigint | null,
    leaseExpired: false,
    now: dbNow,
    ...overrides,
  };
}

function leaseRow(
  overrides: Partial<{
    workerId: string;
    leaseToken: string;
    fencingToken: bigint;
    acquiredAt: Date;
    expiresAt: Date;
    renewedAt: Date | null;
  }> = {},
) {
  return {
    workerId: 'worker-1',
    leaseToken: oldLeaseToken,
    fencingToken: 1n,
    acquiredAt: dbNow,
    expiresAt: new Date(dbNow.getTime() + DEFAULT_TASK_LEASE_DURATION_MS),
    renewedAt: null,
    ...overrides,
  };
}

function createService(
  options: {
    taskRows?: ReturnType<typeof taskRow>[];
    leaseRows?: ReturnType<typeof leaseRow>[];
    renewRows?: Array<{ expiresAt: Date; renewedAt: Date | null }>;
    now?: Date;
    leaseDurationMs?: number;
    taskUpdateCounts?: number[];
    attemptUpdateCounts?: number[];
    attemptCount?: number;
    taskExecution?: Record<string, unknown>;
    workflowStatus?: WorkflowExecutionStatus;
    leaseUpdateCount?: number;
  } = {},
) {
  const now = options.now ?? dbNow;
  const taskUpdateCounts = options.taskUpdateCounts ?? [];
  const attemptUpdateCounts = options.attemptUpdateCounts ?? [];
  const transaction = {
    $queryRaw: vi.fn().mockImplementation(async (strings: TemplateStringsArray) => {
      const sql = strings.join(' ');
      if (sql.trim().startsWith('SELECT statement_timestamp()')) {
        return [{ now }];
      }
      if (sql.includes('FOR UPDATE OF we')) {
        return [
          {
            id: 'workflow-execution-id',
            status: options.workflowStatus ?? WorkflowExecutionStatus.RUNNING,
          },
        ];
      }
      if (sql.includes('FOR UPDATE OF te')) {
        return (
          options.taskRows ??
          [taskRow({ attemptCount: options.attemptCount ?? 1 })]
        );
      }
      if (sql.includes('UPDATE "ExecutionLease"\n') && sql.includes('gen_random_uuid()')) {
        return options.leaseRows ?? [];
      }
      if (sql.includes('FROM "Worker"') && sql.includes('FOR UPDATE')) {
        return [{ workerId: 'worker-1' }];
      }
      if (sql.includes('UPDATE "ExecutionLease" AS lease')) {
        return options.renewRows ?? [];
      }
      return [];
    }),
    taskExecution: {
      findUnique: vi.fn().mockResolvedValue({
        workflowExecutionId: 'workflow-execution-id',
        maxAttempts: 4,
        retryInitialDelaySeconds: 5,
        retryMaxDelaySeconds: 300,
        retryBackoffMultiplier: 2,
        retryJitterRatio: 0,
        workflowExecution: { status: WorkflowExecutionStatus.RUNNING },
        ...options.taskExecution,
      }),
      updateMany: vi.fn().mockImplementation(async () => ({
        count: taskUpdateCounts.shift() ?? 1,
      })),
    },
    taskAttempt: {
      updateMany: vi.fn().mockImplementation(async () => ({
        count: attemptUpdateCounts.shift() ?? 1,
      })),
      create: vi.fn().mockImplementation(async ({ data }) => ({
        id: `attempt-${data.attemptNumber}`,
        attemptNumber: data.attemptNumber,
        status: data.status,
        startedAt: data.startedAt,
        lastHeartbeatAt: data.lastHeartbeatAt,
        workerId: data.workerId,
      })),
    },
    worker: {
      upsert: vi.fn().mockResolvedValue({ workerId: 'worker-1' }),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    executionLease: {
      updateMany: vi
        .fn()
        .mockResolvedValue({ count: options.leaseUpdateCount ?? 1 }),
      create: vi.fn().mockImplementation(async ({ data }) => ({
        id: 'lease-id',
        workerId: data.workerId,
        leaseToken: data.leaseToken,
        fencingToken: data.fencingToken,
        acquiredAt: data.acquiredAt,
        expiresAt: data.expiresAt,
        renewedAt: data.renewedAt,
      })),
    },
  };
  const prisma = {
    $transaction: vi.fn(
      async <T>(callback: (client: typeof transaction) => Promise<T>) =>
        callback(transaction),
    ),
  };
  const config = {
    get: (key: string, fallback: number) =>
      key === 'WORKER_LEASE_DURATION_MS'
        ? (options.leaseDurationMs ?? fallback)
        : fallback,
  };
  return {
    service: new TaskExecutionService(
      prisma as unknown as PrismaService,
      config as never,
    ),
    prisma,
    transaction,
  };
}

describe('TaskExecutionService', () => {
  describe('claim and ownership takeover', () => {
    it('atomically claims a queued task with an expiring lease and first fencing generation', async () => {
      const { service, prisma, transaction } = createService({
        attemptCount: 4,
      });

      const result = await service.claim('task-execution-id', 'worker-1');

      expect(result).toMatchObject({
        claimed: true,
        attempt: {
          id: 'attempt-5',
          attemptNumber: 5,
          status: TaskAttemptStatus.RUNNING,
          startedAt: dbNow,
          leaseToken: expect.any(String),
          fencingToken: 1n,
        },
        lease: {
          workerId: 'worker-1',
          fencingToken: 1n,
          acquiredAt: dbNow,
          expiresAt: new Date(dbNow.getTime() + DEFAULT_TASK_LEASE_DURATION_MS),
          renewedAt: null,
        },
      });
      if (!result.claimed) throw new Error('Expected claim to succeed');

      expect(prisma.$transaction).toHaveBeenCalledOnce();
      expect(transaction.$queryRaw.mock.calls[0]?.[0].join(' ')).toContain(
        'FOR UPDATE OF we',
      );
      expect(transaction.$queryRaw.mock.calls[1]?.[0].join(' ')).toContain(
        'FOR UPDATE OF te',
      );
      expect(transaction.worker.upsert).toHaveBeenCalledWith({
        where: { workerId: 'worker-1' },
        create: {
          workerId: 'worker-1',
          status: 'ONLINE',
          lastHeartbeatAt: dbNow,
        },
        update: { status: 'ONLINE', lastHeartbeatAt: dbNow },
      });
      expect(transaction.taskExecution.updateMany).toHaveBeenCalledWith({
        where: {
          id: 'task-execution-id',
          status: TaskExecutionStatus.QUEUED,
          attemptCount: 4,
        },
        data: {
          status: TaskExecutionStatus.RUNNING,
          startedAt: dbNow,
          completedAt: null,
          nextRetryAt: null,
          error: Prisma.DbNull,
          result: Prisma.DbNull,
          attemptCount: { increment: 1 },
        },
      });
      expect(transaction.executionLease.create).toHaveBeenCalledWith({
        data: {
          taskExecutionId: 'task-execution-id',
          workerId: 'worker-1',
          leaseToken: expect.any(String),
          fencingToken: 1n,
          acquiredAt: dbNow,
          expiresAt: new Date(dbNow.getTime() + DEFAULT_TASK_LEASE_DURATION_MS),
          renewedAt: null,
        },
        select: {
          workerId: true,
          leaseToken: true,
          fencingToken: true,
          acquiredAt: true,
          expiresAt: true,
          renewedAt: true,
        },
      });
      expect(result.attempt.leaseToken).toBe(result.lease.leaseToken);
      expect(transaction.taskAttempt.create).toHaveBeenCalledWith({
        data: {
          taskExecutionId: 'task-execution-id',
          attemptNumber: 5,
          status: TaskAttemptStatus.RUNNING,
          startedAt: dbNow,
          lastHeartbeatAt: dbNow,
          workerId: 'worker-1',
        },
        select: {
          id: true,
          attemptNumber: true,
          status: true,
          startedAt: true,
        },
      });
    });

    it('does not create an attempt or lease for missing or non-claimable tasks', async () => {
      const missing = createService({ taskRows: [] });
      await expect(
        missing.service.claim('task-execution-id', 'worker-1'),
      ).resolves.toEqual({
        claimed: false,
        reason: 'task-not-claimable',
      });
      expect(missing.transaction.taskAttempt.create).not.toHaveBeenCalled();
      expect(missing.transaction.executionLease.create).not.toHaveBeenCalled();

      const active = createService({
        taskRows: [
          taskRow({
            status: TaskExecutionStatus.RUNNING,
            leaseWorkerId: 'worker-a',
            leaseToken: oldLeaseToken,
            fencingToken: 1n,
            leaseExpired: false,
          }),
        ],
      });
      await expect(
        active.service.claim('task-execution-id', 'worker-2'),
      ).resolves.toEqual({
        claimed: false,
        reason: 'task-not-claimable',
      });
      expect(active.transaction.taskExecution.updateMany).not.toHaveBeenCalled();
    });

    it('defers claims for paused workflows without creating attempts or leases', async () => {
      const { service, transaction } = createService({
        workflowStatus: WorkflowExecutionStatus.PAUSED,
      });

      await expect(
        service.claim('task-execution-id', 'worker-1'),
      ).resolves.toEqual({
        claimed: false,
        reason: 'workflow-paused',
      });
      expect(transaction.taskExecution.updateMany).not.toHaveBeenCalled();
      expect(transaction.executionLease.create).not.toHaveBeenCalled();
      expect(transaction.taskAttempt.create).not.toHaveBeenCalled();
    });

    it('does not claim work for cancelling or cancelled workflows', async () => {
      for (const workflowStatus of [
        WorkflowExecutionStatus.CANCELLING,
        WorkflowExecutionStatus.CANCELLED,
      ]) {
        const { service, transaction } = createService({ workflowStatus });
        await expect(
          service.claim('task-execution-id', 'worker-1'),
        ).resolves.toEqual({
          claimed: false,
          reason: 'task-not-claimable',
        });
        expect(transaction.taskExecution.updateMany).not.toHaveBeenCalled();
      }
    });

    it.each([
      TaskExecutionStatus.BLOCKED,
      TaskExecutionStatus.READY,
      TaskExecutionStatus.COMPLETED,
      TaskExecutionStatus.FAILED,
      TaskExecutionStatus.CANCELLED,
      TaskExecutionStatus.RETRY_WAIT,
    ])('does not claim a task from %s state', async (status) => {
      const { service, transaction } = createService({
        taskRows: [taskRow({ status })],
      });
      await expect(
        service.claim('task-execution-id', 'worker-1'),
      ).resolves.toEqual({ claimed: false, reason: 'task-not-claimable' });
      expect(transaction.taskAttempt.create).not.toHaveBeenCalled();
    });

    it('rolls back and reports an unsupported handler before changing task ownership', async () => {
      const { service, prisma, transaction } = createService();

      await expect(
        service.claim('task-execution-id', 'worker-1', () => false),
      ).resolves.toEqual({
        claimed: false,
        reason: 'unsupported-handler',
        handlerKey: 'test-handler',
      });

      expect(prisma.$transaction).toHaveBeenCalledOnce();
      expect(transaction.worker.upsert).not.toHaveBeenCalled();
      expect(transaction.taskExecution.updateMany).not.toHaveBeenCalled();
      expect(transaction.executionLease.create).not.toHaveBeenCalled();
      expect(transaction.taskAttempt.create).not.toHaveBeenCalled();
    });

    it('does not claim a running task with an expired lease before scheduler recovery retires it', async () => {
      const { service, transaction } = createService({
        taskRows: [
          taskRow({
            status: TaskExecutionStatus.RUNNING,
            attemptCount: 1,
            leaseWorkerId: 'worker-a',
            leaseToken: oldLeaseToken,
            fencingToken: 1n,
            leaseExpired: true,
          }),
        ],
        leaseRows: [
          leaseRow({
            workerId: 'worker-b',
            leaseToken: newLeaseToken,
            fencingToken: 2n,
            expiresAt: new Date(dbNow.getTime() + 30_000),
          }),
        ],
      });

      await expect(
        service.claim('task-execution-id', 'worker-b'),
      ).resolves.toEqual({
        claimed: false,
        reason: 'task-not-claimable',
      });
      expect(transaction.taskExecution.updateMany).not.toHaveBeenCalled();
      expect(transaction.executionLease.create).not.toHaveBeenCalled();
      expect(transaction.taskAttempt.updateMany).not.toHaveBeenCalled();
      expect(transaction.taskAttempt.create).not.toHaveBeenCalled();
    });

    it('reassigns an expired retained lease when claiming a requeued task', async () => {
      const { service, transaction } = createService({
        taskRows: [
          taskRow({
            status: TaskExecutionStatus.QUEUED,
            attemptCount: 1,
            leaseWorkerId: 'worker-a',
            leaseToken: oldLeaseToken,
            fencingToken: 1n,
            leaseExpired: true,
          }),
        ],
        leaseRows: [
          leaseRow({
            workerId: 'worker-b',
            leaseToken: newLeaseToken,
            fencingToken: 2n,
          }),
        ],
      });

      await expect(
        service.claim('task-execution-id', 'worker-b'),
      ).resolves.toMatchObject({
        claimed: true,
        lease: { fencingToken: 2n, leaseToken: newLeaseToken },
      });
      expect(transaction.executionLease.create).not.toHaveBeenCalled();
      const takeoverSql = transaction.$queryRaw.mock.calls
        .map(([strings]) => strings.join(' '))
        .find((sql) => sql.includes('gen_random_uuid()'));
      expect(takeoverSql).toContain('"fencingToken" = "fencingToken" + 1');
      expect(takeoverSql).toContain('"expiresAt" <= statement_timestamp()');
      expect(transaction.taskAttempt.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ attemptNumber: 2 }),
        select: expect.any(Object),
      });
    });

    it('does not claim a queued task whose retained lease is still active', async () => {
      const { service, transaction } = createService({
        taskRows: [
          taskRow({
            leaseWorkerId: 'worker-a',
            leaseToken: oldLeaseToken,
            fencingToken: 1n,
            leaseExpired: false,
          }),
        ],
      });

      await expect(
        service.claim('task-execution-id', 'worker-b'),
      ).resolves.toEqual({ claimed: false, reason: 'task-not-claimable' });
      expect(transaction.taskExecution.updateMany).not.toHaveBeenCalled();
    });

    it('allows only the claim whose conditional task update wins', async () => {
      const { service, transaction, prisma } = createService({
        taskUpdateCounts: [1, 0],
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
    });

    it('rolls back worker ownership and lease creation when attempt creation fails', async () => {
      const { service, transaction } = createService({ attemptCount: 1 });
      const failure = new Error('attempt insert failed');
      transaction.taskAttempt.create.mockRejectedValue(failure);

      await expect(
        service.claim('task-execution-id', 'worker-1'),
      ).rejects.toBe(failure);
      expect(transaction.executionLease.create).toHaveBeenCalledOnce();
    });

    it('propagates a unique lease conflict instead of creating a competing lease', async () => {
      const { service, transaction } = createService({ attemptCount: 1 });
      const conflict = new Error('Unique constraint failed on taskExecutionId');
      transaction.executionLease.create.mockRejectedValue(conflict);

      await expect(service.claim('task-execution-id', 'worker-1')).rejects.toBe(
        conflict,
      );
      expect(transaction.taskAttempt.create).not.toHaveBeenCalled();
    });
  });

  describe('cancellation cooperation', () => {
    it('reports cancellation only for cancelling or cancelled workflows', async () => {
      const client = {
        workflowExecution: {
          findUnique: vi
            .fn()
            .mockResolvedValueOnce({ status: WorkflowExecutionStatus.RUNNING })
            .mockResolvedValueOnce({ status: WorkflowExecutionStatus.PAUSED })
            .mockResolvedValueOnce({
              status: WorkflowExecutionStatus.CANCELLING,
            })
            .mockResolvedValueOnce({
              status: WorkflowExecutionStatus.CANCELLED,
            }),
        },
      };
      const service = new TaskExecutionService(
        client as unknown as PrismaService,
      );

      await expect(
        service.isCancellationRequested('workflow-1'),
      ).resolves.toBe(false);
      await expect(
        service.isCancellationRequested('workflow-1'),
      ).resolves.toBe(false);
      await expect(
        service.isCancellationRequested('workflow-1'),
      ).resolves.toBe(true);
      await expect(
        service.isCancellationRequested('workflow-1'),
      ).resolves.toBe(true);
    });

    it('cancels a fenced running task without retry during cancellation', async () => {
      const { service, transaction } = createService({
        taskExecution: {
          workflowExecution: { status: WorkflowExecutionStatus.CANCELLING },
        },
      });

      await expect(
        service.cancelRunning(
          'task-execution-id',
          attemptReference({ id: 'attempt-2', attemptNumber: 2 }),
          'worker-1',
        ),
      ).resolves.toBe(true);

      expect(transaction.taskExecution.updateMany).toHaveBeenCalledWith({
        where: expect.objectContaining({
          id: 'task-execution-id',
          status: TaskExecutionStatus.RUNNING,
          attemptCount: 2,
          workflowExecution: {
            is: {
              status: {
                in: [
                  WorkflowExecutionStatus.CANCELLING,
                  WorkflowExecutionStatus.CANCELLED,
                ],
              },
            },
          },
          lease: {
            is: {
              workerId: 'worker-1',
              leaseToken: oldLeaseToken,
              fencingToken: 1n,
              expiresAt: { gt: dbNow },
            },
          },
        }),
        data: {
          status: TaskExecutionStatus.CANCELLED,
          error: {
            name: 'WorkflowCancelledError',
            message: 'Workflow execution cancellation was requested',
            category: 'timeout',
            retryable: false,
            code: 'WORKFLOW_CANCELLED',
          },
          nextRetryAt: null,
          completedAt: dbNow,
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
          status: TaskAttemptStatus.CANCELLED,
          error: {
            name: 'WorkflowCancelledError',
            message: 'Workflow execution cancellation was requested',
            category: 'timeout',
            retryable: false,
            code: 'WORKFLOW_CANCELLED',
          },
          completedAt: dbNow,
        },
      });
    });

    it('does not let a stale worker cancel after losing its lease', async () => {
      const { service, transaction } = createService({
        taskUpdateCounts: [0],
      });

      await expect(
        service.cancelRunning(
          'task-execution-id',
          attemptReference(),
          'worker-1',
        ),
      ).resolves.toBe(false);
      expect(transaction.taskAttempt.updateMany).not.toHaveBeenCalled();
    });

    it('marks a failed active task as cancelled when cancellation was requested', async () => {
      const { service, transaction } = createService({
        taskExecution: {
          maxAttempts: 4,
          workflowExecution: { status: WorkflowExecutionStatus.CANCELLING },
        },
      });

      await expect(
        service.fail(
          'task-execution-id',
          attemptReference({ id: 'attempt-2', attemptNumber: 2 }),
          new RetryableTaskError('temporary outage'),
          'worker-1',
        ),
      ).resolves.toBe(true);

      expect(transaction.taskExecution.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            status: TaskExecutionStatus.CANCELLED,
            error: expect.objectContaining({ code: 'WORKFLOW_CANCELLED' }),
            nextRetryAt: null,
            completedAt: dbNow,
          }),
        }),
      );
      expect(transaction.executionLease.updateMany).not.toHaveBeenCalled();
    });
  });

  describe('lease renewal and heartbeats', () => {
    it('renews the lease and updates attempt and worker heartbeats atomically', async () => {
      const renewedAt = new Date(dbNow.getTime() + 5_000);
      const expiresAt = new Date(renewedAt.getTime() + 30_000);
      const { service, prisma, transaction } = createService({
        renewRows: [{ expiresAt, renewedAt }],
      });

      await expect(
        service.renewLease(
          'task-execution-id',
          attemptReference({ id: 'attempt-2', attemptNumber: 2 }),
          'worker-1',
        ),
      ).resolves.toBe(true);

      expect(prisma.$transaction).toHaveBeenCalledOnce();
      const lockSql = transaction.$queryRaw.mock.calls[0]?.[0].join(' ');
      expect(lockSql).toContain('FROM "Worker"');
      expect(lockSql).toContain('FOR UPDATE');
      const renewalSql = transaction.$queryRaw.mock.calls[1]?.[0].join(' ');
      expect(renewalSql).toContain('UPDATE "ExecutionLease" AS lease');
      expect(renewalSql).toContain('lease."workerId"');
      expect(renewalSql).toContain('lease."leaseToken"');
      expect(renewalSql).toContain('lease."fencingToken"');
      expect(renewalSql).toContain('lease."expiresAt" > statement_timestamp()');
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
              lease: {
                is: {
                  workerId: 'worker-1',
                  leaseToken: oldLeaseToken,
                  fencingToken: 1n,
                  expiresAt: { gt: renewedAt },
                },
              },
            },
          },
        },
        data: { lastHeartbeatAt: renewedAt },
      });
      expect(transaction.worker.updateMany).toHaveBeenCalledWith({
        where: { workerId: 'worker-1' },
        data: { lastHeartbeatAt: renewedAt },
      });
    });

    it('locks the worker row before the lease so renewal shares claim lock ordering', async () => {
      const renewedAt = new Date(dbNow.getTime() + 5_000);
      const expiresAt = new Date(renewedAt.getTime() + 30_000);
      const { service, transaction } = createService({
        renewRows: [{ expiresAt, renewedAt }],
      });

      await expect(
        service.renewLease(
          'task-execution-id',
          attemptReference(),
          'worker-1',
        ),
      ).resolves.toBe(true);

      const sqlCalls = transaction.$queryRaw.mock.calls.map(([strings]) =>
        strings.join(' '),
      );
      expect(sqlCalls[0]).toContain('FROM "Worker"');
      expect(sqlCalls[1]).toContain('UPDATE "ExecutionLease" AS lease');
      expect(transaction.worker.updateMany).toHaveBeenCalledOnce();
    });

    it('rejects renewal without extending the lease when the worker does not exist', async () => {
      const { service, transaction } = createService();
      transaction.$queryRaw.mockImplementationOnce(async () => []);

      await expect(
        service.renewLease(
          'task-execution-id',
          attemptReference(),
          'missing-worker',
        ),
      ).resolves.toBe(false);

      expect(transaction.$queryRaw).toHaveBeenCalledOnce();
      expect(transaction.taskAttempt.updateMany).not.toHaveBeenCalled();
      expect(transaction.worker.updateMany).not.toHaveBeenCalled();
    });

    it('rejects renewal after expiration or ownership takeover without touching heartbeats', async () => {
      const { service, transaction } = createService({ renewRows: [] });

      await expect(
        service.heartbeat(
          'task-execution-id',
          attemptReference(),
          'worker-1',
        ),
      ).resolves.toBe(false);
      expect(transaction.taskAttempt.updateMany).not.toHaveBeenCalled();
      expect(transaction.worker.updateMany).not.toHaveBeenCalled();
    });

    it('rolls back the lease extension when the current attempt no longer matches', async () => {
      const { service, transaction } = createService({
        renewRows: [
          {
            expiresAt: new Date(dbNow.getTime() + 30_000),
            renewedAt: dbNow,
          },
        ],
        attemptUpdateCounts: [0],
      });

      await expect(
        service.heartbeat(
          'task-execution-id',
          attemptReference(),
          'worker-1',
        ),
      ).resolves.toBe(false);
      expect(transaction.worker.updateMany).not.toHaveBeenCalled();
    });

    it('rejects missing fencing credentials without opening a transaction', async () => {
      const { service, prisma } = createService();
      const legacyAttempt = {
        id: 'attempt-id',
        attemptNumber: 1,
      } as unknown as TaskAttemptReference;

      await expect(
        service.heartbeat('task-execution-id', legacyAttempt, 'worker-1'),
      ).resolves.toBe(false);
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('surfaces database failures from heartbeat updates', async () => {
      const { service, transaction } = createService();
      const failure = new Error('database unavailable');
      transaction.$queryRaw.mockRejectedValue(failure);

      await expect(
        service.heartbeat(
          'task-execution-id',
          attemptReference({ id: 'attempt-2', attemptNumber: 2 }),
          'worker-1',
        ),
      ).rejects.toBe(failure);
    });
  });

  describe('fenced completion, failure, and reconciliation', () => {
    it('persists completion only with matching identity, token, fencing generation, and unexpired lease', async () => {
      const { service, prisma, transaction } = createService();
      const result = { answer: 42 };

      await expect(
        service.complete(
          'task-execution-id',
          attemptReference({ id: 'attempt-2', attemptNumber: 2 }),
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
          lease: {
            is: {
              workerId: 'worker-1',
              leaseToken: oldLeaseToken,
              fencingToken: 1n,
              expiresAt: { gt: dbNow },
            },
          },
        },
        data: {
          status: TaskExecutionStatus.COMPLETED,
          result,
          error: Prisma.DbNull,
          nextRetryAt: null,
          completedAt: dbNow,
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
          error: Prisma.DbNull,
          completedAt: dbNow,
        },
      });
    });

    it('rejects completion or failure without lease credentials before opening a transaction', async () => {
      const { service, prisma } = createService();
      const legacyAttempt = {
        id: 'attempt-1',
        attemptNumber: 1,
      } as unknown as TaskAttemptReference;

      await expect(
        service.complete('task-execution-id', legacyAttempt, { ok: true }, 'w'),
      ).resolves.toBe(false);
      await expect(
        service.fail('task-execution-id', legacyAttempt, new Error('late'), 'w'),
      ).resolves.toBe(false);
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('does not overwrite task state when the lease is expired or superseded', async () => {
      const { service, transaction } = createService({
        taskUpdateCounts: [0, 0],
      });

      await expect(
        service.complete(
          'task-execution-id',
          attemptReference(),
          { stale: true },
          'worker-1',
        ),
      ).resolves.toBe(false);
      await expect(
        service.fail(
          'task-execution-id',
          attemptReference(),
          new Error('late'),
          'worker-1',
        ),
      ).resolves.toBe(false);
      expect(transaction.taskAttempt.updateMany).not.toHaveBeenCalled();
    });

    it('rolls back completion or failure if the exact attempt is no longer running', async () => {
      const completed = createService({
        attemptUpdateCounts: [0],
      });
      await expect(
        completed.service.complete(
          'task-execution-id',
          attemptReference(),
          { ok: true },
          'worker-1',
        ),
      ).resolves.toBe(false);
      expect(completed.transaction.taskAttempt.updateMany).toHaveBeenCalledOnce();

      const failed = createService({
        attemptUpdateCounts: [0],
      });
      await expect(
        failed.service.fail(
          'task-execution-id',
          attemptReference(),
          new Error('late'),
          'worker-1',
        ),
      ).resolves.toBe(false);
      expect(failed.transaction.taskAttempt.updateMany).toHaveBeenCalledOnce();
    });

    it('persists a sanitized handler error only for the current fenced owner', async () => {
      const { service, transaction } = createService({
        taskExecution: { maxAttempts: 1 },
      });
      const circular: { self?: unknown } = {};
      circular.self = circular;

      await expect(
        service.fail(
          'task-execution-id',
          attemptReference({ id: 'attempt-3', attemptNumber: 3 }),
          circular,
          'worker-1',
        ),
      ).resolves.toBe(true);

      expect(transaction.taskExecution.updateMany).toHaveBeenCalledWith({
        where: {
          id: 'task-execution-id',
          status: TaskExecutionStatus.RUNNING,
          attemptCount: 3,
          lease: {
            is: {
              workerId: 'worker-1',
              leaseToken: oldLeaseToken,
              fencingToken: 1n,
              expiresAt: { gt: dbNow },
            },
          },
        },
        data: {
          status: TaskExecutionStatus.FAILED,
          error: {
            name: 'TaskHandlerError',
            message: 'Task handler threw a non-Error value',
            category: 'handler',
            retryable: true,
            attempt: 3,
            maxAttempts: 1,
            retryExhausted: true,
          },
          nextRetryAt: null,
          completedAt: dbNow,
        },
      });
      expect(transaction.executionLease.updateMany).not.toHaveBeenCalled();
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
            category: 'handler',
            retryable: true,
            attempt: 3,
            maxAttempts: 1,
            retryExhausted: true,
          },
          completedAt: dbNow,
        },
      });
    });

    it('schedules a retry with backoff, structured error data, and a retired lease', async () => {
      const { service, transaction } = createService({
        taskExecution: {
          maxAttempts: 4,
          retryInitialDelaySeconds: 5,
          retryMaxDelaySeconds: 300,
          retryBackoffMultiplier: 2,
          retryJitterRatio: 0,
        },
      });
      const warn = vi
        .spyOn(
          (service as unknown as { logger: { warn: (value: string) => void } })
            .logger,
          'warn',
        )
        .mockImplementation(() => undefined);

      await expect(
        service.fail(
          'task-execution-id',
          attemptReference({ id: 'attempt-2', attemptNumber: 2 }),
          new RetryableTaskError('temporary outage', { code: 'TEMP_FAILURE' }),
          'worker-1',
        ),
      ).resolves.toBe(true);

      expect(transaction.taskExecution.updateMany).toHaveBeenCalledWith({
        where: {
          id: 'task-execution-id',
          status: TaskExecutionStatus.RUNNING,
          attemptCount: 2,
          lease: {
            is: {
              workerId: 'worker-1',
              leaseToken: oldLeaseToken,
              fencingToken: 1n,
              expiresAt: { gt: dbNow },
            },
          },
        },
        data: {
          status: TaskExecutionStatus.RETRY_WAIT,
          error: {
            name: 'RetryableTaskError',
            message: 'temporary outage',
            category: 'handler',
            retryable: true,
            code: 'TEMP_FAILURE',
            attempt: 2,
            maxAttempts: 4,
          },
          nextRetryAt: new Date(dbNow.getTime() + 10_000),
          completedAt: null,
        },
      });
      expect(transaction.executionLease.updateMany).toHaveBeenCalledWith({
        where: {
          taskExecutionId: 'task-execution-id',
          workerId: 'worker-1',
          leaseToken: oldLeaseToken,
          fencingToken: 1n,
          expiresAt: { gt: dbNow },
        },
        data: { expiresAt: dbNow },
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
          status: TaskAttemptStatus.FAILED,
          error: {
            name: 'RetryableTaskError',
            message: 'temporary outage',
            category: 'handler',
            retryable: true,
            code: 'TEMP_FAILURE',
            attempt: 2,
            maxAttempts: 4,
          },
          completedAt: dbNow,
        },
      });
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('"event":"task.retry.scheduled"'),
      );
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('"attemptNumber":2'),
      );
    });

    it('terminally fails a non-retryable handler error without consuming the retry allowance', async () => {
      const { service, transaction } = createService({
        taskExecution: { maxAttempts: 4 },
      });
      const warn = vi
        .spyOn(
          (service as unknown as { logger: { warn: (value: string) => void } })
            .logger,
          'warn',
        )
        .mockImplementation(() => undefined);

      await expect(
        service.fail(
          'task-execution-id',
          attemptReference({ id: 'attempt-1', attemptNumber: 1 }),
          new NonRetryableTaskError('invalid request'),
          'worker-1',
        ),
      ).resolves.toBe(true);

      expect(transaction.taskExecution.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: {
            status: TaskExecutionStatus.FAILED,
            error: {
              name: 'NonRetryableTaskError',
              message: 'invalid request',
              category: 'handler',
              retryable: false,
              code: 'TASK_HANDLER_ERROR',
              attempt: 1,
              maxAttempts: 4,
            },
            nextRetryAt: null,
            completedAt: dbNow,
          },
        }),
      );
      expect(transaction.executionLease.updateMany).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('"event":"task.failure.non_retryable"'),
      );
    });

    it('terminally fails and logs exhaustion when the last allowed attempt fails', async () => {
      const { service, transaction } = createService({
        taskExecution: { maxAttempts: 2 },
      });
      const warn = vi
        .spyOn(
          (service as unknown as { logger: { warn: (value: string) => void } })
            .logger,
          'warn',
        )
        .mockImplementation(() => undefined);

      await expect(
        service.fail(
          'task-execution-id',
          attemptReference({ id: 'attempt-2', attemptNumber: 2 }),
          new Error('still broken'),
          'worker-1',
        ),
      ).resolves.toBe(true);

      expect(transaction.taskExecution.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            status: TaskExecutionStatus.FAILED,
            nextRetryAt: null,
            completedAt: dbNow,
            error: expect.objectContaining({
              retryable: true,
              attempt: 2,
              maxAttempts: 2,
              retryExhausted: true,
            }),
          }),
        }),
      );
      expect(transaction.executionLease.updateMany).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('"event":"task.retry.exhausted"'),
      );
    });

    it('does not schedule a retry after the workflow has already stopped running', async () => {
      const { service, transaction } = createService({
        taskExecution: {
          maxAttempts: 4,
          workflowExecution: { status: WorkflowExecutionStatus.FAILED },
        },
      });

      await expect(
        service.fail(
          'task-execution-id',
          attemptReference(),
          new Error('late failure'),
          'worker-1',
        ),
      ).resolves.toBe(true);

      expect(transaction.taskExecution.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            status: TaskExecutionStatus.FAILED,
            nextRetryAt: null,
          }),
        }),
      );
      expect(transaction.executionLease.updateMany).not.toHaveBeenCalled();
    });

    it('returns false when retry scheduling loses the lease guard', async () => {
      const { service, transaction } = createService({
        taskExecution: { maxAttempts: 4 },
        leaseUpdateCount: 0,
      });

      await expect(
        service.fail(
          'task-execution-id',
          attemptReference(),
          new Error('temporary'),
          'worker-1',
        ),
      ).resolves.toBe(false);
      expect(transaction.taskAttempt.updateMany).not.toHaveBeenCalled();
    });

    it('rejects non-serializable handler results before opening a transaction', async () => {
      const { service, prisma } = createService();
      const circular: { self?: unknown } = {};
      circular.self = circular;

      await expect(
        service.complete(
          'task-execution-id',
          attemptReference(),
          circular,
          'worker-1',
        ),
      ).rejects.toBeInstanceOf(TaskResultSerializationError);
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('retires an exact orphaned running attempt as timed out without re-running it', async () => {
      const { service, transaction } = createService();

      await expect(
        service.reconcileOrphanedAttempt(
          'task-execution-id',
          2,
          'worker exited before persisting',
        ),
      ).resolves.toBe(true);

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
            category: 'timeout',
            retryable: false,
            code: 'ORPHANED_TASK_ATTEMPT',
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
            category: 'timeout',
            retryable: false,
            code: 'ORPHANED_TASK_ATTEMPT',
          },
          completedAt: expect.any(Date),
        },
      });
    });

    it('rolls back orphan reconciliation when the exact attempt is no longer running', async () => {
      const { service, transaction } = createService({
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
  });
});

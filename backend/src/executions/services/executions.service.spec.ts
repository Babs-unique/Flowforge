import { ConflictException, NotFoundException } from '@nestjs/common';
import {
  OrganizationRole,
  TaskExecutionStatus,
  WorkflowExecutionStatus,
  WorkflowVersionStatus,
} from '../../generated/prisma/client.js';
import type { PrismaService } from '../../prisma/services/prisma.service.js';
import { ExecutionsService } from './executions.service.js';

function createHarness() {
  const taskExecutions = [
    {
      id: 'task-execution-a',
      workflowExecutionId: 'execution-id',
      workflowVersionId: 'version-3',
      taskDefinitionId: 'task-a',
      status: TaskExecutionStatus.BLOCKED,
      maxAttempts: 4,
      retryInitialDelaySeconds: 5,
      retryMaxDelaySeconds: 300,
      retryBackoffMultiplier: 2,
      retryJitterRatio: 0.2,
    },
    {
      id: 'task-execution-b',
      workflowExecutionId: 'execution-id',
      workflowVersionId: 'version-3',
      taskDefinitionId: 'task-b',
      status: TaskExecutionStatus.BLOCKED,
      maxAttempts: 2,
      retryInitialDelaySeconds: 10,
      retryMaxDelaySeconds: 120,
      retryBackoffMultiplier: 1.5,
      retryJitterRatio: 0.1,
    },
  ];
  const transaction = {
    organizationMember: { findUnique: vi.fn() },
    $queryRaw: vi.fn(),
    workflowVersion: { findFirst: vi.fn() },
    workflowExecution: { create: vi.fn() },
    taskExecution: {
      createMany: vi.fn(),
      findMany: vi.fn(),
    },
    outbox: { create: vi.fn() },
  };
  transaction.organizationMember.findUnique.mockResolvedValue({
    role: OrganizationRole.MEMBER,
  });
  transaction.$queryRaw.mockResolvedValue([
    { id: 'workflow-id', archivedAt: null },
  ]);
  transaction.workflowVersion.findFirst.mockResolvedValue({
    id: 'version-3',
    taskDefinitions: [
      {
        id: 'task-a',
        maxAttempts: 4,
        retryInitialDelaySeconds: 5,
        retryMaxDelaySeconds: 300,
        retryBackoffMultiplier: 2,
        retryJitterRatio: 0.2,
      },
      {
        id: 'task-b',
        maxAttempts: 2,
        retryInitialDelaySeconds: 10,
        retryMaxDelaySeconds: 120,
        retryBackoffMultiplier: 1.5,
        retryJitterRatio: 0.1,
      },
    ],
  });
  transaction.workflowExecution.create.mockResolvedValue({
    id: 'execution-id',
    organizationId: 'org-id',
    workflowVersionId: 'version-3',
    status: WorkflowExecutionStatus.PENDING,
    input: { orderId: 'order-42' },
    createdAt: new Date('2026-12-20T12:00:00.000Z'),
  });
  transaction.taskExecution.findMany.mockResolvedValue(taskExecutions);
  transaction.taskExecution.createMany.mockResolvedValue({ count: 2 });
  transaction.outbox.create.mockResolvedValue({ id: 'outbox-id' });

  const prisma = {
    $transaction: vi.fn(
      async <T>(callback: (client: typeof transaction) => Promise<T>) =>
        callback(transaction),
    ),
  };
  return { prisma, transaction, taskExecutions };
}

describe('ExecutionsService', () => {
  it('pins a new execution and every task execution to the latest published version', async () => {
    const { prisma, transaction, taskExecutions } = createHarness();
    const service = new ExecutionsService(prisma as unknown as PrismaService);

    const result = await service.create('org-id', 'workflow-id', 'user-id', {
      input: { orderId: 'order-42' },
    });

    expect(transaction.$queryRaw.mock.calls[0][0].join(' ')).toContain(
      'FOR UPDATE',
    );
    expect(transaction.workflowVersion.findFirst).toHaveBeenCalledWith({
      where: {
        workflowId: 'workflow-id',
        organizationId: 'org-id',
        status: WorkflowVersionStatus.PUBLISHED,
      },
      orderBy: { versionNumber: 'desc' },
      select: {
        id: true,
        taskDefinitions: {
          select: {
            id: true,
            maxAttempts: true,
            retryInitialDelaySeconds: true,
            retryMaxDelaySeconds: true,
            retryBackoffMultiplier: true,
            retryJitterRatio: true,
          },
        },
      },
    });
    expect(transaction.workflowExecution.create).toHaveBeenCalledWith({
      data: {
        organizationId: 'org-id',
        workflowVersionId: 'version-3',
        status: WorkflowExecutionStatus.PENDING,
        correlationId: expect.any(String),
        traceId: expect.any(String),
        input: { orderId: 'order-42' },
      },
      select: expect.any(Object),
    });
    expect(transaction.taskExecution.createMany).toHaveBeenCalledWith({
      data: [
        {
          workflowExecutionId: 'execution-id',
          workflowVersionId: 'version-3',
          taskDefinitionId: 'task-a',
          status: TaskExecutionStatus.BLOCKED,
          maxAttempts: 4,
          retryInitialDelaySeconds: 5,
          retryMaxDelaySeconds: 300,
          retryBackoffMultiplier: 2,
          retryJitterRatio: 0.2,
        },
        {
          workflowExecutionId: 'execution-id',
          workflowVersionId: 'version-3',
          taskDefinitionId: 'task-b',
          status: TaskExecutionStatus.BLOCKED,
          maxAttempts: 2,
          retryInitialDelaySeconds: 10,
          retryMaxDelaySeconds: 120,
          retryBackoffMultiplier: 1.5,
          retryJitterRatio: 0.1,
        },
      ],
    });
    expect(transaction.taskExecution.findMany).toHaveBeenCalledWith({
      where: {
        workflowExecutionId: 'execution-id',
        workflowVersionId: 'version-3',
      },
      orderBy: { taskDefinitionId: 'asc' },
    });
    expect(transaction.outbox.create).toHaveBeenCalledWith({
      data: {
        eventType: 'workflow.execution.created',
        aggregateType: 'WorkflowExecution',
        aggregateId: 'execution-id',
        payload: {
          organizationId: 'org-id',
          workflowId: 'workflow-id',
          workflowVersionId: 'version-3',
          workflowExecutionId: 'execution-id',
          correlationId: expect.any(String),
          traceId: expect.any(String),
        },
      },
    });
    expect(result.workflowVersionId).toBe('version-3');
    expect(result.taskExecutions).toEqual(taskExecutions);
  });

  it('does not create executions against draft or archived versions', async () => {
    const { prisma, transaction } = createHarness();
    transaction.workflowVersion.findFirst.mockResolvedValue(null);
    const service = new ExecutionsService(prisma as unknown as PrismaService);

    await expect(
      service.create('org-id', 'workflow-id', 'user-id', {}),
    ).rejects.toBeInstanceOf(ConflictException);

    expect(transaction.workflowVersion.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          status: WorkflowVersionStatus.PUBLISHED,
        }),
      }),
    );
    expect(transaction.workflowExecution.create).not.toHaveBeenCalled();
    expect(transaction.taskExecution.createMany).not.toHaveBeenCalled();
  });

  it('rejects unknown workflows and archived workflows', async () => {
    const { prisma, transaction } = createHarness();
    const service = new ExecutionsService(prisma as unknown as PrismaService);
    transaction.$queryRaw.mockResolvedValue([]);

    await expect(
      service.create('org-id', 'missing-workflow', 'user-id', {}),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(transaction.workflowVersion.findFirst).not.toHaveBeenCalled();

    transaction.$queryRaw.mockResolvedValue([
      { id: 'workflow-id', archivedAt: new Date() },
    ]);
    await expect(
      service.create('org-id', 'workflow-id', 'user-id', {}),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(transaction.workflowVersion.findFirst).not.toHaveBeenCalled();
  });

  it('enforces organization membership and scopes version lookup to that organization', async () => {
    const { prisma, transaction } = createHarness();
    transaction.organizationMember.findUnique.mockResolvedValue(null);
    const service = new ExecutionsService(prisma as unknown as PrismaService);

    await expect(
      service.create('foreign-org-id', 'workflow-id', 'user-id', {}),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(transaction.$queryRaw).not.toHaveBeenCalled();
    expect(transaction.workflowExecution.create).not.toHaveBeenCalled();
  });

  it('waits for a concurrent publisher before selecting the published version', async () => {
    const { prisma, transaction } = createHarness();
    let releasePublish!: () => void;
    let publishCommitted = false;
    const publishHoldingLock = new Promise<void>((resolve) => {
      releasePublish = resolve;
    });
    transaction.$queryRaw.mockImplementation(async () => {
      await publishHoldingLock;
      return [{ id: 'workflow-id', archivedAt: null }] as never;
    });
    transaction.workflowVersion.findFirst.mockImplementation(async () => {
      expect(publishCommitted).toBe(true);
      return {
        id: 'version-3',
        taskDefinitions: [
          {
            id: 'task-a',
            maxAttempts: 4,
            retryInitialDelaySeconds: 5,
            retryMaxDelaySeconds: 300,
            retryBackoffMultiplier: 2,
            retryJitterRatio: 0.2,
          },
          {
            id: 'task-b',
            maxAttempts: 2,
            retryInitialDelaySeconds: 10,
            retryMaxDelaySeconds: 120,
            retryBackoffMultiplier: 1.5,
            retryJitterRatio: 0.1,
          },
        ],
      };
    });
    const service = new ExecutionsService(prisma as unknown as PrismaService);
    const executionPromise = service.create(
      'org-id',
      'workflow-id',
      'user-id',
      {},
    );

    await vi.waitFor(() =>
      expect(transaction.$queryRaw).toHaveBeenCalledOnce(),
    );
    expect(transaction.workflowVersion.findFirst).not.toHaveBeenCalled();
    publishCommitted = true;
    releasePublish();
    await expect(executionPromise).resolves.toMatchObject({
      workflowVersionId: 'version-3',
    });
    expect(transaction.workflowVersion.findFirst).toHaveBeenCalledOnce();
  });

  it('returns an execution scoped to the organization and workflow with attempts and outbox rows', async () => {
    const organizationMember = {
      findUnique: vi.fn().mockResolvedValue({ id: 'membership-id' }),
    };
    const workflowExecution = {
      findFirst: vi.fn().mockResolvedValue({
        id: 'execution-id',
        organizationId: 'org-id',
        workflowVersionId: 'version-id',
        workflowVersion: { workflowId: 'workflow-id' },
        status: WorkflowExecutionStatus.COMPLETED,
        taskExecutions: [
          {
            id: 'task-execution-id',
            attempts: [{ id: 'attempt-id', attemptNumber: 1 }],
          },
        ],
      }),
    };
    const outbox = {
      findMany: vi
        .fn()
        .mockResolvedValue([{ id: 'outbox-id', status: 'PUBLISHED' }]),
    };
    const prisma = {
      organizationMember,
      workflowExecution,
      outbox,
    };
    const service = new ExecutionsService(prisma as unknown as PrismaService);

    const result = await service.get(
      'org-id',
      'workflow-id',
      'execution-id',
      'user-id',
    );

    expect(organizationMember.findUnique).toHaveBeenCalledWith({
      where: {
        userId_organizationId: { userId: 'user-id', organizationId: 'org-id' },
      },
      select: { id: true },
    });
    expect(workflowExecution.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: 'execution-id',
          organizationId: 'org-id',
          workflowVersion: { workflowId: 'workflow-id' },
        },
      }),
    );
    expect(outbox.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          OR: [
            { aggregateType: 'WorkflowExecution', aggregateId: 'execution-id' },
            {
              aggregateType: 'TaskExecution',
              aggregateId: { in: ['task-execution-id'] },
            },
          ],
        },
      }),
    );
    expect(result).toMatchObject({
      id: 'execution-id',
      outbox: [{ id: 'outbox-id', status: 'PUBLISHED' }],
    });
  });

  it('rejects execution reads for non-members and unknown executions', async () => {
    const prisma = {
      organizationMember: { findUnique: vi.fn().mockResolvedValue(null) },
      workflowExecution: { findFirst: vi.fn() },
      outbox: { findMany: vi.fn() },
    };
    const service = new ExecutionsService(prisma as unknown as PrismaService);
    await expect(
      service.get('foreign-org-id', 'workflow-id', 'execution-id', 'user-id'),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.workflowExecution.findFirst).not.toHaveBeenCalled();

    prisma.organizationMember.findUnique.mockResolvedValue({
      id: 'membership-id',
    });
    prisma.workflowExecution.findFirst.mockResolvedValue(null);
    await expect(
      service.get('org-id', 'workflow-id', 'missing-id', 'user-id'),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.outbox.findMany).not.toHaveBeenCalled();
  });
});

import { NotFoundException } from '@nestjs/common';
import {
  TaskExecutionStatus,
  WorkflowExecutionStatus,
} from '../../generated/prisma/client.js';
import type { PrismaService } from '../../prisma/services/prisma.service.js';
import { ExecutionInspectionService } from './execution-inspection.service.js';

function createHarness() {
  const prisma = {
    organizationMember: { findUnique: vi.fn() },
    workflowExecution: { findFirst: vi.fn() },
    taskExecution: {
      findMany: vi.fn(),
      findFirst: vi.fn(),
      count: vi.fn(),
    },
    taskDependency: { findMany: vi.fn() },
    workflowEvent: {
      findFirst: vi.fn(),
      findMany: vi.fn(),
      count: vi.fn(),
    },
    outbox: { findMany: vi.fn() },
  };
  prisma.organizationMember.findUnique.mockResolvedValue({ id: 'member-1' });
  return prisma;
}

describe('ExecutionInspectionService', () => {
  it('lists paginated tasks with safe worker/lease data in a constant number of queries', async () => {
    const prisma = createHarness();
    prisma.workflowExecution.findFirst.mockResolvedValue({ id: 'execution-1' });
    const now = new Date('2026-12-30T12:00:00.000Z');
    prisma.taskExecution.findMany.mockResolvedValue([
      {
        id: 'task-1',
        workflowExecutionId: 'execution-1',
        workflowVersionId: 'version-1',
        taskDefinitionId: 'definition-1',
        status: TaskExecutionStatus.RUNNING,
        error: null,
        attemptCount: 1,
        maxAttempts: 3,
        retryInitialDelaySeconds: 5,
        retryMaxDelaySeconds: 60,
        retryBackoffMultiplier: 2,
        retryJitterRatio: 0,
        nextRetryAt: null,
        createdAt: now,
        updatedAt: now,
        startedAt: now,
        completedAt: null,
        taskDefinition: {
          taskKey: 'root',
          name: 'Root',
          handlerKey: 'test.root',
        },
        lease: {
          workerId: 'worker-1',
          leaseToken: 'secret-lease-token',
          fencingToken: 7n,
          acquiredAt: now,
          expiresAt: new Date(now.getTime() - 30_000),
          renewedAt: null,
          worker: { status: 'ONLINE', lastHeartbeatAt: now },
        },
        approvalRequest: null,
        _count: { attempts: 1 },
      },
    ]);
    prisma.taskExecution.count.mockResolvedValue(11);
    const service = new ExecutionInspectionService(
      prisma as unknown as PrismaService,
    );

    const first = await service.listTasks(
      'org-1',
      'workflow-1',
      'execution-1',
      'user-1',
      { page: 2, limit: 5, status: TaskExecutionStatus.RUNNING },
    );
    const second = await service.listTasks(
      'org-1',
      'workflow-1',
      'execution-1',
      'user-1',
      { page: 1, limit: 50 },
    );

    expect(first).toMatchObject({
      page: 2,
      limit: 5,
      total: 11,
      totalPages: 3,
    });
    expect(first.data[0]).toMatchObject({
      id: 'task-1',
      attempts: { total: 1 },
      worker: {
        workerId: 'worker-1',
        status: 'ONLINE',
        fencingToken: '7',
        leaseExpired: true,
      },
    });
    expect(first.data[0]?.worker).not.toHaveProperty('leaseToken');
    expect(second.page).toBe(1);
    expect(prisma.organizationMember.findUnique).toHaveBeenCalledTimes(2);
    expect(prisma.workflowExecution.findFirst).toHaveBeenCalledTimes(2);
    expect(prisma.taskExecution.findMany).toHaveBeenCalledTimes(2);
    expect(prisma.taskExecution.count).toHaveBeenCalledTimes(2);
    expect(prisma.taskExecution.findMany.mock.calls[0]?.[0]).toMatchObject({
      where: {
        workflowExecutionId: 'execution-1',
        status: TaskExecutionStatus.RUNNING,
      },
      skip: 5,
      take: 5,
    });
    expect(prisma.workflowExecution.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: 'execution-1',
          organizationId: 'org-1',
          workflowVersion: { workflowId: 'workflow-1' },
        },
      }),
    );
  });

  it('paginates sanitized event history by keyset cursor without duplicate rows', async () => {
    const prisma = createHarness();
    prisma.workflowExecution.findFirst.mockResolvedValue({ id: 'execution-1' });
    const occurredAt = new Date('2026-12-30T12:00:00.000Z');
    prisma.workflowEvent.count.mockResolvedValue(3);
    prisma.workflowEvent.findMany
      .mockResolvedValueOnce([
        {
          id: 'event-1',
          workflowExecutionId: 'execution-1',
          taskExecutionId: null,
          eventType: 'workflow.execution.created',
          payload: { safe: 'visible', password: 'secret' },
          occurredAt,
          createdAt: occurredAt,
        },
        {
          id: 'event-2',
          workflowExecutionId: 'execution-1',
          taskExecutionId: null,
          eventType: 'workflow.execution.started',
          payload: { correlationId: 'corr-1' },
          occurredAt,
          createdAt: occurredAt,
        },
        {
          id: 'event-3',
          workflowExecutionId: 'execution-1',
          taskExecutionId: null,
          eventType: 'workflow.execution.completed',
          payload: {},
          occurredAt,
          createdAt: occurredAt,
        },
      ])
      .mockResolvedValueOnce([
        {
          id: 'event-3',
          workflowExecutionId: 'execution-1',
          taskExecutionId: null,
          eventType: 'workflow.execution.completed',
          payload: {},
          occurredAt,
          createdAt: occurredAt,
        },
      ]);
    prisma.workflowEvent.findFirst.mockResolvedValue({
      id: 'event-2',
      occurredAt,
    });
    const service = new ExecutionInspectionService(
      prisma as unknown as PrismaService,
    );

    const first = await service.listEvents(
      'org-1',
      'workflow-1',
      'execution-1',
      'user-1',
      { page: 1, limit: 2, order: 'asc' },
    );
    const second = await service.listEvents(
      'org-1',
      'workflow-1',
      'execution-1',
      'user-1',
      { page: 1, limit: 2, order: 'asc', cursor: 'event-2' },
    );

    expect(first).toMatchObject({
      total: 3,
      totalPages: 2,
      hasMore: true,
      nextCursor: 'event-2',
      order: 'asc',
    });
    expect(first.data).toHaveLength(2);
    expect(first.data[0]?.payload).toEqual({ safe: 'visible' });
    expect(second).toMatchObject({
      total: 3,
      hasMore: false,
      nextCursor: null,
    });
    expect(second.data.map((event) => event.id)).toEqual(['event-3']);
    expect(prisma.workflowEvent.findFirst).toHaveBeenCalledWith({
      where: { id: 'event-2', workflowExecutionId: 'execution-1' },
      select: { id: true, occurredAt: true },
    });
    expect(prisma.workflowEvent.findMany.mock.calls[1]?.[0]).toMatchObject({
      where: {
        workflowExecutionId: 'execution-1',
        OR: [
          { occurredAt: { gt: occurredAt } },
          { occurredAt, id: { gt: 'event-2' } },
        ],
      },
      orderBy: [{ occurredAt: 'asc' }, { id: 'asc' }],
      take: 3,
    });
    expect(prisma.workflowEvent.findMany.mock.calls[1]?.[0]).not.toHaveProperty(
      'skip',
    );
  });

  it('rejects unknown event cursors and out-of-tenant inspection', async () => {
    const prisma = createHarness();
    prisma.workflowExecution.findFirst.mockResolvedValueOnce({
      id: 'execution-1',
    });
    prisma.workflowEvent.findFirst.mockResolvedValue(null);
    const service = new ExecutionInspectionService(
      prisma as unknown as PrismaService,
    );
    await expect(
      service.listEvents('org-1', 'workflow-1', 'execution-1', 'user-1', {
        cursor: 'missing-event',
      }),
    ).rejects.toBeInstanceOf(NotFoundException);

    prisma.organizationMember.findUnique.mockResolvedValueOnce(null);
    await expect(
      service.summary('other-org', 'workflow-1', 'execution-1', 'user-1'),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.workflowExecution.findFirst).toHaveBeenCalledTimes(1);

    prisma.workflowExecution.findFirst.mockResolvedValueOnce(null);
    await expect(
      service.get('org-1', 'workflow-1', 'execution-1', 'user-1'),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('summarizes retries, skips, and approvals and maps branch dependencies in batches', async () => {
    const prisma = createHarness();
    const nextRetryAt = new Date('2026-12-30T12:05:00.000Z');
    prisma.workflowExecution.findFirst
      .mockResolvedValueOnce({
        id: 'execution-1',
        organizationId: 'org-1',
        workflowVersionId: 'version-1',
        status: WorkflowExecutionStatus.RUNNING,
        correlationId: 'corr-1',
        traceId: 'a'.repeat(32),
        error: null,
        createdAt: nextRetryAt,
        startedAt: nextRetryAt,
        completedAt: null,
        updatedAt: nextRetryAt,
        workflowVersion: { workflowId: 'workflow-1' },
        taskExecutions: [
          {
            id: 'task-1',
            status: TaskExecutionStatus.RETRY_WAIT,
            attemptCount: 2,
            maxAttempts: 3,
            nextRetryAt,
          },
          {
            id: 'task-2',
            status: TaskExecutionStatus.SKIPPED,
            attemptCount: 0,
            maxAttempts: 1,
            nextRetryAt: null,
          },
        ],
        approvalRequests: [
          { id: 'approval-1', status: 'PENDING' },
          { id: 'approval-2', status: 'APPROVED' },
        ],
      })
      .mockResolvedValueOnce({
        id: 'execution-1',
        workflowVersionId: 'version-1',
      });
    prisma.taskExecution.findMany.mockResolvedValue([
      {
        id: 'task-1',
        taskDefinitionId: 'definition-1',
        status: TaskExecutionStatus.RETRY_WAIT,
        completedAt: null,
        error: null,
        taskDefinition: {
          taskKey: 'root',
          name: 'Root',
          handlerKey: 'test.root',
        },
      },
      {
        id: 'task-2',
        taskDefinitionId: 'definition-2',
        status: TaskExecutionStatus.SKIPPED,
        completedAt: nextRetryAt,
        error: { code: 'DEPENDENCY_CONDITION_NOT_MET' },
        taskDefinition: {
          taskKey: 'skipped',
          name: 'Skipped',
          handlerKey: 'test.skipped',
        },
      },
    ]);
    prisma.taskDependency.findMany.mockResolvedValue([
      {
        dependentTaskId: 'definition-2',
        predecessorTaskId: 'definition-1',
        condition: 'SUCCESS',
      },
    ]);
    const service = new ExecutionInspectionService(
      prisma as unknown as PrismaService,
    );

    const summary = await service.summary(
      'org-1',
      'workflow-1',
      'execution-1',
      'user-1',
    );
    const branches = await service.branches(
      'org-1',
      'workflow-1',
      'execution-1',
      'user-1',
    );

    expect(summary).toMatchObject({
      id: 'execution-1',
      workflowId: 'workflow-1',
      status: WorkflowExecutionStatus.RUNNING,
      tasks: {
        total: 2,
        retrying: 1,
        skipped: 1,
        nextRetryAt,
        byStatus: { RETRY_WAIT: 1, SKIPPED: 1 },
      },
      attempts: { total: 2 },
      approvals: { total: 2, byStatus: { PENDING: 1, APPROVED: 1 } },
    });
    expect(branches.skipped).toEqual([
      {
        taskExecutionId: 'task-2',
        taskKey: 'skipped',
        name: 'Skipped',
        status: TaskExecutionStatus.SKIPPED,
        completedAt: nextRetryAt,
        reason: 'DEPENDENCY_CONDITION_NOT_MET',
      },
    ]);
    const skippedBranch = branches.branches.find(
      (branch) => branch.taskExecutionId === 'task-2',
    );
    expect(skippedBranch).toMatchObject({
      skipped: true,
      skipReason: 'DEPENDENCY_CONDITION_NOT_MET',
      dependencies: [
        {
          predecessorTaskExecutionId: 'task-1',
          predecessorTaskKey: 'root',
          predecessorStatus: TaskExecutionStatus.RETRY_WAIT,
          condition: 'SUCCESS',
        },
      ],
    });
    expect(prisma.taskExecution.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.taskDependency.findMany).toHaveBeenCalledTimes(1);
  });
});

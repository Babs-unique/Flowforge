import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma, TaskExecutionStatus } from '../../generated/prisma/client.js';
import { sanitizeAuditPayload } from '../../observability/audit/audit.js';
import { PrismaService } from '../../prisma/services/prisma.service.js';
import { ListExecutionEventsDto } from '../dto/list-execution-events.dto.js';
import { ListExecutionTasksDto } from '../dto/list-execution-tasks.dto.js';

const taskInspectionSelect = {
  id: true,
  workflowExecutionId: true,
  workflowVersionId: true,
  taskDefinitionId: true,
  status: true,
  error: true,
  attemptCount: true,
  maxAttempts: true,
  retryInitialDelaySeconds: true,
  retryMaxDelaySeconds: true,
  retryBackoffMultiplier: true,
  retryJitterRatio: true,
  nextRetryAt: true,
  createdAt: true,
  updatedAt: true,
  startedAt: true,
  completedAt: true,
  taskDefinition: {
    select: { taskKey: true, name: true, handlerKey: true },
  },
  lease: {
    select: {
      workerId: true,
      fencingToken: true,
      acquiredAt: true,
      expiresAt: true,
      renewedAt: true,
      worker: {
        select: { status: true, lastHeartbeatAt: true },
      },
    },
  },
  approvalRequest: {
    select: {
      id: true,
      status: true,
      decidedByUserId: true,
      decidedAt: true,
      createdAt: true,
    },
  },
  _count: { select: { attempts: true } },
} satisfies Prisma.TaskExecutionSelect;

function toSafeTaskInspection(
  task: Prisma.TaskExecutionGetPayload<{
    select: typeof taskInspectionSelect;
  }>,
) {
  const { lease, _count, ...rest } = task;
  const now = Date.now();
  return {
    ...rest,
    attempts: { total: _count.attempts },
    worker: lease
      ? {
          workerId: lease.workerId,
          status: lease.worker.status,
          lastHeartbeatAt: lease.worker.lastHeartbeatAt,
          leaseExpiresAt: lease.expiresAt,
          leaseExpired: lease.expiresAt.getTime() <= now,
          leaseAcquiredAt: lease.acquiredAt,
          leaseRenewedAt: lease.renewedAt,
          fencingToken: lease.fencingToken.toString(),
        }
      : null,
  };
}

function extractReasonCode(error: Prisma.JsonValue | null): string | null {
  if (
    error &&
    typeof error === 'object' &&
    !Array.isArray(error) &&
    ('code' in error || 'reason' in error)
  ) {
    const record = error as Record<string, unknown>;
    const value = record.code ?? record.reason;
    return typeof value === 'string' ? value.slice(0, 128) : null;
  }
  return null;
}

/**
 * Tenant-scoped read model for execution inspection. Each endpoint loads its
 * data in a small fixed number of batched queries (including worker/lease
 * status and attempt summaries) instead of issuing per-task or per-event
 * queries. Sensitive payload fields are stripped before leaving the process.
 */
@Injectable()
export class ExecutionInspectionService {
  constructor(private readonly prisma: PrismaService) {}

  async get(
    organizationId: string,
    workflowId: string,
    executionId: string,
    userId: string,
  ) {
    await this.requireMembership(organizationId, userId);

    // Scope the read to the organization and workflow so another tenant or
    // workflow cannot inspect execution internals by guessing an ID.
    const execution = await this.prisma.workflowExecution.findFirst({
      where: {
        id: executionId,
        organizationId,
        workflowVersion: { workflowId },
      },
      select: {
        id: true,
        organizationId: true,
        workflowVersionId: true,
        status: true,
        correlationId: true,
        traceId: true,
        input: true,
        result: true,
        error: true,
        createdAt: true,
        startedAt: true,
        completedAt: true,
        updatedAt: true,
        workflowVersion: { select: { workflowId: true } },
        approvalRequests: {
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          select: {
            id: true,
            workflowExecutionId: true,
            taskExecutionId: true,
            status: true,
            decidedByUserId: true,
            decidedAt: true,
            decisionComment: true,
            createdAt: true,
            updatedAt: true,
          },
        },
        taskExecutions: {
          orderBy: { taskDefinitionId: 'asc' },
          select: {
            id: true,
            workflowExecutionId: true,
            workflowVersionId: true,
            taskDefinitionId: true,
            status: true,
            input: true,
            result: true,
            error: true,
            attemptCount: true,
            maxAttempts: true,
            retryInitialDelaySeconds: true,
            retryMaxDelaySeconds: true,
            retryBackoffMultiplier: true,
            retryJitterRatio: true,
            nextRetryAt: true,
            createdAt: true,
            updatedAt: true,
            startedAt: true,
            completedAt: true,
            taskDefinition: {
              select: { taskKey: true, name: true, handlerKey: true },
            },
            lease: {
              select: {
                workerId: true,
                fencingToken: true,
                acquiredAt: true,
                expiresAt: true,
                renewedAt: true,
                worker: {
                  select: { status: true, lastHeartbeatAt: true },
                },
              },
            },
            approvalRequest: {
              select: {
                id: true,
                status: true,
                decidedByUserId: true,
                decidedAt: true,
                createdAt: true,
              },
            },
            attempts: {
              orderBy: { attemptNumber: 'asc' },
              select: {
                id: true,
                attemptNumber: true,
                status: true,
                workerId: true,
                startedAt: true,
                lastHeartbeatAt: true,
                completedAt: true,
                error: true,
                result: true,
                createdAt: true,
              },
            },
          },
        },
      },
    });
    if (!execution) {
      throw new NotFoundException('Workflow execution not found');
    }

    const taskExecutionIds = execution.taskExecutions.map((task) => task.id);
    const outbox = await this.prisma.outbox.findMany({
      where: {
        OR: [
          { aggregateType: 'WorkflowExecution', aggregateId: execution.id },
          ...(taskExecutionIds.length > 0
            ? [
                {
                  aggregateType: 'TaskExecution',
                  aggregateId: { in: taskExecutionIds },
                },
              ]
            : []),
        ],
      },
      orderBy: { createdAt: 'asc' },
      select: {
        id: true,
        eventType: true,
        aggregateType: true,
        aggregateId: true,
        status: true,
        attempts: true,
        lastError: true,
        createdAt: true,
        updatedAt: true,
        publishedAt: true,
      },
    });

    const { approvalRequests, workflowVersion, ...executionFields } = execution;
    return {
      ...executionFields,
      workflowId: workflowVersion.workflowId,
      approvals: approvalRequests,
      taskExecutions: execution.taskExecutions.map((task) => ({
        ...task,
        lease: task.lease
          ? {
              ...task.lease,
              fencingToken: task.lease.fencingToken.toString(),
              expired: task.lease.expiresAt.getTime() <= Date.now(),
            }
          : null,
      })),
      outbox,
    };
  }

  async summary(
    organizationId: string,
    workflowId: string,
    executionId: string,
    userId: string,
  ) {
    await this.requireMembership(organizationId, userId);
    const execution = await this.prisma.workflowExecution.findFirst({
      where: {
        id: executionId,
        organizationId,
        workflowVersion: { workflowId },
      },
      select: {
        id: true,
        organizationId: true,
        workflowVersionId: true,
        status: true,
        correlationId: true,
        traceId: true,
        createdAt: true,
        startedAt: true,
        completedAt: true,
        updatedAt: true,
        error: true,
        workflowVersion: { select: { workflowId: true } },
        taskExecutions: {
          select: {
            id: true,
            status: true,
            attemptCount: true,
            maxAttempts: true,
            nextRetryAt: true,
          },
        },
        approvalRequests: {
          select: { id: true, status: true },
        },
      },
    });
    if (!execution) {
      throw new NotFoundException('Workflow execution not found');
    }

    const taskStatusCounts: Record<string, number> = {};
    let retryingTasks = 0;
    let skippedTasks = 0;
    let nextRetryAt: Date | null = null;
    let attempts = 0;
    for (const task of execution.taskExecutions) {
      taskStatusCounts[task.status] = (taskStatusCounts[task.status] ?? 0) + 1;
      attempts += task.attemptCount;
      if (task.status === TaskExecutionStatus.RETRY_WAIT) retryingTasks += 1;
      if (task.status === TaskExecutionStatus.SKIPPED) skippedTasks += 1;
      if (
        task.nextRetryAt &&
        (!nextRetryAt || task.nextRetryAt < nextRetryAt)
      ) {
        nextRetryAt = task.nextRetryAt;
      }
    }
    const approvalStatusCounts: Record<string, number> = {};
    for (const approval of execution.approvalRequests) {
      approvalStatusCounts[approval.status] =
        (approvalStatusCounts[approval.status] ?? 0) + 1;
    }

    return {
      id: execution.id,
      organizationId: execution.organizationId,
      workflowId: execution.workflowVersion?.workflowId ?? workflowId,
      workflowVersionId: execution.workflowVersionId,
      status: execution.status,
      correlationId: execution.correlationId,
      traceId: execution.traceId,
      createdAt: execution.createdAt,
      startedAt: execution.startedAt,
      completedAt: execution.completedAt,
      updatedAt: execution.updatedAt,
      error: execution.error,
      tasks: {
        total: execution.taskExecutions.length,
        byStatus: taskStatusCounts,
        retrying: retryingTasks,
        skipped: skippedTasks,
        nextRetryAt,
      },
      attempts: { total: attempts },
      approvals: {
        total: execution.approvalRequests.length,
        byStatus: approvalStatusCounts,
      },
    };
  }

  async listTasks(
    organizationId: string,
    workflowId: string,
    executionId: string,
    userId: string,
    query: ListExecutionTasksDto = new ListExecutionTasksDto(),
  ) {
    await this.requireMembership(organizationId, userId);
    await this.requireScopedExecution(organizationId, workflowId, executionId);
    const page = query.page ?? 1;
    const limit = query.limit ?? 50;
    const where: Prisma.TaskExecutionWhereInput = {
      workflowExecutionId: executionId,
      ...(query.status !== undefined ? { status: query.status } : {}),
    };
    const [rows, total] = await Promise.all([
      this.prisma.taskExecution.findMany({
        where,
        orderBy: [{ taskDefinition: { taskKey: 'asc' } }, { id: 'asc' }],
        skip: (page - 1) * limit,
        take: limit,
        select: taskInspectionSelect,
      }),
      this.prisma.taskExecution.count({ where }),
    ]);

    return {
      data: rows.map(toSafeTaskInspection),
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit),
    };
  }

  async listTaskAttempts(
    organizationId: string,
    workflowId: string,
    executionId: string,
    taskExecutionId: string,
    userId: string,
  ) {
    await this.requireMembership(organizationId, userId);
    await this.requireScopedExecution(organizationId, workflowId, executionId);
    const task = await this.prisma.taskExecution.findFirst({
      where: { id: taskExecutionId, workflowExecutionId: executionId },
      select: {
        id: true,
        taskDefinitionId: true,
        status: true,
        attemptCount: true,
        maxAttempts: true,
        nextRetryAt: true,
        taskDefinition: {
          select: { taskKey: true, name: true, handlerKey: true },
        },
        attempts: {
          orderBy: [{ attemptNumber: 'asc' }, { id: 'asc' }],
          select: {
            id: true,
            attemptNumber: true,
            status: true,
            workerId: true,
            startedAt: true,
            lastHeartbeatAt: true,
            completedAt: true,
            error: true,
            createdAt: true,
          },
        },
      },
    });
    if (!task) {
      throw new NotFoundException('Task execution not found');
    }
    return {
      executionId,
      task,
      retries: {
        attemptCount: task.attemptCount,
        maxAttempts: task.maxAttempts,
        remainingAttempts: Math.max(0, task.maxAttempts - task.attemptCount),
        nextRetryAt: task.nextRetryAt,
      },
    };
  }

  async branches(
    organizationId: string,
    workflowId: string,
    executionId: string,
    userId: string,
  ) {
    await this.requireMembership(organizationId, userId);
    const execution = await this.prisma.workflowExecution.findFirst({
      where: {
        id: executionId,
        organizationId,
        workflowVersion: { workflowId },
      },
      select: { id: true, workflowVersionId: true },
    });
    if (!execution) {
      throw new NotFoundException('Workflow execution not found');
    }
    const [tasks, dependencies] = await Promise.all([
      this.prisma.taskExecution.findMany({
        where: { workflowExecutionId: executionId },
        orderBy: [{ taskDefinition: { taskKey: 'asc' } }, { id: 'asc' }],
        select: {
          id: true,
          taskDefinitionId: true,
          status: true,
          completedAt: true,
          error: true,
          taskDefinition: {
            select: { taskKey: true, name: true, handlerKey: true },
          },
        },
      }),
      this.prisma.taskDependency.findMany({
        where: { workflowVersionId: execution.workflowVersionId },
        orderBy: [{ dependentTaskId: 'asc' }, { predecessorTaskId: 'asc' }],
        select: {
          dependentTaskId: true,
          predecessorTaskId: true,
          condition: true,
        },
      }),
    ]);
    const tasksByDefinitionId = new Map(
      tasks.map((task) => [task.taskDefinitionId, task]),
    );
    const dependenciesByDependent = new Map<
      string,
      Array<{
        predecessorTaskExecutionId?: string;
        predecessorTaskKey?: string;
        predecessorStatus?: TaskExecutionStatus;
        condition: string;
      }>
    >();
    for (const dependency of dependencies) {
      const predecessor = tasksByDefinitionId.get(dependency.predecessorTaskId);
      const entries =
        dependenciesByDependent.get(dependency.dependentTaskId) ?? [];
      entries.push({
        ...(predecessor ? { predecessorTaskExecutionId: predecessor.id } : {}),
        ...(predecessor
          ? { predecessorTaskKey: predecessor.taskDefinition.taskKey }
          : {}),
        ...(predecessor ? { predecessorStatus: predecessor.status } : {}),
        condition: dependency.condition,
      });
      dependenciesByDependent.set(dependency.dependentTaskId, entries);
    }
    return {
      executionId,
      skipped: tasks
        .filter((task) => task.status === TaskExecutionStatus.SKIPPED)
        .map((task) => ({
          taskExecutionId: task.id,
          taskKey: task.taskDefinition.taskKey,
          name: task.taskDefinition.name,
          status: task.status,
          completedAt: task.completedAt,
          reason: extractReasonCode(task.error),
        })),
      branches: tasks.map((task) => ({
        taskExecutionId: task.id,
        taskDefinitionId: task.taskDefinitionId,
        taskKey: task.taskDefinition.taskKey,
        name: task.taskDefinition.name,
        handlerKey: task.taskDefinition.handlerKey,
        status: task.status,
        dependencies: dependenciesByDependent.get(task.taskDefinitionId) ?? [],
        skipped: task.status === TaskExecutionStatus.SKIPPED,
        skipReason:
          task.status === TaskExecutionStatus.SKIPPED
            ? extractReasonCode(task.error)
            : null,
      })),
    };
  }

  async listEvents(
    organizationId: string,
    workflowId: string,
    executionId: string,
    userId: string,
    query: ListExecutionEventsDto = new ListExecutionEventsDto(),
  ) {
    await this.requireMembership(organizationId, userId);
    await this.requireScopedExecution(organizationId, workflowId, executionId);
    const limit = query.limit ?? 50;
    const order = query.order ?? 'asc';
    const page = query.page ?? 1;
    let cursorFilter: Prisma.WorkflowEventWhereInput | undefined;
    if (query.cursor) {
      const cursor = await this.prisma.workflowEvent.findFirst({
        where: {
          id: query.cursor,
          workflowExecutionId: executionId,
        },
        select: { id: true, occurredAt: true },
      });
      if (!cursor) {
        throw new NotFoundException('Execution event cursor not found');
      }
      cursorFilter =
        order === 'asc'
          ? {
              OR: [
                { occurredAt: { gt: cursor.occurredAt } },
                {
                  occurredAt: cursor.occurredAt,
                  id: { gt: cursor.id },
                },
              ],
            }
          : {
              OR: [
                { occurredAt: { lt: cursor.occurredAt } },
                {
                  occurredAt: cursor.occurredAt,
                  id: { lt: cursor.id },
                },
              ],
            };
    }
    const where: Prisma.WorkflowEventWhereInput = {
      workflowExecutionId: executionId,
      ...cursorFilter,
    };
    const [rows, total] = await Promise.all([
      this.prisma.workflowEvent.findMany({
        where,
        orderBy:
          order === 'asc'
            ? [{ occurredAt: 'asc' }, { id: 'asc' }]
            : [{ occurredAt: 'desc' }, { id: 'desc' }],
        ...(query.cursor ? {} : { skip: (page - 1) * limit }),
        take: limit + 1,
        select: {
          id: true,
          workflowExecutionId: true,
          taskExecutionId: true,
          eventType: true,
          payload: true,
          occurredAt: true,
          createdAt: true,
        },
      }),
      this.prisma.workflowEvent.count({
        where: { workflowExecutionId: executionId },
      }),
    ]);
    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const data = pageRows.map((event) => ({
      ...event,
      payload: sanitizeAuditPayload(event.payload) ?? {},
    }));
    return {
      data,
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit),
      nextCursor: hasMore ? (pageRows[pageRows.length - 1]?.id ?? null) : null,
      hasMore,
      order,
    };
  }

  private async requireMembership(
    organizationId: string,
    userId: string,
  ): Promise<void> {
    const membership = await this.prisma.organizationMember.findUnique({
      where: { userId_organizationId: { userId, organizationId } },
      select: { id: true },
    });
    if (!membership) {
      throw new NotFoundException('Organization not found');
    }
  }

  private async requireScopedExecution(
    organizationId: string,
    workflowId: string,
    executionId: string,
  ): Promise<void> {
    const execution = await this.prisma.workflowExecution.findFirst({
      where: {
        id: executionId,
        organizationId,
        workflowVersion: { workflowId },
      },
      select: { id: true },
    });
    if (!execution) {
      throw new NotFoundException('Workflow execution not found');
    }
  }
}

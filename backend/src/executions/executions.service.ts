import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  OrganizationRole,
  OutboxStatus,
  Prisma,
  TaskExecutionStatus,
  WorkflowExecutionStatus,
  WorkflowVersionStatus,
} from '../generated/prisma/client.js';
import { DependencyService } from '../dependency/dependency.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { PAUSED_OUTBOX_DEFER_REASON } from '../scheduler/scheduler.constants.js';
import type { CreateExecutionDto } from './dto/create-execution.dto.js';

const CONTROL_ROLES: OrganizationRole[] = [
  OrganizationRole.OWNER,
  OrganizationRole.ADMIN,
];

const CANCELLABLE_TASK_STATUSES: TaskExecutionStatus[] = [
  TaskExecutionStatus.BLOCKED,
  TaskExecutionStatus.READY,
  TaskExecutionStatus.QUEUED,
  TaskExecutionStatus.RETRY_WAIT,
  TaskExecutionStatus.WAITING_APPROVAL,
];

const WORKFLOW_CANCELLED_ERROR = {
  name: 'WorkflowCancelledError',
  message: 'Workflow execution was cancelled',
  category: 'timeout',
  retryable: false,
  code: 'WORKFLOW_CANCELLED',
} as Prisma.InputJsonObject;

@Injectable()
export class ExecutionsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly dependencies?: DependencyService,
  ) {}

  async create(
    organizationId: string,
    workflowId: string,
    userId: string,
    dto: CreateExecutionDto,
  ) {
    // Version selection, execution creation, task snapshots, and the creation
    // event commit together so each accepted request is durably schedulable.
    return this.prisma.$transaction(async (transaction) => {
      const membership = await transaction.organizationMember.findUnique({
        where: { userId_organizationId: { userId, organizationId } },
        select: { role: true },
      });
      if (!membership) {
        throw new NotFoundException('Organization not found');
      }

      const workflows = await transaction.$queryRaw<
        { id: string; archivedAt: Date | null }[]
      >`
        SELECT "id", "archivedAt"
        FROM "Workflow"
        WHERE "id" = ${workflowId}::uuid
          AND "organizationId" = ${organizationId}::uuid
        FOR UPDATE
      `;
      const workflow = workflows[0];
      if (!workflow) {
        throw new NotFoundException('Workflow not found');
      }
      if (workflow.archivedAt !== null) {
        throw new ConflictException(
          'Archived workflows cannot start new executions',
        );
      }

      // Pin to the latest published version inside this transaction; clients
      // cannot select a draft or race a concurrent publication.
      const version = await transaction.workflowVersion.findFirst({
        where: {
          workflowId,
          organizationId,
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
      if (!version) {
        throw new ConflictException(
          'Workflow has no published version to execute',
        );
      }

      const execution = await transaction.workflowExecution.create({
        data: {
          organizationId,
          workflowVersionId: version.id,
          status: WorkflowExecutionStatus.PENDING,
          ...(dto.input !== undefined ? { input: dto.input } : {}),
        },
        select: {
          id: true,
          organizationId: true,
          workflowVersionId: true,
          status: true,
          input: true,
          createdAt: true,
        },
      });

      if (version.taskDefinitions.length > 0) {
        await transaction.taskExecution.createMany({
          data: version.taskDefinitions.map((task) => ({
            workflowExecutionId: execution.id,
            workflowVersionId: version.id,
            taskDefinitionId: task.id,
            status: TaskExecutionStatus.BLOCKED,
            maxAttempts: task.maxAttempts,
            retryInitialDelaySeconds: task.retryInitialDelaySeconds,
            retryMaxDelaySeconds: task.retryMaxDelaySeconds,
            retryBackoffMultiplier: task.retryBackoffMultiplier,
            retryJitterRatio: task.retryJitterRatio,
          })),
        });
      }

      const taskExecutions = await transaction.taskExecution.findMany({
        where: {
          workflowExecutionId: execution.id,
          workflowVersionId: version.id,
        },
        orderBy: { taskDefinitionId: 'asc' },
      });

      await transaction.outbox.create({
        data: {
          eventType: 'workflow.execution.created',
          aggregateType: 'WorkflowExecution',
          aggregateId: execution.id,
          payload: {
            organizationId,
            workflowId,
            workflowVersionId: version.id,
            workflowExecutionId: execution.id,
          },
        },
      });

      return { ...execution, taskExecutions };
    });
  }

  async pause(
    organizationId: string,
    workflowId: string,
    executionId: string,
    userId: string,
  ) {
    return this.prisma.$transaction(async (transaction) => {
      await this.requireControlRole(transaction, organizationId, userId);
      const execution = await this.lockScopedExecution(
        transaction,
        organizationId,
        workflowId,
        executionId,
      );
      if (!execution) {
        throw new NotFoundException('Workflow execution not found');
      }
      if (execution.status !== WorkflowExecutionStatus.RUNNING) {
        throw new ConflictException(
          'Only running workflow executions can be paused',
        );
      }
      const update = await transaction.workflowExecution.updateMany({
        where: {
          id: executionId,
          status: WorkflowExecutionStatus.RUNNING,
        },
        data: { status: WorkflowExecutionStatus.PAUSED },
      });
      if (update.count !== 1) {
        throw new ConflictException(
          'Workflow execution state changed before it could be paused',
        );
      }
      await transaction.workflowEvent.create({
        data: {
          workflowExecutionId: executionId,
          eventType: 'workflow.execution.paused',
          payload: {
            actorUserId: userId,
            previousStatus: execution.status,
          },
        },
      });
      return this.loadControlView(transaction, executionId);
    });
  }

  async resume(
    organizationId: string,
    workflowId: string,
    executionId: string,
    userId: string,
  ) {
    return this.prisma.$transaction(async (transaction) => {
      await this.requireControlRole(transaction, organizationId, userId);
      const execution = await this.lockScopedExecution(
        transaction,
        organizationId,
        workflowId,
        executionId,
      );
      if (!execution) {
        throw new NotFoundException('Workflow execution not found');
      }
      if (execution.status !== WorkflowExecutionStatus.PAUSED) {
        throw new ConflictException(
          'Only paused workflow executions can be resumed',
        );
      }
      const update = await transaction.workflowExecution.updateMany({
        where: {
          id: executionId,
          status: WorkflowExecutionStatus.PAUSED,
        },
        data: { status: WorkflowExecutionStatus.RUNNING },
      });
      if (update.count !== 1) {
        throw new ConflictException(
          'Workflow execution state changed before it could be resumed',
        );
      }
      await transaction.workflowEvent.create({
        data: {
          workflowExecutionId: executionId,
          eventType: 'workflow.execution.resumed',
          payload: {
            actorUserId: userId,
            previousStatus: execution.status,
          },
        },
      });

      // Re-evaluate dependency readiness inside the same transaction. This
      // lets branches that were resolved while paused (including active
      // handler completions) become READY before the scheduler dispatches.
      if (this.dependencies) {
        for (let pass = 0; pass < 1000; pass += 1) {
          const blockedTasks = await transaction.taskExecution.findMany({
            where: {
              workflowExecutionId: executionId,
              status: TaskExecutionStatus.BLOCKED,
            },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
            select: { id: true },
          });
          if (blockedTasks.length === 0) break;
          let changed = false;
          for (const task of blockedTasks) {
            const result = await this.dependencies.evaluateTaskDependencies(
              task.id,
              transaction,
            );
            if (
              result === 'ready' ||
              result === 'waiting-approval' ||
              result === 'skipped'
            ) {
              changed = true;
            }
          }
          if (!changed) break;
        }
      }

      const taskExecutions = await transaction.taskExecution.findMany({
        where: { workflowExecutionId: executionId },
        select: { id: true },
      });
      const taskExecutionIds = taskExecutions.map((task) => task.id);
      if (taskExecutionIds.length > 0) {
        await transaction.outbox.updateMany({
          where: {
            eventType: 'task.execution.dispatch',
            aggregateType: 'TaskExecution',
            aggregateId: { in: taskExecutionIds },
            status: { in: [OutboxStatus.PENDING, OutboxStatus.FAILED] },
            lastError: PAUSED_OUTBOX_DEFER_REASON,
          },
          data: { nextAttemptAt: null, lastError: null },
        });
      }

      return this.loadControlView(transaction, executionId);
    });
  }

  async cancel(
    organizationId: string,
    workflowId: string,
    executionId: string,
    userId: string,
  ) {
    return this.prisma.$transaction(async (transaction) => {
      await this.requireControlRole(transaction, organizationId, userId);
      const execution = await this.lockScopedExecution(
        transaction,
        organizationId,
        workflowId,
        executionId,
      );
      if (!execution) {
        throw new NotFoundException('Workflow execution not found');
      }

      if (
        execution.status === WorkflowExecutionStatus.CANCELLING ||
        execution.status === WorkflowExecutionStatus.CANCELLED
      ) {
        return this.loadControlView(transaction, executionId);
      }
      if (
        execution.status !== WorkflowExecutionStatus.PENDING &&
        execution.status !== WorkflowExecutionStatus.RUNNING &&
        execution.status !== WorkflowExecutionStatus.PAUSED
      ) {
        throw new ConflictException(
          'Completed or failed workflow executions cannot be cancelled',
        );
      }

      const cancelledAt = new Date();
      const cancellableTasks = await transaction.taskExecution.findMany({
        where: {
          workflowExecutionId: executionId,
          status: { in: CANCELLABLE_TASK_STATUSES },
        },
        select: { id: true },
      });
      const cancelledTaskIds = cancellableTasks.map((task) => task.id);
      if (cancelledTaskIds.length > 0) {
        await transaction.taskExecution.updateMany({
          where: {
            workflowExecutionId: executionId,
            id: { in: cancelledTaskIds },
            status: { in: CANCELLABLE_TASK_STATUSES },
          },
          data: {
            status: TaskExecutionStatus.CANCELLED,
            error: WORKFLOW_CANCELLED_ERROR,
            nextRetryAt: null,
            completedAt: cancelledAt,
          },
        });
        await transaction.outbox.updateMany({
          where: {
            eventType: 'task.execution.dispatch',
            aggregateType: 'TaskExecution',
            aggregateId: { in: cancelledTaskIds },
            status: {
              in: [
                OutboxStatus.PENDING,
                OutboxStatus.FAILED,
                OutboxStatus.PROCESSING,
              ],
            },
          },
          data: {
            status: OutboxStatus.CANCELLED,
            lockedAt: null,
            nextAttemptAt: null,
            lastError: 'Workflow execution cancelled',
          },
        });
      }

      const activeTasks = await transaction.taskExecution.count({
        where: {
          workflowExecutionId: executionId,
          status: TaskExecutionStatus.RUNNING,
        },
      });
      const nextStatus =
        activeTasks > 0
          ? WorkflowExecutionStatus.CANCELLING
          : WorkflowExecutionStatus.CANCELLED;
      const update = await transaction.workflowExecution.updateMany({
        where: { id: executionId, status: execution.status },
        data: {
          status: nextStatus,
          ...(nextStatus === WorkflowExecutionStatus.CANCELLED
            ? { completedAt: cancelledAt }
            : {}),
        },
      });
      if (update.count !== 1) {
        throw new ConflictException(
          'Workflow execution state changed before it could be cancelled',
        );
      }
      await transaction.workflowEvent.create({
        data: {
          workflowExecutionId: executionId,
          eventType:
            nextStatus === WorkflowExecutionStatus.CANCELLED
              ? 'workflow.execution.cancelled'
              : 'workflow.execution.cancelling',
          payload: {
            actorUserId: userId,
            previousStatus: execution.status,
            cancelledTaskCount: cancelledTaskIds.length,
            activeTaskCount: activeTasks,
          },
        },
      });
      return this.loadControlView(transaction, executionId);
    });
  }

  private async requireControlRole(
    transaction: Prisma.TransactionClient,
    organizationId: string,
    userId: string,
  ): Promise<void> {
    const membership = await transaction.organizationMember.findUnique({
      where: { userId_organizationId: { userId, organizationId } },
      select: { role: true },
    });
    if (!membership) {
      throw new NotFoundException('Organization not found');
    }
    if (!CONTROL_ROLES.includes(membership.role)) {
      throw new ForbiddenException(
        'You do not have permission to control workflow executions',
      );
    }
  }

  private async lockScopedExecution(
    transaction: Prisma.TransactionClient,
    organizationId: string,
    workflowId: string,
    executionId: string,
  ): Promise<{ id: string; status: WorkflowExecutionStatus } | null> {
    const rows = await transaction.$queryRaw<
      { id: string; status: WorkflowExecutionStatus }[]
    >`
      SELECT we."id" AS "id", we."status"::text AS "status"
      FROM "WorkflowExecution" we
      INNER JOIN "WorkflowVersion" wv
        ON wv."id" = we."workflowVersionId"
       AND wv."organizationId" = we."organizationId"
      WHERE we."id" = ${executionId}::uuid
        AND we."organizationId" = ${organizationId}::uuid
        AND wv."workflowId" = ${workflowId}::uuid
      FOR UPDATE OF we
    `;
    return rows[0] ?? null;
  }

  private async loadControlView(
    transaction: Prisma.TransactionClient,
    executionId: string,
  ) {
    return transaction.workflowExecution.findUniqueOrThrow({
      where: { id: executionId },
      select: {
        id: true,
        organizationId: true,
        workflowVersionId: true,
        status: true,
        input: true,
        result: true,
        error: true,
        createdAt: true,
        startedAt: true,
        completedAt: true,
        updatedAt: true,
      },
    });
  }

  async get(
    organizationId: string,
    workflowId: string,
    executionId: string,
    userId: string,
  ) {
    const membership = await this.prisma.organizationMember.findUnique({
      where: { userId_organizationId: { userId, organizationId } },
      select: { id: true },
    });
    if (!membership) {
      throw new NotFoundException('Organization not found');
    }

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
        input: true,
        result: true,
        error: true,
        createdAt: true,
        startedAt: true,
        completedAt: true,
        updatedAt: true,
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

    return { ...execution, outbox };
  }
}

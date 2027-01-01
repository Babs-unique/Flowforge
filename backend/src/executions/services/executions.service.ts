import {
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  OrganizationRole,
  OutboxStatus,
  Prisma,
  TaskExecutionStatus,
  WorkflowExecutionStatus,
  WorkflowVersionStatus,
} from '../../generated/prisma/client.js';
import { DependencyService } from '../../dependency/services/dependency.service.js';
import { PrismaService } from '../../prisma/services/prisma.service.js';
import { PAUSED_OUTBOX_DEFER_REASON } from '../../scheduler/constants/scheduler.constants.js';
import { appendWorkflowEvent } from '../../observability/audit/audit.js';
import {
  currentCorrelationId,
  ensureTraceContext,
  getObservabilityContext,
  runWithObservabilityContext,
} from '../../observability/context/context.js';
import { recordWorkflowTransition } from '../../observability/metrics/metrics.js';
import type { CreateExecutionDto } from '../dto/create-execution.dto.js';
import { ExecutionInspectionService } from './execution-inspection.service.js';
import { ListExecutionEventsDto } from '../dto/list-execution-events.dto.js';
import { ListExecutionTasksDto } from '../dto/list-execution-tasks.dto.js';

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
  private readonly logger = new Logger(ExecutionsService.name);
  private readonly inspection: ExecutionInspectionService;

  constructor(
    private readonly prisma: PrismaService,
    private readonly dependencies?: DependencyService,
  ) {
    this.inspection = new ExecutionInspectionService(prisma);
  }

  async create(
    organizationId: string,
    workflowId: string,
    userId: string,
    dto: CreateExecutionDto,
  ) {
    const correlationId = currentCorrelationId();
    const trace = ensureTraceContext();
    // Version selection, execution creation, task snapshots, and the creation
    // event commit together so each accepted request is durably schedulable.
    return runWithObservabilityContext(
      {
        correlationId,
        traceId: trace.traceId,
        spanId: trace.spanId,
        traceFlags: trace.traceFlags,
      },
      async () => {
        const result = await this.prisma.$transaction(async (transaction) => {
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

          const traceId = getObservabilityContext()?.traceId ?? trace.traceId;
          const execution = await transaction.workflowExecution.create({
            data: {
              organizationId,
              workflowVersionId: version.id,
              status: WorkflowExecutionStatus.PENDING,
              correlationId,
              traceId,
              ...(dto.input !== undefined ? { input: dto.input } : {}),
            },
            select: {
              id: true,
              organizationId: true,
              workflowVersionId: true,
              status: true,
              correlationId: true,
              traceId: true,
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

          const requestId = getObservabilityContext()?.requestId;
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
                correlationId,
                traceId,
                ...(requestId ? { requestId } : {}),
              },
            },
          });

          await appendWorkflowEvent(transaction, {
            workflowExecutionId: execution.id,
            eventType: 'workflow.execution.created',
            payload: {
              organizationId,
              workflowId,
              workflowVersionId: version.id,
              taskCount: version.taskDefinitions.length,
              correlationId,
            },
          });

          return { ...execution, taskExecutions };
        });
        recordWorkflowTransition('created');
        this.logger.log(
          JSON.stringify({
            event: 'workflow.execution.created',
            workflowExecutionId: result.id,
            organizationId,
            workflowId,
            workflowVersionId: result.workflowVersionId,
          }),
        );
        return result;
      },
    );
  }

  async pause(
    organizationId: string,
    workflowId: string,
    executionId: string,
    userId: string,
  ) {
    const result = await this.prisma.$transaction(async (transaction) => {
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
      await appendWorkflowEvent(transaction, {
        workflowExecutionId: executionId,
        eventType: 'workflow.execution.paused',
        payload: {
          actorUserId: userId,
          previousStatus: execution.status,
          ...(execution.correlationId
            ? { correlationId: execution.correlationId }
            : {}),
        },
      });
      return this.loadControlView(transaction, executionId);
    });
    recordWorkflowTransition('paused');
    this.logger.log(
      JSON.stringify({
        event: 'workflow.execution.paused',
        workflowExecutionId: executionId,
        organizationId,
        workflowId,
        actorUserId: userId,
      }),
    );
    return result;
  }

  async resume(
    organizationId: string,
    workflowId: string,
    executionId: string,
    userId: string,
  ) {
    const result = await this.prisma.$transaction(async (transaction) => {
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
      await appendWorkflowEvent(transaction, {
        workflowExecutionId: executionId,
        eventType: 'workflow.execution.resumed',
        payload: {
          actorUserId: userId,
          previousStatus: execution.status,
          ...(execution.correlationId
            ? { correlationId: execution.correlationId }
            : {}),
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
    recordWorkflowTransition('resumed');
    this.logger.log(
      JSON.stringify({
        event: 'workflow.execution.resumed',
        workflowExecutionId: executionId,
        organizationId,
        workflowId,
        actorUserId: userId,
      }),
    );
    return result;
  }

  async cancel(
    organizationId: string,
    workflowId: string,
    executionId: string,
    userId: string,
  ) {
    let changed = false;
    const result = await this.prisma.$transaction(async (transaction) => {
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
      await appendWorkflowEvent(transaction, {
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
          ...(execution.correlationId
            ? { correlationId: execution.correlationId }
            : {}),
        },
      });
      changed = true;
      return this.loadControlView(transaction, executionId);
    });
    if (changed) {
      const transition =
        result.status === WorkflowExecutionStatus.CANCELLED
          ? 'cancelled'
          : 'cancelling';
      recordWorkflowTransition(transition);
      this.logger.log(
        JSON.stringify({
          event: `workflow.execution.${transition}`,
          workflowExecutionId: executionId,
          organizationId,
          workflowId,
          actorUserId: userId,
        }),
      );
    }
    return result;
  }

  async summary(
    organizationId: string,
    workflowId: string,
    executionId: string,
    userId: string,
  ) {
    return this.inspection.summary(
      organizationId,
      workflowId,
      executionId,
      userId,
    );
  }

  async listTasks(
    organizationId: string,
    workflowId: string,
    executionId: string,
    userId: string,
    query: ListExecutionTasksDto = new ListExecutionTasksDto(),
  ) {
    return this.inspection.listTasks(
      organizationId,
      workflowId,
      executionId,
      userId,
      query,
    );
  }

  async listTaskAttempts(
    organizationId: string,
    workflowId: string,
    executionId: string,
    taskExecutionId: string,
    userId: string,
  ) {
    return this.inspection.listTaskAttempts(
      organizationId,
      workflowId,
      executionId,
      taskExecutionId,
      userId,
    );
  }

  async branches(
    organizationId: string,
    workflowId: string,
    executionId: string,
    userId: string,
  ) {
    return this.inspection.branches(
      organizationId,
      workflowId,
      executionId,
      userId,
    );
  }

  async listEvents(
    organizationId: string,
    workflowId: string,
    executionId: string,
    userId: string,
    query: ListExecutionEventsDto = new ListExecutionEventsDto(),
  ) {
    return this.inspection.listEvents(
      organizationId,
      workflowId,
      executionId,
      userId,
      query,
    );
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
  ): Promise<{
    id: string;
    status: WorkflowExecutionStatus;
    correlationId: string | null;
  } | null> {
    const rows = await transaction.$queryRaw<
      {
        id: string;
        status: WorkflowExecutionStatus;
        correlationId: string | null;
      }[]
    >`
      SELECT
        we."id" AS "id",
        we."status"::text AS "status",
        we."correlationId" AS "correlationId"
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
    return this.inspection.get(organizationId, workflowId, executionId, userId);
  }
}

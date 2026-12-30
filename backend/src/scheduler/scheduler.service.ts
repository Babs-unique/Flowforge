import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import {
  Prisma,
  TaskAttemptStatus,
  TaskExecutionStatus,
  WorkflowExecutionStatus,
} from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { DependencyService } from '../dependency/dependency.service.js';
import { evaluateDependencySet } from '../dependency/dependency-evaluator.js';
import { APPROVAL_GATE_HANDLER_KEY } from '../approvals/approval.constants.js';
import {
  calculateRetryDelayMs,
  hasRetryAttemptRemaining,
  type RetryPolicySnapshot,
} from '../tasks/retry-policy.js';
import {
  leaseExpiredFailure,
  toPrismaJsonObject,
} from '../worker/execution/task-execution.errors.js';
import {
  appendWorkflowEvent,
  appendWorkflowEvents,
} from '../observability/audit.js';
import {
  getObservabilityContext,
  runWithObservabilityContext,
} from '../observability/context.js';
import {
  recordSchedulerOperation,
  recordTaskTransition,
  recordWorkflowExecutionTerminal,
  recordWorkflowTransition,
} from '../observability/metrics.js';
import { SchedulerDispatchService } from './scheduler-dispatch.service.js';
import {
  executionContext,
  lockWorkflowExecution,
  type DispatchLog,
  type LockedWorkflowExecution,
  type SchedulerExecutionContext,
} from './scheduler-context.js';

interface ExpiredLeaseTaskRow extends RetryPolicySnapshot {
  id: string;
  attemptCount: number;
  leaseWorkerId: string | null;
  recoveredAt: Date;
}

interface PromotedRetryRow {
  id: string;
  attemptCount: number;
  scheduledRetryAt: Date;
  promotedAt: Date;
}

type SchedulerLogPayload = Record<string, unknown>;

@Injectable()
export class SchedulerService {
  private readonly logger = new Logger(SchedulerService.name);
  private readonly dispatch: SchedulerDispatchService;

  constructor(
    private readonly prisma: PrismaService,
    private readonly dependencies: DependencyService,
  ) {
    this.dispatch = new SchedulerDispatchService(prisma, dependencies);
  }

  async dispatchReadyTasks(workflowExecutionId: string): Promise<{
    selected: number;
    queued: number;
  }> {
    return this.dispatch.dispatchReadyTasks(workflowExecutionId);
  }

  async reconcileExecution(
    workflowExecutionId: string,
  ): Promise<WorkflowExecutionStatus | null> {
    const started = process.hrtime.bigint();
    let outcome: 'success' | 'failure' = 'failure';
    const logs: SchedulerLogPayload[] = [];
    const dispatchLogs: DispatchLog[] = [];
    try {
      // The workflow execution row is the coordination unit. Holding its
      // PostgreSQL row lock for the whole reconciliation transaction ensures
      // concurrent scheduler processes cannot own the same execution, while
      // SKIP LOCKED lets them process other executions and releases the lock
      // automatically if a scheduler disconnects or crashes.
      const result = await this.prisma.$transaction(async (transaction) => {
        const lockedExecution = await lockWorkflowExecution(
          transaction,
          workflowExecutionId,
        );
        if (!lockedExecution) {
          const current = await transaction.workflowExecution.findUnique({
            where: { id: workflowExecutionId },
            select: { status: true },
          });
          return current?.status ?? null;
        }

        return runWithObservabilityContext(
          {
            workflowExecutionId,
            ...executionContext(lockedExecution),
          },
          async () => {
            let status: WorkflowExecutionStatus | null = lockedExecution.status;
            if (status === WorkflowExecutionStatus.PAUSED) {
              return status;
            }
            if (status === WorkflowExecutionStatus.CANCELLED) {
              return status;
            }

            const recoveryContext = executionContext(lockedExecution);
            if (status === WorkflowExecutionStatus.CANCELLING) {
              await this.recoverExpiredLeasesInTransaction(
                transaction,
                workflowExecutionId,
                logs,
                { cancelling: true, ...recoveryContext },
              );
              status = await this.finalizeCancellationInTransaction(
                transaction,
                workflowExecutionId,
                recoveryContext,
              );
              return status;
            }

            if (status !== WorkflowExecutionStatus.RUNNING) {
              return status;
            }

            // Expired running leases are retired as timed-out attempts and then
            // enter the same retry/backoff policy as handler failures. A task
            // that has exhausted its attempts becomes terminally FAILED instead.
            await this.recoverExpiredLeasesInTransaction(
              transaction,
              workflowExecutionId,
              logs,
              recoveryContext,
            );
            await this.promoteDueRetriesInTransaction(
              transaction,
              workflowExecutionId,
              logs,
              recoveryContext,
            );

            // Resolve conditional branches before aggregation so failure/always
            // branches can become runnable while the workflow still stays RUNNING.
            await this.dispatch.releaseReadyDependents(
              transaction,
              workflowExecutionId,
            );
            await this.dispatch.dispatchReadyTasksInTransaction(
              transaction,
              workflowExecutionId,
              dispatchLogs,
            );
            status = await this.aggregateExecutionStatusInTransaction(
              transaction,
              workflowExecutionId,
            );
            return status;
          },
        );
      });
      for (const payload of logs) {
        this.logger.warn(JSON.stringify(payload));
      }
      this.dispatch.logDispatchEvents(dispatchLogs);
      outcome = 'success';
      return result;
    } finally {
      recordSchedulerOperation(
        'reconcile',
        outcome,
        Number(process.hrtime.bigint() - started) / 1e9,
      );
    }
  }

  private async recoverExpiredLeasesInTransaction(
    transaction: Prisma.TransactionClient,
    workflowExecutionId: string,
    logs?: SchedulerLogPayload[],
    options: { cancelling?: boolean } & SchedulerExecutionContext = {},
  ): Promise<number> {
    const expiredTasks = await transaction.$queryRaw<ExpiredLeaseTaskRow[]>`
      SELECT
        te."id" AS "id",
        te."attemptCount" AS "attemptCount",
        te."maxAttempts" AS "maxAttempts",
        te."retryInitialDelaySeconds" AS "retryInitialDelaySeconds",
        te."retryMaxDelaySeconds" AS "retryMaxDelaySeconds",
        te."retryBackoffMultiplier" AS "retryBackoffMultiplier",
        te."retryJitterRatio" AS "retryJitterRatio",
        lease."workerId" AS "leaseWorkerId",
        statement_timestamp() AS "recoveredAt"
      FROM "TaskExecution" te
      INNER JOIN "ExecutionLease" lease
        ON lease."taskExecutionId" = te."id"
      WHERE te."workflowExecutionId" = ${workflowExecutionId}::uuid
        AND te."status" = 'RUNNING'
        AND lease."expiresAt" <= statement_timestamp()
      ORDER BY te."createdAt" ASC
      FOR UPDATE OF te, lease SKIP LOCKED
    `;

    let recovered = 0;
    const correlationFields = executionContext(options);
    for (const task of expiredTasks) {
      const recoveredAt = task.recoveredAt;
      if (options.cancelling) {
        const timeoutError = leaseExpiredFailure(task.leaseWorkerId, {
          attempt: task.attemptCount,
          maxAttempts: task.maxAttempts,
        });
        const cancelledError = {
          name: 'WorkflowCancelledError',
          message: 'Workflow execution was cancelled',
          category: 'timeout',
          retryable: false,
          code: 'WORKFLOW_CANCELLED',
        } as Prisma.InputJsonObject;
        const attemptUpdate = await transaction.taskAttempt.updateMany({
          where: {
            taskExecutionId: task.id,
            attemptNumber: task.attemptCount,
            status: TaskAttemptStatus.RUNNING,
          },
          data: {
            status: TaskAttemptStatus.TIMED_OUT,
            completedAt: recoveredAt,
            error: toPrismaJsonObject(timeoutError),
          },
        });
        if (attemptUpdate.count !== 1) {
          throw new Error(
            `Expired task execution ${task.id} has no matching running attempt`,
          );
        }
        const transitioned = await transaction.taskExecution.updateMany({
          where: {
            id: task.id,
            status: TaskExecutionStatus.RUNNING,
            attemptCount: task.attemptCount,
          },
          data: {
            status: TaskExecutionStatus.CANCELLED,
            error: cancelledError,
            nextRetryAt: null,
            completedAt: recoveredAt,
          },
        });
        if (transitioned.count !== 1) {
          throw new Error(
            `Expired task execution ${task.id} changed during cancellation recovery`,
          );
        }
        await appendWorkflowEvent(transaction, {
          workflowExecutionId,
          taskExecutionId: task.id,
          eventType: 'task.attempt.timed_out',
          payload: {
            source: 'cancellation_recovery',
            attemptNumber: task.attemptCount,
            maxAttempts: task.maxAttempts,
            workerId: task.leaseWorkerId,
            recoveredAt: recoveredAt.toISOString(),
            retryScheduled: false,
            cancelled: true,
            failureCategory: timeoutError.category,
            failureCode: timeoutError.code,
            ...correlationFields,
          },
          occurredAt: recoveredAt,
        });
        await appendWorkflowEvent(transaction, {
          workflowExecutionId,
          taskExecutionId: task.id,
          eventType: 'task.cancelled',
          payload: {
            source: 'cancellation_recovery',
            previousStatus: TaskExecutionStatus.RUNNING,
            reason: 'workflow_cancelled',
            failureCode: 'WORKFLOW_CANCELLED',
            ...correlationFields,
          },
          occurredAt: recoveredAt,
        });
        recordTaskTransition('timed_out');
        recordTaskTransition('cancelled');
        logs?.push({
          event: 'task.attempt.timed_out',
          source: 'cancellation_recovery',
          workflowExecutionId,
          taskExecutionId: task.id,
          attemptNumber: task.attemptCount,
          maxAttempts: task.maxAttempts,
          workerId: task.leaseWorkerId,
          recoveredAt: recoveredAt.toISOString(),
          cancelled: true,
          ...correlationFields,
        });
        recovered += 1;
        continue;
      }

      const retryScheduled = hasRetryAttemptRemaining(task, task.attemptCount);
      const delayMs = retryScheduled
        ? calculateRetryDelayMs(task, task.attemptCount)
        : 0;
      const nextRetryAt = retryScheduled
        ? new Date(recoveredAt.getTime() + delayMs)
        : null;
      const timeoutError = leaseExpiredFailure(task.leaseWorkerId, {
        attempt: task.attemptCount,
        maxAttempts: task.maxAttempts,
        ...(retryScheduled ? {} : { retryExhausted: true }),
      });
      const persistedError = toPrismaJsonObject(timeoutError);

      const attemptUpdate = await transaction.taskAttempt.updateMany({
        where: {
          taskExecutionId: task.id,
          attemptNumber: task.attemptCount,
          status: TaskAttemptStatus.RUNNING,
        },
        data: {
          status: TaskAttemptStatus.TIMED_OUT,
          completedAt: recoveredAt,
          error: persistedError,
        },
      });
      if (attemptUpdate.count !== 1) {
        throw new Error(
          `Expired task execution ${task.id} has no matching running attempt`,
        );
      }

      const transitioned = await transaction.taskExecution.updateMany({
        where: {
          id: task.id,
          status: TaskExecutionStatus.RUNNING,
          attemptCount: task.attemptCount,
        },
        data: {
          status: retryScheduled
            ? TaskExecutionStatus.RETRY_WAIT
            : TaskExecutionStatus.FAILED,
          error: persistedError,
          nextRetryAt,
          completedAt: retryScheduled ? null : recoveredAt,
        },
      });
      if (transitioned.count !== 1) {
        throw new Error(
          `Expired task execution ${task.id} changed during recovery`,
        );
      }

      await appendWorkflowEvent(transaction, {
        workflowExecutionId,
        taskExecutionId: task.id,
        eventType: 'task.attempt.timed_out',
        payload: {
          source: 'lease_recovery',
          attemptNumber: task.attemptCount,
          maxAttempts: task.maxAttempts,
          workerId: task.leaseWorkerId,
          recoveredAt: recoveredAt.toISOString(),
          retryScheduled,
          ...(nextRetryAt ? { nextRetryAt: nextRetryAt.toISOString() } : {}),
          failureCategory: timeoutError.category,
          failureCode: timeoutError.code,
          ...correlationFields,
        },
        occurredAt: recoveredAt,
      });
      await appendWorkflowEvent(transaction, {
        workflowExecutionId,
        taskExecutionId: task.id,
        eventType: retryScheduled ? 'task.retry_scheduled' : 'task.failed',
        payload: {
          source: 'lease_recovery',
          attemptNumber: task.attemptCount,
          maxAttempts: task.maxAttempts,
          workerId: task.leaseWorkerId,
          ...(retryScheduled
            ? {
                delayMs,
                nextRetryAt: nextRetryAt?.toISOString(),
              }
            : { retryExhausted: true }),
          failureCategory: timeoutError.category,
          failureCode: timeoutError.code,
          ...correlationFields,
        },
        occurredAt: recoveredAt,
      });
      recordTaskTransition('timed_out');
      recordTaskTransition(
        retryScheduled ? 'retry_scheduled' : 'failed',
        retryScheduled,
      );

      logs?.push(
        {
          event: 'task.attempt.timed_out',
          source: 'lease_recovery',
          workflowExecutionId,
          taskExecutionId: task.id,
          attemptNumber: task.attemptCount,
          maxAttempts: task.maxAttempts,
          workerId: task.leaseWorkerId,
          recoveredAt: recoveredAt.toISOString(),
          retryScheduled,
          nextRetryAt: nextRetryAt?.toISOString(),
        },
        retryScheduled
          ? {
              event: 'task.retry.scheduled',
              source: 'lease_recovery',
              workflowExecutionId,
              taskExecutionId: task.id,
              attemptNumber: task.attemptCount,
              maxAttempts: task.maxAttempts,
              delayMs,
              nextRetryAt: nextRetryAt?.toISOString(),
              workerId: task.leaseWorkerId,
              failureCode: timeoutError.code,
            }
          : {
              event: 'task.retry.exhausted',
              source: 'lease_recovery',
              workflowExecutionId,
              taskExecutionId: task.id,
              attemptNumber: task.attemptCount,
              maxAttempts: task.maxAttempts,
              workerId: task.leaseWorkerId,
              failureCode: timeoutError.code,
            },
      );
      recovered += 1;
    }

    return recovered;
  }

  private async promoteDueRetriesInTransaction(
    transaction: Prisma.TransactionClient,
    workflowExecutionId: string,
    logs?: SchedulerLogPayload[],
    execution: SchedulerExecutionContext = {},
  ): Promise<number> {
    // PostgreSQL time decides eligibility. The workflow row lock serializes
    // schedulers for this execution, and SKIP LOCKED avoids waiting on a task
    // row currently being updated by a worker persisting a failure.
    const promoted = await transaction.$queryRaw<PromotedRetryRow[]>`
      WITH due AS (
        SELECT "id", "nextRetryAt", "attemptCount"
        FROM "TaskExecution"
        WHERE "workflowExecutionId" = ${workflowExecutionId}::uuid
          AND "status" = 'RETRY_WAIT'
          AND "nextRetryAt" IS NOT NULL
          AND "nextRetryAt" <= statement_timestamp()
          AND "attemptCount" < "maxAttempts"
        FOR UPDATE SKIP LOCKED
      )
      UPDATE "TaskExecution" AS te
      SET
        "status" = 'READY',
        "nextRetryAt" = NULL
      FROM due
      WHERE te."id" = due."id"
      RETURNING
        te."id" AS "id",
        due."attemptCount" AS "attemptCount",
        due."nextRetryAt" AS "scheduledRetryAt",
        statement_timestamp() AS "promotedAt"
    `;

    const correlationFields = executionContext(execution);
    for (const task of promoted) {
      await appendWorkflowEvent(transaction, {
        workflowExecutionId,
        taskExecutionId: task.id,
        eventType: 'task.retry_eligible',
        payload: {
          source: 'scheduler',
          attemptCount: task.attemptCount,
          scheduledRetryAt: task.scheduledRetryAt.toISOString(),
          promotedAt: task.promotedAt.toISOString(),
          ...correlationFields,
        },
        occurredAt: task.promotedAt,
      });
      recordTaskTransition('retry_eligible', true);
      logs?.push({
        event: 'task.retry.eligible',
        source: 'scheduler',
        workflowExecutionId,
        taskExecutionId: task.id,
        attemptCount: task.attemptCount,
        scheduledRetryAt: task.scheduledRetryAt.toISOString(),
        promotedAt: task.promotedAt.toISOString(),
        ...correlationFields,
      });
    }
    return promoted.length;
  }

  private async finalizeCancellationInTransaction(
    transaction: Prisma.TransactionClient,
    workflowExecutionId: string,
    execution: SchedulerExecutionContext = {},
  ): Promise<WorkflowExecutionStatus> {
    // A worker can race a failure/retry transition with the initial cancel
    // transaction. Re-sweep any non-active task that is still not terminal so
    // cancellation can never finalize while a retry-wait or blocked task is
    // left behind, and cancel any dispatch outbox rows that race in too.
    const lingeringTasks = await transaction.taskExecution.findMany({
      where: {
        workflowExecutionId,
        status: {
          in: [
            TaskExecutionStatus.BLOCKED,
            TaskExecutionStatus.READY,
            TaskExecutionStatus.QUEUED,
            TaskExecutionStatus.RETRY_WAIT,
            TaskExecutionStatus.WAITING_APPROVAL,
          ],
        },
      },
      select: { id: true },
    });
    const lingeringTaskIds = lingeringTasks.map((task) => task.id);
    if (lingeringTaskIds.length > 0) {
      await transaction.taskExecution.updateMany({
        where: {
          workflowExecutionId,
          id: { in: lingeringTaskIds },
          status: {
            in: [
              TaskExecutionStatus.BLOCKED,
              TaskExecutionStatus.READY,
              TaskExecutionStatus.QUEUED,
              TaskExecutionStatus.RETRY_WAIT,
              TaskExecutionStatus.WAITING_APPROVAL,
            ],
          },
        },
        data: {
          status: TaskExecutionStatus.CANCELLED,
          error: {
            name: 'WorkflowCancelledError',
            message: 'Workflow execution was cancelled',
            category: 'timeout',
            retryable: false,
            code: 'WORKFLOW_CANCELLED',
          } as Prisma.InputJsonObject,
          nextRetryAt: null,
          completedAt: new Date(),
        },
      });
      await transaction.outbox.updateMany({
        where: {
          eventType: 'task.execution.dispatch',
          aggregateType: 'TaskExecution',
          aggregateId: { in: lingeringTaskIds },
          status: {
            in: ['PENDING', 'FAILED', 'PROCESSING'],
          },
        },
        data: {
          status: 'CANCELLED',
          lockedAt: null,
          nextAttemptAt: null,
          lastError: 'Workflow execution cancelled',
        },
      });
    }

    const activeTasks = await transaction.taskExecution.count({
      where: {
        workflowExecutionId,
        status: TaskExecutionStatus.RUNNING,
      },
    });
    if (activeTasks > 0) {
      return WorkflowExecutionStatus.CANCELLING;
    }
    const update = await transaction.workflowExecution.updateMany({
      where: {
        id: workflowExecutionId,
        status: WorkflowExecutionStatus.CANCELLING,
      },
      data: {
        status: WorkflowExecutionStatus.CANCELLED,
        completedAt: new Date(),
      },
    });
    if (update.count === 1) {
      const correlationFields = executionContext(execution);
      await appendWorkflowEvent(transaction, {
        workflowExecutionId,
        eventType: 'workflow.execution.cancelled',
        payload: {
          previousStatus: WorkflowExecutionStatus.CANCELLING,
          source: 'scheduler',
          ...correlationFields,
        },
      });
      recordWorkflowTransition('cancelled');
      recordWorkflowExecutionTerminal(WorkflowExecutionStatus.CANCELLED);
      this.logger.log(
        JSON.stringify({
          event: 'workflow.execution.cancelled',
          workflowExecutionId,
          source: 'scheduler',
          ...correlationFields,
        }),
      );
      return WorkflowExecutionStatus.CANCELLED;
    }
    const current = await transaction.workflowExecution.findUnique({
      where: { id: workflowExecutionId },
      select: { status: true },
    });
    return current?.status ?? WorkflowExecutionStatus.CANCELLED;
  }

  async aggregateExecutionStatus(
    workflowExecutionId: string,
  ): Promise<WorkflowExecutionStatus | null> {
    return this.prisma.$transaction((transaction) =>
      this.aggregateExecutionStatusInTransaction(
        transaction,
        workflowExecutionId,
      ),
    );
  }

  private async aggregateExecutionStatusInTransaction(
    transaction: Prisma.TransactionClient,
    workflowExecutionId: string,
    knownStatus?: WorkflowExecutionStatus,
  ): Promise<WorkflowExecutionStatus | null> {
    let executionStatus = knownStatus;
    let executionContextFields: SchedulerExecutionContext = {};
    if (executionStatus === undefined) {
      const execution = await transaction.workflowExecution.findUnique({
        where: { id: workflowExecutionId },
        select: { status: true, correlationId: true, traceId: true },
      });
      if (!execution) return null;
      executionStatus = execution.status;
      executionContextFields = execution;
    }
    if (executionStatus !== WorkflowExecutionStatus.RUNNING) {
      return executionStatus;
    }

    const taskExecutions = await transaction.taskExecution.findMany({
      where: { workflowExecutionId },
      select: { status: true },
    });
    const terminalStatuses = new Set<TaskExecutionStatus>([
      TaskExecutionStatus.COMPLETED,
      TaskExecutionStatus.FAILED,
      TaskExecutionStatus.SKIPPED,
      TaskExecutionStatus.CANCELLED,
    ]);
    if (
      taskExecutions.length > 0 &&
      !taskExecutions.every((task) => terminalStatuses.has(task.status))
    ) {
      return WorkflowExecutionStatus.RUNNING;
    }
    const terminalStatus = taskExecutions.some(
      (task) => task.status === TaskExecutionStatus.FAILED,
    )
      ? WorkflowExecutionStatus.FAILED
      : taskExecutions.every(
            (task) =>
              task.status === TaskExecutionStatus.COMPLETED ||
              task.status === TaskExecutionStatus.SKIPPED,
          )
        ? WorkflowExecutionStatus.COMPLETED
        : WorkflowExecutionStatus.FAILED;

    if (!terminalStatus) return WorkflowExecutionStatus.RUNNING;

    const update = await transaction.workflowExecution.updateMany({
      where: {
        id: workflowExecutionId,
        status: WorkflowExecutionStatus.RUNNING,
      },
      data: {
        status: terminalStatus,
        completedAt: new Date(),
      },
    });
    if (update.count === 1) {
      const correlationFields = executionContext(executionContextFields);
      const eventType =
        terminalStatus === WorkflowExecutionStatus.COMPLETED
          ? 'workflow.execution.completed'
          : 'workflow.execution.failed';
      await appendWorkflowEvent(transaction, {
        workflowExecutionId,
        eventType,
        payload: {
          previousStatus: WorkflowExecutionStatus.RUNNING,
          status: terminalStatus,
          source: 'scheduler',
          ...correlationFields,
        },
      });
      recordWorkflowTransition(terminalStatus.toLowerCase());
      recordWorkflowExecutionTerminal(terminalStatus);
      this.logger.log(
        JSON.stringify({
          event: eventType,
          workflowExecutionId,
          status: terminalStatus,
          source: 'scheduler',
          ...correlationFields,
        }),
      );
      return terminalStatus;
    }
    return (
      (
        await transaction.workflowExecution.findUnique({
          where: { id: workflowExecutionId },
          select: { status: true },
        })
      )?.status ?? null
    );
  }

  async initializeExecution(workflowExecutionId: string): Promise<boolean> {
    const started = process.hrtime.bigint();
    let outcome: 'success' | 'failure' | 'skipped' = 'failure';
    try {
      const result = await this.prisma.$transaction(async (transaction) => {
        const execution = await lockWorkflowExecution(
          transaction,
          workflowExecutionId,
        );
        if (!execution) {
          const exists = await transaction.workflowExecution.findUnique({
            where: { id: workflowExecutionId },
            select: { id: true },
          });
          if (!exists) {
            throw new NotFoundException('Workflow execution not found');
          }
          return false;
        }
        if (execution.status !== WorkflowExecutionStatus.PENDING) {
          return false;
        }

        return runWithObservabilityContext(
          {
            workflowExecutionId,
            ...executionContext(execution),
          },
          async () => {
            const startedAt = new Date();
            const claim = await transaction.workflowExecution.updateMany({
              where: {
                id: workflowExecutionId,
                status: WorkflowExecutionStatus.PENDING,
              },
              data: {
                status: WorkflowExecutionStatus.RUNNING,
                startedAt,
              },
            });
            if (claim.count !== 1) {
              return false;
            }
            const correlationFields = executionContext(execution);
            await appendWorkflowEvent(transaction, {
              workflowExecutionId,
              eventType: 'workflow.execution.started',
              payload: {
                previousStatus: WorkflowExecutionStatus.PENDING,
                status: WorkflowExecutionStatus.RUNNING,
                source: 'scheduler',
                ...correlationFields,
              },
              occurredAt: startedAt,
            });

            const version = await transaction.workflowVersion.findFirst({
              where: {
                id: execution.workflowVersionId,
                organizationId: execution.organizationId,
              },
              select: {
                id: true,
                taskDefinitions: {
                  select: {
                    id: true,
                    handlerKey: true,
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
              throw new NotFoundException('Workflow version not found');
            }

            const dependencies = await transaction.taskDependency.findMany({
              where: { workflowVersionId: version.id },
              select: { dependentTaskId: true },
            });
            const dependentTaskIds = new Set(
              dependencies.map((dependency) => dependency.dependentTaskId),
            );
            const rootTasks = version.taskDefinitions.filter(
              (task) => !dependentTaskIds.has(task.id),
            );
            const approvalRootTaskIds = rootTasks
              .filter((task) => task.handlerKey === APPROVAL_GATE_HANDLER_KEY)
              .map((task) => task.id);
            const rootTaskIds = rootTasks
              .filter((task) => task.handlerKey !== APPROVAL_GATE_HANDLER_KEY)
              .map((task) => task.id);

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
                skipDuplicates: true,
              });
            }

            if (rootTaskIds.length > 0) {
              const readyRoots = await transaction.taskExecution.findMany({
                where: {
                  workflowExecutionId: execution.id,
                  workflowVersionId: version.id,
                  taskDefinitionId: { in: rootTaskIds },
                  status: TaskExecutionStatus.BLOCKED,
                },
                select: { id: true },
              });
              const ready = await transaction.taskExecution.updateMany({
                where: {
                  workflowExecutionId: execution.id,
                  workflowVersionId: version.id,
                  taskDefinitionId: { in: rootTaskIds },
                  status: TaskExecutionStatus.BLOCKED,
                },
                data: { status: TaskExecutionStatus.READY },
              });
              if (ready.count === 1 || readyRoots.length > 0) {
                await appendWorkflowEvents(
                  transaction,
                  readyRoots.map((root) => ({
                    workflowExecutionId: execution.id,
                    taskExecutionId: root.id,
                    eventType: 'task.ready',
                    payload: {
                      previousStatus: TaskExecutionStatus.BLOCKED,
                      root: true,
                      ...correlationFields,
                    },
                    occurredAt: startedAt,
                  })),
                );
                if (ready.count > 0) recordTaskTransition('ready');
              }
            }

            if (approvalRootTaskIds.length > 0) {
              await transaction.taskExecution.updateMany({
                where: {
                  workflowExecutionId: execution.id,
                  workflowVersionId: version.id,
                  taskDefinitionId: { in: approvalRootTaskIds },
                  status: TaskExecutionStatus.BLOCKED,
                },
                data: { status: TaskExecutionStatus.WAITING_APPROVAL },
              });
              const gateExecutions = await transaction.taskExecution.findMany({
                where: {
                  workflowExecutionId: execution.id,
                  workflowVersionId: version.id,
                  taskDefinitionId: { in: approvalRootTaskIds },
                },
                select: { id: true },
              });
              if (gateExecutions.length > 0) {
                await transaction.approvalRequest.createMany({
                  data: gateExecutions.map((gate) => ({
                    workflowExecutionId: execution.id,
                    taskExecutionId: gate.id,
                  })),
                  skipDuplicates: true,
                });
                await appendWorkflowEvents(
                  transaction,
                  gateExecutions.map((gate) => ({
                    workflowExecutionId: execution.id,
                    taskExecutionId: gate.id,
                    eventType: 'task.waiting_approval',
                    payload: {
                      previousStatus: TaskExecutionStatus.BLOCKED,
                      gate: true,
                      ...correlationFields,
                    },
                    occurredAt: startedAt,
                  })),
                );
                recordTaskTransition('waiting_approval');
              }
            }

            return true;
          },
        );
      });
      if (result) {
        outcome = 'success';
        recordWorkflowTransition('started');
        this.logger.log(
          JSON.stringify({
            event: 'workflow.execution.started',
            workflowExecutionId,
            source: 'scheduler',
          }),
        );
      } else {
        outcome = 'skipped';
      }
      return result;
    } finally {
      recordSchedulerOperation(
        'initialize',
        outcome,
        Number(process.hrtime.bigint() - started) / 1e9,
      );
    }
  }

  async claimTaskForDispatch(taskExecutionId: string): Promise<boolean> {
    return this.dispatch.claimTaskForDispatch(taskExecutionId);
  }
}

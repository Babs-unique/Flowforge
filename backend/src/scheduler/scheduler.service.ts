import { Injectable, Logger, NotFoundException } from '@nestjs/common';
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

interface LockedWorkflowExecution {
  id: string;
  organizationId: string;
  workflowVersionId: string;
  status: WorkflowExecutionStatus;
}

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

interface DispatchClaimResult {
  queued: boolean;
  attemptCount: number;
  workflowExecutionId?: string;
  outboxId?: string;
}

interface DispatchLog {
  taskExecutionId: string;
  workflowExecutionId: string;
  attemptCount: number;
  outboxId?: string;
  retry: boolean;
}

type SchedulerLogPayload = Record<string, unknown>;

@Injectable()
export class SchedulerService {
  private readonly logger = new Logger(SchedulerService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly dependencies: DependencyService,
  ) {}

  async dispatchReadyTasks(workflowExecutionId: string): Promise<{
    selected: number;
    queued: number;
  }> {
    const dispatchLogs: DispatchLog[] = [];
    const result = await this.prisma.$transaction(async (transaction) => {
      const execution = await this.lockWorkflowExecution(
        transaction,
        workflowExecutionId,
      );
      if (!execution || execution.status !== WorkflowExecutionStatus.RUNNING) {
        return { selected: 0, queued: 0 };
      }

      return this.dispatchReadyTasksInTransaction(
        transaction,
        workflowExecutionId,
        dispatchLogs,
      );
    });
    this.logDispatchEvents(dispatchLogs);
    return result;
  }

  private async dispatchReadyTasksInTransaction(
    transaction: Prisma.TransactionClient,
    workflowExecutionId: string,
    dispatchLogs?: DispatchLog[],
  ): Promise<{ selected: number; queued: number }> {
    const readyTasks = await transaction.taskExecution.findMany({
      where: {
        workflowExecutionId,
        status: TaskExecutionStatus.READY,
      },
      orderBy: { createdAt: 'asc' },
      select: { id: true },
    });

    let queued = 0;
    for (const task of readyTasks) {
      const claim = await this.claimTaskForDispatchInTransaction(
        transaction,
        task.id,
      );
      if (claim.queued) {
        queued += 1;
        if (claim.attemptCount > 0) {
          dispatchLogs?.push({
            taskExecutionId: task.id,
            workflowExecutionId,
            attemptCount: claim.attemptCount,
            outboxId: claim.outboxId,
            retry: true,
          });
        }
      }
    }

    return { selected: readyTasks.length, queued };
  }

  async reconcileExecution(
    workflowExecutionId: string,
  ): Promise<WorkflowExecutionStatus | null> {
    const logs: SchedulerLogPayload[] = [];
    const dispatchLogs: DispatchLog[] = [];
    // The workflow execution row is the coordination unit. Holding its
    // PostgreSQL row lock for the whole reconciliation transaction ensures
    // concurrent scheduler processes cannot own the same execution, while
    // SKIP LOCKED lets them process other executions and releases the lock
    // automatically if a scheduler disconnects or crashes.
    const result = await this.prisma.$transaction(async (transaction) => {
        const lockedExecution = await this.lockWorkflowExecution(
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

        let status: WorkflowExecutionStatus | null = lockedExecution.status;
        if (status === WorkflowExecutionStatus.PAUSED) {
          return status;
        }
        if (status === WorkflowExecutionStatus.CANCELLED) {
          return status;
        }

        if (status === WorkflowExecutionStatus.CANCELLING) {
          await this.recoverExpiredLeasesInTransaction(
            transaction,
            workflowExecutionId,
            logs,
            { cancelling: true },
          );
          status = await this.finalizeCancellationInTransaction(
            transaction,
            workflowExecutionId,
          );
          return status;
        }

        if (status !== WorkflowExecutionStatus.RUNNING) {
          return status;
        }

        // Expired running leases are retired as timed-out attempts and then
        // enter the same retry/backoff policy as handler failures. A task that
        // has exhausted its attempts becomes terminally FAILED instead.
        await this.recoverExpiredLeasesInTransaction(
          transaction,
          workflowExecutionId,
          logs,
        );
        await this.promoteDueRetriesInTransaction(
          transaction,
          workflowExecutionId,
          logs,
        );

        // Resolve conditional branches before aggregation so failure/always
        // branches can become runnable while the workflow still stays RUNNING.
        await this.releaseReadyDependents(transaction, workflowExecutionId);
        await this.dispatchReadyTasksInTransaction(
          transaction,
          workflowExecutionId,
          dispatchLogs,
        );
        status = await this.aggregateExecutionStatusInTransaction(
          transaction,
          workflowExecutionId,
        );
        return status;
    });
    for (const payload of logs) {
      this.logger.warn(JSON.stringify(payload));
    }
    this.logDispatchEvents(dispatchLogs);
    return result;
  }

  private async recoverExpiredLeasesInTransaction(
    transaction: Prisma.TransactionClient,
    workflowExecutionId: string,
    logs?: SchedulerLogPayload[],
    options: { cancelling?: boolean } = {},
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

    for (const task of promoted) {
      logs?.push({
        event: 'task.retry.eligible',
        source: 'scheduler',
        workflowExecutionId,
        taskExecutionId: task.id,
        attemptCount: task.attemptCount,
        scheduledRetryAt: task.scheduledRetryAt.toISOString(),
        promotedAt: task.promotedAt.toISOString(),
      });
    }
    return promoted.length;
  }

  private logDispatchEvents(dispatchLogs: DispatchLog[]): void {
    for (const dispatch of dispatchLogs) {
      if (!dispatch.retry) continue;
      this.logger.log(
        JSON.stringify({
          event: 'task.retry.dispatched',
          workflowExecutionId: dispatch.workflowExecutionId,
          taskExecutionId: dispatch.taskExecutionId,
          attemptNumber: dispatch.attemptCount,
          nextAttemptNumber: dispatch.attemptCount + 1,
          outboxId: dispatch.outboxId,
          source: 'scheduler',
        }),
      );
    }
  }

  private async releaseReadyDependents(
    transaction: Prisma.TransactionClient,
    workflowExecutionId: string,
  ): Promise<void> {
    // A terminal predecessor makes its successors eligible; each
    // BLOCKED -> READY/WAITING_APPROVAL/SKIPPED transition rechecks all
    // dependencies transactionally. Loop so skipped branches cascade in the
    // same locked transaction.
    const supportsDetailedEvaluation =
      typeof this.dependencies.evaluateTaskDependencies === 'function';
    for (let pass = 0; pass < 1000; pass += 1) {
      const blockedTasks = await transaction.taskExecution.findMany({
        where: {
          workflowExecutionId,
          status: TaskExecutionStatus.BLOCKED,
          workflowExecution: {
            is: { status: WorkflowExecutionStatus.RUNNING },
          },
        },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: { id: true },
      });
      if (blockedTasks.length === 0) return;

      let changed = false;
      for (const task of blockedTasks) {
        if (supportsDetailedEvaluation) {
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
        } else {
          await this.dependencies.evaluateTaskReadiness(task.id, transaction);
        }
      }
      if (!supportsDetailedEvaluation || !changed) return;
    }
  }

  private async finalizeCancellationInTransaction(
    transaction: Prisma.TransactionClient,
    workflowExecutionId: string,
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
            in: [
              'PENDING',
              'FAILED',
              'PROCESSING',
            ],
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
    if (executionStatus === undefined) {
      const execution = await transaction.workflowExecution.findUnique({
        where: { id: workflowExecutionId },
        select: { status: true },
      });
      if (!execution) return null;
      executionStatus = execution.status;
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
    return update.count === 1
      ? terminalStatus
      : ((
          await transaction.workflowExecution.findUnique({
            where: { id: workflowExecutionId },
            select: { status: true },
          })
        )?.status ?? null);
  }

  async initializeExecution(workflowExecutionId: string): Promise<boolean> {
    return this.prisma.$transaction(async (transaction) => {
      const execution = await this.lockWorkflowExecution(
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

      const claim = await transaction.workflowExecution.updateMany({
        where: {
          id: workflowExecutionId,
          status: WorkflowExecutionStatus.PENDING,
        },
        data: {
          status: WorkflowExecutionStatus.RUNNING,
          startedAt: new Date(),
        },
      });
      if (claim.count !== 1) {
        return false;
      }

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
        await transaction.taskExecution.updateMany({
          where: {
            workflowExecutionId: execution.id,
            workflowVersionId: version.id,
            taskDefinitionId: { in: rootTaskIds },
            status: TaskExecutionStatus.BLOCKED,
          },
          data: { status: TaskExecutionStatus.READY },
        });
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
        }
      }

      return true;
    });
  }

  async claimTaskForDispatch(taskExecutionId: string): Promise<boolean> {
    const dispatchLogs: DispatchLog[] = [];
    const queued = await this.prisma.$transaction(async (transaction) => {
      const claim = await this.claimTaskForDispatchInTransaction(
        transaction,
        taskExecutionId,
      );
      if (
        claim.queued &&
        claim.attemptCount > 0 &&
        claim.workflowExecutionId
      ) {
        dispatchLogs.push({
          taskExecutionId,
          workflowExecutionId: claim.workflowExecutionId,
          attemptCount: claim.attemptCount,
          outboxId: claim.outboxId,
          retry: true,
        });
      }
      return claim.queued;
    });
    this.logDispatchEvents(dispatchLogs);
    return queued;
  }

  private async claimTaskForDispatchInTransaction(
    transaction: Prisma.TransactionClient,
    taskExecutionId: string,
  ): Promise<DispatchClaimResult> {
    // Dependency evaluation, READY -> QUEUED, and outbox creation commit as
    // one unit; the publisher only sees durable dispatch decisions.
    const taskExecution = await transaction.taskExecution.findUnique({
      where: { id: taskExecutionId },
      select: {
        id: true,
        workflowExecutionId: true,
        workflowVersionId: true,
        status: true,
        taskDefinitionId: true,
        attemptCount: true,
        workflowExecution: { select: { status: true } },
      },
    });

    if (!taskExecution) {
      throw new NotFoundException('Task execution not found');
    }
    const attemptCount = taskExecution.attemptCount ?? 0;
    const workflowExecutionId = taskExecution.workflowExecutionId;
    if (
      taskExecution.status !== TaskExecutionStatus.READY ||
      taskExecution.workflowExecution.status !== WorkflowExecutionStatus.RUNNING
    ) {
      return { queued: false, attemptCount, workflowExecutionId };
    }

    const ready = await this.areDependenciesSatisfied(
      transaction,
      taskExecution,
    );
    if (!ready) {
      return { queued: false, attemptCount, workflowExecutionId };
    }

    const claim = await transaction.taskExecution.updateMany({
      where: {
        id: taskExecution.id,
        status: TaskExecutionStatus.READY,
        workflowExecution: {
          is: { status: WorkflowExecutionStatus.RUNNING },
        },
      },
      data: { status: TaskExecutionStatus.QUEUED },
    });

    if (claim.count !== 1) {
      return { queued: false, attemptCount, workflowExecutionId };
    }

    const outbox = await transaction.outbox.create({
      data: {
        eventType: 'task.execution.dispatch',
        aggregateType: 'TaskExecution',
        aggregateId: taskExecution.id,
        payload: { taskExecutionId: taskExecution.id },
      },
    });
    return {
      queued: true,
      attemptCount,
      workflowExecutionId,
      outboxId: outbox?.id,
    };
  }

  private async lockWorkflowExecution(
    transaction: Prisma.TransactionClient,
    workflowExecutionId: string,
  ): Promise<LockedWorkflowExecution | null> {
    const rows = await transaction.$queryRaw<LockedWorkflowExecution[]>`
      SELECT
        "id",
        "organizationId",
        "workflowVersionId",
        "status"::text AS "status"
      FROM "WorkflowExecution"
      WHERE "id" = ${workflowExecutionId}::uuid
      FOR UPDATE SKIP LOCKED
    `;
    return rows[0] ?? null;
  }

  private async areDependenciesSatisfied(
    transaction: Prisma.TransactionClient,
    taskExecution: {
      workflowExecutionId: string;
      workflowVersionId: string;
      taskDefinitionId: string;
    },
  ): Promise<boolean> {
    const dependencies = await transaction.taskDependency.findMany({
      where: {
        workflowVersionId: taskExecution.workflowVersionId,
        dependentTaskId: taskExecution.taskDefinitionId,
      },
      select: {
        predecessorTaskId: true,
        condition: true,
      },
    });
    const predecessorTaskIds = dependencies.map(
      (dependency) => dependency.predecessorTaskId,
    );
    const predecessorExecutions =
      predecessorTaskIds.length > 0
        ? await transaction.taskExecution.findMany({
            where: {
              workflowExecutionId: taskExecution.workflowExecutionId,
              workflowVersionId: taskExecution.workflowVersionId,
              taskDefinitionId: { in: predecessorTaskIds },
            },
            select: {
              taskDefinitionId: true,
              status: true,
            },
          })
        : [];
    const predecessorStatuses = new Map(
      predecessorExecutions.map((predecessor) => [
        predecessor.taskDefinitionId,
        predecessor.status,
      ]),
    );

    return (
      evaluateDependencySet(
        dependencies.map((dependency) => ({
          predecessorTaskId: dependency.predecessorTaskId,
          condition: dependency.condition,
          predecessorStatus: predecessorStatuses.get(
            dependency.predecessorTaskId,
          ),
        })),
      ) === 'satisfied'
    );
  }
}

import { Injectable, NotFoundException } from '@nestjs/common';
import {
  DependencyCondition,
  Prisma,
  TaskAttemptStatus,
  TaskExecutionStatus,
  WorkflowExecutionStatus,
} from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { DependencyService } from '../dependency/dependency.service.js';

interface LockedWorkflowExecution {
  id: string;
  organizationId: string;
  workflowVersionId: string;
  status: WorkflowExecutionStatus;
}

interface ExpiredLeaseTaskRow {
  id: string;
  attemptCount: number;
  leaseWorkerId: string;
  recoveredAt: Date;
}

@Injectable()
export class SchedulerService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly dependencies: DependencyService,
  ) {}

  async dispatchReadyTasks(workflowExecutionId: string): Promise<{
    selected: number;
    queued: number;
  }> {
    return this.prisma.$transaction(async (transaction) => {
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
      );
    });
  }

  private async dispatchReadyTasksInTransaction(
    transaction: Prisma.TransactionClient,
    workflowExecutionId: string,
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
      if (await this.claimTaskForDispatchInTransaction(transaction, task.id)) {
        queued += 1;
      }
    }

    return { selected: readyTasks.length, queued };
  }

  async reconcileExecution(
    workflowExecutionId: string,
  ): Promise<WorkflowExecutionStatus | null> {
    // The workflow execution row is the coordination unit. Holding its
    // PostgreSQL row lock for the whole reconciliation transaction ensures
    // concurrent scheduler processes cannot own the same execution, while
    // SKIP LOCKED lets them process other executions and releases the lock
    // automatically if a scheduler disconnects or crashes.
    return this.prisma.$transaction(async (transaction) => {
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

      let status = await this.aggregateExecutionStatusInTransaction(
        transaction,
        workflowExecutionId,
        lockedExecution.status,
      );
      if (status !== WorkflowExecutionStatus.RUNNING) return status;

      // Expired running leases are requeued with a durable dispatch row while
      // the workflow execution lock is held. Recovery locks each lease row as
      // well as its task row so a concurrent renewal cannot be overwritten by a
      // stale expiration snapshot. The next claim reuses the lease row,
      // advances its fencing token, and starts a new attempt.
      await this.recoverExpiredLeasesInTransaction(
        transaction,
        workflowExecutionId,
      );
      await this.releaseReadyDependents(transaction, workflowExecutionId);
      await this.dispatchReadyTasksInTransaction(
        transaction,
        workflowExecutionId,
      );
      status = await this.aggregateExecutionStatusInTransaction(
        transaction,
        workflowExecutionId,
      );
      return status;
    });
  }

  private async recoverExpiredLeasesInTransaction(
    transaction: Prisma.TransactionClient,
    workflowExecutionId: string,
  ): Promise<number> {
    const expiredTasks = await transaction.$queryRaw<ExpiredLeaseTaskRow[]>`
      SELECT
        te."id" AS "id",
        te."attemptCount" AS "attemptCount",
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
    const recoveredAt = expiredTasks[0]?.recoveredAt ?? new Date();
    for (const task of expiredTasks) {
      await transaction.taskAttempt.updateMany({
        where: {
          taskExecutionId: task.id,
          attemptNumber: task.attemptCount,
          status: TaskAttemptStatus.RUNNING,
        },
        data: {
          status: TaskAttemptStatus.TIMED_OUT,
          completedAt: recoveredAt,
          error: {
            name: 'TaskLeaseExpiredError',
            message: `Task lease expired for worker ${task.leaseWorkerId}`,
          },
        },
      });

      const requeued = await transaction.taskExecution.updateMany({
        where: {
          id: task.id,
          status: TaskExecutionStatus.RUNNING,
          attemptCount: task.attemptCount,
        },
        data: { status: TaskExecutionStatus.QUEUED },
      });
      if (requeued.count !== 1) {
        throw new Error(
          `Expired task execution ${task.id} changed during recovery`,
        );
      }

      await transaction.outbox.create({
        data: {
          eventType: 'task.execution.dispatch',
          aggregateType: 'TaskExecution',
          aggregateId: task.id,
          payload: { taskExecutionId: task.id },
        },
      });
      recovered += 1;
    }

    return recovered;
  }

  private async releaseReadyDependents(
    transaction: Prisma.TransactionClient,
    workflowExecutionId: string,
  ): Promise<void> {
    // A completed predecessor makes its successors eligible; each
    // BLOCKED -> READY transition rechecks all dependencies transactionally.
    const blockedTasks = await transaction.taskExecution.findMany({
      where: {
        workflowExecutionId,
        status: TaskExecutionStatus.BLOCKED,
        workflowExecution: {
          is: { status: WorkflowExecutionStatus.RUNNING },
        },
      },
      orderBy: { createdAt: 'asc' },
      select: { id: true },
    });
    for (const task of blockedTasks) {
      await this.dependencies.evaluateTaskReadiness(task.id, transaction);
    }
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
    const terminalStatus = taskExecutions.some(
      (task) => task.status === TaskExecutionStatus.FAILED,
    )
      ? WorkflowExecutionStatus.FAILED
      : taskExecutions.every(
            (task) => task.status === TaskExecutionStatus.COMPLETED,
          )
        ? WorkflowExecutionStatus.COMPLETED
        : null;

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
              maxAttempts: true,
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
      const rootTaskIds = version.taskDefinitions
        .filter((task) => !dependentTaskIds.has(task.id))
        .map((task) => task.id);

      if (version.taskDefinitions.length > 0) {
        await transaction.taskExecution.createMany({
          data: version.taskDefinitions.map((task) => ({
            workflowExecutionId: execution.id,
            workflowVersionId: version.id,
            taskDefinitionId: task.id,
            status: dependentTaskIds.has(task.id)
              ? TaskExecutionStatus.BLOCKED
              : TaskExecutionStatus.READY,
            maxAttempts: task.maxAttempts,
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

      return true;
    });
  }

  async claimTaskForDispatch(taskExecutionId: string): Promise<boolean> {
    return this.prisma.$transaction((transaction) =>
      this.claimTaskForDispatchInTransaction(transaction, taskExecutionId),
    );
  }

  private async claimTaskForDispatchInTransaction(
    transaction: Prisma.TransactionClient,
    taskExecutionId: string,
  ): Promise<boolean> {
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
        workflowExecution: { select: { status: true } },
      },
    });

    if (!taskExecution) {
      throw new NotFoundException('Task execution not found');
    }
    if (
      taskExecution.status !== TaskExecutionStatus.READY ||
      taskExecution.workflowExecution.status !== WorkflowExecutionStatus.RUNNING
    ) {
      return false;
    }

    const ready = await this.areDependenciesSatisfied(
      transaction,
      taskExecution,
    );
    if (!ready) {
      return false;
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

    if (claim.count === 1) {
      await transaction.outbox.create({
        data: {
          eventType: 'task.execution.dispatch',
          aggregateType: 'TaskExecution',
          aggregateId: taskExecution.id,
          payload: { taskExecutionId: taskExecution.id },
        },
      });
    }

    return claim.count === 1;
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

    return dependencies.every(
      (dependency) =>
        dependency.condition === DependencyCondition.SUCCESS &&
        predecessorStatuses.get(dependency.predecessorTaskId) ===
          TaskExecutionStatus.COMPLETED,
    );
  }
}

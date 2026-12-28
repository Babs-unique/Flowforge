import { Injectable, NotFoundException } from '@nestjs/common';
import {
  DependencyCondition,
  Prisma,
  TaskExecutionStatus,
  WorkflowExecutionStatus,
} from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { DependencyService } from '../dependency/dependency.service.js';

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
    const readyTasks = await this.prisma.taskExecution.findMany({
      where: {
        workflowExecutionId,
        status: TaskExecutionStatus.READY,
      },
      orderBy: { createdAt: 'asc' },
      select: { id: true },
    });

    let queued = 0;
    for (const task of readyTasks) {
      if (await this.claimTaskForDispatch(task.id)) queued += 1;
    }

    return { selected: readyTasks.length, queued };
  }

  async reconcileExecution(
    workflowExecutionId: string,
  ): Promise<WorkflowExecutionStatus | null> {
    let status = await this.aggregateExecutionStatus(workflowExecutionId);
    if (status !== WorkflowExecutionStatus.RUNNING) return status;

    await this.releaseReadyDependents(workflowExecutionId);
    await this.dispatchReadyTasks(workflowExecutionId);
    status = await this.aggregateExecutionStatus(workflowExecutionId);
    return status;
  }

  private async releaseReadyDependents(
    workflowExecutionId: string,
  ): Promise<void> {
    // A completed predecessor makes its successors eligible; each
    // BLOCKED -> READY transition rechecks all dependencies transactionally.
    const blockedTasks = await this.prisma.taskExecution.findMany({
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
      await this.dependencies.evaluateTaskReadiness(task.id);
    }
  }

  async aggregateExecutionStatus(
    workflowExecutionId: string,
  ): Promise<WorkflowExecutionStatus | null> {
    return this.prisma.$transaction(async (transaction) => {
      const execution = await transaction.workflowExecution.findUnique({
        where: { id: workflowExecutionId },
        select: { status: true },
      });
      if (!execution || execution.status !== WorkflowExecutionStatus.RUNNING) {
        return execution?.status ?? null;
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
    });
  }

  async initializeExecution(workflowExecutionId: string): Promise<boolean> {
    return this.prisma.$transaction(async (transaction) => {
      const execution = await transaction.workflowExecution.findUnique({
        where: { id: workflowExecutionId },
        select: {
          id: true,
          organizationId: true,
          workflowVersionId: true,
          status: true,
        },
      });

      if (!execution) {
        throw new NotFoundException('Workflow execution not found');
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
    // Dependency evaluation, READY -> QUEUED, and outbox creation commit as
    // one unit; the publisher only sees durable dispatch decisions.
    return this.prisma.$transaction(async (transaction) => {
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
        taskExecution.workflowExecution.status !==
          WorkflowExecutionStatus.RUNNING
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
    });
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

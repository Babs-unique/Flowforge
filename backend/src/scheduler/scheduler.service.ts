import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, NotFoundException } from '@nestjs/common';
import type { Queue } from 'bullmq';
import {
  DependencyCondition,
  Prisma,
  TaskExecutionStatus,
  WorkflowExecutionStatus,
} from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  TASK_EXECUTION_JOB,
  TASK_EXECUTION_QUEUE,
} from './scheduler.constants.js';

@Injectable()
export class SchedulerService {
  constructor(
    private readonly prisma: PrismaService,
    @InjectQueue(TASK_EXECUTION_QUEUE)
    private readonly taskExecutionQueue: Queue,
  ) {}

  async dispatchReadyTasks(workflowExecutionId: string): Promise<{
    selected: number;
    dispatched: number;
    failed: number;
  }> {
    const readyTasks = await this.prisma.taskExecution.findMany({
      where: {
        workflowExecutionId,
        status: TaskExecutionStatus.READY,
      },
      orderBy: { createdAt: 'asc' },
      select: { id: true },
    });

    let dispatched = 0;
    let failed = 0;
    for (const task of readyTasks) {
      if (!(await this.claimTaskForDispatch(task.id))) {
        continue;
      }

      try {
        await this.taskExecutionQueue.add(
          TASK_EXECUTION_JOB,
          { taskExecutionId: task.id },
          { jobId: task.id },
        );
        dispatched += 1;
      } catch {
        failed += 1;
        await this.prisma.taskExecution.updateMany({
          where: { id: task.id, status: TaskExecutionStatus.QUEUED },
          data: { status: TaskExecutionStatus.READY },
        });
      }
    }

    return { selected: readyTasks.length, dispatched, failed };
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
Rea          where: {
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
    return this.prisma.$transaction(async (transaction) => {
      const taskExecution = await transaction.taskExecution.findUnique({
        where: { id: taskExecutionId },
        select: {
          id: true,
          workflowExecutionId: true,
          workflowVersionId: true,
          status: true,
          taskDefinitionId: true,
        },
      });

      if (!taskExecution) {
        throw new NotFoundException('Task execution not found');
      }
      if (taskExecution.status !== TaskExecutionStatus.READY) {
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
        },
        data: { status: TaskExecutionStatus.QUEUED },
      });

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

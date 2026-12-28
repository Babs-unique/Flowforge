import { Injectable, NotFoundException } from '@nestjs/common';
import {
  DependencyCondition,
  Prisma,
  TaskExecutionStatus,
  WorkflowExecutionStatus,
} from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';

@Injectable()
export class DependencyService {
  constructor(private readonly prisma: PrismaService) {}

  async evaluateTaskReadiness(
    taskExecutionId: string,
    transaction?: Prisma.TransactionClient,
  ): Promise<boolean> {
    if (transaction) {
      return this.evaluateTaskReadinessInTransaction(
        transaction,
        taskExecutionId,
      );
    }
    return this.prisma.$transaction((client) =>
      this.evaluateTaskReadinessInTransaction(client, taskExecutionId),
    );
  }

  private async evaluateTaskReadinessInTransaction(
    transaction: Prisma.TransactionClient,
    taskExecutionId: string,
  ): Promise<boolean> {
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
      taskExecution.status !== TaskExecutionStatus.BLOCKED ||
      taskExecution.workflowExecution.status !== WorkflowExecutionStatus.RUNNING
    ) {
      return false;
    }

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

    const ready = dependencies.every(
      (dependency) =>
        dependency.condition === DependencyCondition.SUCCESS &&
        predecessorStatuses.get(dependency.predecessorTaskId) ===
          TaskExecutionStatus.COMPLETED,
    );
    if (!ready) {
      return false;
    }

    const transition = await transaction.taskExecution.updateMany({
      where: {
        id: taskExecution.id,
        status: TaskExecutionStatus.BLOCKED,
      },
      data: { status: TaskExecutionStatus.READY },
    });

    return transition.count === 1;
  }
}

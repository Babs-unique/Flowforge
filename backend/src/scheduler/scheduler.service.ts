import { Injectable, NotFoundException } from '@nestjs/common';
import {
  TaskExecutionStatus,
  WorkflowExecutionStatus,
} from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';

@Injectable()
export class SchedulerService {
  constructor(private readonly prisma: PrismaService) {}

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
}

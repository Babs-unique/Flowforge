import { Injectable } from '@nestjs/common';
import {
  TaskAttemptStatus,
  TaskExecutionStatus,
  WorkflowExecutionStatus,
} from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';

export type TaskClaimResult =
  | {
      claimed: true;
      attempt: {
        id: string;
        attemptNumber: number;
        status: TaskAttemptStatus;
        startedAt: Date;
      };
    }
  | { claimed: false; reason: 'task-not-claimable' };

@Injectable()
export class TaskExecutionService {
  constructor(private readonly prisma: PrismaService) {}

  async claim(taskExecutionId: string): Promise<TaskClaimResult> {
    return this.prisma.$transaction(async (transaction) => {
      const startedAt = new Date();
      const result = await transaction.taskExecution.updateMany({
        where: {
          id: taskExecutionId,
          status: TaskExecutionStatus.QUEUED,
          workflowExecution: {
            is: { status: WorkflowExecutionStatus.RUNNING },
          },
        },
        data: {
          status: TaskExecutionStatus.RUNNING,
          startedAt,
          attemptCount: { increment: 1 },
        },
      });
      if (result.count !== 1) {
        return { claimed: false, reason: 'task-not-claimable' };
      }

      const taskExecution = await transaction.taskExecution.findUniqueOrThrow({
        where: { id: taskExecutionId },
        select: { attemptCount: true },
      });
      const attempt = await transaction.taskAttempt.create({
        data: {
          taskExecutionId,
          attemptNumber: taskExecution.attemptCount,
          status: TaskAttemptStatus.RUNNING,
          startedAt,
        },
        select: {
          id: true,
          attemptNumber: true,
          status: true,
          startedAt: true,
        },
      });

      return { claimed: true, attempt };
    });
  }
}

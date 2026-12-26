import { Injectable } from '@nestjs/common';
import {
  TaskExecutionStatus,
  WorkflowExecutionStatus,
} from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';

export type TaskClaimResult =
  { claimed: true } | { claimed: false; reason: 'task-not-claimable' };

@Injectable()
export class TaskExecutionService {
  constructor(private readonly prisma: PrismaService) {}

  async claim(taskExecutionId: string): Promise<TaskClaimResult> {
    const result = await this.prisma.taskExecution.updateMany({
      where: {
        id: taskExecutionId,
        status: TaskExecutionStatus.QUEUED,
        workflowExecution: {
          is: { status: WorkflowExecutionStatus.RUNNING },
        },
      },
      data: {
        status: TaskExecutionStatus.RUNNING,
        startedAt: new Date(),
      },
    });

    return result.count === 1
      ? { claimed: true }
      : { claimed: false, reason: 'task-not-claimable' };
  }
}

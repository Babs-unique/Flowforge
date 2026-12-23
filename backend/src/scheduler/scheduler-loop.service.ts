import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron, CronExpression } from '@nestjs/schedule';
import {
  TaskExecutionStatus,
  WorkflowExecutionStatus,
} from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { SchedulerService } from './scheduler.service.js';

@Injectable()
export class SchedulerLoopService {
  private readonly logger = new Logger(SchedulerLoopService.name);
  private readonly intervalMs: number;
  private readonly batchSize: number;
  private lastCycleStartedAt = 0;
  private polling = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly scheduler: SchedulerService,
    config: ConfigService,
  ) {
    this.intervalMs = config.get<number>('SCHEDULER_POLL_INTERVAL_MS', 5000);
    this.batchSize = config.get<number>('SCHEDULER_BATCH_SIZE', 100);
  }

  @Cron(CronExpression.EVERY_SECOND, { name: 'flowforge-scheduler-loop' })
  async poll(): Promise<void> {
    const now = Date.now();
    if (this.polling || now - this.lastCycleStartedAt < this.intervalMs) return;

    this.polling = true;
    this.lastCycleStartedAt = now;
    try {
      await this.initializePendingExecutions();
      await this.dispatchRunningExecutions();
    } catch (error) {
      this.logger.error('Scheduler cycle failed', error);
    } finally {
      this.polling = false;
    }
  }

  private async initializePendingExecutions(): Promise<void> {
    const executions = await this.prisma.workflowExecution.findMany({
      where: { status: WorkflowExecutionStatus.PENDING },
      orderBy: { createdAt: 'asc' },
      take: this.batchSize,
      select: { id: true },
    });

    for (const execution of executions) {
      try {
        await this.scheduler.initializeExecution(execution.id);
      } catch (error) {
        this.logger.error(
          `Failed to initialize workflow execution ${execution.id}`,
          error,
        );
      }
    }
  }

  private async dispatchRunningExecutions(): Promise<void> {
    const executions = await this.prisma.workflowExecution.findMany({
      where: {
        status: WorkflowExecutionStatus.RUNNING,
        taskExecutions: { some: { status: TaskExecutionStatus.READY } },
      },
      orderBy: { createdAt: 'asc' },
      take: this.batchSize,
      select: { id: true },
    });

    for (const execution of executions) {
      try {
        await this.scheduler.dispatchReadyTasks(execution.id);
      } catch (error) {
        this.logger.error(
          `Failed to dispatch tasks for workflow execution ${execution.id}`,
          error,
        );
      }
    }
  }
}

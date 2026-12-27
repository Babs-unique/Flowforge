import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron, CronExpression } from '@nestjs/schedule';
import { WorkflowExecutionStatus } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { SchedulerService } from './scheduler.service.js';

@Injectable()
export class SchedulerLoopService {
  private readonly logger = new Logger(SchedulerLoopService.name);
  private readonly intervalMs: number;
  private readonly batchSize: number;
  private lastCycleStartedAt = 0;
  private polling = false;
  private pendingCursor: string | undefined;
  private runningCursor: string | undefined;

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
    // Cron wakes frequently, but these guards enforce the configured interval
    // and ensure a slow cycle cannot overlap the next one.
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
    // Cursor through bounded pages and wrap around after the last page so a
    // busy queue cannot starve executions beyond the current batch.
    let executions = await this.prisma.workflowExecution.findMany({
      where: {
        status: WorkflowExecutionStatus.PENDING,
        ...(this.pendingCursor ? { id: { gt: this.pendingCursor } } : {}),
      },
      orderBy: { id: 'asc' },
      take: this.batchSize,
      select: { id: true },
    });
    if (this.pendingCursor && executions.length === 0) {
      this.pendingCursor = undefined;
      executions = await this.prisma.workflowExecution.findMany({
        where: { status: WorkflowExecutionStatus.PENDING },
        orderBy: { id: 'asc' },
        take: this.batchSize,
        select: { id: true },
      });
    }
    this.pendingCursor =
      executions.length === this.batchSize
        ? executions[executions.length - 1]?.id
        : undefined;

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
    let executions = await this.prisma.workflowExecution.findMany({
      where: {
        status: WorkflowExecutionStatus.RUNNING,
        ...(this.runningCursor ? { id: { gt: this.runningCursor } } : {}),
      },
      orderBy: { id: 'asc' },
      take: this.batchSize,
      select: { id: true },
    });
    if (this.runningCursor && executions.length === 0) {
      this.runningCursor = undefined;
      executions = await this.prisma.workflowExecution.findMany({
        where: { status: WorkflowExecutionStatus.RUNNING },
        orderBy: { id: 'asc' },
        take: this.batchSize,
        select: { id: true },
      });
    }
    this.runningCursor =
      executions.length === this.batchSize
        ? executions[executions.length - 1]?.id
        : undefined;

    for (const execution of executions) {
      try {
        await this.scheduler.reconcileExecution(execution.id);
      } catch (error) {
        this.logger.error(
          `Failed to dispatch tasks for workflow execution ${execution.id}`,
          error,
        );
      }
    }
  }
}

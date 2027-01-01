import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron, CronExpression } from '@nestjs/schedule';
import { toSafeErrorMessage, toSafeErrorName } from '../../common/utils/sanitization.js';
import { WorkflowExecutionStatus } from '../../generated/prisma/client.js';
import { PrismaService } from '../../prisma/services/prisma.service.js';
import { runWithObservabilityContext } from '../../observability/context/context.js';
import { recordSchedulerCycle } from '../../observability/metrics/metrics.js';
import { SchedulerService } from './scheduler.service.js';

@Injectable()
export class SchedulerLoopService {
  private readonly logger = new Logger(SchedulerLoopService.name);
  private readonly intervalMs: number;
  private readonly batchSize: number;
  private lastCycleStartedAt = 0;
  private polling = false;
  private stopping = false;
  private activeCycle: Promise<void> | undefined;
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
    if (this.stopping) return;
    const now = Date.now();
    // Cron wakes frequently, but these guards enforce the configured interval
    // and ensure a slow cycle cannot overlap the next one. They are local
    // efficiency guards only; cross-instance coordination is enforced by
    // PostgreSQL row locks in SchedulerService and OutboxPublisherService.
    if (this.polling || now - this.lastCycleStartedAt < this.intervalMs) return;

    this.polling = true;
    this.lastCycleStartedAt = now;
    const cycle = this.runCycle();
    this.activeCycle = cycle;
    try {
      await cycle;
    } finally {
      this.polling = false;
      if (this.activeCycle === cycle) this.activeCycle = undefined;
    }
  }

  async stop(): Promise<void> {
    this.stopping = true;
    await this.activeCycle;
  }

  private async runCycle(): Promise<void> {
    const started = process.hrtime.bigint();
    let outcome: 'success' | 'failure' = 'success';
    try {
      await this.initializePendingExecutions();
      await this.dispatchRunningExecutions();
    } catch (error) {
      outcome = 'failure';
      this.logSchedulerFailure('scheduler_cycle', error);
    } finally {
      recordSchedulerCycle(
        outcome,
        Number(process.hrtime.bigint() - started) / 1e9,
      );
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
      select: { id: true, correlationId: true, traceId: true },
    });
    if (this.pendingCursor && executions.length === 0) {
      this.pendingCursor = undefined;
      executions = await this.prisma.workflowExecution.findMany({
        where: { status: WorkflowExecutionStatus.PENDING },
        orderBy: { id: 'asc' },
        take: this.batchSize,
        select: { id: true, correlationId: true, traceId: true },
      });
    }
    this.pendingCursor =
      executions.length === this.batchSize
        ? executions[executions.length - 1]?.id
        : undefined;

    for (const execution of executions) {
      await runWithObservabilityContext(
        {
          workflowExecutionId: execution.id,
          ...(execution.correlationId
            ? { correlationId: execution.correlationId }
            : {}),
          ...(execution.traceId ? { traceId: execution.traceId } : {}),
        },
        async () => {
          try {
            await this.scheduler.initializeExecution(execution.id);
          } catch (error) {
            this.logSchedulerFailure(
              'initialize_execution',
              error,
              execution.id,
            );
          }
        },
      );
    }
  }

  private async dispatchRunningExecutions(): Promise<void> {
    let executions = await this.prisma.workflowExecution.findMany({
      where: {
        status: {
          in: [
            WorkflowExecutionStatus.RUNNING,
            WorkflowExecutionStatus.CANCELLING,
          ],
        },
        ...(this.runningCursor ? { id: { gt: this.runningCursor } } : {}),
      },
      orderBy: { id: 'asc' },
      take: this.batchSize,
      select: { id: true, correlationId: true, traceId: true },
    });
    if (this.runningCursor && executions.length === 0) {
      this.runningCursor = undefined;
      executions = await this.prisma.workflowExecution.findMany({
        where: {
          status: {
            in: [
              WorkflowExecutionStatus.RUNNING,
              WorkflowExecutionStatus.CANCELLING,
            ],
          },
        },
        orderBy: { id: 'asc' },
        take: this.batchSize,
        select: { id: true, correlationId: true, traceId: true },
      });
    }
    this.runningCursor =
      executions.length === this.batchSize
        ? executions[executions.length - 1]?.id
        : undefined;

    for (const execution of executions) {
      await runWithObservabilityContext(
        {
          workflowExecutionId: execution.id,
          ...(execution.correlationId
            ? { correlationId: execution.correlationId }
            : {}),
          ...(execution.traceId ? { traceId: execution.traceId } : {}),
        },
        async () => {
          try {
            await this.scheduler.reconcileExecution(execution.id);
          } catch (error) {
            this.logSchedulerFailure(
              'reconcile_execution',
              error,
              execution.id,
            );
          }
        },
      );
    }
  }

  private logSchedulerFailure(
    operation: string,
    error: unknown,
    workflowExecutionId?: string,
  ): void {
    this.logger.error(
      JSON.stringify({
        event: 'scheduler.database.failure',
        operation,
        ...(workflowExecutionId ? { workflowExecutionId } : {}),
        errorName: toSafeErrorName(error),
        error: toSafeErrorMessage(error, 'Scheduler operation failed'),
      }),
    );
  }
}

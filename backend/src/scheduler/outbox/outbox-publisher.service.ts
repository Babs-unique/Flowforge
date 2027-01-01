import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron, CronExpression } from '@nestjs/schedule';
import type { Queue } from 'bullmq';
import {
  sanitizeFailureText,
  toSafeErrorMessage,
  toSafeErrorName,
} from '../../common/utils/sanitization.js';
import {
  OutboxStatus,
  Prisma,
  TaskExecutionStatus,
  WorkflowExecutionStatus,
} from '../../generated/prisma/client.js';
import { PrismaService } from '../../prisma/services/prisma.service.js';
import {
  appendWorkflowEvents,
  type WorkflowEventInput,
} from '../../observability/audit/audit.js';
import {
  getObservabilityContext,
  runWithObservabilityContext,
} from '../../observability/context/context.js';
import {
  recordOutboxLagSeconds,
  recordOutboxPublication,
} from '../../observability/metrics/metrics.js';
import {
  PAUSED_OUTBOX_DEFER_REASON,
  TASK_EXECUTION_JOB,
  TASK_EXECUTION_QUEUE,
} from '../constants/scheduler.constants.js';
import {
  computeOutboxRetryDelayMs,
  parseOutboxCandidates,
} from './outbox-publisher.helpers.js';

const OUTBOX_EVENT_TYPE = 'task.execution.dispatch';
const OUTBOX_LOCK_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_PUBLISH_TIMEOUT_MS = 5000;

interface PendingOutboxPublication {
  candidate: {
    id: string;
    status: OutboxStatus;
    aggregateId: string;
    createdAt: Date;
  };
  claimedAttempt: number;
  publishDuration: number;
  publishedAt: Date;
  logContext: Record<string, unknown>;
  taskExecutionId?: string;
  workflowExecutionId?: string;
  correlationId?: string;
  traceId?: string;
  ackWhere: Prisma.OutboxWhereInput;
  ackData: Prisma.OutboxUpdateManyMutationInput;
}

@Injectable()
export class OutboxPublisherService {
  private readonly logger = new Logger(OutboxPublisherService.name);
  private publishing = false;
  private stopping = false;
  private activeCycle: Promise<void> | undefined;
  private lastRunAt = 0;
  private readonly intervalMs: number;
  private readonly batchSize: number;
  private readonly publishTimeoutMs: number;

  constructor(
    private readonly prisma: PrismaService,
    @InjectQueue(TASK_EXECUTION_QUEUE) private readonly queue: Queue,
    config: ConfigService,
  ) {
    this.intervalMs = config.get<number>('SCHEDULER_POLL_INTERVAL_MS', 5000);
    this.batchSize = config.get<number>('SCHEDULER_BATCH_SIZE', 100);
    this.publishTimeoutMs = config.get<number>(
      'OUTBOX_PUBLISH_TIMEOUT_MS',
      DEFAULT_PUBLISH_TIMEOUT_MS,
    );
  }

  @Cron(CronExpression.EVERY_SECOND, { name: 'flowforge-outbox-publisher' })
  async publishPending(): Promise<void> {
    if (this.stopping) return;
    const now = Date.now();
    // These flags only avoid overlapping cron ticks inside this process.
    // Cross-instance ownership is the atomic PostgreSQL Outbox claim below.
    if (this.publishing || now - this.lastRunAt < this.intervalMs) return;
    this.publishing = true;
    this.lastRunAt = now;
    const cycle = this.runCycle(new Date(now));
    this.activeCycle = cycle;
    try {
      await cycle;
    } finally {
      this.publishing = false;
      if (this.activeCycle === cycle) this.activeCycle = undefined;
    }
  }

  async stop(): Promise<void> {
    this.stopping = true;
    await this.activeCycle;
  }

  private async runCycle(now: Date): Promise<void> {
    try {
      await this.publishBatch(now);
    } catch (error) {
      recordOutboxPublication('failed');
      const context = getObservabilityContext();
      this.logger.error(
        JSON.stringify({
          event: 'outbox.connectivity.failure',
          operation: 'outbox_publish_cycle',
          dependency: 'postgresql',
          ...(context?.correlationId
            ? { correlationId: context.correlationId }
            : {}),
          errorName: toSafeErrorName(error),
          error: toSafeErrorMessage(error, 'Outbox publisher cycle failed'),
        }),
      );
    }
  }

  private async publishWithTimeout(
    outboxId: string,
    taskExecutionId: string,
    metadata: {
      workflowExecutionId?: string;
      correlationId?: string;
      traceId?: string;
    } = {},
  ): Promise<void> {
    // Redis clients can keep an offline command queued indefinitely while the
    // server is unreachable. Bound each publish attempt so the outbox row is
    // recorded as FAILED and retried instead of staying PROCESSING forever.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(
          new Error(
            `Redis queue publication timed out after ${this.publishTimeoutMs}ms`,
          ),
        );
      }, this.publishTimeoutMs);
    });
    try {
      await Promise.race([
        this.queue.add(
          TASK_EXECUTION_JOB,
          {
            taskExecutionId,
            ...(metadata.workflowExecutionId
              ? { workflowExecutionId: metadata.workflowExecutionId }
              : {}),
            ...(metadata.correlationId
              ? { correlationId: metadata.correlationId }
              : {}),
            ...(metadata.traceId ? { traceId: metadata.traceId } : {}),
          },
          { jobId: outboxId },
        ),
        timeout,
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async publishBatch(
    now = new Date(),
  ): Promise<{ published: number; failed: number }> {
    const staleBefore = new Date(now.getTime() - OUTBOX_LOCK_TIMEOUT_MS);
    const due = {
      OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }],
    } satisfies Prisma.OutboxWhereInput;
    const candidates = await this.prisma.outbox.findMany({
      where: {
        eventType: OUTBOX_EVENT_TYPE,
        OR: [
          { status: OutboxStatus.PENDING, ...due },
          { status: OutboxStatus.FAILED, ...due },
          {
            status: OutboxStatus.PROCESSING,
            OR: [{ lockedAt: null }, { lockedAt: { lte: staleBefore } }],
          },
        ],
      },
      orderBy: { createdAt: 'asc' },
      take: this.batchSize,
    });

    const parsedCandidates = parseOutboxCandidates(candidates);

    // Load task/execution statuses for the whole batch in one query instead of
    // one lookup per outbox record. Partial unit-test mocks that only expose
    // findUnique keep the previous per-record fallback.
    const taskLookup = (
      this.prisma as unknown as {
        taskExecution?: {
          findMany?: (args: unknown) => Promise<
            Array<{
              id: string;
              status: TaskExecutionStatus;
              workflowExecution: { status: WorkflowExecutionStatus };
            }>
          >;
          findUnique?: (args: unknown) => Promise<{
            status: TaskExecutionStatus;
            workflowExecution: { status: WorkflowExecutionStatus };
          } | null>;
        };
      }
    ).taskExecution;
    const taskIds = [
      ...new Set(
        parsedCandidates
          .map((entry) => entry.taskExecutionId)
          .filter((id): id is string => typeof id === 'string'),
      ),
    ];
    const tasksById = new Map<
      string,
      {
        status: TaskExecutionStatus;
        workflowExecution: { status: WorkflowExecutionStatus };
      }
    >();
    if (taskIds.length > 0 && typeof taskLookup?.findMany === 'function') {
      const rows = await taskLookup.findMany({
        where: { id: { in: taskIds } },
        select: {
          id: true,
          status: true,
          workflowExecution: { select: { status: true } },
        },
      });
      for (const row of rows) tasksById.set(row.id, row);
    } else if (
      taskIds.length > 0 &&
      typeof taskLookup?.findUnique === 'function'
    ) {
      for (const id of taskIds) {
        const row = await taskLookup.findUnique({
          where: { id },
          select: {
            status: true,
            workflowExecution: { select: { status: true } },
          },
        });
        if (row) tasksById.set(id, row);
      }
    }

    let published = 0;
    let failed = 0;
    const pendingAcknowledgements: PendingOutboxPublication[] = [];
    for (const {
      candidate,
      taskExecutionId,
      workflowExecutionId,
      correlationId,
      traceId,
      metadata,
    } of parsedCandidates) {
      // Pause and cancellation are execution control states. Do not publish
      // task dispatches while an execution is paused; leave the outbox row
      // pending so resume can publish it. For terminal/cancelled tasks mark a
      // stale pending row cancelled instead of queueing useless work.
      const hasTaskLookup =
        typeof taskLookup?.findMany === 'function' ||
        typeof taskLookup?.findUnique === 'function';
      if (taskExecutionId && hasTaskLookup) {
        const task = tasksById.get(taskExecutionId) ?? null;
        if (
          task &&
          task.status === TaskExecutionStatus.QUEUED &&
          task.workflowExecution.status === WorkflowExecutionStatus.PAUSED
        ) {
          // Keep the durable outbox row, but move it out of the due window so
          // many paused executions cannot starve other dispatchable records in
          // the bounded batch query. Resume clears this marker immediately.
          if (
            candidate.status === OutboxStatus.PENDING ||
            candidate.status === OutboxStatus.FAILED
          ) {
            await this.prisma.outbox.updateMany({
              where: {
                id: candidate.id,
                status: candidate.status,
              },
              data: {
                nextAttemptAt: new Date(now.getTime() + 5 * 60 * 1000),
                lockedAt: null,
                lastError: PAUSED_OUTBOX_DEFER_REASON,
              },
            });
          }
          recordOutboxPublication('skipped');
          continue;
        }
        const dispatchable =
          task !== null &&
          task.status === TaskExecutionStatus.QUEUED &&
          task.workflowExecution.status === WorkflowExecutionStatus.RUNNING;
        if (!dispatchable) {
          if (
            candidate.status === OutboxStatus.PENDING ||
            candidate.status === OutboxStatus.FAILED
          ) {
            await this.prisma.outbox.updateMany({
              where: {
                id: candidate.id,
                status: candidate.status,
              },
              data: {
                status: OutboxStatus.CANCELLED,
                nextAttemptAt: null,
                lockedAt: null,
                lastError: 'Task execution is no longer dispatchable',
              },
            });
          }
          recordOutboxPublication('skipped');
          continue;
        }
      }

      const claimAt = new Date();
      const claimStaleBefore = new Date(
        claimAt.getTime() - OUTBOX_LOCK_TIMEOUT_MS,
      );
      // A per-record timestamp is the claim token used by both acknowledgement
      // paths, so an expired claimant cannot overwrite a newer publisher.
      const claimWhere: Prisma.OutboxWhereInput =
        candidate.status === OutboxStatus.PROCESSING
          ? {
              id: candidate.id,
              status: OutboxStatus.PROCESSING,
              OR: [{ lockedAt: null }, { lockedAt: { lte: claimStaleBefore } }],
            }
          : {
              id: candidate.id,
              status: candidate.status,
              OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }],
            };
      const claim = await this.prisma.outbox.updateMany({
        where: claimWhere,
        data: {
          status: OutboxStatus.PROCESSING,
          lockedAt: claimAt,
          attempts: { increment: 1 },
          lastError: null,
        },
      });
      if (claim.count !== 1) continue;
      const claimedAttempt = candidate.attempts + 1;
      const attemptStarted = process.hrtime.bigint();
      const logContext = {
        ...(correlationId ? { correlationId } : {}),
        ...(traceId ? { traceId } : {}),
        ...(workflowExecutionId ? { workflowExecutionId } : {}),
        taskExecutionId,
      };

      try {
        if (!taskExecutionId) {
          throw new Error('Outbox payload is missing taskExecutionId');
        }
        await runWithObservabilityContext(
          {
            ...(workflowExecutionId ? { workflowExecutionId } : {}),
            ...(correlationId ? { correlationId } : {}),
            ...(traceId ? { traceId } : {}),
            taskExecutionId,
          },
          () =>
            this.publishWithTimeout(candidate.id, taskExecutionId, metadata),
        );
      } catch (error) {
        const delay = computeOutboxRetryDelayMs(claimedAttempt);
        const message = sanitizeFailureText(
          toSafeErrorMessage(error, 'Outbox publication failed'),
          'Outbox publication failed',
          1000,
        );
        const failureUpdate = await this.prisma.outbox.updateMany({
          where: {
            id: candidate.id,
            status: OutboxStatus.PROCESSING,
            lockedAt: claimAt,
            attempts: claimedAttempt,
          },
          data: {
            status: OutboxStatus.FAILED,
            lastError: message,
            nextAttemptAt: new Date(now.getTime() + delay),
            lockedAt: null,
          },
        });
        const failureDuration =
          Number(process.hrtime.bigint() - attemptStarted) / 1e9;
        if (failureUpdate.count !== 1) {
          recordOutboxPublication('claim_lost');
          this.logger.warn(
            JSON.stringify({
              event: 'outbox.claim.lost',
              outboxId: candidate.id,
              aggregateId: candidate.aggregateId,
              ...logContext,
              attempt: claimedAttempt,
              operation: 'record_failure',
            }),
          );
          continue;
        }
        failed += 1;
        recordOutboxPublication('failed', failureDuration);
        recordOutboxLagSeconds(
          'failed',
          Math.max(0, (now.getTime() - candidate.createdAt.getTime()) / 1000),
        );
        this.logger.error(
          JSON.stringify({
            event: 'outbox.publish.failed',
            dependency: 'redis',
            operation: 'queue_publish',
            outboxId: candidate.id,
            aggregateId: candidate.aggregateId,
            ...logContext,
            attempt: claimedAttempt,
            jobId: candidate.id,
            nextRetryAt: new Date(now.getTime() + delay).toISOString(),
            errorName: toSafeErrorName(error),
            error: message,
          }),
        );
        continue;
      }

      const publishDuration =
        Number(process.hrtime.bigint() - attemptStarted) / 1e9;
      const publishedAt = new Date();
      const ackWhere = {
        id: candidate.id,
        status: OutboxStatus.PROCESSING,
        lockedAt: claimAt,
        attempts: claimedAttempt,
      };
      const ackData = {
        status: OutboxStatus.PUBLISHED,
        publishedAt,
        lockedAt: null,
        nextAttemptAt: null,
        lastError: null,
      };
      if (typeof this.prisma.$transaction === 'function') {
        pendingAcknowledgements.push({
          candidate,
          claimedAttempt,
          publishDuration,
          publishedAt,
          logContext,
          taskExecutionId,
          workflowExecutionId,
          correlationId,
          traceId,
          ackWhere,
          ackData,
        });
        continue;
      }

      const acknowledgement = await this.prisma.outbox.updateMany({
        where: ackWhere,
        data: ackData,
      });
      if (acknowledgement.count !== 1) {
        this.logClaimLost(candidate, claimedAttempt, logContext, 'acknowledge');
        continue;
      }
      published += 1;
      this.recordAcknowledgedPublication(
        candidate,
        claimedAttempt,
        publishDuration,
        now,
        logContext,
      );
    }

    // Acknowledge successful publications and append their history events in
    // one transaction. Queue jobs were already added with stable job ids; if
    // this transaction fails, rows remain reclaimable as PROCESSING and are
    // safely retried by the stale-claim path.
    if (pendingAcknowledgements.length > 0) {
      const outcomes = await this.prisma.$transaction(async (transaction) => {
        const acknowledged: boolean[] = [];
        const events: WorkflowEventInput[] = [];
        for (const pending of pendingAcknowledgements) {
          const update = await transaction.outbox.updateMany({
            where: pending.ackWhere,
            data: pending.ackData,
          });
          const acked = update.count === 1;
          acknowledged.push(acked);
          if (acked && pending.workflowExecutionId && pending.taskExecutionId) {
            events.push({
              workflowExecutionId: pending.workflowExecutionId,
              taskExecutionId: pending.taskExecutionId,
              eventType: 'task.dispatch_published',
              payload: {
                outboxId: pending.candidate.id,
                attempt: pending.claimedAttempt,
                jobId: pending.candidate.id,
                ...(pending.correlationId
                  ? { correlationId: pending.correlationId }
                  : {}),
                ...(pending.traceId ? { traceId: pending.traceId } : {}),
              },
              occurredAt: pending.publishedAt,
            });
          }
        }
        await appendWorkflowEvents(transaction, events);
        return acknowledged;
      });
      for (let index = 0; index < pendingAcknowledgements.length; index += 1) {
        const pending = pendingAcknowledgements[index]!;
        if (!outcomes[index]) {
          this.logClaimLost(
            pending.candidate,
            pending.claimedAttempt,
            pending.logContext,
            'acknowledge',
          );
          continue;
        }
        published += 1;
        this.recordAcknowledgedPublication(
          pending.candidate,
          pending.claimedAttempt,
          pending.publishDuration,
          now,
          pending.logContext,
        );
      }
    }

    return { published, failed };
  }

  private logClaimLost(
    candidate: { id: string; aggregateId: string },
    claimedAttempt: number,
    logContext: Record<string, unknown>,
    operation: 'acknowledge',
  ): void {
    recordOutboxPublication('claim_lost');
    this.logger.warn(
      JSON.stringify({
        event: 'outbox.claim.lost',
        outboxId: candidate.id,
        aggregateId: candidate.aggregateId,
        ...logContext,
        attempt: claimedAttempt,
        operation,
      }),
    );
  }

  private recordAcknowledgedPublication(
    candidate: {
      id: string;
      status: OutboxStatus;
      aggregateId: string;
      createdAt: Date;
    },
    claimedAttempt: number,
    publishDuration: number,
    now: Date,
    logContext: Record<string, unknown>,
  ): void {
    recordOutboxPublication('published', publishDuration);
    recordOutboxLagSeconds(
      'published',
      Math.max(0, (now.getTime() - candidate.createdAt.getTime()) / 1000),
    );
    if (
      candidate.status === OutboxStatus.FAILED ||
      candidate.status === OutboxStatus.PROCESSING
    ) {
      recordOutboxPublication('recovered');
      this.logger.warn(
        JSON.stringify({
          event: 'outbox.publish.recovered',
          outboxId: candidate.id,
          aggregateId: candidate.aggregateId,
          ...logContext,
          attempt: claimedAttempt,
          previousStatus: candidate.status,
          jobId: candidate.id,
        }),
      );
    }
    this.logger.log(
      JSON.stringify({
        event: 'task.dispatch.published',
        outboxId: candidate.id,
        aggregateId: candidate.aggregateId,
        ...logContext,
        attempt: claimedAttempt,
        jobId: candidate.id,
      }),
    );
  }
}

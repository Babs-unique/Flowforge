import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron, CronExpression } from '@nestjs/schedule';
import type { Queue } from 'bullmq';
import {
  sanitizeFailureText,
  toSafeErrorMessage,
  toSafeErrorName,
} from '../common/sanitization.js';
import { OutboxStatus, Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  TASK_EXECUTION_JOB,
  TASK_EXECUTION_QUEUE,
} from './scheduler.constants.js';

const OUTBOX_EVENT_TYPE = 'task.execution.dispatch';
const OUTBOX_LOCK_TIMEOUT_MS = 5 * 60 * 1000;
const MAX_RETRY_DELAY_MS = 5 * 60 * 1000;
const DEFAULT_PUBLISH_TIMEOUT_MS = 5000;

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
      this.logger.error(
        JSON.stringify({
          event: 'outbox.connectivity.failure',
          operation: 'outbox_publish_cycle',
          dependency: 'postgresql',
          errorName: toSafeErrorName(error),
          error: toSafeErrorMessage(error, 'Outbox publisher cycle failed'),
        }),
      );
    }
  }

  private async publishWithTimeout(
    outboxId: string,
    taskExecutionId: string,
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
          { taskExecutionId },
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

    let published = 0;
    let failed = 0;
    for (const candidate of candidates) {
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

      const payload = candidate.payload as Prisma.JsonObject;
      const taskExecutionId =
        typeof payload.taskExecutionId === 'string'
          ? payload.taskExecutionId
          : undefined;

      try {
        if (!taskExecutionId) {
          throw new Error('Outbox payload is missing taskExecutionId');
        }
        await this.publishWithTimeout(candidate.id, taskExecutionId);
      } catch (error) {
        const delay = Math.min(
          1000 * 2 ** Math.min(claimedAttempt - 1, 18),
          MAX_RETRY_DELAY_MS,
        );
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
        if (failureUpdate.count !== 1) {
          this.logger.warn(
            JSON.stringify({
              event: 'outbox.claim.lost',
              outboxId: candidate.id,
              aggregateId: candidate.aggregateId,
              taskExecutionId,
              attempt: claimedAttempt,
              operation: 'record_failure',
            }),
          );
          continue;
        }
        failed += 1;
        this.logger.error(
          JSON.stringify({
            event: 'outbox.publish.failed',
            dependency: 'redis',
            operation: 'queue_publish',
            outboxId: candidate.id,
            aggregateId: candidate.aggregateId,
            taskExecutionId,
            attempt: claimedAttempt,
            jobId: candidate.id,
            nextRetryAt: new Date(now.getTime() + delay).toISOString(),
            errorName: toSafeErrorName(error),
            error: message,
          }),
        );
        continue;
      }

      const acknowledgement = await this.prisma.outbox.updateMany({
        where: {
          id: candidate.id,
          status: OutboxStatus.PROCESSING,
          lockedAt: claimAt,
          attempts: claimedAttempt,
        },
        data: {
          status: OutboxStatus.PUBLISHED,
          publishedAt: new Date(),
          lockedAt: null,
          nextAttemptAt: null,
          lastError: null,
        },
      });
      if (acknowledgement.count !== 1) {
        this.logger.warn(
          JSON.stringify({
            event: 'outbox.claim.lost',
            outboxId: candidate.id,
            aggregateId: candidate.aggregateId,
            taskExecutionId,
            attempt: claimedAttempt,
            operation: 'acknowledge',
          }),
        );
        continue;
      }
      published += 1;
      if (
        candidate.status === OutboxStatus.FAILED ||
        candidate.status === OutboxStatus.PROCESSING
      ) {
        this.logger.warn(
          JSON.stringify({
            event: 'outbox.publish.recovered',
            outboxId: candidate.id,
            aggregateId: candidate.aggregateId,
            taskExecutionId,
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
          taskExecutionId,
          attempt: claimedAttempt,
          jobId: candidate.id,
        }),
      );
    }

    return { published, failed };
  }
}

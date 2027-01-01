import { randomUUID } from 'node:crypto';
import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  Prisma,
  TaskAttemptStatus,
  TaskExecutionStatus,
  WorkerStatus,
  WorkflowExecutionStatus,
} from '../../generated/prisma/client.js';
import { PrismaService } from '../../prisma/services/prisma.service.js';
import {
  calculateRetryDelayMs,
  hasRetryAttemptRemaining,
} from '../../tasks/policies/retry-policy.js';
import { appendWorkflowEvent } from '../../observability/audit/audit.js';
import { recordTaskTransition } from '../../observability/metrics/metrics.js';
import {
  TaskLifecycleWriteConflictError,
  TaskHeartbeatError,
  classifyTaskError,
  leaseExpiredFailure,
  sanitizeFailureText,
  toPersistedTaskFailure,
  toPrismaJsonObject,
  type PersistedTaskFailure,
} from './task-execution.errors.js';
import {
  correlationPayload,
  databaseTimestamp,
  hasLeaseOwnership,
  serializeTaskResult,
} from './task-execution.helpers.js';

export const DEFAULT_TASK_LEASE_DURATION_MS = 30_000;

export interface TaskAttemptReference {
  id: string;
  attemptNumber: number;
  leaseToken: string;
  fencingToken: bigint;
}

export interface TaskLeaseReference {
  workerId: string;
  leaseToken: string;
  fencingToken: bigint;
  acquiredAt: Date;
  expiresAt: Date;
  renewedAt: Date | null;
}

export type TaskClaimResult =
  | {
      claimed: true;
      attempt: {
        id: string;
        attemptNumber: number;
        status: TaskAttemptStatus;
        startedAt: Date;
        leaseToken: string;
        fencingToken: bigint;
      };
      lease: TaskLeaseReference;
      workflowExecutionId: string;
      taskKey: string;
      handlerKey: string;
      configuration: Prisma.JsonValue;
      correlationId?: string | null;
      traceId?: string | null;
    }
  | { claimed: false; reason: 'task-not-claimable' }
  | { claimed: false; reason: 'workflow-paused' }
  | {
      claimed: false;
      reason: 'unsupported-handler';
      handlerKey: string;
    };

class UnsupportedTaskHandlerClaim extends Error {
  constructor(readonly handlerKey: string) {
    super(`No task handler is registered for key "${handlerKey}"`);
    this.name = UnsupportedTaskHandlerClaim.name;
  }
}

class TaskClaimConflict extends Error {
  constructor() {
    super('Task claim lost its coordination guard');
    this.name = TaskClaimConflict.name;
  }
}

interface ClaimableTaskRow {
  id: string;
  workflowExecutionId: string;
  status: TaskExecutionStatus;
  attemptCount: number;
  maxAttempts: number;
  workflowStatus: WorkflowExecutionStatus;
  workflowCorrelationId?: string | null;
  workflowTraceId?: string | null;
  taskKey: string;
  handlerKey: string;
  configuration: Prisma.JsonValue;
  leaseWorkerId: string | null;
  leaseToken: string | null;
  fencingToken: bigint | null;
  leaseExpired: boolean;
  now: Date;
}

interface FailurePersistenceOutcome {
  persisted: boolean;
  cancelled?: boolean;
  retryScheduled: boolean;
  retryExhausted: boolean;
  workflowExecutionId?: string;
  attemptNumber: number;
  maxAttempts: number;
  nextRetryAt: Date | null;
  delayMs: number;
  failure?: PersistedTaskFailure;
  correlationId?: string | null;
  traceId?: string | null;
}

interface RawLeaseRow {
  workerId: string;
  leaseToken: string;
  fencingToken: bigint | string | number;
  acquiredAt: Date;
  expiresAt: Date;
  renewedAt: Date | null;
}

interface RenewedLeaseRow {
  expiresAt: Date;
  renewedAt: Date | null;
}

@Injectable()
export class TaskExecutionService {
  private readonly logger = new Logger(TaskExecutionService.name);
  private readonly leaseDurationMs: number;

  constructor(
    private readonly prisma: PrismaService,
    @Optional() config?: ConfigService,
  ) {
    this.leaseDurationMs =
      config?.get<number>(
        'WORKER_LEASE_DURATION_MS',
        DEFAULT_TASK_LEASE_DURATION_MS,
      ) ?? DEFAULT_TASK_LEASE_DURATION_MS;
  }

  async claim(
    taskExecutionId: string,
    workerId: string,
    isHandlerSupported: (handlerKey: string) => boolean = () => true,
  ): Promise<TaskClaimResult> {
    // Locking the TaskExecution row serializes competing claims, scheduler
    // recovery, and expired-lease takeover. The lease row is retained and the
    // fencing generation is advanced atomically in PostgreSQL on takeover.
    try {
      const result: TaskClaimResult = await this.prisma.$transaction(
        async (transaction): Promise<TaskClaimResult> => {
          // Lock the workflow execution before the task row, matching scheduler,
          // pause, resume, and cancellation lock order. This prevents a claim
          // from racing past a pause/cancel transition that is committing.
          const workflowLocks = await transaction.$queryRaw<
            Array<{ id: string; status: WorkflowExecutionStatus }>
          >`
          SELECT we."id" AS "id", we."status"::text AS "status"
          FROM "WorkflowExecution" we
          INNER JOIN "TaskExecution" te
            ON te."workflowExecutionId" = we."id"
          WHERE te."id" = ${taskExecutionId}::uuid
          FOR UPDATE OF we
        `;
          const workflowLock = workflowLocks[0];
          if (!workflowLock) {
            return { claimed: false, reason: 'task-not-claimable' };
          }
          if (workflowLock.status === WorkflowExecutionStatus.PAUSED) {
            return { claimed: false, reason: 'workflow-paused' };
          }
          if (workflowLock.status !== WorkflowExecutionStatus.RUNNING) {
            return { claimed: false, reason: 'task-not-claimable' };
          }

          const rows = await transaction.$queryRaw<ClaimableTaskRow[]>`
          SELECT
            te."id" AS "id",
            te."workflowExecutionId" AS "workflowExecutionId",
            te."status"::text AS "status",
            te."attemptCount" AS "attemptCount",
            te."maxAttempts" AS "maxAttempts",
            we."status"::text AS "workflowStatus",
            we."correlationId" AS "workflowCorrelationId",
            we."traceId" AS "workflowTraceId",
            td."taskKey" AS "taskKey",
            td."handlerKey" AS "handlerKey",
            td."configuration" AS "configuration",
            lease."workerId" AS "leaseWorkerId",
            lease."leaseToken"::text AS "leaseToken",
            lease."fencingToken" AS "fencingToken",
            (
              lease."expiresAt" IS NOT NULL
              AND lease."expiresAt" <= statement_timestamp()
            ) AS "leaseExpired",
            statement_timestamp() AS "now"
          FROM "TaskExecution" te
          INNER JOIN "WorkflowExecution" we
            ON we."id" = te."workflowExecutionId"
          INNER JOIN "TaskDefinition" td
            ON td."id" = te."taskDefinitionId"
           AND td."workflowVersionId" = te."workflowVersionId"
          LEFT JOIN "ExecutionLease" lease
            ON lease."taskExecutionId" = te."id"
          WHERE te."id" = ${taskExecutionId}::uuid
          FOR UPDATE OF te
        `;
          const taskExecution = rows[0];
          if (
            !taskExecution ||
            taskExecution.workflowStatus !== WorkflowExecutionStatus.RUNNING
          ) {
            return { claimed: false, reason: 'task-not-claimable' };
          }

          const hasLease = taskExecution.leaseToken !== null;
          const leaseExpired = taskExecution.leaseExpired === true;
          // Only QUEUED tasks are claimable. An expired RUNNING lease is
          // recovered by the scheduler so retry policy, backoff, and attempt
          // limits are applied consistently instead of a duplicate queue
          // delivery jumping straight into another attempt.
          if (
            taskExecution.status !== TaskExecutionStatus.QUEUED ||
            (hasLease && !leaseExpired) ||
            taskExecution.attemptCount >= taskExecution.maxAttempts
          ) {
            return { claimed: false, reason: 'task-not-claimable' };
          }

          if (!isHandlerSupported(taskExecution.handlerKey)) {
            throw new UnsupportedTaskHandlerClaim(taskExecution.handlerKey);
          }

          const startedAt = taskExecution.now;
          const attemptNumber = taskExecution.attemptCount + 1;

          await transaction.worker.upsert({
            where: { workerId },
            create: {
              workerId,
              status: WorkerStatus.ONLINE,
              lastHeartbeatAt: startedAt,
            },
            update: {
              status: WorkerStatus.ONLINE,
              lastHeartbeatAt: startedAt,
            },
          });

          const taskUpdate = await transaction.taskExecution.updateMany({
            where: {
              id: taskExecutionId,
              status: taskExecution.status,
              attemptCount: taskExecution.attemptCount,
            },
            data: {
              status: TaskExecutionStatus.RUNNING,
              startedAt,
              completedAt: null,
              nextRetryAt: null,
              error: Prisma.DbNull,
              result: Prisma.DbNull,
              attemptCount: { increment: 1 },
            },
          });
          if (taskUpdate.count !== 1) {
            throw new TaskClaimConflict();
          }

          const lease = hasLease
            ? await this.takeOverExpiredLease(
                transaction,
                taskExecutionId,
                workerId,
              )
            : await this.createLease(
                transaction,
                taskExecutionId,
                workerId,
                startedAt,
              );

          // Acquire the retained lease before updating attempt rows so claims,
          // heartbeats, and scheduler recovery use the same lock order.
          if (hasLease) {
            await transaction.taskAttempt.updateMany({
              where: {
                taskExecutionId,
                status: TaskAttemptStatus.RUNNING,
              },
              data: {
                status: TaskAttemptStatus.TIMED_OUT,
                completedAt: startedAt,
                error: toPrismaJsonObject(
                  leaseExpiredFailure(taskExecution.leaseWorkerId),
                ),
              },
            });
          }

          const attempt = await transaction.taskAttempt.create({
            data: {
              taskExecutionId,
              attemptNumber,
              status: TaskAttemptStatus.RUNNING,
              startedAt,
              lastHeartbeatAt: startedAt,
              workerId,
            },
            select: {
              id: true,
              attemptNumber: true,
              status: true,
              startedAt: true,
            },
          });

          const correlationFields = correlationPayload({
            correlationId: taskExecution.workflowCorrelationId,
            traceId: taskExecution.workflowTraceId,
          });
          await appendWorkflowEvent(transaction, {
            workflowExecutionId: taskExecution.workflowExecutionId,
            taskExecutionId,
            eventType: 'task.started',
            payload: {
              attemptId: attempt.id,
              attemptNumber,
              maxAttempts: taskExecution.maxAttempts,
              workerId,
              previousStatus: TaskExecutionStatus.QUEUED,
              retry: attemptNumber > 1,
              ...correlationFields,
            },
            occurredAt: startedAt,
          });

          return {
            claimed: true,
            attempt: {
              ...attempt,
              leaseToken: lease.leaseToken,
              fencingToken: lease.fencingToken,
            },
            lease,
            workflowExecutionId: taskExecution.workflowExecutionId,
            taskKey: taskExecution.taskKey,
            handlerKey: taskExecution.handlerKey,
            configuration: taskExecution.configuration,
            correlationId: taskExecution.workflowCorrelationId ?? null,
            traceId: taskExecution.workflowTraceId ?? null,
          };
        },
      );
      if (result.claimed) {
        recordTaskTransition('started', result.attempt.attemptNumber > 1);
      }
      return result;
    } catch (error) {
      if (error instanceof UnsupportedTaskHandlerClaim) {
        return {
          claimed: false,
          reason: 'unsupported-handler',
          handlerKey: error.handlerKey,
        };
      }
      if (error instanceof TaskClaimConflict) {
        return { claimed: false, reason: 'task-not-claimable' };
      }
      throw error;
    }
  }

  private async createLease(
    transaction: Prisma.TransactionClient,
    taskExecutionId: string,
    workerId: string,
    startedAt: Date,
  ): Promise<TaskLeaseReference> {
    return transaction.executionLease.create({
      data: {
        taskExecutionId,
        workerId,
        leaseToken: randomUUID(),
        fencingToken: 1n,
        acquiredAt: startedAt,
        expiresAt: new Date(startedAt.getTime() + this.leaseDurationMs),
        renewedAt: null,
      },
      select: {
        workerId: true,
        leaseToken: true,
        fencingToken: true,
        acquiredAt: true,
        expiresAt: true,
        renewedAt: true,
      },
    });
  }

  private async takeOverExpiredLease(
    transaction: Prisma.TransactionClient,
    taskExecutionId: string,
    workerId: string,
  ): Promise<TaskLeaseReference> {
    const rows = await transaction.$queryRaw<RawLeaseRow[]>`
      UPDATE "ExecutionLease"
      SET
        "workerId" = ${workerId},
        "leaseToken" = gen_random_uuid(),
        "fencingToken" = "fencingToken" + 1,
        "acquiredAt" = statement_timestamp(),
        "expiresAt" = statement_timestamp()
          + (${this.leaseDurationMs} * INTERVAL '1 millisecond'),
        "renewedAt" = NULL
      WHERE "taskExecutionId" = ${taskExecutionId}::uuid
        AND "expiresAt" <= statement_timestamp()
      RETURNING
        "workerId" AS "workerId",
        "leaseToken"::text AS "leaseToken",
        "fencingToken" AS "fencingToken",
        "acquiredAt" AS "acquiredAt",
        "expiresAt" AS "expiresAt",
        "renewedAt" AS "renewedAt"
    `;
    const lease = rows[0];
    if (!lease) {
      throw new TaskClaimConflict();
    }
    return {
      ...lease,
      fencingToken: BigInt(lease.fencingToken),
    };
  }

  async heartbeat(
    taskExecutionId: string,
    attempt: TaskAttemptReference,
    workerId: string,
  ): Promise<boolean> {
    if (!hasLeaseOwnership(attempt)) {
      this.logOwnershipLost(
        taskExecutionId,
        attempt,
        workerId,
        'missing-fencing-credentials',
      );
      return false;
    }

    // Renewal and both heartbeat timestamps commit in one transaction. Lock
    // the worker before the lease/attempt rows so renewal uses the same lock
    // order as claim and cannot deadlock with a takeover. The SQL update
    // requires the exact owner, lease token, fencing token, and an unexpired
    // lease; an expired or superseded owner cannot resurrect it.
    try {
      const renewed = await this.prisma.$transaction(async (transaction) => {
        const workers = await transaction.$queryRaw<
          Array<{ workerId: string }>
        >`
          SELECT "workerId"
          FROM "Worker"
          WHERE "workerId" = ${workerId}
          FOR UPDATE
        `;
        if (workers.length === 0) return false;

        const rows = await transaction.$queryRaw<RenewedLeaseRow[]>`
          UPDATE "ExecutionLease" AS lease
          SET
            "expiresAt" = statement_timestamp()
              + (${this.leaseDurationMs} * INTERVAL '1 millisecond'),
            "renewedAt" = statement_timestamp()
          WHERE lease."taskExecutionId" = ${taskExecutionId}::uuid
            AND lease."workerId" = ${workerId}
            AND lease."leaseToken" = ${attempt.leaseToken}::uuid
            AND lease."fencingToken" = ${attempt.fencingToken}
            AND lease."expiresAt" > statement_timestamp()
            AND EXISTS (
              SELECT 1
              FROM "TaskExecution" te
              WHERE te."id" = lease."taskExecutionId"
                AND te."status" = 'RUNNING'
                AND te."attemptCount" = ${attempt.attemptNumber}
            )
          RETURNING
            lease."expiresAt" AS "expiresAt",
            lease."renewedAt" AS "renewedAt"
        `;
        const lease = rows[0];
        if (!lease) return false;
        const heartbeatAt = lease.renewedAt ?? new Date();

        const attemptUpdate = await transaction.taskAttempt.updateMany({
          where: {
            id: attempt.id,
            taskExecutionId,
            attemptNumber: attempt.attemptNumber,
            workerId,
            status: TaskAttemptStatus.RUNNING,
            taskExecution: {
              is: {
                status: TaskExecutionStatus.RUNNING,
                attemptCount: attempt.attemptNumber,
                lease: {
                  is: {
                    workerId,
                    leaseToken: attempt.leaseToken,
                    fencingToken: attempt.fencingToken,
                    expiresAt: { gt: heartbeatAt },
                  },
                },
              },
            },
          },
          data: { lastHeartbeatAt: heartbeatAt },
        });
        if (attemptUpdate.count !== 1) {
          throw new TaskLifecycleWriteConflictError();
        }

        const workerUpdate = await transaction.worker.updateMany({
          where: { workerId },
          data: { lastHeartbeatAt: heartbeatAt },
        });
        if (workerUpdate.count !== 1) {
          throw new TaskHeartbeatError(
            'Worker record disappeared during renewal',
          );
        }
        return true;
      });
      if (!renewed) {
        this.logOwnershipLost(
          taskExecutionId,
          attempt,
          workerId,
          'lease-not-renewable',
        );
      }
      return renewed;
    } catch (error) {
      if (
        error instanceof TaskHeartbeatError ||
        error instanceof TaskLifecycleWriteConflictError
      ) {
        this.logOwnershipLost(
          taskExecutionId,
          attempt,
          workerId,
          error instanceof TaskHeartbeatError
            ? 'worker-record-missing'
            : 'attempt-no-longer-current',
        );
        return false;
      }
      throw error;
    }
  }

  async renewLease(
    taskExecutionId: string,
    attempt: TaskAttemptReference,
    workerId: string,
  ): Promise<boolean> {
    return this.heartbeat(taskExecutionId, attempt, workerId);
  }

  async complete(
    taskExecutionId: string,
    attempt: TaskAttemptReference,
    result: unknown,
    workerId: string,
  ): Promise<boolean> {
    const persistedResult = serializeTaskResult(result);
    if (!hasLeaseOwnership(attempt)) {
      this.logOwnershipLost(
        taskExecutionId,
        attempt,
        workerId,
        'missing-fencing-credentials',
        'complete',
      );
      return false;
    }

    // Update the execution and its exact attempt atomically. The current
    // fencing generation, lease token, worker identity, and unexpired lease
    // must all match, so a stale owner cannot finalize a newer generation.
    try {
      const completed = await this.prisma.$transaction(async (transaction) => {
        const taskMeta = await transaction.taskExecution.findUnique({
          where: { id: taskExecutionId },
          select: {
            workflowExecutionId: true,
            workflowExecution: {
              select: { correlationId: true, traceId: true },
            },
          },
        });
        const completedAt = await databaseTimestamp(transaction);
        const taskUpdate = await transaction.taskExecution.updateMany({
          where: {
            id: taskExecutionId,
            status: TaskExecutionStatus.RUNNING,
            attemptCount: attempt.attemptNumber,
            lease: {
              is: {
                workerId,
                leaseToken: attempt.leaseToken,
                fencingToken: attempt.fencingToken,
                expiresAt: { gt: completedAt },
              },
            },
          },
          data: {
            status: TaskExecutionStatus.COMPLETED,
            result: persistedResult,
            error: Prisma.DbNull,
            nextRetryAt: null,
            completedAt,
          },
        });
        if (taskUpdate.count !== 1) return false;

        const attemptUpdate = await transaction.taskAttempt.updateMany({
          where: {
            id: attempt.id,
            taskExecutionId,
            attemptNumber: attempt.attemptNumber,
            workerId,
            status: TaskAttemptStatus.RUNNING,
          },
          data: {
            status: TaskAttemptStatus.COMPLETED,
            result: persistedResult,
            error: Prisma.DbNull,
            completedAt,
          },
        });
        if (attemptUpdate.count !== 1) {
          throw new TaskLifecycleWriteConflictError();
        }

        if (taskMeta) {
          const correlationFields = correlationPayload(
            taskMeta.workflowExecution,
          );
          await appendWorkflowEvent(transaction, {
            workflowExecutionId: taskMeta.workflowExecutionId,
            taskExecutionId,
            eventType: 'task.completed',
            payload: {
              attemptId: attempt.id,
              attemptNumber: attempt.attemptNumber,
              workerId,
              previousStatus: TaskExecutionStatus.RUNNING,
              ...correlationFields,
            },
            occurredAt: completedAt,
          });
        }

        return true;
      });
      if (!completed) {
        this.logOwnershipLost(
          taskExecutionId,
          attempt,
          workerId,
          'lease-or-state-no-longer-current',
          'complete',
        );
      } else {
        recordTaskTransition('completed');
      }
      return completed;
    } catch (error) {
      if (error instanceof TaskLifecycleWriteConflictError) {
        this.logOwnershipLost(
          taskExecutionId,
          attempt,
          workerId,
          'attempt-no-longer-running',
          'complete',
        );
        return false;
      }
      throw error;
    }
  }

  async reconcileOrphanedAttempt(
    taskExecutionId: string,
    attemptNumber: number,
    reason: string,
  ): Promise<boolean> {
    if (!Number.isInteger(attemptNumber) || attemptNumber < 1) {
      throw new RangeError('attemptNumber must be a positive integer');
    }
    const completedAt = new Date();
    const persistedError = toPrismaJsonObject({
      name: 'OrphanedTaskAttemptError',
      message: sanitizeFailureText(
        `Orphaned attempt ${attemptNumber} reconciled: ${reason}`,
        'Orphaned task attempt reconciled',
      ),
      category: 'timeout',
      retryable: false,
      code: 'ORPHANED_TASK_ATTEMPT',
    });

    // Retire only the exact running attempt observed by the operator. The
    // handler is never re-run because its side effects are unknown.
    try {
      const reconciled = await this.prisma.$transaction(async (transaction) => {
        const taskMeta = await transaction.taskExecution.findUnique({
          where: { id: taskExecutionId },
          select: {
            workflowExecutionId: true,
            workflowExecution: {
              select: { correlationId: true, traceId: true },
            },
          },
        });
        const taskUpdate = await transaction.taskExecution.updateMany({
          where: {
            id: taskExecutionId,
            status: TaskExecutionStatus.RUNNING,
            attemptCount: attemptNumber,
          },
          data: {
            status: TaskExecutionStatus.FAILED,
            error: persistedError,
            completedAt,
          },
        });
        if (taskUpdate.count !== 1) return false;

        const attemptUpdate = await transaction.taskAttempt.updateMany({
          where: {
            taskExecutionId,
            attemptNumber,
            status: TaskAttemptStatus.RUNNING,
          },
          data: {
            status: TaskAttemptStatus.TIMED_OUT,
            error: persistedError,
            completedAt,
          },
        });
        if (attemptUpdate.count !== 1) {
          throw new TaskLifecycleWriteConflictError();
        }

        if (taskMeta) {
          const correlationFields = correlationPayload(
            taskMeta.workflowExecution,
          );
          await appendWorkflowEvent(transaction, {
            workflowExecutionId: taskMeta.workflowExecutionId,
            taskExecutionId,
            eventType: 'task.attempt.timed_out',
            payload: {
              source: 'orphan_reconciliation',
              attemptNumber,
              failureCode: 'ORPHANED_TASK_ATTEMPT',
              ...correlationFields,
            },
            occurredAt: completedAt,
          });
          await appendWorkflowEvent(transaction, {
            workflowExecutionId: taskMeta.workflowExecutionId,
            taskExecutionId,
            eventType: 'task.failed',
            payload: {
              source: 'orphan_reconciliation',
              attemptNumber,
              reason: sanitizeFailureText(
                reason,
                'orphaned attempt reconciled',
              ),
              failureCode: 'ORPHANED_TASK_ATTEMPT',
              ...correlationFields,
            },
            occurredAt: completedAt,
          });
        }

        return true;
      });
      if (reconciled) {
        recordTaskTransition('timed_out');
        recordTaskTransition('failed');
      }
      return reconciled;
    } catch (error) {
      if (error instanceof TaskLifecycleWriteConflictError) return false;
      throw error;
    }
  }

  async fail(
    taskExecutionId: string,
    attempt: TaskAttemptReference,
    error: unknown,
    workerId: string,
  ): Promise<boolean> {
    const classification = classifyTaskError(error);
    if (!hasLeaseOwnership(attempt)) {
      this.logOwnershipLost(
        taskExecutionId,
        attempt,
        workerId,
        'missing-fencing-credentials',
        'fail',
      );
      return false;
    }

    let outcome: FailurePersistenceOutcome;
    // Failure uses the same guarded two-row transaction as completion,
    // including lease generation, expiry, and worker ownership, so a late or
    // superseded handler error cannot overwrite a newer owner's state. The
    // retry decision is made from the execution's immutable policy snapshot,
    // and retry eligibility is stored in PostgreSQL using database time.
    try {
      outcome = await this.prisma.$transaction(async (transaction) => {
        const failedAt = await databaseTimestamp(transaction);
        const task = await transaction.taskExecution.findUnique({
          where: { id: taskExecutionId },
          select: {
            workflowExecutionId: true,
            maxAttempts: true,
            retryInitialDelaySeconds: true,
            retryMaxDelaySeconds: true,
            retryBackoffMultiplier: true,
            retryJitterRatio: true,
            workflowExecution: {
              select: { status: true, correlationId: true, traceId: true },
            },
          },
        });
        if (!task) {
          return {
            persisted: false,
            retryScheduled: false,
            retryExhausted: false,
            attemptNumber: attempt.attemptNumber,
            maxAttempts: 0,
            nextRetryAt: null,
            delayMs: 0,
          };
        }

        const cancellationRequested =
          task.workflowExecution.status ===
            WorkflowExecutionStatus.CANCELLING ||
          task.workflowExecution.status === WorkflowExecutionStatus.CANCELLED;
        const attemptsExhausted = !hasRetryAttemptRemaining(
          task,
          attempt.attemptNumber,
        );
        const retryScheduled =
          classification.retryable &&
          !cancellationRequested &&
          (task.workflowExecution.status === WorkflowExecutionStatus.RUNNING ||
            task.workflowExecution.status === WorkflowExecutionStatus.PAUSED) &&
          !attemptsExhausted;
        const delayMs = retryScheduled
          ? calculateRetryDelayMs(task, attempt.attemptNumber)
          : 0;
        const nextRetryAt = retryScheduled
          ? new Date(failedAt.getTime() + delayMs)
          : null;
        const retryExhausted = classification.retryable && attemptsExhausted;
        const persistedFailure = toPersistedTaskFailure(classification, {
          attempt: attempt.attemptNumber,
          maxAttempts: task.maxAttempts,
          ...(retryExhausted ? { retryExhausted: true } : {}),
        });
        const persistedError = toPrismaJsonObject(persistedFailure);
        const cancelledError = {
          name: 'WorkflowCancelledError',
          message: 'Workflow execution was cancelled',
          category: 'timeout',
          retryable: false,
          code: 'WORKFLOW_CANCELLED',
        } as Prisma.InputJsonObject;

        const taskUpdate = await transaction.taskExecution.updateMany({
          where: {
            id: taskExecutionId,
            status: TaskExecutionStatus.RUNNING,
            attemptCount: attempt.attemptNumber,
            lease: {
              is: {
                workerId,
                leaseToken: attempt.leaseToken,
                fencingToken: attempt.fencingToken,
                expiresAt: { gt: failedAt },
              },
            },
          },
          data: {
            status: cancellationRequested
              ? TaskExecutionStatus.CANCELLED
              : retryScheduled
                ? TaskExecutionStatus.RETRY_WAIT
                : TaskExecutionStatus.FAILED,
            error: cancellationRequested ? cancelledError : persistedError,
            nextRetryAt,
            completedAt: retryScheduled ? null : failedAt,
          },
        });
        if (taskUpdate.count !== 1) {
          return {
            persisted: false,
            retryScheduled: false,
            retryExhausted: false,
            workflowExecutionId: task.workflowExecutionId,
            attemptNumber: attempt.attemptNumber,
            maxAttempts: task.maxAttempts,
            nextRetryAt: null,
            delayMs,
          };
        }

        if (retryScheduled) {
          // Retire the current ownership so the later retry claim atomically
          // takes over the retained lease and advances the fencing token.
          // Lock order is task -> lease -> attempt, matching claim, recovery,
          // and heartbeat transactions.
          const leaseUpdate = await transaction.executionLease.updateMany({
            where: {
              taskExecutionId,
              workerId,
              leaseToken: attempt.leaseToken,
              fencingToken: attempt.fencingToken,
              expiresAt: { gt: failedAt },
            },
            data: { expiresAt: failedAt },
          });
          if (leaseUpdate.count !== 1) {
            throw new TaskLifecycleWriteConflictError();
          }
        }

        const attemptUpdate = await transaction.taskAttempt.updateMany({
          where: {
            id: attempt.id,
            taskExecutionId,
            attemptNumber: attempt.attemptNumber,
            workerId,
            status: TaskAttemptStatus.RUNNING,
          },
          data: {
            status: cancellationRequested
              ? TaskAttemptStatus.CANCELLED
              : TaskAttemptStatus.FAILED,
            error: cancellationRequested ? cancelledError : persistedError,
            completedAt: failedAt,
          },
        });
        if (attemptUpdate.count !== 1) {
          throw new TaskLifecycleWriteConflictError();
        }

        const correlationFields = correlationPayload(task.workflowExecution);
        const eventType = cancellationRequested
          ? 'task.cancelled'
          : retryScheduled
            ? 'task.retry_scheduled'
            : 'task.failed';
        await appendWorkflowEvent(transaction, {
          workflowExecutionId: task.workflowExecutionId,
          taskExecutionId,
          eventType,
          payload: {
            attemptId: attempt.id,
            attemptNumber: attempt.attemptNumber,
            maxAttempts: task.maxAttempts,
            workerId,
            ...(cancellationRequested
              ? {
                  reason: 'workflow_cancelled',
                  failureCode: 'WORKFLOW_CANCELLED',
                }
              : {
                  delayMs,
                  ...(nextRetryAt
                    ? { nextRetryAt: nextRetryAt.toISOString() }
                    : {}),
                  retryScheduled,
                  retryExhausted,
                  failureCategory: persistedFailure.category,
                  failureCode: persistedFailure.code,
                  retryable: persistedFailure.retryable,
                }),
            ...correlationFields,
          },
          occurredAt: failedAt,
        });

        return {
          persisted: true,
          cancelled: cancellationRequested,
          retryScheduled,
          retryExhausted,
          workflowExecutionId: task.workflowExecutionId,
          attemptNumber: attempt.attemptNumber,
          maxAttempts: task.maxAttempts,
          nextRetryAt,
          delayMs,
          failure: persistedFailure,
          correlationId: task.workflowExecution.correlationId ?? null,
          traceId: task.workflowExecution.traceId ?? null,
        };
      });
    } catch (caught) {
      if (caught instanceof TaskLifecycleWriteConflictError) {
        this.logOwnershipLost(
          taskExecutionId,
          attempt,
          workerId,
          'attempt-no-longer-running',
          'fail',
        );
        return false;
      }
      throw caught;
    }

    if (!outcome.persisted) {
      this.logOwnershipLost(
        taskExecutionId,
        attempt,
        workerId,
        'lease-or-state-no-longer-current',
        'fail',
      );
      return false;
    }
    if (outcome.cancelled) {
      recordTaskTransition('cancelled');
    } else if (outcome.retryScheduled) {
      recordTaskTransition('retry_scheduled', true);
    } else {
      recordTaskTransition('failed');
    }
    const correlationFields = {
      ...(outcome.correlationId
        ? { correlationId: outcome.correlationId }
        : {}),
      ...(outcome.traceId ? { traceId: outcome.traceId } : {}),
    };
    if (outcome.cancelled) {
      this.logger.warn(
        JSON.stringify({
          event: 'task.cancelled.during_failure',
          workflowExecutionId: outcome.workflowExecutionId,
          taskExecutionId,
          ...correlationFields,
          attemptId: attempt.id,
          attemptNumber: outcome.attemptNumber,
          workerId,
        }),
      );
    } else if (outcome.retryScheduled) {
      this.logger.warn(
        JSON.stringify({
          event: 'task.retry.scheduled',
          source: 'worker_failure',
          workflowExecutionId: outcome.workflowExecutionId,
          ...correlationFields,
          taskExecutionId,
          attemptId: attempt.id,
          attemptNumber: outcome.attemptNumber,
          maxAttempts: outcome.maxAttempts,
          workerId,
          delayMs: outcome.delayMs,
          nextRetryAt: outcome.nextRetryAt?.toISOString(),
          failureCategory: outcome.failure?.category,
          failureCode: outcome.failure?.code,
        }),
      );
    } else if (outcome.retryExhausted) {
      this.logger.warn(
        JSON.stringify({
          event: 'task.retry.exhausted',
          source: 'worker_failure',
          workflowExecutionId: outcome.workflowExecutionId,
          ...correlationFields,
          taskExecutionId,
          attemptId: attempt.id,
          attemptNumber: outcome.attemptNumber,
          maxAttempts: outcome.maxAttempts,
          workerId,
          failureCategory: outcome.failure?.category,
          failureCode: outcome.failure?.code,
        }),
      );
    } else if (outcome.failure && !outcome.failure.retryable) {
      this.logger.warn(
        JSON.stringify({
          event: 'task.failure.non_retryable',
          workflowExecutionId: outcome.workflowExecutionId,
          ...correlationFields,
          taskExecutionId,
          attemptId: attempt.id,
          attemptNumber: outcome.attemptNumber,
          maxAttempts: outcome.maxAttempts,
          workerId,
          failureCategory: outcome.failure.category,
          failureCode: outcome.failure.code,
        }),
      );
    }
    return true;
  }

  async isCancellationRequested(workflowExecutionId: string): Promise<boolean> {
    const execution = await this.prisma.workflowExecution.findUnique({
      where: { id: workflowExecutionId },
      select: { status: true },
    });
    return (
      execution?.status === WorkflowExecutionStatus.CANCELLING ||
      execution?.status === WorkflowExecutionStatus.CANCELLED
    );
  }

  async cancelRunning(
    taskExecutionId: string,
    attempt: TaskAttemptReference,
    workerId: string,
  ): Promise<boolean> {
    if (!hasLeaseOwnership(attempt)) {
      this.logOwnershipLost(
        taskExecutionId,
        attempt,
        workerId,
        'missing-fencing-credentials',
        'cancel',
      );
      return false;
    }
    const cancelledError = {
      name: 'WorkflowCancelledError',
      message: 'Workflow execution cancellation was requested',
      category: 'timeout',
      retryable: false,
      code: 'WORKFLOW_CANCELLED',
    } as Prisma.InputJsonObject;
    try {
      const cancelled = await this.prisma.$transaction(async (transaction) => {
        const taskMeta = await transaction.taskExecution.findUnique({
          where: { id: taskExecutionId },
          select: {
            workflowExecutionId: true,
            workflowExecution: {
              select: { correlationId: true, traceId: true },
            },
          },
        });
        const cancelledAt = await databaseTimestamp(transaction);
        const taskUpdate = await transaction.taskExecution.updateMany({
          where: {
            id: taskExecutionId,
            status: TaskExecutionStatus.RUNNING,
            attemptCount: attempt.attemptNumber,
            workflowExecution: {
              is: {
                status: {
                  in: [
                    WorkflowExecutionStatus.CANCELLING,
                    WorkflowExecutionStatus.CANCELLED,
                  ],
                },
              },
            },
            lease: {
              is: {
                workerId,
                leaseToken: attempt.leaseToken,
                fencingToken: attempt.fencingToken,
                expiresAt: { gt: cancelledAt },
              },
            },
          },
          data: {
            status: TaskExecutionStatus.CANCELLED,
            error: cancelledError,
            nextRetryAt: null,
            completedAt: cancelledAt,
          },
        });
        if (taskUpdate.count !== 1) return false;

        const attemptUpdate = await transaction.taskAttempt.updateMany({
          where: {
            id: attempt.id,
            taskExecutionId,
            attemptNumber: attempt.attemptNumber,
            workerId,
            status: TaskAttemptStatus.RUNNING,
          },
          data: {
            status: TaskAttemptStatus.CANCELLED,
            error: cancelledError,
            completedAt: cancelledAt,
          },
        });
        if (attemptUpdate.count !== 1) {
          throw new TaskLifecycleWriteConflictError();
        }
        if (taskMeta) {
          const correlationFields = correlationPayload(
            taskMeta.workflowExecution,
          );
          await appendWorkflowEvent(transaction, {
            workflowExecutionId: taskMeta.workflowExecutionId,
            taskExecutionId,
            eventType: 'task.cancelled',
            payload: {
              attemptId: attempt.id,
              attemptNumber: attempt.attemptNumber,
              workerId,
              reason: 'workflow_cancelled',
              failureCode: 'WORKFLOW_CANCELLED',
              ...correlationFields,
            },
            occurredAt: cancelledAt,
          });
        }
        return true;
      });
      if (cancelled) recordTaskTransition('cancelled');
      return cancelled;
    } catch (error) {
      if (error instanceof TaskLifecycleWriteConflictError) {
        this.logOwnershipLost(
          taskExecutionId,
          attempt,
          workerId,
          'attempt-no-longer-running',
          'cancel',
        );
        return false;
      }
      throw error;
    }
  }

  private logOwnershipLost(
    taskExecutionId: string,
    attempt: TaskAttemptReference,
    workerId: string,
    reason: string,
    action = 'heartbeat',
  ): void {
    this.logger.warn(
      JSON.stringify({
        event: 'task.ownership.lost',
        action,
        taskExecutionId,
        attemptId: attempt.id,
        attemptNumber: attempt.attemptNumber,
        workerId,
        reason,
      }),
    );
  }
}

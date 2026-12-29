import { randomUUID } from 'node:crypto';
import { Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  Prisma,
  TaskAttemptStatus,
  TaskExecutionStatus,
  WorkerStatus,
  WorkflowExecutionStatus,
} from '../../generated/prisma/client.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import {
  TaskLifecycleWriteConflictError,
  TaskHeartbeatError,
  TaskResultSerializationError,
} from './task-execution.errors.js';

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
      handlerKey: string;
      configuration: Prisma.JsonValue;
    }
  | { claimed: false; reason: 'task-not-claimable' }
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
  status: TaskExecutionStatus;
  attemptCount: number;
  workflowStatus: WorkflowExecutionStatus;
  handlerKey: string;
  configuration: Prisma.JsonValue;
  leaseWorkerId: string | null;
  leaseToken: string | null;
  fencingToken: bigint | null;
  leaseExpired: boolean;
  now: Date;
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
      return await this.prisma.$transaction(async (transaction) => {
        const rows = await transaction.$queryRaw<ClaimableTaskRow[]>`
          SELECT
            te."id" AS "id",
            te."status"::text AS "status",
            te."attemptCount" AS "attemptCount",
            we."status"::text AS "workflowStatus",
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
        const isQueued = taskExecution.status === TaskExecutionStatus.QUEUED;
        const isExpiredRun =
          taskExecution.status === TaskExecutionStatus.RUNNING &&
          hasLease &&
          leaseExpired;
        if (
          (!isQueued && !isExpiredRun) ||
          (isQueued && hasLease && !leaseExpired)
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
              error: leaseExpiredError(taskExecution.leaseWorkerId),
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

        return {
          claimed: true,
          attempt: {
            ...attempt,
            leaseToken: lease.leaseToken,
            fencingToken: lease.fencingToken,
          },
          lease,
          handlerKey: taskExecution.handlerKey,
          configuration: taskExecution.configuration,
        };
      });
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
    if (!hasLeaseOwnership(attempt)) return false;

    // Renewal and both heartbeat timestamps commit in one transaction. Lock
    // the worker before the lease/attempt rows so renewal uses the same lock
    // order as claim and cannot deadlock with a takeover. The SQL update
    // requires the exact owner, lease token, fencing token, and an unexpired
    // lease; an expired or superseded owner cannot resurrect it.
    try {
      return await this.prisma.$transaction(async (transaction) => {
        const workers = await transaction.$queryRaw<Array<{ workerId: string }>>`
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
          throw new TaskHeartbeatError('Worker record disappeared during renewal');
        }
        return true;
      });
    } catch (error) {
      if (
        error instanceof TaskHeartbeatError ||
        error instanceof TaskLifecycleWriteConflictError
      ) {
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
    if (!hasLeaseOwnership(attempt)) return false;

    // Update the execution and its exact attempt atomically. The current
    // fencing generation, lease token, worker identity, and unexpired lease
    // must all match, so a stale owner cannot finalize a newer generation.
    try {
      return await this.prisma.$transaction(async (transaction) => {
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
            completedAt,
          },
        });
        if (attemptUpdate.count !== 1) {
          throw new TaskLifecycleWriteConflictError();
        }

        return true;
      });
    } catch (error) {
      if (error instanceof TaskLifecycleWriteConflictError) return false;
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
    const persistedError: Prisma.InputJsonObject = {
      name: 'OrphanedTaskAttemptError',
      message: sanitizeText(
        `Orphaned attempt ${attemptNumber} reconciled: ${reason}`,
        'Orphaned task attempt reconciled',
      ),
    };

    // Retire only the exact running attempt observed by the operator. The
    // handler is never re-run because its side effects are unknown.
    try {
      return await this.prisma.$transaction(async (transaction) => {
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

        return true;
      });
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
    const persistedError = sanitizeTaskError(error);
    if (!hasLeaseOwnership(attempt)) return false;

    // Failure uses the same guarded two-row transaction as completion,
    // including lease generation, expiry, and worker ownership, so a late or
    // superseded handler error cannot overwrite a newer owner's state.
    try {
      return await this.prisma.$transaction(async (transaction) => {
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
            status: TaskExecutionStatus.FAILED,
            error: persistedError,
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
            status: TaskAttemptStatus.FAILED,
            error: persistedError,
            completedAt,
          },
        });
        if (attemptUpdate.count !== 1) {
          throw new TaskLifecycleWriteConflictError();
        }

        return true;
      });
    } catch (caught) {
      if (caught instanceof TaskLifecycleWriteConflictError) return false;
      throw caught;
    }
  }
}

function hasLeaseOwnership(attempt: TaskAttemptReference): boolean {
  return (
    typeof attempt.leaseToken === 'string' &&
    attempt.leaseToken.length > 0 &&
    typeof attempt.fencingToken === 'bigint'
  );
}

async function databaseTimestamp(
  transaction: Prisma.TransactionClient,
): Promise<Date> {
  const rows = await transaction.$queryRaw<Array<{ now: Date }>>`
    SELECT statement_timestamp() AS "now"
  `;
  return rows[0]?.now ?? new Date();
}

function leaseExpiredError(
  workerId: string | null,
): Prisma.InputJsonObject {
  return {
    name: 'TaskLeaseExpiredError',
    message: sanitizeText(
      `Task lease expired for worker ${workerId ?? 'unknown'}`,
      'Task lease expired',
    ),
  };
}

function serializeTaskResult(result: unknown): Prisma.InputJsonValue {
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(result);
  } catch (error) {
    throw new TaskResultSerializationError(
      `Task handler result could not be serialized: ${safeErrorMessage(error)}`,
    );
  }
  if (serialized === undefined) {
    throw new TaskResultSerializationError();
  }

  try {
    const parsed: unknown = JSON.parse(serialized);
    return parsed === null
      ? (Prisma.JsonNull as unknown as Prisma.InputJsonValue)
      : (parsed as Prisma.InputJsonValue);
  } catch (error) {
    throw new TaskResultSerializationError(
      `Task handler result could not be encoded as JSON: ${safeErrorMessage(error)}`,
    );
  }
}

function sanitizeTaskError(error: unknown): Prisma.InputJsonObject {
  const name = error instanceof Error ? error.name : 'TaskHandlerError';
  const message =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : 'Task handler threw a non-Error value';

  return {
    name: sanitizeText(name, 'TaskHandlerError'),
    message: sanitizeText(message, 'Task handler failed'),
  };
}

function sanitizeText(value: string, fallback: string): string {
  const sanitized = Array.from(value, (character) => {
    const code = character.codePointAt(0) ?? 0;
    return code < 32 || code === 127 ? ' ' : character;
  })
    .join('')
    .trim()
    .slice(0, 1000);
  return sanitized || fallback;
}

function safeErrorMessage(error: unknown): string {
  return error instanceof Error
    ? sanitizeText(error.message, 'serialization failed')
    : 'serialization failed';
}

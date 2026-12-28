import { Injectable } from '@nestjs/common';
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

export interface TaskAttemptReference {
  id: string;
  attemptNumber: number;
}

export type TaskClaimResult =
  | {
      claimed: true;
      attempt: {
        id: string;
        attemptNumber: number;
        status: TaskAttemptStatus;
        startedAt: Date;
      };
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

@Injectable()
export class TaskExecutionService {
  constructor(private readonly prisma: PrismaService) {}

  async claim(
    taskExecutionId: string,
    workerId: string,
    isHandlerSupported: (handlerKey: string) => boolean = () => true,
  ): Promise<TaskClaimResult> {
    // Claim, handler compatibility, worker registration, and attempt creation
    // share one transaction so incompatible work is rolled back instead of
    // becoming a terminal failure produced by the wrong worker build.
    try {
      return await this.prisma.$transaction(async (transaction) => {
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

        const taskExecution = await transaction.taskExecution.findUniqueOrThrow(
          {
            where: { id: taskExecutionId },
            select: {
              attemptCount: true,
              taskDefinition: {
                select: { handlerKey: true, configuration: true },
              },
            },
          },
        );
        if (!isHandlerSupported(taskExecution.taskDefinition.handlerKey)) {
          throw new UnsupportedTaskHandlerClaim(
            taskExecution.taskDefinition.handlerKey,
          );
        }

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

        // Ownership is recorded in PostgreSQL in the same transaction as the
        // QUEUED -> RUNNING transition and attempt creation. The unique
        // taskExecutionId on ExecutionLease prevents competing owners while
        // expiresAt/renewedAt/fencing semantics remain unused in this batch.
        await transaction.executionLease.create({
          data: {
            taskExecutionId,
            workerId,
            acquiredAt: startedAt,
            expiresAt: null,
          },
        });

        const attempt = await transaction.taskAttempt.create({
          data: {
            taskExecutionId,
            attemptNumber: taskExecution.attemptCount,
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
          attempt,
          handlerKey: taskExecution.taskDefinition.handlerKey,
          configuration: taskExecution.taskDefinition.configuration,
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
      throw error;
    }
  }

  async heartbeat(
    taskExecutionId: string,
    attempt: TaskAttemptReference,
    workerId: string,
  ): Promise<boolean> {
    const lastHeartbeatAt = new Date();

    // The attempt identity and both RUNNING states fence out late heartbeat
    // writes after completion or a newer attempt becomes current.
    try {
      return await this.prisma.$transaction(async (transaction) => {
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
                lease: { is: { workerId } },
              },
            },
          },
          data: { lastHeartbeatAt },
        });
        if (attemptUpdate.count !== 1) return false;

        const workerUpdate = await transaction.worker.updateMany({
          where: { workerId },
          data: { lastHeartbeatAt },
        });
        if (workerUpdate.count !== 1)
          throw new TaskHeartbeatError('Worker is no longer online');
        return true;
      });
    } catch (error) {
      if (error instanceof TaskHeartbeatError) return false;
      throw error;
    }
  }

  async complete(
    taskExecutionId: string,
    attempt: TaskAttemptReference,
    result: unknown,
    workerId: string,
  ): Promise<boolean> {
    const persistedResult = serializeTaskResult(result);
    const completedAt = new Date();

    // Update the execution and its exact attempt atomically. The explicit
    // PostgreSQL lease identifies the owning worker, so a non-owner cannot
    // finalize this running execution. If the second conditional update loses,
    // the transaction rolls the first one back.
    try {
      return await this.prisma.$transaction(async (transaction) => {
        const taskUpdate = await transaction.taskExecution.updateMany({
          where: {
            id: taskExecutionId,
            status: TaskExecutionStatus.RUNNING,
            attemptCount: attempt.attemptNumber,
            lease: { is: { workerId } },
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
    const completedAt = new Date();

    // Failure uses the same guarded two-row transaction as completion,
    // including lease ownership, so a late or foreign handler error cannot
    // overwrite a finished task.
    try {
      return await this.prisma.$transaction(async (transaction) => {
        const taskUpdate = await transaction.taskExecution.updateMany({
          where: {
            id: taskExecutionId,
            status: TaskExecutionStatus.RUNNING,
            attemptCount: attempt.attemptNumber,
            lease: { is: { workerId } },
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

import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import { DelayedError } from 'bullmq';
import type { Job } from 'bullmq';
import {
  TASK_EXECUTION_JOB,
  TASK_EXECUTION_QUEUE,
} from '../../scheduler/scheduler.constants.js';
import { TaskHandlerRegistry } from '../handlers/task-handler-registry.service.js';
import type { TaskHandlerContext } from '../handlers/task-handler.interface.js';
import {
  toSafeErrorMessage,
  toSafeErrorName,
} from '../../common/sanitization.js';
import {
  TaskCancellationRequestedError,
  TaskExecutionPersistenceError,
  TaskResultSerializationError,
} from '../execution/task-execution.errors.js';
import { TaskHeartbeatService } from '../execution/task-heartbeat.service.js';
import {
  TaskExecutionService,
  type TaskAttemptReference,
} from '../execution/task-execution.service.js';
import { WorkerIdentityService } from './worker-identity.service.js';

export interface TaskExecutionJobPayload {
  taskExecutionId: string;
}

const taskExecutionIdPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const unsupportedHandlerDelayMs = 30_000;
const pausedWorkflowDelayMs = 5_000;

export function validateTaskExecutionJob(
  job: Pick<Job, 'name' | 'data'>,
): TaskExecutionJobPayload {
  if (job.name !== TASK_EXECUTION_JOB) {
    throw new Error(`Unsupported task execution job name: ${job.name}`);
  }

  if (
    job.data === null ||
    typeof job.data !== 'object' ||
    Array.isArray(job.data)
  ) {
    throw new Error('Task execution job data must be an object');
  }

  const data = job.data as Record<string, unknown>;
  if (
    Object.keys(data).length !== 1 ||
    typeof data.taskExecutionId !== 'string' ||
    !taskExecutionIdPattern.test(data.taskExecutionId)
  ) {
    throw new Error(
      'Task execution job data must contain a valid taskExecutionId',
    );
  }

  return { taskExecutionId: data.taskExecutionId };
}

@Injectable()
@Processor(TASK_EXECUTION_QUEUE)
export class WorkerProcessor extends WorkerHost {
  private readonly logger = new Logger(WorkerProcessor.name);

  constructor(
    private readonly taskExecutions: TaskExecutionService,
    private readonly handlers: TaskHandlerRegistry,
    private readonly heartbeats: TaskHeartbeatService,
    private readonly workerIdentity: WorkerIdentityService,
  ) {
    super();
  }

  async process(job: Job): Promise<void> {
    const { taskExecutionId } = validateTaskExecutionJob(job);
    let claim: Awaited<ReturnType<TaskExecutionService['claim']>>;
    try {
      claim = await this.taskExecutions.claim(
        taskExecutionId,
        this.workerIdentity.workerId,
        (handlerKey) => this.handlers.has(handlerKey),
      );
    } catch (error) {
      this.logger.error(
        JSON.stringify({
          event: 'worker.database.failure',
          operation: 'claim',
          taskExecutionId,
          workerId: this.workerIdentity.workerId,
          errorName: toSafeErrorName(error),
          error: toSafeErrorMessage(
            error,
            'Could not claim task execution',
          ),
        }),
      );
      throw error;
    }
    if (!claim.claimed) {
      if (claim.reason === 'workflow-paused') {
        if (!job.token) {
          throw new Error(
            `Task execution ${taskExecutionId} belongs to a paused workflow`,
          );
        }
        // Do not consume a queued job while paused. Keep it in the queue so
        // resume can claim it without creating a duplicate outbox record.
        await job.moveToDelayed(
          Date.now() + pausedWorkflowDelayMs,
          job.token,
        );
        throw new DelayedError();
      }
      if (claim.reason === 'unsupported-handler') {
        this.logger.error(
          `Deferring task execution ${taskExecutionId}: no handler registered for "${claim.handlerKey}"`,
        );
        if (!job.token) {
          throw new Error(
            `No task handler is registered for key "${claim.handlerKey}"`,
          );
        }
        // Leave the task QUEUED and revisit after the worker is restarted with
        // the missing handler registered, instead of failing the workflow.
        await job.moveToDelayed(
          Date.now() + unsupportedHandlerDelayMs,
          job.token,
        );
        throw new DelayedError();
      }
      this.logger.warn(
        `Ignored task execution ${taskExecutionId}: ${claim.reason}`,
      );
      return;
    }

    this.logger.log(
      `Claimed task execution ${taskExecutionId} as attempt ${claim.attempt.attemptNumber}`,
    );

    const heartbeat = this.heartbeats.start(
      taskExecutionId,
      claim.attempt,
      this.workerIdentity.workerId,
    );
    try {
      // Keep handler failures separate from persistence failures: handler
      // errors become task outcomes, while database errors remain BullMQ errors.
      let result: unknown;
      let handlerFailed = false;
      let handlerCancelled = false;
      let handlerError: unknown;
      try {
        const handler = this.handlers.resolve(claim.handlerKey);
        const context: TaskHandlerContext = {
          taskExecutionId,
          workflowExecutionId: claim.workflowExecutionId,
          taskKey: claim.taskKey,
          attemptId: claim.attempt.id,
          attemptNumber: claim.attempt.attemptNumber,
          idempotencyKey: `task-execution:${taskExecutionId}`,
          isCancellationRequested: () =>
            this.taskExecutions.isCancellationRequested(
              claim.workflowExecutionId,
            ),
          throwIfCancellationRequested: async () => {
            if (
              await this.taskExecutions.isCancellationRequested(
                claim.workflowExecutionId,
              )
            ) {
              throw new TaskCancellationRequestedError();
            }
          },
        };
        result = await handler.handle(claim.configuration, context);
      } catch (error) {
        if (error instanceof TaskCancellationRequestedError) {
          handlerCancelled = true;
        } else {
          handlerFailed = true;
          handlerError = error;
        }
      }

      await heartbeat.stop();
      if (heartbeat.failed) {
        this.logger.error(
          JSON.stringify({
            event: 'task.ownership.lost',
            action: 'heartbeat',
            taskExecutionId,
            attemptId: claim.attempt.id,
            attemptNumber: claim.attempt.attemptNumber,
            workerId: this.workerIdentity.workerId,
            error: toSafeErrorMessage(
              heartbeat.failure,
              'Heartbeat failed for task execution',
            ),
          }),
        );
        this.logger.error(
          JSON.stringify({
            event: 'worker.database.failure',
            operation: 'heartbeat',
            taskExecutionId,
            attemptId: claim.attempt.id,
            attemptNumber: claim.attempt.attemptNumber,
            workerId: this.workerIdentity.workerId,
            error: toSafeErrorMessage(
              heartbeat.failure,
              'Heartbeat failed for task execution',
            ),
          }),
        );
        throw new TaskExecutionPersistenceError(
          `Heartbeat failed for task execution ${taskExecutionId}`,
          { cause: heartbeat.failure },
        );
      }

      if (handlerCancelled) {
        const cancelled = await this.taskExecutions.cancelRunning(
          taskExecutionId,
          claim.attempt,
          this.workerIdentity.workerId,
        );
        if (!cancelled) {
          this.logger.warn(
            JSON.stringify({
              event: 'task.ownership.lost',
              action: 'cancel',
              taskExecutionId,
              attemptId: claim.attempt.id,
              attemptNumber: claim.attempt.attemptNumber,
              workerId: this.workerIdentity.workerId,
              reason: 'lease-or-state-no-longer-current',
            }),
          );
        }
        return;
      }

      if (handlerFailed) {
        await this.persistFailure(taskExecutionId, claim.attempt, handlerError);
        return;
      }

      try {
        const completed = await this.taskExecutions.complete(
          taskExecutionId,
          claim.attempt,
          result,
          this.workerIdentity.workerId,
        );
        if (!completed) {
          this.logger.warn(
            JSON.stringify({
              event: 'task.ownership.lost',
              action: 'complete',
              taskExecutionId,
              attemptId: claim.attempt.id,
              attemptNumber: claim.attempt.attemptNumber,
              workerId: this.workerIdentity.workerId,
              reason: 'lease-or-state-no-longer-current',
            }),
          );
          throw new TaskExecutionPersistenceError(
            `Could not complete task execution ${taskExecutionId}: its running attempt is no longer current`,
          );
        }
      } catch (error) {
        if (!(error instanceof TaskResultSerializationError)) {
          if (error instanceof TaskExecutionPersistenceError) throw error;
          this.logger.error(
            JSON.stringify({
              event: 'worker.database.failure',
              operation: 'complete',
              taskExecutionId,
              attemptId: claim.attempt.id,
              attemptNumber: claim.attempt.attemptNumber,
              workerId: this.workerIdentity.workerId,
              error: toSafeErrorMessage(
                error,
                'Could not persist completion for task execution',
              ),
            }),
          );
          throw new TaskExecutionPersistenceError(
            `Could not persist completion for task execution ${taskExecutionId}`,
            { cause: error },
          );
        }
        await this.persistFailure(taskExecutionId, claim.attempt, error);
      }
    } finally {
      await heartbeat.stop();
    }
  }

  private async persistFailure(
    taskExecutionId: string,
    attempt: TaskAttemptReference,
    handlerError: unknown,
  ): Promise<void> {
    try {
      const failed = await this.taskExecutions.fail(
        taskExecutionId,
        attempt,
        handlerError,
        this.workerIdentity.workerId,
      );
      if (!failed) {
        this.logger.warn(
          JSON.stringify({
            event: 'task.ownership.lost',
            action: 'fail',
            taskExecutionId,
            attemptId: attempt.id,
            attemptNumber: attempt.attemptNumber,
            workerId: this.workerIdentity.workerId,
            reason: 'lease-or-state-no-longer-current',
          }),
        );
        throw new TaskExecutionPersistenceError(
          `Could not persist failure for task execution ${taskExecutionId}: its running attempt is no longer current`,
        );
      }
    } catch (error) {
      if (error instanceof TaskExecutionPersistenceError) throw error;
      this.logger.error(
        JSON.stringify({
          event: 'worker.database.failure',
          operation: 'fail',
          taskExecutionId,
          attemptId: attempt.id,
          attemptNumber: attempt.attemptNumber,
          workerId: this.workerIdentity.workerId,
          error: toSafeErrorMessage(
            error,
            'Could not persist failure for task execution',
          ),
        }),
      );
      throw new TaskExecutionPersistenceError(
        `Could not persist failure for task execution ${taskExecutionId}`,
        { cause: error },
      );
    }
  }
}

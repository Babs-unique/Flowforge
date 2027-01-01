import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import { DelayedError } from 'bullmq';
import type { Job } from 'bullmq';
import {
  TASK_EXECUTION_JOB,
  TASK_EXECUTION_QUEUE,
} from '../../scheduler/constants/scheduler.constants.js';
import { TaskHandlerRegistry } from '../handlers/task-handler-registry.service.js';
import type { TaskHandlerContext } from '../handlers/task-handler.interface.js';
import {
  toSafeErrorMessage,
  toSafeErrorName,
} from '../../common/utils/sanitization.js';
import {
  runWithObservabilityContext,
  sanitizeIdentifier,
  updateObservabilityContext,
} from '../../observability/context/context.js';
import {
  recordWorkerFailure,
  recordWorkerJob,
} from '../../observability/metrics/metrics.js';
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
  workflowExecutionId?: string;
  correlationId?: string;
  traceId?: string;
}

const taskExecutionIdPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const traceIdPattern = /^[0-9a-f]{32}$/i;
const allowedJobDataKeys = new Set([
  'taskExecutionId',
  'workflowExecutionId',
  'correlationId',
  'traceId',
]);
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
    Object.keys(data).some((key) => !allowedJobDataKeys.has(key)) ||
    typeof data.taskExecutionId !== 'string' ||
    !taskExecutionIdPattern.test(data.taskExecutionId)
  ) {
    throw new Error(
      'Task execution job data must contain a valid taskExecutionId',
    );
  }

  const payload: TaskExecutionJobPayload = {
    taskExecutionId: data.taskExecutionId,
  };
  if (data.workflowExecutionId !== undefined) {
    if (
      typeof data.workflowExecutionId !== 'string' ||
      !taskExecutionIdPattern.test(data.workflowExecutionId)
    ) {
      throw new Error(
        'Task execution job data must contain a valid taskExecutionId',
      );
    }
    payload.workflowExecutionId = data.workflowExecutionId;
  }
  if (data.correlationId !== undefined) {
    const correlationId = sanitizeIdentifier(data.correlationId);
    if (!correlationId || typeof data.correlationId !== 'string') {
      throw new Error(
        'Task execution job data must contain a valid taskExecutionId',
      );
    }
    payload.correlationId = correlationId;
  }
  if (data.traceId !== undefined) {
    if (
      typeof data.traceId !== 'string' ||
      !traceIdPattern.test(data.traceId)
    ) {
      throw new Error(
        'Task execution job data must contain a valid taskExecutionId',
      );
    }
    payload.traceId = data.traceId.toLowerCase();
  }

  return payload;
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
    const payload = validateTaskExecutionJob(job);
    const { taskExecutionId } = payload;
    const started = process.hrtime.bigint();
    let outcome:
      'completed' | 'failed' | 'cancelled' | 'deferred' | 'ignored' | 'error' =
      'error';
    try {
      return await runWithObservabilityContext(
        {
          taskExecutionId,
          workerId: this.workerIdentity.workerId,
          ...(payload.workflowExecutionId
            ? { workflowExecutionId: payload.workflowExecutionId }
            : {}),
          ...(payload.correlationId
            ? { correlationId: payload.correlationId }
            : {}),
          ...(payload.traceId ? { traceId: payload.traceId } : {}),
        },
        async () => {
          let claim: Awaited<ReturnType<TaskExecutionService['claim']>>;
          try {
            claim = await this.taskExecutions.claim(
              taskExecutionId,
              this.workerIdentity.workerId,
              (handlerKey) => this.handlers.has(handlerKey),
            );
          } catch (error) {
            recordWorkerFailure('claim');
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
              outcome = 'deferred';
              await this.deferPaused(taskExecutionId, job);
              return;
            }
            if (claim.reason === 'unsupported-handler') {
              outcome = 'deferred';
              await this.deferUnsupported(
                taskExecutionId,
                claim.handlerKey,
                job,
              );
              return;
            }
            outcome = 'ignored';
            this.logger.warn(
              `Ignored task execution ${taskExecutionId}: ${claim.reason}`,
            );
            return;
          }

          updateObservabilityContext({
            workflowExecutionId: claim.workflowExecutionId,
            attemptId: claim.attempt.id,
            attemptNumber: claim.attempt.attemptNumber,
            ...(claim.correlationId
              ? { correlationId: claim.correlationId }
              : {}),
            ...(claim.traceId ? { traceId: claim.traceId } : {}),
          });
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
              recordWorkerFailure('heartbeat');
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
              } else {
                outcome = 'cancelled';
              }
              return;
            }

            if (handlerFailed) {
              outcome = 'failed';
              await this.persistFailure(
                taskExecutionId,
                claim.attempt,
                handlerError,
              );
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
              outcome = 'completed';
            } catch (error) {
              if (!(error instanceof TaskResultSerializationError)) {
                if (error instanceof TaskExecutionPersistenceError) throw error;
                recordWorkerFailure('complete');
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
              outcome = 'failed';
              await this.persistFailure(taskExecutionId, claim.attempt, error);
            }
          } finally {
            await heartbeat.stop();
          }
        },
      );
    } finally {
      recordWorkerJob(outcome, Number(process.hrtime.bigint() - started) / 1e9);
    }
  }

  private async deferPaused(taskExecutionId: string, job: Job): Promise<void> {
    if (!job.token) {
      throw new Error(
        `Task execution ${taskExecutionId} belongs to a paused workflow`,
      );
    }
    await job.moveToDelayed(Date.now() + pausedWorkflowDelayMs, job.token);
    throw new DelayedError();
  }

  private async deferUnsupported(
    taskExecutionId: string,
    handlerKey: string,
    job: Job,
  ): Promise<void> {
    this.logger.error(
      `Deferring task execution ${taskExecutionId}: no handler registered for "${handlerKey}"`,
    );
    if (!job.token) {
      throw new Error(`No task handler is registered for key "${handlerKey}"`);
    }
    await job.moveToDelayed(Date.now() + unsupportedHandlerDelayMs, job.token);
    throw new DelayedError();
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
      recordWorkerFailure('fail');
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

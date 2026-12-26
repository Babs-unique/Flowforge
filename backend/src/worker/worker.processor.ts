import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import type { Job } from 'bullmq';
import {
  TASK_EXECUTION_JOB,
  TASK_EXECUTION_QUEUE,
} from '../scheduler/scheduler.constants.js';
import { TaskExecutionService } from './task-execution.service.js';

export interface TaskExecutionJobPayload {
  taskExecutionId: string;
}

const taskExecutionIdPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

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

  constructor(private readonly taskExecutions: TaskExecutionService) {
    super();
  }

  async process(job: Job): Promise<void> {
    const { taskExecutionId } = validateTaskExecutionJob(job);
    const claim = await this.taskExecutions.claim(taskExecutionId);
    if (!claim.claimed) {
      this.logger.warn(
        `Ignored task execution ${taskExecutionId}: ${claim.reason}`,
      );
      return;
    }

    this.logger.log(
      `Claimed task execution ${taskExecutionId} as attempt ${claim.attempt.attemptNumber}`,
    );
  }
}

import type { Job } from 'bullmq';
import { TASK_EXECUTION_JOB } from '../scheduler/scheduler.constants.js';
import {
  validateTaskExecutionJob,
  WorkerProcessor,
} from './worker.processor.js';

const taskExecutionId = '60c56bb2-75d5-4e27-a385-bc191532421c';

function job(name: string, data: unknown): Pick<Job, 'name' | 'data'> {
  return { name, data } as Pick<Job, 'name' | 'data'>;
}

describe('validateTaskExecutionJob', () => {
  it('returns the task execution ID from a valid task job', () => {
    expect(
      validateTaskExecutionJob(job(TASK_EXECUTION_JOB, { taskExecutionId })),
    ).toEqual({ taskExecutionId });
  });

  it('rejects unsupported job names', () => {
    expect(() =>
      validateTaskExecutionJob(job('other-job', { taskExecutionId })),
    ).toThrow('Unsupported task execution job name');
  });

  it.each([null, [], 'payload', 42, {}])(
    'rejects malformed task job data: %s',
    (data) => {
      expect(() =>
        validateTaskExecutionJob(job(TASK_EXECUTION_JOB, data)),
      ).toThrow();
    },
  );

  it('rejects invalid IDs and unexpected fields', () => {
    expect(() =>
      validateTaskExecutionJob(
        job(TASK_EXECUTION_JOB, { taskExecutionId: 'not-a-uuid' }),
      ),
    ).toThrow('valid taskExecutionId');
    expect(() =>
      validateTaskExecutionJob(
        job(TASK_EXECUTION_JOB, { taskExecutionId, extra: true }),
      ),
    ).toThrow('valid taskExecutionId');
  });
});

describe('WorkerProcessor', () => {
  it('claims a valid task execution before continuing processing', async () => {
    const taskExecutions = {
      claim: vi.fn().mockResolvedValue({
        claimed: true,
        attempt: {
          id: 'attempt-id',
          attemptNumber: 2,
          status: 'RUNNING',
          startedAt: new Date(),
        },
      }),
    };
    const processor = new WorkerProcessor(taskExecutions as never);

    await expect(
      processor.process(job(TASK_EXECUTION_JOB, { taskExecutionId }) as Job),
    ).resolves.toBeUndefined();
    expect(taskExecutions.claim).toHaveBeenCalledWith(taskExecutionId);
  });

  it('safely ignores a task execution that could not be claimed', async () => {
    const taskExecutions = {
      claim: vi
        .fn()
        .mockResolvedValue({ claimed: false, reason: 'task-not-claimable' }),
    };
    const processor = new WorkerProcessor(taskExecutions as never);

    await expect(
      processor.process(job(TASK_EXECUTION_JOB, { taskExecutionId }) as Job),
    ).resolves.toBeUndefined();
    expect(taskExecutions.claim).toHaveBeenCalledWith(taskExecutionId);
  });

  it('rejects malformed jobs so BullMQ records processing failure', async () => {
    const processor = new WorkerProcessor({ claim: vi.fn() } as never);

    await expect(
      processor.process(job('other-job', {}) as Job),
    ).rejects.toThrow('Unsupported task execution job name');
  });
});

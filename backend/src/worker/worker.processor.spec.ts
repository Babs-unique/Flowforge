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
  it('consumes and validates a supported task execution job', async () => {
    const processor = new WorkerProcessor();

    await expect(
      processor.process(job(TASK_EXECUTION_JOB, { taskExecutionId }) as Job),
    ).resolves.toBeUndefined();
  });

  it('rejects malformed jobs so BullMQ records processing failure', async () => {
    const processor = new WorkerProcessor();

    await expect(
      processor.process(job('other-job', {}) as Job),
    ).rejects.toThrow('Unsupported task execution job name');
  });
});

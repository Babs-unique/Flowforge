import type { Job } from 'bullmq';
import { TASK_EXECUTION_JOB } from '../../scheduler/constants/scheduler.constants.js';
import { TaskResultSerializationError } from '../execution/task-execution.errors.js';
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
  function createProcessor(
    taskExecutions: Record<string, ReturnType<typeof vi.fn>>,
    handlers: { resolve: ReturnType<typeof vi.fn> },
    heartbeatSession: {
      stop: ReturnType<typeof vi.fn>;
      failure: unknown;
      failed: boolean;
    } = {
      stop: vi.fn().mockResolvedValue(undefined),
      failure: undefined,
      failed: false,
    },
  ) {
    const heartbeats = { start: vi.fn().mockReturnValue(heartbeatSession) };
    const identity = { workerId: 'worker-test-1' };
    return {
      processor: new WorkerProcessor(
        taskExecutions as never,
        handlers as never,
        heartbeats as never,
        identity as never,
      ),
      heartbeats,
      heartbeatSession,
    };
  }

  function claimedResult() {
    return {
      claimed: true,
      attempt: {
        id: 'attempt-id',
        attemptNumber: 2,
        status: 'RUNNING',
        startedAt: new Date(),
        leaseToken: '11111111-1111-4111-8111-111111111111',
        fencingToken: 2n,
      },
      workflowExecutionId: 'workflow-execution-id',
      taskKey: 'echo-task',
      handlerKey: 'echo',
      configuration: { message: 'hello' },
    };
  }

  it('runs the resolved handler and persists its result', async () => {
    const taskExecutions = {
      claim: vi.fn().mockResolvedValue(claimedResult()),
      complete: vi.fn().mockResolvedValue(true),
      fail: vi.fn(),
    };
    const handler = { handle: vi.fn().mockResolvedValue({ value: 7 }) };
    const handlers = { resolve: vi.fn().mockReturnValue(handler) };
    const { processor, heartbeats, heartbeatSession } = createProcessor(
      taskExecutions,
      handlers,
    );

    await expect(
      processor.process(job(TASK_EXECUTION_JOB, { taskExecutionId }) as Job),
    ).resolves.toBeUndefined();
    expect(taskExecutions.claim).toHaveBeenCalledWith(
      taskExecutionId,
      'worker-test-1',
      expect.any(Function),
    );
    expect(heartbeats.start).toHaveBeenCalledWith(
      taskExecutionId,
      expect.objectContaining({
        id: 'attempt-id',
        attemptNumber: 2,
        leaseToken: '11111111-1111-4111-8111-111111111111',
        fencingToken: 2n,
      }),
      'worker-test-1',
    );
    expect(heartbeatSession.stop).toHaveBeenCalled();
    expect(handler.handle).toHaveBeenCalledWith(
      { message: 'hello' },
      {
        taskExecutionId,
        workflowExecutionId: 'workflow-execution-id',
        taskKey: 'echo-task',
        attemptId: 'attempt-id',
        attemptNumber: 2,
        idempotencyKey: `task-execution:${taskExecutionId}`,
        isCancellationRequested: expect.any(Function),
        throwIfCancellationRequested: expect.any(Function),
      },
    );
    expect(taskExecutions.complete).toHaveBeenCalledWith(
      taskExecutionId,
      expect.objectContaining({
        id: 'attempt-id',
        attemptNumber: 2,
        leaseToken: '11111111-1111-4111-8111-111111111111',
        fencingToken: 2n,
      }),
      { value: 7 },
      'worker-test-1',
    );
    expect(taskExecutions.fail).not.toHaveBeenCalled();
  });

  it('keeps an active job pending until its handler settles during a graceful drain', async () => {
    let finishHandler!: (result: unknown) => void;
    const taskExecutions = {
      claim: vi.fn().mockResolvedValue(claimedResult()),
      complete: vi.fn().mockResolvedValue(true),
      fail: vi.fn(),
    };
    const handler = {
      handle: vi.fn(
        () => new Promise<unknown>((resolve) => (finishHandler = resolve)),
      ),
    };
    const { processor } = createProcessor(taskExecutions, {
      resolve: vi.fn().mockReturnValue(handler),
    });

    const processing = processor.process(
      job(TASK_EXECUTION_JOB, { taskExecutionId }) as Job,
    );
    await vi.waitFor(() => expect(handler.handle).toHaveBeenCalledOnce());
    expect(taskExecutions.complete).not.toHaveBeenCalled();
    expect(taskExecutions.fail).not.toHaveBeenCalled();

    finishHandler({ done: true });
    await expect(processing).resolves.toBeUndefined();
    expect(taskExecutions.complete).toHaveBeenCalledOnce();
    expect(taskExecutions.fail).not.toHaveBeenCalled();
  });

  it('persists handler failures and does not report them as BullMQ failures', async () => {
    const failure = new Error('handler failed');
    const taskExecutions = {
      claim: vi.fn().mockResolvedValue(claimedResult()),
      complete: vi.fn(),
      fail: vi.fn().mockResolvedValue(true),
    };
    const handlers = {
      resolve: vi
        .fn()
        .mockReturnValue({ handle: vi.fn().mockRejectedValue(failure) }),
    };
    const { processor, heartbeatSession } = createProcessor(
      taskExecutions,
      handlers,
    );

    await expect(
      processor.process(job(TASK_EXECUTION_JOB, { taskExecutionId }) as Job),
    ).resolves.toBeUndefined();
    expect(taskExecutions.fail).toHaveBeenCalledWith(
      taskExecutionId,
      expect.objectContaining({ id: 'attempt-id', attemptNumber: 2 }),
      failure,
      'worker-test-1',
    );
    expect(heartbeatSession.stop).toHaveBeenCalled();
  });

  it('fails a task when the handler result cannot be serialized', async () => {
    const circular: { self?: unknown } = {};
    circular.self = circular;
    const taskExecutions = {
      claim: vi.fn().mockResolvedValue(claimedResult()),
      complete: vi.fn().mockRejectedValue(new Error('serialization error')),
      fail: vi.fn().mockResolvedValue(true),
    };
    const handlers = {
      resolve: vi
        .fn()
        .mockReturnValue({ handle: vi.fn().mockResolvedValue(circular) }),
    };
    const { processor, heartbeatSession } = createProcessor(
      taskExecutions,
      handlers,
    );

    taskExecutions.complete.mockRejectedValueOnce(
      new TaskResultSerializationError(),
    );
    await expect(
      processor.process(job(TASK_EXECUTION_JOB, { taskExecutionId }) as Job),
    ).resolves.toBeUndefined();
    expect(taskExecutions.fail).toHaveBeenCalledWith(
      taskExecutionId,
      expect.objectContaining({ id: 'attempt-id', attemptNumber: 2 }),
      expect.objectContaining({ name: TaskResultSerializationError.name }),
      'worker-test-1',
    );
    expect(heartbeatSession.stop).toHaveBeenCalled();
  });

  it('surfaces persistence failures instead of acknowledging successful execution', async () => {
    const persistenceError = new Error('database unavailable');
    const taskExecutions = {
      claim: vi.fn().mockResolvedValue(claimedResult()),
      complete: vi.fn().mockRejectedValue(persistenceError),
    };
    const handlers = {
      resolve: vi
        .fn()
        .mockReturnValue({ handle: vi.fn().mockResolvedValue('ok') }),
    };
    const { processor, heartbeatSession } = createProcessor(
      taskExecutions,
      handlers,
    );

    await expect(
      processor.process(job(TASK_EXECUTION_JOB, { taskExecutionId }) as Job),
    ).rejects.toMatchObject({
      name: 'TaskExecutionPersistenceError',
      cause: persistenceError,
    });
    expect(heartbeatSession.stop).toHaveBeenCalled();
  });

  it('defers incompatible queued work without claiming or failing it', async () => {
    const taskExecutions = {
      claim: vi.fn().mockResolvedValue({
        claimed: false,
        reason: 'unsupported-handler',
        handlerKey: 'missing.handler',
      }),
    };
    const handlers = { has: vi.fn().mockReturnValue(false), resolve: vi.fn() };
    const { processor, heartbeats } = createProcessor(taskExecutions, handlers);
    const moveToDelayed = vi.fn().mockResolvedValue(undefined);
    const incompatibleJob = {
      ...job(TASK_EXECUTION_JOB, { taskExecutionId }),
      token: 'worker-token',
      moveToDelayed,
    } as unknown as Job;

    await expect(processor.process(incompatibleJob)).rejects.toMatchObject({
      name: 'DelayedError',
    });

    expect(taskExecutions.claim).toHaveBeenCalledWith(
      taskExecutionId,
      'worker-test-1',
      expect.any(Function),
    );
    expect(handlers.resolve).not.toHaveBeenCalled();
    expect(heartbeats.start).not.toHaveBeenCalled();
    expect(moveToDelayed).toHaveBeenCalledWith(
      expect.any(Number),
      'worker-token',
    );
  });

  it('defers queued jobs while their workflow is paused without consuming them', async () => {
    const taskExecutions = {
      claim: vi.fn().mockResolvedValue({
        claimed: false,
        reason: 'workflow-paused',
      }),
      complete: vi.fn(),
      fail: vi.fn(),
    };
    const handlers = { has: vi.fn(), resolve: vi.fn() };
    const { processor, heartbeats } = createProcessor(taskExecutions, handlers);
    const moveToDelayed = vi.fn().mockResolvedValue(undefined);
    const pausedJob = {
      ...job(TASK_EXECUTION_JOB, { taskExecutionId }),
      token: 'worker-token',
      moveToDelayed,
    } as unknown as Job;

    await expect(processor.process(pausedJob)).rejects.toMatchObject({
      name: 'DelayedError',
    });
    expect(moveToDelayed).toHaveBeenCalledWith(
      expect.any(Number),
      'worker-token',
    );
    expect(handlers.resolve).not.toHaveBeenCalled();
    expect(heartbeats.start).not.toHaveBeenCalled();
  });

  it('persists cooperative cancellation through the fenced cancel path', async () => {
    const taskExecutions = {
      claim: vi.fn().mockResolvedValue(claimedResult()),
      complete: vi.fn(),
      fail: vi.fn(),
      isCancellationRequested: vi.fn().mockResolvedValue(true),
      cancelRunning: vi.fn().mockResolvedValue(true),
    };
    const handler = {
      handle: vi.fn(async (_config: unknown, context?: { throwIfCancellationRequested?: () => Promise<void> }) => {
        await context?.throwIfCancellationRequested?.();
        return { shouldNotRun: true };
      }),
    };
    const { processor } = createProcessor(taskExecutions, {
      resolve: vi.fn().mockReturnValue(handler),
    });

    await expect(
      processor.process(job(TASK_EXECUTION_JOB, { taskExecutionId }) as Job),
    ).resolves.toBeUndefined();

    expect(taskExecutions.cancelRunning).toHaveBeenCalledWith(
      taskExecutionId,
      expect.objectContaining({ id: 'attempt-id', attemptNumber: 2 }),
      'worker-test-1',
    );
    expect(taskExecutions.complete).not.toHaveBeenCalled();
    expect(taskExecutions.fail).not.toHaveBeenCalled();
  });

  it('passes registered handler compatibility into the claim', async () => {
    const taskExecutions = {
      claim: vi.fn().mockResolvedValue(claimedResult()),
      complete: vi.fn().mockResolvedValue(true),
      fail: vi.fn(),
    };
    const handlers = {
      has: vi.fn().mockReturnValue(true),
      resolve: vi
        .fn()
        .mockReturnValue({ handle: vi.fn().mockResolvedValue({ ok: true }) }),
    };
    const { processor } = createProcessor(taskExecutions, handlers);

    await processor.process(
      job(TASK_EXECUTION_JOB, { taskExecutionId }) as Job,
    );

    const checkHandler = taskExecutions.claim.mock.calls[0]?.[2] as (
      key: string,
    ) => boolean;
    expect(checkHandler('echo')).toBe(true);
    expect(handlers.has).toHaveBeenCalledWith('echo');
  });

  it('fails an incompatible job without a queue token instead of claiming it', async () => {
    const taskExecutions = {
      claim: vi.fn().mockResolvedValue({
        claimed: false,
        reason: 'unsupported-handler',
        handlerKey: 'missing.handler',
      }),
    };
    const handlers = { has: vi.fn().mockReturnValue(false), resolve: vi.fn() };
    const { processor } = createProcessor(taskExecutions, handlers);

    await expect(
      processor.process(job(TASK_EXECUTION_JOB, { taskExecutionId }) as Job),
    ).rejects.toThrow(
      'No task handler is registered for key "missing.handler"',
    );
    expect(handlers.resolve).not.toHaveBeenCalled();
  });

  it('safely ignores a task execution that could not be claimed', async () => {
    const taskExecutions = {
      claim: vi
        .fn()
        .mockResolvedValue({ claimed: false, reason: 'task-not-claimable' }),
    };
    const { processor, heartbeats } = createProcessor(taskExecutions, {
      resolve: vi.fn(),
    });

    await expect(
      processor.process(job(TASK_EXECUTION_JOB, { taskExecutionId }) as Job),
    ).resolves.toBeUndefined();
    expect(taskExecutions.claim).toHaveBeenCalledWith(
      taskExecutionId,
      'worker-test-1',
      expect.any(Function),
    );
    expect(heartbeats.start).not.toHaveBeenCalled();
  });

  it('rejects malformed jobs so BullMQ records processing failure', async () => {
    const { processor } = createProcessor(
      { claim: vi.fn() },
      { resolve: vi.fn() },
    );

    await expect(
      processor.process(job('other-job', {}) as Job),
    ).rejects.toThrow('Unsupported task execution job name');
  });

  it('surfaces heartbeat failures as infrastructure failures after stopping the loop', async () => {
    const heartbeatFailure = new Error('heartbeat database write failed');
    const taskExecutions = {
      claim: vi.fn().mockResolvedValue(claimedResult()),
      complete: vi.fn(),
      fail: vi.fn(),
    };
    const handlers = {
      resolve: vi
        .fn()
        .mockReturnValue({ handle: vi.fn().mockResolvedValue('ok') }),
    };
    const heartbeatSession = {
      stop: vi.fn().mockResolvedValue(undefined),
      failure: heartbeatFailure,
      failed: true,
    };
    const { processor } = createProcessor(
      taskExecutions,
      handlers,
      heartbeatSession,
    );

    await expect(
      processor.process(job(TASK_EXECUTION_JOB, { taskExecutionId }) as Job),
    ).rejects.toMatchObject({
      name: 'TaskExecutionPersistenceError',
      cause: heartbeatFailure,
    });
    expect(taskExecutions.complete).not.toHaveBeenCalled();
    expect(taskExecutions.fail).not.toHaveBeenCalled();
    expect(heartbeatSession.stop).toHaveBeenCalled();
  });
});

import { TaskHeartbeatError } from './task-execution.errors.js';
import {
  TASK_HEARTBEAT_INTERVAL_MS,
  TaskHeartbeatService,
  TaskHeartbeatSession,
} from './task-heartbeat.service.js';

describe('TaskHeartbeatSession', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('writes a heartbeat on the configured interval', async () => {
    const update = vi.fn().mockResolvedValue(true);
    const session = new TaskHeartbeatSession(update, vi.fn());

    await vi.advanceTimersByTimeAsync(TASK_HEARTBEAT_INTERVAL_MS);
    expect(update).toHaveBeenCalledOnce();
    expect(session.failure).toBeUndefined();
    await session.stop();
  });

  it('stops and records an invalid or completed attempt response', async () => {
    const update = vi.fn().mockResolvedValue(false);
    const session = new TaskHeartbeatSession(update, vi.fn());

    await vi.advanceTimersByTimeAsync(TASK_HEARTBEAT_INTERVAL_MS);
    expect(session.failure).toBeInstanceOf(TaskHeartbeatError);
    await vi.advanceTimersByTimeAsync(TASK_HEARTBEAT_INTERVAL_MS * 2);
    expect(update).toHaveBeenCalledOnce();
    await session.stop();
  });

  it('stops scheduling and waits for an in-flight update during cleanup', async () => {
    let resolveUpdate!: (value: boolean) => void;
    const update = vi.fn(
      () => new Promise<boolean>((resolve) => (resolveUpdate = resolve)),
    );
    const onStop = vi.fn();
    const session = new TaskHeartbeatSession(update, onStop);
    await vi.advanceTimersByTimeAsync(TASK_HEARTBEAT_INTERVAL_MS);

    const stopping = session.stop();
    expect(onStop).not.toHaveBeenCalled();
    resolveUpdate(true);
    await stopping;
    await vi.advanceTimersByTimeAsync(TASK_HEARTBEAT_INTERVAL_MS * 2);

    expect(update).toHaveBeenCalledOnce();
    expect(onStop).toHaveBeenCalledOnce();
  });

  it('does not overlap heartbeat writes', async () => {
    let resolveUpdate!: (value: boolean) => void;
    let calls = 0;
    const update = vi.fn(() => {
      calls += 1;
      return calls === 1
        ? new Promise<boolean>((resolve) => (resolveUpdate = resolve))
        : Promise.resolve(true);
    });
    const session = new TaskHeartbeatSession(update, vi.fn());

    vi.advanceTimersByTime(TASK_HEARTBEAT_INTERVAL_MS);
    vi.advanceTimersByTime(TASK_HEARTBEAT_INTERVAL_MS * 3);
    expect(update).toHaveBeenCalledOnce();

    resolveUpdate(true);
    await Promise.resolve();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(TASK_HEARTBEAT_INTERVAL_MS);
    expect(update).toHaveBeenCalledTimes(2);
    await session.stop();
  });

  it('records database heartbeat failures for the processor to handle', async () => {
    const failure = new Error('database unavailable');
    const session = new TaskHeartbeatSession(
      vi.fn().mockRejectedValue(failure),
      vi.fn(),
    );

    await vi.advanceTimersByTimeAsync(TASK_HEARTBEAT_INTERVAL_MS);
    expect(session.failure).toBe(failure);
    await session.stop();
  });
});

describe('TaskHeartbeatService', () => {
  it('stops all active sessions during worker shutdown', async () => {
    vi.useFakeTimers();
    const taskExecutions = { renewLease: vi.fn().mockResolvedValue(true) };
    const service = new TaskHeartbeatService(taskExecutions as never);
    service.start(
      'task-id',
      {
        id: 'attempt-id',
        attemptNumber: 1,
        leaseToken: '11111111-1111-4111-8111-111111111111',
        fencingToken: 1n,
      },
      'worker-id',
    );

    await service.onApplicationShutdown();
    await vi.advanceTimersByTimeAsync(TASK_HEARTBEAT_INTERVAL_MS * 2);
    expect(taskExecutions.renewLease).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it('uses the configured renewal interval and renews with the attempt ownership credentials', async () => {
    vi.useFakeTimers();
    const taskExecutions = { renewLease: vi.fn().mockResolvedValue(true) };
    const config = {
      get: (key: string, fallback: number) =>
        key === 'WORKER_HEARTBEAT_INTERVAL_MS' ? 4_000 : fallback,
    };
    const service = new TaskHeartbeatService(
      taskExecutions as never,
      config as never,
    );
    const attempt = {
      id: 'attempt-id',
      attemptNumber: 1,
      leaseToken: '11111111-1111-4111-8111-111111111111',
      fencingToken: 2n,
    };
    service.start('task-id', attempt, 'worker-id');

    await vi.advanceTimersByTimeAsync(3_999);
    expect(taskExecutions.renewLease).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(taskExecutions.renewLease).toHaveBeenCalledWith(
      'task-id',
      attempt,
      'worker-id',
    );
    await service.onApplicationShutdown();
    vi.useRealTimers();
  });
});

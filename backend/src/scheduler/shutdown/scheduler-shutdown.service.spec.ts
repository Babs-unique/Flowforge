import type { ConfigService } from '@nestjs/config';
import {
  enableSchedulerShutdownHooks,
  SchedulerShutdownService,
} from './scheduler-shutdown.service.js';

describe('enableSchedulerShutdownHooks', () => {
  it('registers SIGTERM and SIGINT with NestJS lifecycle shutdown', () => {
    const app = { enableShutdownHooks: vi.fn() };

    enableSchedulerShutdownHooks(app as never);

    expect(app.enableShutdownHooks).toHaveBeenCalledWith(['SIGTERM', 'SIGINT']);
  });
});

describe('SchedulerShutdownService', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function createService(
    gracePeriodMs = 30_000,
    stopImplementations: {
      schedulerLoop?: () => Promise<void>;
      outboxPublisher?: () => Promise<void>;
    } = {},
  ) {
    const config = {
      getOrThrow: vi.fn().mockReturnValue(gracePeriodMs),
    };
    const schedulerLoop = {
      stop: vi.fn(
        stopImplementations.schedulerLoop ??
          vi.fn().mockResolvedValue(undefined),
      ),
    };
    const outboxPublisher = {
      stop: vi.fn(
        stopImplementations.outboxPublisher ??
          vi.fn().mockResolvedValue(undefined),
      ),
    };
    const service = new SchedulerShutdownService(
      config as unknown as ConfigService,
      schedulerLoop as never,
      outboxPublisher as never,
    );
    return { service, schedulerLoop, outboxPublisher };
  }

  it('stops both loops once and clears the bounded grace period after shutdown', async () => {
    const { service, schedulerLoop, outboxPublisher } = createService(2_000);
    const exit = vi
      .spyOn(process, 'exit')
      .mockImplementation((() => undefined) as never);

    await service.onModuleDestroy();
    await service.onModuleDestroy();
    expect(schedulerLoop.stop).toHaveBeenCalledTimes(1);
    expect(outboxPublisher.stop).toHaveBeenCalledTimes(1);

    service.onApplicationShutdown();
    vi.advanceTimersByTime(2_000);
    expect(exit).not.toHaveBeenCalled();
    exit.mockRestore();
  });

  it('forces a nonzero process exit when loop draining exceeds the grace period', () => {
    let releaseStop!: () => void;
    const pendingStop = () =>
      new Promise<void>((resolve) => {
        releaseStop = resolve;
      });
    const { service } = createService(1_000, {
      schedulerLoop: pendingStop,
    });
    const exit = vi
      .spyOn(process, 'exit')
      .mockImplementation((() => undefined) as never);

    void service.onModuleDestroy();
    vi.advanceTimersByTime(999);
    expect(exit).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(exit).toHaveBeenCalledWith(1);
    exit.mockRestore();
    releaseStop();
  });
});

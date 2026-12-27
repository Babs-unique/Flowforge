import type { ConfigService } from '@nestjs/config';
import {
  enableWorkerShutdownHooks,
  WorkerShutdownService,
} from './worker-shutdown.service.js';

describe('enableWorkerShutdownHooks', () => {
  it('registers SIGTERM and SIGINT with NestJS lifecycle shutdown', () => {
    const app = { enableShutdownHooks: vi.fn() };

    enableWorkerShutdownHooks(app as never);

    expect(app.enableShutdownHooks).toHaveBeenCalledWith(['SIGTERM', 'SIGINT']);
  });
});

describe('WorkerShutdownService', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function createService(gracePeriodMs = 30_000) {
    const config = {
      getOrThrow: vi.fn().mockReturnValue(gracePeriodMs),
    };
    return new WorkerShutdownService(config as unknown as ConfigService);
  }

  it('starts one bounded grace period and clears it after Nest finishes closing', () => {
    const service = createService(2_000);
    const exit = vi
      .spyOn(process, 'exit')
      .mockImplementation((() => undefined) as never);

    service.onModuleDestroy();
    service.onModuleDestroy();
    vi.advanceTimersByTime(1_999);
    expect(exit).not.toHaveBeenCalled();

    service.onApplicationShutdown();
    vi.advanceTimersByTime(2);
    expect(exit).not.toHaveBeenCalled();
    exit.mockRestore();
  });

  it('forces a nonzero process exit when graceful drain exceeds its grace period', () => {
    const service = createService(1_000);
    const exit = vi
      .spyOn(process, 'exit')
      .mockImplementation((() => undefined) as never);

    service.onModuleDestroy();
    vi.advanceTimersByTime(1_000);

    expect(exit).toHaveBeenCalledWith(1);
    exit.mockRestore();
  });
});

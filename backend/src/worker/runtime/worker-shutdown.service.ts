import {
  Injectable,
  Logger,
  OnApplicationShutdown,
  OnModuleDestroy,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { INestApplicationContext } from '@nestjs/common';
import { HealthService } from '../../observability/health/health.service.js';

export const WORKER_SHUTDOWN_SIGNALS = ['SIGTERM', 'SIGINT'] as const;

export function enableWorkerShutdownHooks(
  app: Pick<INestApplicationContext, 'enableShutdownHooks'>,
): void {
  app.enableShutdownHooks([...WORKER_SHUTDOWN_SIGNALS]);
}

@Injectable()
export class WorkerShutdownService
  implements OnModuleDestroy, OnApplicationShutdown
{
  private readonly logger = new Logger(WorkerShutdownService.name);
  private readonly gracePeriodMs: number;
  private shutdownStarted = false;
  private timeout: ReturnType<typeof setTimeout> | undefined;

  constructor(
    config: ConfigService,
    @Optional() private readonly health?: HealthService,
  ) {
    this.gracePeriodMs = config.getOrThrow<number>(
      'WORKER_SHUTDOWN_GRACE_PERIOD_MS',
    );
  }

  onModuleDestroy(): void {
    if (this.shutdownStarted) return;
    this.shutdownStarted = true;
    this.health?.markShuttingDown();
    this.logger.log(
      `Worker is draining active jobs (grace period: ${this.gracePeriodMs}ms)`,
    );
    // Nest BullMQ closes the worker in this phase and waits for active jobs;
    // this timer bounds that drain without force-marking an unfinished task.
    this.timeout = setTimeout(() => {
      this.logger.error(
        `Worker shutdown exceeded its ${this.gracePeriodMs}ms grace period`,
      );
      process.exit(1);
    }, this.gracePeriodMs);
  }

  onApplicationShutdown(): void {
    if (this.timeout) clearTimeout(this.timeout);
    this.timeout = undefined;
    this.logger.log('Worker shutdown completed within the grace period');
  }
}

import {
  Injectable,
  Logger,
  OnApplicationShutdown,
  OnModuleDestroy,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { INestApplicationContext } from '@nestjs/common';
import { SchedulerLoopService } from '../engine/scheduler-loop.service.js';
import { OutboxPublisherService } from '../outbox/outbox-publisher.service.js';
import { HealthService } from '../../observability/health/health.service.js';

export const SCHEDULER_SHUTDOWN_SIGNALS = ['SIGTERM', 'SIGINT'] as const;

export function enableSchedulerShutdownHooks(
  app: Pick<INestApplicationContext, 'enableShutdownHooks'>,
): void {
  app.enableShutdownHooks([...SCHEDULER_SHUTDOWN_SIGNALS]);
}

@Injectable()
export class SchedulerShutdownService
  implements OnModuleDestroy, OnApplicationShutdown
{
  private readonly logger = new Logger(SchedulerShutdownService.name);
  private readonly gracePeriodMs: number;
  private shutdownStarted = false;
  private timeout: ReturnType<typeof setTimeout> | undefined;

  constructor(
    config: ConfigService,
    private readonly schedulerLoop: SchedulerLoopService,
    private readonly outboxPublisher: OutboxPublisherService,
    @Optional() private readonly health?: HealthService,
  ) {
    this.gracePeriodMs = config.getOrThrow<number>(
      'SCHEDULER_SHUTDOWN_GRACE_PERIOD_MS',
    );
  }

  async onModuleDestroy(): Promise<void> {
    if (this.shutdownStarted) return;
    this.shutdownStarted = true;
    this.health?.markShuttingDown();
    this.logger.log(
      `Scheduler is draining in-flight cycles (grace period: ${this.gracePeriodMs}ms)`,
    );
    this.timeout = setTimeout(() => {
      this.logger.error(
        `Scheduler shutdown exceeded its ${this.gracePeriodMs}ms grace period`,
      );
      process.exit(1);
    }, this.gracePeriodMs);
    try {
      await Promise.all([
        this.schedulerLoop.stop(),
        this.outboxPublisher.stop(),
      ]);
    } finally {
      if (this.timeout) clearTimeout(this.timeout);
      this.timeout = undefined;
    }
  }

  onApplicationShutdown(): void {
    if (this.timeout) clearTimeout(this.timeout);
    this.timeout = undefined;
    this.logger.log('Scheduler shutdown completed within the grace period');
  }
}

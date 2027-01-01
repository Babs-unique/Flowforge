import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { BullModule } from '@nestjs/bullmq';
import { ScheduleModule } from '@nestjs/schedule';
import { createBullMqOptions } from '../config/queue/bullmq.config.js';
import { validateSchedulerEnvironment } from '../config/env/env.validation.js';
import { SchedulerService } from './engine/scheduler.service.js';
import { SchedulerLoopService } from './engine/scheduler-loop.service.js';
import { OutboxPublisherService } from './outbox/outbox-publisher.service.js';
import { SchedulerShutdownService } from './shutdown/scheduler-shutdown.service.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { DependencyModule } from '../dependency/dependency.module.js';
import { TASK_EXECUTION_QUEUE } from './constants/scheduler.constants.js';
import { ObservabilityModule } from '../observability/core/observability.module.js';

// Standalone scheduler composition root: it owns its database/Redis wiring and
// cron registration, and intentionally imports no API modules. The API only
// writes outbox rows; only this process runs the scheduler loops.
@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      validate: validateSchedulerEnvironment,
    }),
    ScheduleModule.forRoot(),
    BullModule.forRootAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: createBullMqOptions,
    }),
    PrismaModule,
    ObservabilityModule.forRoot('scheduler'),
    DependencyModule,
    BullModule.registerQueue({ name: TASK_EXECUTION_QUEUE }),
  ],
  providers: [
    SchedulerService,
    SchedulerLoopService,
    OutboxPublisherService,
    SchedulerShutdownService,
  ],
  exports: [SchedulerService],
})
export class SchedulerModule {}

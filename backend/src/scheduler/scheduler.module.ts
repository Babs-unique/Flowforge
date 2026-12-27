import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { BullModule } from '@nestjs/bullmq';
import { SchedulerService } from './scheduler.service.js';
import { SchedulerLoopService } from './scheduler-loop.service.js';
import { OutboxPublisherService } from './outbox-publisher.service.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { TASK_EXECUTION_QUEUE } from './scheduler.constants.js';

// Scheduler services advance workflow state and publish outbox messages; they
// never execute task handlers.
@Module({
  imports: [
    ConfigModule,
    PrismaModule,
    BullModule.registerQueue({ name: TASK_EXECUTION_QUEUE }),
  ],
  providers: [SchedulerService, SchedulerLoopService, OutboxPublisherService],
  exports: [SchedulerService],
})
export class SchedulerModule {}

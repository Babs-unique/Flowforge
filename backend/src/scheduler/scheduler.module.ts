import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { BullModule } from '@nestjs/bullmq';
import { SchedulerService } from './scheduler.service.js';
import { SchedulerLoopService } from './scheduler-loop.service.js';
import { OutboxPublisherService } from './outbox-publisher.service.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { TASK_EXECUTION_QUEUE } from './scheduler.constants.js';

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

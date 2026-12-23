import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { SchedulerService } from './scheduler.service.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { TASK_EXECUTION_QUEUE } from './scheduler.constants.js';

@Module({
  imports: [
    PrismaModule,
    BullModule.registerQueue({ name: TASK_EXECUTION_QUEUE }),
  ],
  providers: [SchedulerService],
  exports: [SchedulerService],
})
export class SchedulerModule {}

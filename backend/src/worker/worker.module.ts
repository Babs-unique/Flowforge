import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { BullModule } from '@nestjs/bullmq';
import { createBullMqOptions } from '../config/bullmq.config.js';
import { validateWorkerEnvironment } from '../config/env.validation.js';
import { TASK_EXECUTION_QUEUE } from '../scheduler/scheduler.constants.js';
import { WorkerProcessor } from './worker.processor.js';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      validate: validateWorkerEnvironment,
    }),
    BullModule.forRootAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: createBullMqOptions,
    }),
    BullModule.registerQueue({ name: TASK_EXECUTION_QUEUE }),
  ],
  providers: [WorkerProcessor],
})
export class WorkerModule {}

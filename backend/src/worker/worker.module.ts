import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { BullModule } from '@nestjs/bullmq';
import { createBullMqOptions } from '../config/bullmq.config.js';
import { validateWorkerEnvironment } from '../config/env.validation.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { TASK_EXECUTION_QUEUE } from '../scheduler/scheduler.constants.js';
import { ExampleTaskHandler } from './example-task.handler.js';
import { TaskHandlerRegistry } from './task-handler-registry.service.js';
import { TaskExecutionService } from './task-execution.service.js';
import { TaskHeartbeatService } from './task-heartbeat.service.js';
import { WorkerProcessor } from './worker.processor.js';
import { WorkerIdentityService } from './worker-identity.service.js';
import { WorkerShutdownService } from './worker-shutdown.service.js';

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
    PrismaModule,
  ],
  providers: [
    WorkerProcessor,
    TaskExecutionService,
    TaskHeartbeatService,
    WorkerIdentityService,
    WorkerShutdownService,
    ExampleTaskHandler,
    {
      provide: TaskHandlerRegistry,
      inject: [ExampleTaskHandler],
      useFactory: (exampleHandler: ExampleTaskHandler) => {
        const registry = new TaskHandlerRegistry();
        registry.register(exampleHandler);
        return registry;
      },
    },
  ],
  exports: [TaskHandlerRegistry],
})
export class WorkerModule {}

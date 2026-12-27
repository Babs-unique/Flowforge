import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { createObserveModule } from '@nestjs/observe';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { BullModule } from '@nestjs/bullmq';
import { ScheduleModule } from '@nestjs/schedule';
import { AppController } from './app.controller.js';
import { AppService } from './app.service.js';
import { AuthModule } from './auth/auth.module.js';
import { TrustedOriginGuard } from './auth/guards/trusted-origin.guard.js';
import { validateEnvironment } from './config/env.validation.js';
import { createBullMqOptions } from './config/bullmq.config.js';
import { PrismaModule } from './prisma/prisma.module.js';
import { OrganizationsModule } from './organizations/organizations.module.js';
import { TasksModule } from './tasks/tasks.module.js';
import { WorkflowsModule } from './workflows/workflows.module.js';
import { GraphModule } from './graph/graph.module.js';
import { ExecutionsModule } from './executions/executions.module.js';
import { SchedulerModule } from './scheduler/scheduler.module.js';
import { DependencyModule } from './dependency/dependency.module.js';

export const { ObserveModule, ObserveInstrument } = createObserveModule();

// This module is the API composition root: shared infrastructure is configured
// once here, while each domain module owns its routes and services.
@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      validate: validateEnvironment,
    }),
    ThrottlerModule.forRoot([{ ttl: 60_000, limit: 100 }]),
    ScheduleModule.forRoot(),
    BullModule.forRootAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: createBullMqOptions,
    }),
    ObserveModule.forRootAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService) => {
        const appKey = config.get<string>('OBSERVE_APP_KEY') ?? '';
        const appSecret = config.get<string>('OBSERVE_APP_SECRET') ?? '';

        return {
          enabled:
            config.getOrThrow<string>('NODE_ENV') === 'production' &&
            Boolean(appKey && appSecret),
          appKey,
          appSecret,
          serviceId: 'flowforge',
        };
      },
    }),
    PrismaModule,
    AuthModule,
    OrganizationsModule,
    WorkflowsModule,
    TasksModule,
    ExecutionsModule,
    GraphModule,
    SchedulerModule,
    DependencyModule,
  ],
  controllers: [AppController],
  providers: [
    AppService,
    {
      provide: APP_GUARD,
      useClass: ThrottlerGuard,
    },
    {
      provide: APP_GUARD,
      useClass: TrustedOriginGuard,
    },
  ],
})
export class AppModule {}

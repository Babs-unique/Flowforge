import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { AuthModule } from '../auth/auth.module.js';
import { OrganizationsModule } from '../organizations/organizations.module.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { TaskDependenciesController } from './task-dependencies.controller.js';
import { TasksController } from './tasks.controller.js';
import { TasksService } from './tasks.service.js';

// TaskModule owns versioned task definitions and dependency mutations; it does
// not execute task handlers.
@Module({
  imports: [
    JwtModule.register({}),
    AuthModule,
    OrganizationsModule,
    PrismaModule,
  ],
  controllers: [TasksController, TaskDependenciesController],
  providers: [TasksService],
})
export class TasksModule {}

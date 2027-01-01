import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { AuthModule } from '../auth/auth.module.js';
import { OrganizationsModule } from '../organizations/organizations.module.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { DependencyModule } from '../dependency/dependency.module.js';
import { ExecutionsController } from './controllers/executions.controller.js';
import { ExecutionsService } from './services/executions.service.js';

// Execution requests snapshot the latest published version and commit an
// outbox event for the scheduler in the same database transaction.
@Module({
  imports: [
    JwtModule.register({}),
    AuthModule,
    OrganizationsModule,
    PrismaModule,
    DependencyModule,
  ],
  controllers: [ExecutionsController],
  providers: [ExecutionsService],
})
export class ExecutionsModule {}

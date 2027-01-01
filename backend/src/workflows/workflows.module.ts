import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { AuthModule } from '../auth/auth.module.js';
import { GraphModule } from '../graph/graph.module.js';
import { OrganizationsModule } from '../organizations/organizations.module.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { WorkflowsController } from './controllers/workflows.controller.js';
import { WorkflowsService } from './services/workflows.service.js';

// Workflow routes manage metadata and version lifecycle; task definitions live
// in TasksModule and are serialized through the same version locks.
@Module({
  imports: [
    JwtModule.register({}),
    AuthModule,
    GraphModule,
    OrganizationsModule,
    PrismaModule,
  ],
  controllers: [WorkflowsController],
  providers: [WorkflowsService],
})
export class WorkflowsModule {}

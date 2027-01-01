import { Module } from '@nestjs/common';
import { GraphService } from './services/graph.service.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { WorkflowGraphService } from './services/workflowGraph.service.js';

// Graph services build and validate the DAG used by publication and scheduling.
@Module({
  imports: [PrismaModule],
  providers: [GraphService, WorkflowGraphService],
  exports: [GraphService, WorkflowGraphService],
})
export class GraphModule {}

import { Injectable, UnprocessableEntityException } from '@nestjs/common';
import { PrismaService } from '../../prisma/services/prisma.service.js';
import type { Graph } from '../interfaces/graph.interface.js';
import { GraphService } from './graph.service.js';

@Injectable()
export class WorkflowGraphService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly graphService: GraphService,
  ) {}

  async buildGraph(workflowVersionId: string): Promise<Graph> {
    // Sort both inputs so validation and any cycle report are deterministic
    // regardless of the order PostgreSQL returns rows.
    const [taskDefinitions, dependencies] = await Promise.all([
      this.prisma.taskDefinition.findMany({
        where: { workflowVersionId },
        orderBy: { taskKey: 'asc' },
        select: { id: true, taskKey: true },
      }),
      this.prisma.taskDependency.findMany({
        where: { workflowVersionId },
        orderBy: [{ predecessorTaskId: 'asc' }, { dependentTaskId: 'asc' }],
        select: { predecessorTaskId: true, dependentTaskId: true },
      }),
    ]);

    const graph = this.graphService.buildGraph(taskDefinitions, dependencies);
    if (this.graphService.hasCycle(graph)) {
      throw new UnprocessableEntityException(
        'Workflow version dependencies contain a cycle.',
      );
    }

    return graph;
  }
}

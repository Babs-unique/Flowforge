import { UnprocessableEntityException } from '@nestjs/common';
import type { PrismaService } from '../../prisma/services/prisma.service.js';
import { GraphService } from './graph.service.js';
import { WorkflowGraphService } from './workflowGraph.service.js';

describe('WorkflowGraphService', () => {
  it('loads one version’s tasks and dependencies, then passes them to the graph builder', async () => {
    // Return task definitions and dependencies belonging to the requested version.
    const prisma = {
      taskDefinition: {
        findMany: vi.fn().mockResolvedValue([
          { id: 'uuid-002', taskKey: 'check-inventory' },
          { id: 'uuid-001', taskKey: 'validate-order' },
        ]),
      },
      taskDependency: {
        findMany: vi.fn().mockResolvedValue([
          { predecessorTaskId: 'uuid-001', dependentTaskId: 'uuid-002' },
        ]),
      },
    };
    const graphService = new GraphService();

    // Create the service with mocked database access and the real pure builder.
    const workflowGraphService = new WorkflowGraphService(
      prisma as unknown as PrismaService,
      graphService,
    );

    // Build a graph for the requested workflow version.
    const graph = await workflowGraphService.buildGraph('version-123');

    // Confirm both database queries are scoped and select only graph inputs.
    expect(prisma.taskDefinition.findMany).toHaveBeenCalledWith({
      where: { workflowVersionId: 'version-123' },
      orderBy: { taskKey: 'asc' },
      select: { id: true, taskKey: true },
    });
    expect(prisma.taskDependency.findMany).toHaveBeenCalledWith({
      where: { workflowVersionId: 'version-123' },
      orderBy: [{ predecessorTaskId: 'asc' }, { dependentTaskId: 'asc' }],
      select: { predecessorTaskId: true, dependentTaskId: true },
    });

    // Confirm returned graph uses task keys, not database IDs, as graph nodes.
    expect([...graph.adjacencyList]).toEqual([
      ['check-inventory', new Set()],
      ['validate-order', new Set(['check-inventory'])],
    ]);
    expect(graphService.hasCycle(graph)).toBe(false);
  });

  it('rejects a workflow version whose dependencies contain a cycle', async () => {
    // Return tasks with dependencies that form a directed cycle.
    const prisma = {
      taskDefinition: {
        findMany: vi.fn().mockResolvedValue([
          { id: 'uuid-001', taskKey: 'validate-order' },
          { id: 'uuid-002', taskKey: 'check-inventory' },
        ]),
      },
      taskDependency: {
        findMany: vi.fn().mockResolvedValue([
          { predecessorTaskId: 'uuid-001', dependentTaskId: 'uuid-002' },
          { predecessorTaskId: 'uuid-002', dependentTaskId: 'uuid-001' },
        ]),
      },
    };
    const workflowGraphService = new WorkflowGraphService(
      prisma as unknown as PrismaService,
      new GraphService(),
    );

    // Build once, then verify the same rejection has the expected type and message.
    const buildPromise = workflowGraphService.buildGraph('version-with-cycle');
    await expect(buildPromise).rejects.toBeInstanceOf(
      UnprocessableEntityException,
    );
    await expect(buildPromise).rejects.toThrow(
      'Workflow version dependencies contain a cycle.',
    );
  });
});

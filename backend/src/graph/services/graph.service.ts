import { Injectable } from '@nestjs/common';
import type {
  Graph,
  GraphTaskDefinition,
  GraphTaskDependency,
  TaskKey,
} from '../interfaces/graph.interface.js';

export class GraphValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GraphValidationError';
  }
}

@Injectable()
export class GraphService {
   private getKahnOrder(graph: Graph): TaskKey[] {
    const indegree = new Map<TaskKey, number>();

    for (const taskKey of graph.adjacencyList.keys()) {
      indegree.set(taskKey, 0);
    }
    for (const neighbors of graph.adjacencyList.values()) {
      for (const neighbor of neighbors) {
        indegree.set(neighbor, (indegree.get(neighbor) || 0) + 1);
      }
    }

    const queue: TaskKey[] = [];
    for (const [taskKey, degree] of indegree) {
      if (degree === 0) {
        queue.push(taskKey);
      }
    }

    let head = 0;
    const order: TaskKey[] = [];

    while (head < queue.length) {
      const current = queue[head];
      head++;
      order.push(current);

      for (const neighbor of graph.adjacencyList.get(current) || []) {
        indegree.set(neighbor, indegree.get(neighbor)! - 1);
        if (indegree.get(neighbor) === 0) {
          queue.push(neighbor);
        }
      }
    }

    return order;
  }
  createGraph(): Graph {
    return { adjacencyList: new Map<TaskKey, Set<TaskKey>>() };
  }

  private validateTaskKey(taskKey: TaskKey): void {
    if (taskKey === null || taskKey === undefined) {
      throw new GraphValidationError('Task key cannot be null or undefined.');
    }
    if (typeof taskKey !== 'string') {
      throw new GraphValidationError('Task key must be a string.');
    }
    if (taskKey.trim() === '') {
      throw new GraphValidationError(
        'Task key cannot be empty or whitespace.',
      );
    }
  }

  buildGraph(
    taskDefinitions: GraphTaskDefinition[],
    dependencies: GraphTaskDependency[],
  ): Graph {
    const graph = this.createGraph();
    const taskKeysById = new Map<string, TaskKey>();

    for (const taskDefinition of taskDefinitions) {
      if(taskDefinition.id === null || taskDefinition.id === undefined) {
        throw new GraphValidationError(
          'Task definition ID cannot be null or undefined.',
        );
      }
      if (taskDefinition.taskKey === null || taskDefinition.taskKey === undefined) {
        throw new GraphValidationError(
          `Task definition with ID "${taskDefinition.id}" has a null or undefined task key.`,
        );
      }
      if (typeof taskDefinition.id !== 'string' || taskDefinition.id.trim() === '') {
        throw new GraphValidationError(
          `Task definition with ID "${taskDefinition.id}" has an invalid ID.`,
        );
      }
      if (typeof taskDefinition.taskKey !== 'string' || taskDefinition.taskKey.trim() === '') {
        throw new GraphValidationError(
          `Task definition with ID "${taskDefinition.id}" has an invalid task key.`,
        );
      }
      if (taskKeysById.has(taskDefinition.id)) {
        throw new GraphValidationError(
          `Duplicate task definition ID: "${taskDefinition.id}".`,
        );
      }

      this.addNode(graph, taskDefinition.taskKey);
      taskKeysById.set(taskDefinition.id, taskDefinition.taskKey);
    }

    for (const dependency of dependencies) {
      if (dependency.predecessorTaskId === null || dependency.predecessorTaskId === undefined) {
        throw new GraphValidationError(
          'Dependency predecessor task ID cannot be null or undefined.',
        );
      }
      if (dependency.dependentTaskId === null || dependency.dependentTaskId === undefined) {
        throw new GraphValidationError(
          'Dependency dependent task ID cannot be null or undefined.',
        );
      }
      const predecessorTaskKey = taskKeysById.get(
        dependency.predecessorTaskId,
      );
      if (predecessorTaskKey === undefined) {
        throw new GraphValidationError(
          `Dependency references unknown predecessor task ID: "${dependency.predecessorTaskId}".`,
        );
      }

      const dependentTaskKey = taskKeysById.get(dependency.dependentTaskId);
      if (dependentTaskKey === undefined) {
        throw new GraphValidationError(
          `Dependency references unknown dependent task ID: "${dependency.dependentTaskId}".`,
        );
      }

      this.addEdge(graph, predecessorTaskKey, dependentTaskKey);
    }

    return graph;
  }

  addNode(graph: Graph, taskKey: TaskKey): void {
    this.validateTaskKey(taskKey);

    if (graph.adjacencyList.has(taskKey)) {
      throw new GraphValidationError(
        `Duplicate node: Task "${taskKey}" already exists.`,
      );
    }

    graph.adjacencyList.set(taskKey, new Set<TaskKey>());
  }

  addEdge(graph: Graph, from: TaskKey, to: TaskKey): void {
    this.validateTaskKey(from);
    this.validateTaskKey(to);

    if (!graph.adjacencyList.has(from)) {
      throw new GraphValidationError(`Source node "${from}" does not exist.`);
    }
    if (!graph.adjacencyList.has(to)) {
      throw new GraphValidationError(`Target node "${to}" does not exist.`);
    }

    const neighbors = graph.adjacencyList.get(from)!;
    if (neighbors.has(to)) {
      throw new GraphValidationError(
        `Duplicate edge: Connection from "${from}" to "${to}" already exists.`,
      );
    }

    neighbors.add(to);
  }

  getNeighbors(graph: Graph, taskKey: TaskKey): Set<TaskKey> | undefined {
    this.validateTaskKey(taskKey);
    const neighbors = graph.adjacencyList.get(taskKey);
    return neighbors ? new Set(neighbors) : undefined;
  }

  hasNode(graph: Graph, taskKey: TaskKey): boolean {
    this.validateTaskKey(taskKey);
    return graph.adjacencyList.has(taskKey);
  }

  getGraph(graph: Graph): Graph {
    const graphCopy: Graph = { adjacencyList: new Map<TaskKey, Set<TaskKey>>() };
    for (const [key, neighbors] of graph.adjacencyList) {
      graphCopy.adjacencyList.set(key, new Set(neighbors));
    }
    return graphCopy;
  }

  getGraphDirect(graph: Graph): Graph {
    return graph;
  }

  getTaskKeys(graph: Graph): Set<TaskKey> {
    return new Set(graph.adjacencyList.keys());
  }

  hasCycle(graph: Graph): boolean {
    return this.getKahnOrder(graph).length !== graph.adjacencyList.size;
  }

  topologicalSort(graph: Graph): TaskKey[] {
    const order = this.getKahnOrder(graph);
    if (order.length !== graph.adjacencyList.size) {
      throw new Error('Cannot compute a topological ordering: graph contains a cycle.');
    }

    return order;
  }
}

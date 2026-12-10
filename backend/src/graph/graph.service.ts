import { Injectable } from '@nestjs/common';
import type { Graph, TaskKey } from './interfaces/graph.interface.js';

@Injectable()
export class GraphService {
  createGraph(): Graph {
    return { adjacencyList: new Map<TaskKey, Set<TaskKey>>() };
  }

  private validateTaskKey(taskKey: TaskKey): void {
    if (taskKey === null || taskKey === undefined) {
      throw new Error('Task key cannot be null or undefined.');
    }
    if (typeof taskKey !== 'string') {
      throw new Error('Task key must be a string.');
    }
    if (taskKey.trim() === '') {
      throw new Error('Task key cannot be empty or whitespace.');
    }
  }

  addNode(graph: Graph, taskKey: TaskKey): void {
    this.validateTaskKey(taskKey);

    if (graph.adjacencyList.has(taskKey)) {
      throw new Error(`Duplicate node: Task "${taskKey}" already exists.`);
    }

    graph.adjacencyList.set(taskKey, new Set<TaskKey>());
  }

  addEdge(graph: Graph, from: TaskKey, to: TaskKey): void {
    this.validateTaskKey(from);
    this.validateTaskKey(to);

    if (!graph.adjacencyList.has(from)) {
      throw new Error(`Source node "${from}" does not exist.`);
    }
    if (!graph.adjacencyList.has(to)) {
      throw new Error(`Target node "${to}" does not exist.`);
    }

    const neighbors = graph.adjacencyList.get(from)!;
    if (neighbors.has(to)) {
      throw new Error(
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
}

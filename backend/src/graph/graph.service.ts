import { Injectable } from '@nestjs/common';
import { TaskKey, Graph } from './interfaces/graph.interface.js';

@Injectable()
export class GraphService {
    private graph: Graph;
    // private taskKeys: Set<TaskKey>;

    constructor() {
        this.graph = { adjacencyList: new Map<TaskKey, Set<TaskKey>>() };
        // this.taskKeys = new Set<TaskKey>();
    }

    // Helper to reject invalid or empty task keys
    private validateTaskKey(taskKey: TaskKey): void {
        if (taskKey === null || taskKey === undefined) {
            throw new Error('Task key cannot be null or undefined.');
        }
        if (typeof taskKey !== 'string') {
            throw new Error('Task key must be a string.');
        }
        if (typeof taskKey === 'string' && taskKey.trim() === '') {
            throw new Error('Task key cannot be empty or whitespace.');
        }
    }

    addNode(taskKey: TaskKey): void {
        // Validate key
        this.validateTaskKey(taskKey);

        // Reject duplicate nodes
        if (this.graph.adjacencyList.has(taskKey)) {
            throw new Error(`Duplicate node: Task "${taskKey}" already exists.`);
        }

        // Rule 5: Empty Set allows zero outgoing edges
        this.graph.adjacencyList.set(taskKey, new Set<TaskKey>());
        // this.taskKeys.add(taskKey);
    }

    addEdge(from: TaskKey, to: TaskKey): void {
        // Validate both keys
        this.validateTaskKey(from);
        this.validateTaskKey(to);

        // Reject edges referencing nonexistent nodes
        if (!this.graph.adjacencyList.has(from)) {
            throw new Error(`Source node "${from}" does not exist.`);
        }
        if (!this.graph.adjacencyList.has(to)) {
            throw new Error(`Target node "${to}" does not exist.`);
        }

        const neighbors = this.graph.adjacencyList.get(from)!;

        // Reject duplicate edges
        if (neighbors.has(to)) {
            throw new Error(`Duplicate edge: Connection from "${from}" to "${to}" already exists.`);
        }

        // Rule 4: Preserves direction (from -> to only)
        neighbors.add(to);
    }

    getNeighbors(taskKey: TaskKey): Set<TaskKey> | undefined {
        this.validateTaskKey(taskKey);
        const neighbors = this.graph.adjacencyList.get(taskKey);
        return neighbors ? new Set(neighbors) : undefined;
    }

    hasNode(taskKey: TaskKey): boolean {
        this.validateTaskKey(taskKey);
        return this.graph.adjacencyList.has(taskKey);
    }

    getGraph(): Graph {
        const graphCopy: Graph = { adjacencyList: new Map<TaskKey, Set<TaskKey>>() };
        for (const [key, neighbors] of this.graph.adjacencyList.entries()) {
            graphCopy.adjacencyList.set(key, new Set(neighbors));
        }
        return graphCopy;
    }

    getGraphDirect(): Graph {       
        return this.graph;
    }

    getTaskKeys(): Set<TaskKey> {
        // return this.taskKeys;
        return new Set<TaskKey>(this.graph.adjacencyList.keys());
    }
}

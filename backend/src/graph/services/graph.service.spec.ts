import { Test, TestingModule } from '@nestjs/testing';
import type { Graph } from '../interfaces/graph.interface.js';
import { GraphService } from './graph.service.js';

describe('GraphService', () => {
  let service: GraphService;
  let graph: Graph;

  beforeEach(async () => {
    // Build a fresh Nest testing module for each test.
    const module: TestingModule = await Test.createTestingModule({
      providers: [GraphService],
    }).compile();

    // Resolve the singleton service and create isolated graph data for this test.
    service = module.get<GraphService>(GraphService);
    graph = service.createGraph();
  });

  it('creates an empty graph', () => {
    // Read the new graph's adjacency list and task keys.
    const taskKeys = service.getTaskKeys(graph);

    // Confirm the new graph starts without nodes or task keys.
    expect(graph.adjacencyList.size).toBe(0);
    expect(taskKeys.size).toBe(0);
  });

  it('builds a fresh graph from task definitions and dependency IDs', () => {
    // Provide database-shaped task definitions and dependencies using record IDs.
    const taskDefinitions = [
      { id: 'uuid-001', taskKey: 'validate-order' },
      { id: 'uuid-002', taskKey: 'check-inventory' },
      { id: 'uuid-003', taskKey: 'process-payment' },
    ];
    const dependencies = [
      { predecessorTaskId: 'uuid-001', dependentTaskId: 'uuid-002' },
      { predecessorTaskId: 'uuid-002', dependentTaskId: 'uuid-003' },
    ];

    // Build the graph, resolving each dependency record ID to its task key.
    const builtGraph = service.buildGraph(taskDefinitions, dependencies);

    // Confirm nodes use readable task keys and edges follow dependency direction.
    expect([...builtGraph.adjacencyList]).toEqual([
      ['validate-order', new Set(['check-inventory'])],
      ['check-inventory', new Set(['process-payment'])],
      ['process-payment', new Set()],
    ]);

    // Confirm each invocation returns a graph independent from the test graph.
    expect(builtGraph).not.toBe(graph);
    expect(graph.adjacencyList.size).toBe(0);
  });

  it('returns a separate graph for each build invocation', () => {
    // Build two graphs from different task data through the same service instance.
    const firstGraph = service.buildGraph(
      [{ id: 'uuid-001', taskKey: 'first-task' }],
      [],
    );
    const secondGraph = service.buildGraph(
      [{ id: 'uuid-002', taskKey: 'second-task' }],
      [],
    );

    // Confirm task nodes are not shared between build results.
    expect(service.getTaskKeys(firstGraph)).toEqual(new Set(['first-task']));
    expect(service.getTaskKeys(secondGraph)).toEqual(new Set(['second-task']));
    expect(firstGraph.adjacencyList).not.toBe(secondGraph.adjacencyList);
  });

  it('rejects duplicate task keys', () => {
    // Provide different records with the same logical task key.
    const taskDefinitions = [
      { id: 'uuid-001', taskKey: 'validate-order' },
      { id: 'uuid-002', taskKey: 'validate-order' },
    ];

    // Confirm duplicate keys are rejected instead of merged into one node.
    expect(() => service.buildGraph(taskDefinitions, [])).toThrow(
      'Duplicate node: Task "validate-order" already exists.',
    );
  });

  it('rejects dependencies that reference unknown task IDs', () => {
    // Provide one known task and an edge whose predecessor ID is unknown.
    const taskDefinitions = [{ id: 'uuid-001', taskKey: 'validate-order' }];
    const dependencies = [
      { predecessorTaskId: 'missing-id', dependentTaskId: 'uuid-001' },
    ];

    // Confirm the builder identifies the missing predecessor reference.
    expect(() => service.buildGraph(taskDefinitions, dependencies)).toThrow(
      'Dependency references unknown predecessor task ID: "missing-id".',
    );
  });

  it('rejects dependencies whose dependent task ID is unknown', () => {
    // Provide one known task and a dependency to an unknown task ID.
    const taskDefinitions = [{ id: 'uuid-001', taskKey: 'validate-order' }];
    const dependencies = [
      { predecessorTaskId: 'uuid-001', dependentTaskId: 'missing-id' },
    ];

    // Confirm the builder identifies the missing dependent reference.
    expect(() => service.buildGraph(taskDefinitions, dependencies)).toThrow(
      'Dependency references unknown dependent task ID: "missing-id".',
    );
  });

  it('rejects duplicate dependency records during graph construction', () => {
    // Provide two task definitions and the same dependency twice.
    const taskDefinitions = [
      { id: 'uuid-001', taskKey: 'validate-order' },
      { id: 'uuid-002', taskKey: 'check-inventory' },
    ];
    const dependency = {
      predecessorTaskId: 'uuid-001',
      dependentTaskId: 'uuid-002',
    };

    // Confirm the repeated dependency is rejected as a duplicate graph edge.
    expect(() =>
      service.buildGraph(taskDefinitions, [dependency, dependency]),
    ).toThrow(
      'Duplicate edge: Connection from "validate-order" to "check-inventory" already exists.',
    );
  });

  it('creates separate graph instances with independent data', () => {
    // Create a second graph and add the same key to each graph.
    const anotherGraph = service.createGraph();
    service.addNode(graph, 'send-email');
    service.addNode(anotherGraph, 'create-account');

    // Confirm each graph contains only the node added to that graph.
    expect(service.getTaskKeys(graph)).toEqual(new Set(['send-email']));
    expect(service.getTaskKeys(anotherGraph)).toEqual(
      new Set(['create-account']),
    );
    expect(graph.adjacencyList).not.toBe(anotherGraph.adjacencyList);
  });

  it('adds a node with no outgoing edges', () => {
    // Add a task key to the graph.
    service.addNode(graph, 'send-email');

    // Read the node's neighbors and all graph task keys.
    const neighbors = service.getNeighbors(graph, 'send-email');
    const taskKeys = service.getTaskKeys(graph);

    // Confirm the node exists with an empty neighbor set and is tracked.
    expect(graph.adjacencyList.has('send-email')).toBe(true);
    expect(neighbors).toEqual(new Set());
    expect(taskKeys).toEqual(new Set(['send-email']));
  });

  it('rejects duplicate nodes without changing the graph', () => {
    // Add a node once so the graph contains the task key.
    service.addNode(graph, 'send-email');

    // Verify that adding the same node again is rejected.
    expect(() => service.addNode(graph, 'send-email')).toThrow(
      'Duplicate node: Task "send-email" already exists.',
    );

    // Confirm the graph still contains exactly the original node.
    expect(graph.adjacencyList.size).toBe(1);
    expect(service.getTaskKeys(graph)).toEqual(new Set(['send-email']));
  });

  it('rejects edges whose source or target node does not exist', () => {
    // Verify an edge with a missing source is rejected.
    expect(() => service.addEdge(graph, 'create-account', 'send-email')).toThrow(
      'Source node "create-account" does not exist.',
    );

    // Add the source node and verify an edge with a missing target is rejected.
    service.addNode(graph, 'create-account');
    expect(() => service.addEdge(graph, 'create-account', 'send-email')).toThrow(
      'Target node "send-email" does not exist.',
    );

    // Confirm rejected edges have not created nodes or outgoing connections.
    expect(service.getNeighbors(graph, 'create-account')).toEqual(new Set());
    expect(service.hasNode(graph, 'send-email')).toBe(false);
  });

  it('rejects duplicate directed edges', () => {
    // Add both endpoint nodes and create the directed edge once.
    service.addNode(graph, 'create-account');
    service.addNode(graph, 'send-email');
    service.addEdge(graph, 'create-account', 'send-email');

    // Verify that adding the same directed edge again is rejected.
    expect(() =>
      service.addEdge(graph, 'create-account', 'send-email'),
    ).toThrow(
      'Duplicate edge: Connection from "create-account" to "send-email" already exists.',
    );

    // Confirm the original edge remains as the only outgoing connection.
    expect(service.getNeighbors(graph, 'create-account')).toEqual(
      new Set(['send-email']),
    );
  });

  it('returns undefined for a task key that has no node', () => {
    // Request neighbors for a task key that has not been added.
    const neighbors = service.getNeighbors(graph, 'missing-task');

    // Confirm no neighbor set is returned for the missing node.
    expect(neighbors).toBeUndefined();
  });

  it('returns a copy of neighbors so callers cannot mutate the graph', () => {
    // Add two nodes and connect them with a directed edge.
    service.addNode(graph, 'create-account');
    service.addNode(graph, 'send-email');
    service.addEdge(graph, 'create-account', 'send-email');

    // Retrieve the source node's neighbors and modify the returned set.
    const neighbors = service.getNeighbors(graph, 'create-account');
    neighbors?.add('notify-admin');

    // Confirm modifying the returned set did not alter the graph.
    expect(service.getNeighbors(graph, 'create-account')).toEqual(
      new Set(['send-email']),
    );
  });

  it('reports whether a task key exists as a node', () => {
    // Add one known task key and leave another task key absent.
    service.addNode(graph, 'send-email');

    // Check node existence for both task keys.
    const knownNodeExists = service.hasNode(graph, 'send-email');
    const missingNodeExists = service.hasNode(graph, 'missing-task');

    // Confirm the known node is found and the missing node is not.
    expect(knownNodeExists).toBe(true);
    expect(missingNodeExists).toBe(false);
  });

  it('returns a deep copy of the requested graph', () => {
    // Add two nodes and connect them with a directed edge.
    service.addNode(graph, 'create-account');
    service.addNode(graph, 'send-email');
    service.addEdge(graph, 'create-account', 'send-email');

    // Retrieve the graph copy and modify its adjacency list.
    const graphCopy = service.getGraph(graph);
    graphCopy.adjacencyList.get('create-account')?.add('notify-admin');

    // Confirm the copy has the modification but the original graph does not.
    expect(graphCopy.adjacencyList.get('create-account')).toEqual(
      new Set(['send-email', 'notify-admin']),
    );
    expect(graph.adjacencyList.get('create-account')).toEqual(
      new Set(['send-email']),
    );
  });

  it('returns the supplied graph directly when requested', () => {
    // Retrieve the graph through the direct accessor.
    const directGraph = service.getGraphDirect(graph);

    // Confirm the accessor returns the same caller-owned graph object.
    expect(directGraph).toBe(graph);
  });

  it('returns the task keys for all nodes in the supplied graph', () => {
    // Add all nodes directly because edges require existing endpoints.
    service.addNode(graph, 'create-account');
    service.addNode(graph, 'send-email');
    service.addNode(graph, 'notify-admin');

    // Retrieve the tracked task keys for this graph.
    const taskKeys = service.getTaskKeys(graph);

    // Confirm the returned task keys match this graph's nodes.
    expect(taskKeys).toEqual(
      new Set(['create-account', 'send-email', 'notify-admin']),
    );
  });

  it('builds the expected adjacency list for a diamond-shaped graph', () => {
    // Add each node explicitly before creating its directed edges.
    service.addNode(graph, 'A');
    service.addNode(graph, 'B');
    service.addNode(graph, 'C');
    service.addNode(graph, 'D');

    // Add the requested edges: A -> B, A -> C, B -> D, and C -> D.
    service.addEdge(graph, 'A', 'B');
    service.addEdge(graph, 'A', 'C');
    service.addEdge(graph, 'B', 'D');
    service.addEdge(graph, 'C', 'D');

    // Convert neighbor sets to arrays so the complete graph is easy to assert.
    const adjacencyList = Object.fromEntries(
      [...service.getGraph(graph).adjacencyList].map(
        ([taskKey, neighbors]) => [taskKey, [...neighbors]],
      ),
    );

    // Confirm every node has exactly the expected outgoing neighbors.
    expect(adjacencyList).toEqual({
      A: ['B', 'C'],
      B: ['D'],
      C: ['D'],
      D: [],
    });
  });

  it('preserves edge direction without adding a reverse edge', () => {
    // Add both endpoint nodes and one edge from A to B.
    service.addNode(graph, 'A');
    service.addNode(graph, 'B');
    service.addEdge(graph, 'A', 'B');

    // Read the neighbors of the source and destination nodes.
    const sourceNeighbors = service.getNeighbors(graph, 'A');
    const destinationNeighbors = service.getNeighbors(graph, 'B');

    // Confirm A points to B, but B does not point back to A.
    expect(sourceNeighbors).toEqual(new Set(['B']));
    expect(destinationNeighbors).toEqual(new Set());
  });

  it('reports no cycle for an empty graph', () => {
    // Check the fresh graph, which contains no nodes or edges.
    const hasCycle = service.hasCycle(graph);

    // An empty graph is acyclic.
    expect(hasCycle).toBe(false);
  });

  it('reports no cycle for a single node', () => {
    // Add one task with no outgoing edges.
    service.addNode(graph, 'A');

    // A single node has no path back to itself.
    expect(service.hasCycle(graph)).toBe(false);
  });

  it('reports no cycle for a linear DAG', () => {
    // Add three tasks connected in one direction.
    service.addNode(graph, 'A');
    service.addNode(graph, 'B');
    service.addNode(graph, 'C');
    service.addEdge(graph, 'A', 'B');
    service.addEdge(graph, 'B', 'C');

    // Every task can be visited in topological order A, B, C.
    expect(service.hasCycle(graph)).toBe(false);
  });

  it('reports no cycle for a directed acyclic graph', () => {
    // Add a branching graph where both paths converge at D.
    service.addNode(graph, 'A');
    service.addNode(graph, 'B');
    service.addNode(graph, 'C');
    service.addNode(graph, 'D');
    service.addEdge(graph, 'A', 'B');
    service.addEdge(graph, 'A', 'C');
    service.addEdge(graph, 'B', 'D');
    service.addEdge(graph, 'C', 'D');

    // Kahn's algorithm can visit every node because the graph has no cycle.
    const hasCycle = service.hasCycle(graph);

    expect(hasCycle).toBe(false);
  });

  it('reports no cycle when all nodes are disconnected', () => {
    // Add multiple nodes without connecting them.
    service.addNode(graph, 'A');
    service.addNode(graph, 'B');
    service.addNode(graph, 'C');

    // Every node has zero indegree and can be visited.
    expect(service.hasCycle(graph)).toBe(false);
  });

  it('reports a cycle when directed edges form a loop', () => {
    // Add three nodes connected in a directed loop.
    service.addNode(graph, 'A');
    service.addNode(graph, 'B');
    service.addNode(graph, 'C');
    service.addEdge(graph, 'A', 'B');
    service.addEdge(graph, 'B', 'C');
    service.addEdge(graph, 'C', 'A');

    // No node in the loop can be removed by Kahn's zero-indegree process.
    const hasCycle = service.hasCycle(graph);

    expect(hasCycle).toBe(true);
  });

  it('detects a cycle even when another disconnected component is acyclic', () => {
    // Add a two-node cycle and a separate one-way edge.
    service.addNode(graph, 'A');
    service.addNode(graph, 'B');
    service.addNode(graph, 'C');
    service.addNode(graph, 'D');
    service.addEdge(graph, 'A', 'B');
    service.addEdge(graph, 'B', 'A');
    service.addEdge(graph, 'C', 'D');

    // The acyclic component can be processed, but nodes A and B remain.
    const hasCycle = service.hasCycle(graph);

    expect(hasCycle).toBe(true);
  });

  it('detects a cycle that has a downstream node', () => {
    // Add a two-node cycle followed by a downstream task.
    service.addNode(graph, 'A');
    service.addNode(graph, 'B');
    service.addNode(graph, 'C');
    service.addEdge(graph, 'A', 'B');
    service.addEdge(graph, 'B', 'A');
    service.addEdge(graph, 'B', 'C');

    // The cycle prevents Kahn's algorithm from visiting every graph node.
    expect(service.hasCycle(graph)).toBe(true);
  });

  it('reports a self-loop as a cycle', () => {
    // Add one node with a directed edge back to itself.
    service.addNode(graph, 'A');
    service.addEdge(graph, 'A', 'A');

    // Its indegree never reaches zero during Kahn's algorithm.
    const hasCycle = service.hasCycle(graph);

    expect(hasCycle).toBe(true);
  });

  it('returns a topological ordering for a DAG without mutating the graph', () => {
    // Build a diamond DAG to provide multiple valid topological orderings.
    service.addNode(graph, 'A');
    service.addNode(graph, 'B');
    service.addNode(graph, 'C');
    service.addNode(graph, 'D');
    service.addEdge(graph, 'A', 'B');
    service.addEdge(graph, 'A', 'C');
    service.addEdge(graph, 'B', 'D');
    service.addEdge(graph, 'C', 'D');
    const originalGraph = service.getGraph(graph);

    // Sort the graph and capture each task's position in the returned order.
    const order = service.topologicalSort(graph);
    const position = new Map(order.map((taskKey, index) => [taskKey, index]));

    // Confirm each node appears exactly once and every edge is respected.
    expect(order).toHaveLength(graph.adjacencyList.size);
    expect(new Set(order).size).toBe(graph.adjacencyList.size);
    for (const [taskKey, neighbors] of graph.adjacencyList) {
      for (const neighbor of neighbors) {
        expect(position.get(taskKey)).toBeLessThan(position.get(neighbor)!);
      }
    }

    // Confirm sorting leaves the original nodes and edges unchanged.
    expect(graph).toEqual(originalGraph);
  });

  it('returns an empty ordering for an empty graph', () => {
    // Sort a new graph that has no nodes or edges.
    const order = service.topologicalSort(graph);

    // An empty DAG has an empty topological ordering.
    expect(order).toEqual([]);
  });

  it('returns the single node in a one-node graph', () => {
    // Add one node without any dependencies.
    service.addNode(graph, 'only-task');

    // Sort the graph and confirm its sole node is returned.
    expect(service.topologicalSort(graph)).toEqual(['only-task']);
  });

  it('includes every disconnected node exactly once in the ordering', () => {
    // Add three nodes without edges between them.
    service.addNode(graph, 'task-a');
    service.addNode(graph, 'task-b');
    service.addNode(graph, 'task-c');

    // Sort and compare membership without requiring a particular order.
    const order = service.topologicalSort(graph);

    // Every disconnected node appears exactly once; their relative order is free.
    expect(order).toHaveLength(3);
    expect(new Set(order)).toEqual(new Set(['task-a', 'task-b', 'task-c']));
  });

  it('throws a meaningful error when topological sorting a cyclic graph', () => {
    // Create a directed cycle.
    service.addNode(graph, 'A');
    service.addNode(graph, 'B');
    service.addNode(graph, 'C');
    service.addEdge(graph, 'A', 'B');
    service.addEdge(graph, 'B', 'C');
    service.addEdge(graph, 'C', 'A');

    // A cyclic graph has no valid topological ordering.
    expect(() => service.topologicalSort(graph)).toThrow(
      'Cannot compute a topological ordering: graph contains a cycle.',
    );
  });

  it('rejects empty or whitespace-only task keys', () => {
    // Verify an empty task key is rejected.
    expect(() => service.addNode(graph, '')).toThrow(
      'Task key cannot be empty or whitespace.',
    );

    // Verify a whitespace-only task key is also rejected.
    expect(() => service.addNode(graph, '   ')).toThrow(
      'Task key cannot be empty or whitespace.',
    );

    // Confirm invalid task keys were not added to the graph.
    expect(graph.adjacencyList.size).toBe(0);
    expect(service.getTaskKeys(graph).size).toBe(0);
  });
});

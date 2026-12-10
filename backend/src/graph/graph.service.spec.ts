import { Test, TestingModule } from '@nestjs/testing';
import { GraphService } from './graph.service.js';

describe('GraphService', () => {
  let service: GraphService;

  beforeEach(async () => {
    // Build a fresh Nest testing module for each test.
    const module: TestingModule = await Test.createTestingModule({
      providers: [GraphService],
    }).compile();

    // Resolve GraphService from the testing module's dependency container.
    service = module.get<GraphService>(GraphService);
  });

  it('creates an empty graph when the service is initialized', () => {
    // Read the graph and task-key collection created by the constructor.
    const graph = service.getGraph();
    const taskKeys = service.getTaskKeys();

    // Confirm both collections start empty.
    expect(graph.adjacencyList.size).toBe(0);
    expect(taskKeys.size).toBe(0);
  });

  it('adds a node and tracks its task key', () => {
    // Add a task key to the graph.
    service.addNode('send-email');

    // Read the graph, neighbors, and tracked task keys after the addition.
    const graph = service.getGraph();
    const neighbors = service.getNeighbors('send-email');
    const taskKeys = service.getTaskKeys();

    // Confirm the node exists with no outgoing edges and is tracked once.
    expect(graph.adjacencyList.has('send-email')).toBe(true);
    expect(neighbors).toEqual(new Set());
    expect(taskKeys).toEqual(new Set(['send-email']));
  });

  it('does not add the same node or task key more than once', () => {
    // Add a node once so the graph contains the task key.
    service.addNode('send-email');

    // Try to add the same node again and verify the service rejects duplicates.
    expect(() => service.addNode('send-email')).toThrow(
      'Duplicate node: Task "send-email" already exists.',
    );

    // Read the graph and tracked keys after the rejected call.
    const graph = service.getGraph();
    const taskKeys = service.getTaskKeys();

    // Confirm the original node and task key remain present only once.
    expect(graph.adjacencyList.size).toBe(1);
    expect(taskKeys).toEqual(new Set(['send-email']));
  });

  it('rejects edges whose source or target node does not exist', () => {
    // Try to add an edge when neither endpoint exists.
    expect(() => service.addEdge('create-account', 'send-email')).toThrow(
      'Source node "create-account" does not exist.',
    );

    // Add only the source node, then try the edge again.
    service.addNode('create-account');
    expect(() => service.addEdge('create-account', 'send-email')).toThrow(
      'Target node "send-email" does not exist.',
    );

    // Confirm rejecting either invalid edge did not create an edge.
    expect(service.getNeighbors('create-account')).toEqual(new Set());
    expect(service.hasNode('send-email')).toBe(false);
  });

  it('rejects a duplicate directed edge', () => {
    // Add both endpoint nodes and create the directed edge once.
    service.addNode('create-account');
    service.addNode('send-email');
    service.addEdge('create-account', 'send-email');

    // Try to add the same directed edge a second time.
    expect(() => service.addEdge('create-account', 'send-email')).toThrow(
      'Duplicate edge: Connection from "create-account" to "send-email" already exists.',
    );

    // Read the source node's neighbors after the rejected duplicate.
    const neighbors = service.getNeighbors('create-account');

    // Confirm the original edge remains and no duplicate was stored.
    expect(neighbors).toEqual(new Set(['send-email']));
    expect(neighbors?.size).toBe(1);
  });

  it('returns undefined for a task key that has no node', () => {
    // Request neighbors for a task key that has not been added.
    const neighbors = service.getNeighbors('missing-task');

    // Confirm the service reports that the node has no neighbor collection.
    expect(neighbors).toBeUndefined();
  });

  it('reports whether a task key exists as a node', () => {
    // Add one known task key and leave another task key absent.
    service.addNode('send-email');

    // Check node existence for both task keys.
    const knownNodeExists = service.hasNode('send-email');
    const missingNodeExists = service.hasNode('missing-task');

    // Confirm the known node is found and the missing node is not.
    expect(knownNodeExists).toBe(true);
    expect(missingNodeExists).toBe(false);
  });

  it('returns the graph with its adjacency list', () => {
    // Add both endpoint nodes before connecting them.
    service.addNode('create-account');
    service.addNode('send-email');
    service.addEdge('create-account', 'send-email');

    // Retrieve the graph from the service.
    const graph = service.getGraph();

    // Confirm the graph exposes the expected adjacency list entry.
    expect(graph.adjacencyList.get('create-account')).toEqual(
      new Set(['send-email']),
    );
  });

  it('returns the task keys for all added nodes', () => {
    // Add all nodes directly because edges require existing endpoints.
    service.addNode('create-account');
    service.addNode('send-email');
    service.addNode('notify-admin');

    // Retrieve the tracked task keys.
    const taskKeys = service.getTaskKeys();

    // Confirm all graph nodes are represented in the task-key set.
    expect(taskKeys).toEqual(
      new Set(['create-account', 'send-email', 'notify-admin']),
    );
  });

  it('builds the expected adjacency list for a diamond-shaped graph', () => {
    // Add each node explicitly before creating its directed edges.
    service.addNode('A');
    service.addNode('B');
    service.addNode('C');
    service.addNode('D');

    // Add the requested edges: A -> B, A -> C, B -> D, and C -> D.
    service.addEdge('A', 'B');
    service.addEdge('A', 'C');
    service.addEdge('B', 'D');
    service.addEdge('C', 'D');

    // Convert each neighbor Set to an array so the full adjacency list is easy to assert.
    const adjacencyList = Object.fromEntries(
      [...service.getGraph().adjacencyList].map(([taskKey, neighbors]) => [
        taskKey,
        [...neighbors],
      ]),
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
    service.addNode('A');
    service.addNode('B');
    service.addEdge('A', 'B');

    // Read the neighbors of the source and destination nodes.
    const sourceNeighbors = service.getNeighbors('A');
    const destinationNeighbors = service.getNeighbors('B');

    // Confirm A points to B, but B does not point back to A.
    expect(sourceNeighbors).toEqual(new Set(['B']));
    expect(destinationNeighbors).toEqual(new Set());
  });

  it('rejects empty or whitespace-only task keys', () => {
    // Try to add an empty task key and verify validation rejects it.
    expect(() => service.addNode('')).toThrow(
      'Task key cannot be empty or whitespace.',
    );

    // Try to add a whitespace-only task key and verify it is also rejected.
    expect(() => service.addNode('   ')).toThrow(
      'Task key cannot be empty or whitespace.',
    );

    // Confirm neither invalid task key was added to the graph.
    expect(service.getGraph().adjacencyList.size).toBe(0);
    expect(service.getTaskKeys().size).toBe(0);
  });

  it('is available from the Nest testing module', () => {
    // Confirm the test module successfully provided the service.
    expect(service).toBeDefined();
  });
});

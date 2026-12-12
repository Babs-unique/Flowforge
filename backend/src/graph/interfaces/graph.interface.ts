// export interface GraphNode {
//   id: string;
// }

// export interface GraphEdge {
//   source: string;
//   target: string;
// }

// export interface Graph {
//   nodes: GraphNode[];
//   edges: GraphEdge[];
// }

export type TaskKey = string;

export interface GraphTaskDefinition {
  id: string;
  taskKey: TaskKey;
}

export interface GraphTaskDependency {
  predecessorTaskId: string;
  dependentTaskId: string;
}

export interface Graph {
  adjacencyList: Map<TaskKey, Set<TaskKey>>;
}
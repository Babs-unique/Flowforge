import {
  DependencyCondition,
  TaskExecutionStatus,
} from '../../generated/prisma/client.js';

export type DependencySetEvaluation = 'pending' | 'satisfied' | 'unsatisfied';

export interface DependencyEvaluationInput {
  predecessorTaskId: string;
  condition: DependencyCondition;
  predecessorStatus?: TaskExecutionStatus;
}

export const TERMINAL_TASK_EXECUTION_STATUSES = new Set<string>([
  TaskExecutionStatus.COMPLETED,
  TaskExecutionStatus.FAILED,
  TaskExecutionStatus.SKIPPED,
  TaskExecutionStatus.CANCELLED,
]);

export function isTerminalTaskExecutionStatus(status: string): boolean {
  return TERMINAL_TASK_EXECUTION_STATUSES.has(status);
}

/**
 * Evaluates one dependency edge against a persisted predecessor outcome.
 * Unknown conditions fail closed so an unsupported definition can never
 * cause a task to execute.
 */
export function isDependencyConditionSatisfied(
  condition: DependencyCondition,
  predecessorStatus: TaskExecutionStatus,
): boolean {
  switch (condition) {
    case DependencyCondition.SUCCESS:
      return predecessorStatus === TaskExecutionStatus.COMPLETED;
    case DependencyCondition.FAILURE:
      return predecessorStatus === TaskExecutionStatus.FAILED;
    case DependencyCondition.ALWAYS:
      return isTerminalTaskExecutionStatus(predecessorStatus);
    default:
      return false;
  }
}

/**
 * Multiple dependencies are combined with AND semantics: every edge must be
 * satisfied. A task is only finalized once every predecessor has reached a
 * terminal state, which keeps branching deterministic even when schedulers
 * and workers update different predecessors concurrently. A missing
 * predecessor execution remains pending rather than executing or skipping
 * prematurely.
 */
export function evaluateDependencySet(
  dependencies: DependencyEvaluationInput[],
): DependencySetEvaluation {
  if (dependencies.length === 0) {
    return 'satisfied';
  }

  // Unsupported conditions fail closed immediately, regardless of whether
  // predecessors are terminal yet, so such a task can never become runnable.
  const supportedConditions = new Set<string>([
    DependencyCondition.SUCCESS,
    DependencyCondition.FAILURE,
    DependencyCondition.ALWAYS,
  ]);
  if (
    dependencies.some(
      (dependency) => !supportedConditions.has(dependency.condition),
    )
  ) {
    return 'unsatisfied';
  }

  // Wait for every predecessor to reach a terminal state so branching is
  // deterministic under concurrent scheduler and worker updates.
  if (
    dependencies.some(
      (dependency) =>
        dependency.predecessorStatus === undefined ||
        !isTerminalTaskExecutionStatus(dependency.predecessorStatus),
    )
  ) {
    return 'pending';
  }

  return dependencies.every((dependency) =>
    isDependencyConditionSatisfied(
      dependency.condition,
      dependency.predecessorStatus!,
    ),
  )
    ? 'satisfied'
    : 'unsatisfied';
}

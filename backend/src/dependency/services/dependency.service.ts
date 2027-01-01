import { Injectable, NotFoundException } from '@nestjs/common';
import {
  Prisma,
  TaskExecutionStatus,
  WorkflowExecutionStatus,
} from '../../generated/prisma/client.js';
import { APPROVAL_GATE_HANDLER_KEY } from '../../approvals/constants/approval.constants.js';
import { PrismaService } from '../../prisma/services/prisma.service.js';
import { appendWorkflowEvent } from '../../observability/audit/audit.js';
import { getObservabilityContext } from '../../observability/context/context.js';
import { recordTaskTransition } from '../../observability/metrics/metrics.js';
import {
  evaluateDependencySet,
  type DependencyEvaluationInput,
} from '../evaluators/dependency-evaluator.js';

export type TaskDependencyEvaluationResult =
  'not-blocked' | 'pending' | 'ready' | 'waiting-approval' | 'skipped';

const SKIPPED_DEPENDENCY_ERROR = {
  name: 'DependencyConditionNotMetError',
  message: 'One or more dependency conditions were not satisfied',
  category: 'configuration',
  retryable: false,
  code: 'DEPENDENCY_CONDITION_NOT_MET',
} as const;

@Injectable()
export class DependencyService {
  constructor(private readonly prisma: PrismaService) {}

  async evaluateTaskReadiness(
    taskExecutionId: string,
    transaction?: Prisma.TransactionClient,
  ): Promise<boolean> {
    const result = await this.evaluateTaskDependencies(
      taskExecutionId,
      transaction,
    );
    return result === 'ready';
  }

  async evaluateTaskDependencies(
    taskExecutionId: string,
    transaction?: Prisma.TransactionClient,
  ): Promise<TaskDependencyEvaluationResult> {
    if (transaction) {
      return this.evaluateTaskDependenciesInTransaction(
        transaction,
        taskExecutionId,
      );
    }
    return this.prisma.$transaction((client) =>
      this.evaluateTaskDependenciesInTransaction(client, taskExecutionId),
    );
  }

  /**
   * Evaluates every BLOCKED task of a running workflow execution in a bounded
   * number of queries. Large/deep graphs previously triggered three queries per
   * blocked task on every scheduler reconciliation cycle; this batch path
   * resolves dependencies and predecessor statuses once and then applies only
   * the transitions that are actually eligible. Returns the number of tasks
   * transitioned, so the scheduler can cascade skipped branches in the same
   * transaction.
   */
  async evaluateBlockedTaskDependencies(
    transaction: Prisma.TransactionClient,
    workflowExecutionId: string,
  ): Promise<number> {
    const blockedTasks = await transaction.taskExecution.findMany({
      where: {
        workflowExecutionId,
        status: TaskExecutionStatus.BLOCKED,
        workflowExecution: {
          is: { status: WorkflowExecutionStatus.RUNNING },
        },
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: {
        id: true,
        workflowExecutionId: true,
        workflowVersionId: true,
        taskDefinitionId: true,
        taskDefinition: { select: { handlerKey: true } },
        workflowExecution: {
          select: { correlationId: true, traceId: true },
        },
      },
    });
    if (blockedTasks.length === 0) return 0;

    const workflowVersionIds = [
      ...new Set(blockedTasks.map((task) => task.workflowVersionId)),
    ];
    const dependentTaskIds = [
      ...new Set(blockedTasks.map((task) => task.taskDefinitionId)),
    ];
    const dependencies = await transaction.taskDependency.findMany({
      where: {
        workflowVersionId: { in: workflowVersionIds },
        dependentTaskId: { in: dependentTaskIds },
      },
      select: {
        workflowVersionId: true,
        predecessorTaskId: true,
        dependentTaskId: true,
        condition: true,
      },
    });
    const predecessorTaskIds = [
      ...new Set(
        dependencies.map((dependency) => dependency.predecessorTaskId),
      ),
    ];
    const predecessorExecutions =
      predecessorTaskIds.length > 0
        ? await transaction.taskExecution.findMany({
            where: {
              workflowExecutionId,
              workflowVersionId: { in: workflowVersionIds },
              taskDefinitionId: { in: predecessorTaskIds },
            },
            select: {
              workflowVersionId: true,
              taskDefinitionId: true,
              status: true,
            },
          })
        : [];
    const predecessorStatuses = new Map(
      predecessorExecutions.map((predecessor) => [
        `${predecessor.workflowVersionId}:${predecessor.taskDefinitionId}`,
        predecessor.status,
      ]),
    );
    const dependenciesByTask = new Map<
      string,
      Array<{
        predecessorTaskId: string;
        condition: (typeof dependencies)[number]['condition'];
        predecessorStatus?: TaskExecutionStatus;
      }>
    >();
    for (const dependency of dependencies) {
      const key = `${dependency.workflowVersionId}:${dependency.dependentTaskId}`;
      const entries = dependenciesByTask.get(key) ?? [];
      entries.push({
        predecessorTaskId: dependency.predecessorTaskId,
        condition: dependency.condition,
        predecessorStatus: predecessorStatuses.get(
          `${dependency.workflowVersionId}:${dependency.predecessorTaskId}`,
        ),
      });
      dependenciesByTask.set(key, entries);
    }

    const context = getObservabilityContext();
    let changed = 0;
    for (const task of blockedTasks) {
      const evaluation = evaluateDependencySet(
        dependenciesByTask.get(
          `${task.workflowVersionId}:${task.taskDefinitionId}`,
        ) ?? [],
      );
      if (evaluation === 'pending') continue;

      const correlationId =
        task.workflowExecution.correlationId ?? context?.correlationId;
      const traceId = task.workflowExecution.traceId ?? context?.traceId;
      const correlationFields = {
        ...(correlationId ? { correlationId } : {}),
        ...(traceId ? { traceId } : {}),
      };

      if (evaluation === 'unsatisfied') {
        const skippedAt = new Date();
        const transition = await transaction.taskExecution.updateMany({
          where: {
            id: task.id,
            status: TaskExecutionStatus.BLOCKED,
          },
          data: {
            status: TaskExecutionStatus.SKIPPED,
            completedAt: skippedAt,
            error: SKIPPED_DEPENDENCY_ERROR as Prisma.InputJsonObject,
          },
        });
        if (transition.count === 1) {
          await appendWorkflowEvent(transaction, {
            workflowExecutionId: task.workflowExecutionId,
            taskExecutionId: task.id,
            eventType: 'task.skipped',
            payload: {
              previousStatus: TaskExecutionStatus.BLOCKED,
              reason: 'DEPENDENCY_CONDITION_NOT_MET',
              failureCode: 'DEPENDENCY_CONDITION_NOT_MET',
              ...correlationFields,
            },
            occurredAt: skippedAt,
          });
          recordTaskTransition('skipped');
          changed += 1;
        }
        continue;
      }

      const isApprovalGate =
        task.taskDefinition?.handlerKey === APPROVAL_GATE_HANDLER_KEY;
      const nextStatus = isApprovalGate
        ? TaskExecutionStatus.WAITING_APPROVAL
        : TaskExecutionStatus.READY;
      const transition = await transaction.taskExecution.updateMany({
        where: {
          id: task.id,
          status: TaskExecutionStatus.BLOCKED,
        },
        data: { status: nextStatus },
      });
      if (transition.count !== 1) continue;
      changed += 1;

      if (isApprovalGate) {
        const approval = await transaction.approvalRequest.create({
          data: {
            workflowExecutionId: task.workflowExecutionId,
            taskExecutionId: task.id,
          },
        });
        await appendWorkflowEvent(transaction, {
          workflowExecutionId: task.workflowExecutionId,
          taskExecutionId: task.id,
          eventType: 'task.waiting_approval',
          payload: {
            previousStatus: TaskExecutionStatus.BLOCKED,
            approvalId: approval?.id,
            ...correlationFields,
          },
        });
        recordTaskTransition('waiting_approval');
      } else {
        await appendWorkflowEvent(transaction, {
          workflowExecutionId: task.workflowExecutionId,
          taskExecutionId: task.id,
          eventType: 'task.ready',
          payload: {
            previousStatus: TaskExecutionStatus.BLOCKED,
            ...correlationFields,
          },
        });
        recordTaskTransition('ready');
      }
    }

    return changed;
  }

  private async evaluateTaskDependenciesInTransaction(
    transaction: Prisma.TransactionClient,
    taskExecutionId: string,
  ): Promise<TaskDependencyEvaluationResult> {
    const taskExecution = await transaction.taskExecution.findUnique({
      where: { id: taskExecutionId },
      select: {
        id: true,
        workflowExecutionId: true,
        workflowVersionId: true,
        status: true,
        taskDefinitionId: true,
        taskDefinition: { select: { handlerKey: true } },
        workflowExecution: {
          select: { status: true, correlationId: true, traceId: true },
        },
      },
    });

    if (!taskExecution) {
      throw new NotFoundException('Task execution not found');
    }
    if (
      taskExecution.status !== TaskExecutionStatus.BLOCKED ||
      taskExecution.workflowExecution.status !== WorkflowExecutionStatus.RUNNING
    ) {
      return 'not-blocked';
    }

    const dependencies = await transaction.taskDependency.findMany({
      where: {
        workflowVersionId: taskExecution.workflowVersionId,
        dependentTaskId: taskExecution.taskDefinitionId,
      },
      select: {
        predecessorTaskId: true,
        condition: true,
      },
    });

    const predecessorTaskIds = dependencies.map(
      (dependency) => dependency.predecessorTaskId,
    );
    const predecessorExecutions =
      predecessorTaskIds.length > 0
        ? await transaction.taskExecution.findMany({
            where: {
              workflowExecutionId: taskExecution.workflowExecutionId,
              workflowVersionId: taskExecution.workflowVersionId,
              taskDefinitionId: { in: predecessorTaskIds },
            },
            select: {
              taskDefinitionId: true,
              status: true,
            },
          })
        : [];
    const predecessorStatuses = new Map(
      predecessorExecutions.map((predecessor) => [
        predecessor.taskDefinitionId,
        predecessor.status,
      ]),
    );

    const inputs: DependencyEvaluationInput[] = dependencies.map(
      (dependency) => ({
        predecessorTaskId: dependency.predecessorTaskId,
        condition: dependency.condition,
        predecessorStatus: predecessorStatuses.get(
          dependency.predecessorTaskId,
        ),
      }),
    );
    const evaluation = evaluateDependencySet(inputs);
    const context = getObservabilityContext();
    const correlationId =
      taskExecution.workflowExecution.correlationId ?? context?.correlationId;
    const traceId = taskExecution.workflowExecution.traceId ?? context?.traceId;
    const correlationFields = {
      ...(correlationId ? { correlationId } : {}),
      ...(traceId ? { traceId } : {}),
    };

    if (evaluation === 'pending') {
      return 'pending';
    }

    if (evaluation === 'unsatisfied') {
      const skippedAt = new Date();
      const transition = await transaction.taskExecution.updateMany({
        where: {
          id: taskExecution.id,
          status: TaskExecutionStatus.BLOCKED,
        },
        data: {
          status: TaskExecutionStatus.SKIPPED,
          completedAt: skippedAt,
          error: SKIPPED_DEPENDENCY_ERROR as Prisma.InputJsonObject,
        },
      });
      if (transition.count === 1) {
        await appendWorkflowEvent(transaction, {
          workflowExecutionId: taskExecution.workflowExecutionId,
          taskExecutionId: taskExecution.id,
          eventType: 'task.skipped',
          payload: {
            previousStatus: TaskExecutionStatus.BLOCKED,
            reason: 'DEPENDENCY_CONDITION_NOT_MET',
            failureCode: 'DEPENDENCY_CONDITION_NOT_MET',
            ...correlationFields,
          },
          occurredAt: skippedAt,
        });
        recordTaskTransition('skipped');
        return 'skipped';
      }
      return 'not-blocked';
    }

    const isApprovalGate =
      taskExecution.taskDefinition?.handlerKey === APPROVAL_GATE_HANDLER_KEY;
    const nextStatus = isApprovalGate
      ? TaskExecutionStatus.WAITING_APPROVAL
      : TaskExecutionStatus.READY;
    const transition = await transaction.taskExecution.updateMany({
      where: {
        id: taskExecution.id,
        status: TaskExecutionStatus.BLOCKED,
      },
      data: { status: nextStatus },
    });
    if (transition.count !== 1) {
      return 'not-blocked';
    }

    if (isApprovalGate) {
      const approval = await transaction.approvalRequest.create({
        data: {
          workflowExecutionId: taskExecution.workflowExecutionId,
          taskExecutionId: taskExecution.id,
        },
      });
      await appendWorkflowEvent(transaction, {
        workflowExecutionId: taskExecution.workflowExecutionId,
        taskExecutionId: taskExecution.id,
        eventType: 'task.waiting_approval',
        payload: {
          previousStatus: TaskExecutionStatus.BLOCKED,
          approvalId: approval?.id,
          ...correlationFields,
        },
      });
      recordTaskTransition('waiting_approval');
      return 'waiting-approval';
    }

    await appendWorkflowEvent(transaction, {
      workflowExecutionId: taskExecution.workflowExecutionId,
      taskExecutionId: taskExecution.id,
      eventType: 'task.ready',
      payload: {
        previousStatus: TaskExecutionStatus.BLOCKED,
        ...correlationFields,
      },
    });
    recordTaskTransition('ready');
    return 'ready';
  }
}

import { Injectable, NotFoundException } from '@nestjs/common';
import {
  Prisma,
  TaskExecutionStatus,
  WorkflowExecutionStatus,
} from '../generated/prisma/client.js';
import { APPROVAL_GATE_HANDLER_KEY } from '../approvals/approval.constants.js';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  evaluateDependencySet,
  type DependencyEvaluationInput,
} from './dependency-evaluator.js';

export type TaskDependencyEvaluationResult =
  | 'not-blocked'
  | 'pending'
  | 'ready'
  | 'waiting-approval'
  | 'skipped';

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
        workflowExecution: { select: { status: true } },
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

    if (evaluation === 'pending') {
      return 'pending';
    }

    if (evaluation === 'unsatisfied') {
      const transition = await transaction.taskExecution.updateMany({
        where: {
          id: taskExecution.id,
          status: TaskExecutionStatus.BLOCKED,
        },
        data: {
          status: TaskExecutionStatus.SKIPPED,
          completedAt: new Date(),
          error: SKIPPED_DEPENDENCY_ERROR as Prisma.InputJsonObject,
        },
      });
      return transition.count === 1 ? 'skipped' : 'not-blocked';
    }

    const isApprovalGate =
      taskExecution.taskDefinition?.handlerKey ===
      APPROVAL_GATE_HANDLER_KEY;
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
      await transaction.approvalRequest.create({
        data: {
          workflowExecutionId: taskExecution.workflowExecutionId,
          taskExecutionId: taskExecution.id,
        },
      });
      return 'waiting-approval';
    }

    return 'ready';
  }
}

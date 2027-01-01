import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { Prisma } from '../../generated/prisma/client.js';
import {
  TaskExecutionStatus,
  WorkflowExecutionStatus,
} from '../../generated/prisma/client.js';
import { DependencyService } from '../../dependency/services/dependency.service.js';
import { evaluateDependencySet } from '../../dependency/evaluators/dependency-evaluator.js';
import { PrismaService } from '../../prisma/services/prisma.service.js';
import {
  appendWorkflowEvent,
  appendWorkflowEvents,
} from '../../observability/audit/audit.js';
import {
  recordSchedulerOperation,
  recordTaskTransition,
} from '../../observability/metrics/metrics.js';
import { runWithObservabilityContext } from '../../observability/context/context.js';
import {
  executionContext,
  lockWorkflowExecution,
  type DispatchClaimResult,
  type DispatchLog,
} from './scheduler-context.js';

/**
 * Transaction-scoped scheduler dispatch logic. It claims READY tasks, writes
 * outbox rows and lifecycle events, and releases blocked dependents using
 * bounded batched reads for large graphs. SchedulerService owns the enclosing
 * workflow-row locks and reconciliation transaction.
 */
@Injectable()
export class SchedulerDispatchService {
  private readonly logger = new Logger(SchedulerDispatchService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly dependencies: DependencyService,
  ) {}

  async dispatchReadyTasks(workflowExecutionId: string): Promise<{
    selected: number;
    queued: number;
  }> {
    const started = process.hrtime.bigint();
    let outcome: 'success' | 'failure' = 'failure';
    try {
      const dispatchLogs: DispatchLog[] = [];
      const result = await this.prisma.$transaction(async (transaction) => {
        const execution = await lockWorkflowExecution(
          transaction,
          workflowExecutionId,
        );
        if (
          !execution ||
          execution.status !== WorkflowExecutionStatus.RUNNING
        ) {
          return { selected: 0, queued: 0 };
        }

        return runWithObservabilityContext(
          {
            workflowExecutionId,
            ...executionContext(execution),
          },
          () =>
            this.dispatchReadyTasksInTransaction(
              transaction,
              workflowExecutionId,
              dispatchLogs,
            ),
        );
      });
      this.logDispatchEvents(dispatchLogs);
      outcome = 'success';
      return result;
    } finally {
      recordSchedulerOperation(
        'dispatch',
        outcome,
        Number(process.hrtime.bigint() - started) / 1e9,
      );
    }
  }

  async dispatchReadyTasksInTransaction(
    transaction: Prisma.TransactionClient,
    workflowExecutionId: string,
    dispatchLogs?: DispatchLog[],
  ): Promise<{ selected: number; queued: number }> {
    const readyTasks = await transaction.taskExecution.findMany({
      where: {
        workflowExecutionId,
        status: TaskExecutionStatus.READY,
      },
      orderBy: { createdAt: 'asc' },
      select: {
        id: true,
        workflowExecutionId: true,
        workflowVersionId: true,
        taskDefinitionId: true,
        attemptCount: true,
        workflowExecution: {
          select: { status: true, correlationId: true, traceId: true },
        },
      },
    });
    if (readyTasks.length === 0) return { selected: 0, queued: 0 };

    // Large graphs can have hundreds of READY tasks at once. Resolve their
    // dependency sets and predecessor statuses in bounded batched reads
    // instead of five queries per task inside one interactive transaction.
    const supportsBatchedDispatch =
      typeof (transaction as unknown as { outbox?: { createMany?: unknown } })
        .outbox?.createMany === 'function' &&
      readyTasks.every((task) => typeof task.id === 'string');
    if (!supportsBatchedDispatch) {
      let queued = 0;
      for (const task of readyTasks) {
        const claim = await this.claimTaskForDispatchInTransaction(
          transaction,
          task.id,
        );
        if (claim.queued) {
          queued += 1;
          if (claim.attemptCount > 0) {
            dispatchLogs?.push({
              taskExecutionId: task.id,
              workflowExecutionId,
              attemptCount: claim.attemptCount,
              outboxId: claim.outboxId,
              retry: true,
            });
          }
        }
      }
      return { selected: readyTasks.length, queued };
    }

    const taskDefinitionIds = [
      ...new Set(readyTasks.map((task) => task.taskDefinitionId)),
    ];
    const workflowVersionIds = [
      ...new Set(readyTasks.map((task) => task.workflowVersionId)),
    ];
    const dependencies = await transaction.taskDependency.findMany({
      where: {
        workflowVersionId: { in: workflowVersionIds },
        dependentTaskId: { in: taskDefinitionIds },
      },
      select: {
        workflowVersionId: true,
        dependentTaskId: true,
        predecessorTaskId: true,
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

    const eligible: Array<{
      id: string;
      attemptCount: number;
      correlationFields: { correlationId?: string; traceId?: string };
    }> = [];
    for (const task of readyTasks) {
      if (task.workflowExecution?.status !== WorkflowExecutionStatus.RUNNING) {
        continue;
      }
      const evaluation = evaluateDependencySet(
        dependenciesByTask.get(
          `${task.workflowVersionId}:${task.taskDefinitionId}`,
        ) ?? [],
      );
      if (evaluation !== 'satisfied') continue;
      eligible.push({
        id: task.id,
        attemptCount: task.attemptCount ?? 0,
        correlationFields: executionContext({
          correlationId: task.workflowExecution.correlationId,
          traceId: task.workflowExecution.traceId,
        }),
      });
    }
    if (eligible.length === 0) {
      return { selected: readyTasks.length, queued: 0 };
    }

    const eligibleIds = eligible.map((task) => task.id);
    const claim = await transaction.taskExecution.updateMany({
      where: {
        id: { in: eligibleIds },
        status: TaskExecutionStatus.READY,
        workflowExecution: {
          is: { status: WorkflowExecutionStatus.RUNNING },
        },
      },
      data: { status: TaskExecutionStatus.QUEUED },
    });
    if (claim.count !== eligible.length) {
      throw new Error('Task readiness changed during dispatch');
    }

    const outboxRows = eligible.map((task) => ({
      id: randomUUID(),
      eventType: 'task.execution.dispatch',
      aggregateType: 'TaskExecution',
      aggregateId: task.id,
      payload: {
        taskExecutionId: task.id,
        workflowExecutionId,
        ...task.correlationFields,
      } satisfies Prisma.InputJsonObject,
      updatedAt: new Date(),
    }));
    await (
      transaction as unknown as {
        outbox: {
          createMany: (args: { data: typeof outboxRows }) => Promise<unknown>;
        };
      }
    ).outbox.createMany({ data: outboxRows });
    const queuedAt = new Date();
    const events = eligible.map((task, index) => ({
      workflowExecutionId,
      taskExecutionId: task.id,
      eventType: 'task.queued',
      payload: {
        previousStatus: TaskExecutionStatus.READY,
        attemptCount: task.attemptCount,
        retry: task.attemptCount > 0,
        outboxId: outboxRows[index]!.id,
        ...task.correlationFields,
      },
      occurredAt: queuedAt,
    }));
    await appendWorkflowEvents(transaction, events);
    for (let index = 0; index < eligible.length; index += 1) {
      const task = eligible[index]!;
      recordTaskTransition('queued', task.attemptCount > 0);
      if (task.attemptCount > 0) {
        dispatchLogs?.push({
          taskExecutionId: task.id,
          workflowExecutionId,
          attemptCount: task.attemptCount,
          outboxId: outboxRows[index]!.id,
          retry: true,
        });
      }
    }
    return { selected: readyTasks.length, queued: eligible.length };
  }

  public logDispatchEvents(dispatchLogs: DispatchLog[]): void {
    for (const dispatch of dispatchLogs) {
      if (!dispatch.retry) continue;
      this.logger.log(
        JSON.stringify({
          event: 'task.retry.dispatched',
          workflowExecutionId: dispatch.workflowExecutionId,
          taskExecutionId: dispatch.taskExecutionId,
          attemptNumber: dispatch.attemptCount,
          nextAttemptNumber: dispatch.attemptCount + 1,
          outboxId: dispatch.outboxId,
          source: 'scheduler',
        }),
      );
    }
  }

  async releaseReadyDependents(
    transaction: Prisma.TransactionClient,
    workflowExecutionId: string,
  ): Promise<void> {
    // A terminal predecessor makes its successors eligible; each
    // BLOCKED -> READY/WAITING_APPROVAL/SKIPPED transition rechecks all
    // dependencies transactionally. Loop so skipped branches cascade in the
    // same locked transaction. The batch evaluator resolves every blocked
    // task in a bounded number of queries instead of N+1 reads per task.
    const batchEvaluator = this.dependencies as unknown as {
      evaluateBlockedTaskDependencies?: (
        client: Prisma.TransactionClient,
        executionId: string,
      ) => Promise<number>;
    };
    if (typeof batchEvaluator.evaluateBlockedTaskDependencies === 'function') {
      for (let pass = 0; pass < 1000; pass += 1) {
        const changed = await batchEvaluator.evaluateBlockedTaskDependencies(
          transaction,
          workflowExecutionId,
        );
        if (changed === 0) return;
      }
      return;
    }

    const supportsDetailedEvaluation =
      typeof this.dependencies.evaluateTaskDependencies === 'function';
    for (let pass = 0; pass < 1000; pass += 1) {
      const blockedTasks = await transaction.taskExecution.findMany({
        where: {
          workflowExecutionId,
          status: TaskExecutionStatus.BLOCKED,
          workflowExecution: {
            is: { status: WorkflowExecutionStatus.RUNNING },
          },
        },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: { id: true },
      });
      if (blockedTasks.length === 0) return;

      let changed = false;
      for (const task of blockedTasks) {
        if (supportsDetailedEvaluation) {
          const result = await this.dependencies.evaluateTaskDependencies(
            task.id,
            transaction,
          );
          if (
            result === 'ready' ||
            result === 'waiting-approval' ||
            result === 'skipped'
          ) {
            changed = true;
          }
        } else {
          await this.dependencies.evaluateTaskReadiness(task.id, transaction);
        }
      }
      if (!supportsDetailedEvaluation || !changed) return;
    }
  }

  async claimTaskForDispatch(taskExecutionId: string): Promise<boolean> {
    const started = process.hrtime.bigint();
    let outcome: 'success' | 'failure' = 'failure';
    try {
      const dispatchLogs: DispatchLog[] = [];
      const queued = await this.prisma.$transaction(async (transaction) => {
        const claim = await this.claimTaskForDispatchInTransaction(
          transaction,
          taskExecutionId,
        );
        if (
          claim.queued &&
          claim.attemptCount > 0 &&
          claim.workflowExecutionId
        ) {
          dispatchLogs.push({
            taskExecutionId,
            workflowExecutionId: claim.workflowExecutionId,
            attemptCount: claim.attemptCount,
            outboxId: claim.outboxId,
            retry: true,
          });
        }
        return claim.queued;
      });
      this.logDispatchEvents(dispatchLogs);
      outcome = 'success';
      return queued;
    } finally {
      recordSchedulerOperation(
        'dispatch',
        outcome,
        Number(process.hrtime.bigint() - started) / 1e9,
      );
    }
  }

  private async claimTaskForDispatchInTransaction(
    transaction: Prisma.TransactionClient,
    taskExecutionId: string,
  ): Promise<DispatchClaimResult> {
    // Dependency evaluation, READY -> QUEUED, and outbox creation commit as
    // one unit; the publisher only sees durable dispatch decisions.
    const taskExecution = await transaction.taskExecution.findUnique({
      where: { id: taskExecutionId },
      select: {
        id: true,
        workflowExecutionId: true,
        workflowVersionId: true,
        status: true,
        taskDefinitionId: true,
        attemptCount: true,
        workflowExecution: {
          select: { status: true, correlationId: true, traceId: true },
        },
      },
    });

    if (!taskExecution) {
      throw new NotFoundException('Task execution not found');
    }
    const attemptCount = taskExecution.attemptCount ?? 0;
    const workflowExecutionId = taskExecution.workflowExecutionId;
    if (
      taskExecution.status !== TaskExecutionStatus.READY ||
      taskExecution.workflowExecution.status !== WorkflowExecutionStatus.RUNNING
    ) {
      return { queued: false, attemptCount, workflowExecutionId };
    }

    const ready = await this.areDependenciesSatisfied(
      transaction,
      taskExecution,
    );
    if (!ready) {
      return { queued: false, attemptCount, workflowExecutionId };
    }

    const claim = await transaction.taskExecution.updateMany({
      where: {
        id: taskExecution.id,
        status: TaskExecutionStatus.READY,
        workflowExecution: {
          is: { status: WorkflowExecutionStatus.RUNNING },
        },
      },
      data: { status: TaskExecutionStatus.QUEUED },
    });

    if (claim.count !== 1) {
      return { queued: false, attemptCount, workflowExecutionId };
    }

    const correlationFields = executionContext({
      correlationId: taskExecution.workflowExecution.correlationId,
      traceId: taskExecution.workflowExecution.traceId,
    });
    const outbox = await transaction.outbox.create({
      data: {
        eventType: 'task.execution.dispatch',
        aggregateType: 'TaskExecution',
        aggregateId: taskExecution.id,
        payload: {
          taskExecutionId: taskExecution.id,
          workflowExecutionId,
          ...correlationFields,
        },
      },
    });
    await appendWorkflowEvent(transaction, {
      workflowExecutionId,
      taskExecutionId: taskExecution.id,
      eventType: 'task.queued',
      payload: {
        previousStatus: TaskExecutionStatus.READY,
        attemptCount,
        retry: attemptCount > 0,
        ...(outbox?.id ? { outboxId: outbox.id } : {}),
        ...correlationFields,
      },
    });
    recordTaskTransition('queued', attemptCount > 0);
    return {
      queued: true,
      attemptCount,
      workflowExecutionId,
      outboxId: outbox?.id,
    };
  }

  private async areDependenciesSatisfied(
    transaction: Prisma.TransactionClient,
    taskExecution: {
      workflowExecutionId: string;
      workflowVersionId: string;
      taskDefinitionId: string;
    },
  ): Promise<boolean> {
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

    return (
      evaluateDependencySet(
        dependencies.map((dependency) => ({
          predecessorTaskId: dependency.predecessorTaskId,
          condition: dependency.condition,
          predecessorStatus: predecessorStatuses.get(
            dependency.predecessorTaskId,
          ),
        })),
      ) === 'satisfied'
    );
  }
}

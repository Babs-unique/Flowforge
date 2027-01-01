import type { ConfigService } from '@nestjs/config';
import {
  DependencyCondition,
  OutboxStatus,
  TaskExecutionStatus,
  WorkflowExecutionStatus,
} from '../../generated/prisma/client.js';
import { DependencyService } from '../../dependency/services/dependency.service.js';
import type { PrismaService } from '../../prisma/services/prisma.service.js';
import { OutboxPublisherService } from '../../scheduler/outbox/outbox-publisher.service.js';
import { appendWorkflowEvents } from '../audit/audit.js';
import { runWithObservabilityContext } from '../context/context.js';
import { MetricsRegistry } from '../metrics/metrics.js';

const TRACE_ID = 'a'.repeat(32);

describe('phase 9 dependency evaluation load', () => {
  it('evaluates a wide blocked graph with a bounded number of read queries', async () => {
    const workflowExecutionId = 'execution-wide';
    const workflowVersionId = 'version-wide';
    const taskCount = 200;
    const blockedTasks = Array.from({ length: taskCount }, (_, index) => ({
      id: `task-${index}`,
      workflowExecutionId,
      workflowVersionId,
      taskDefinitionId: `definition-${index}`,
      taskDefinition: {
        handlerKey: index === 0 ? 'approval.gate' : 'example.echo',
      },
      workflowExecution: {
        correlationId: 'corr-wide',
        traceId: TRACE_ID,
      },
    }));
    const dependencies = blockedTasks.map((task) => ({
      workflowVersionId,
      dependentTaskId: task.taskDefinitionId,
      predecessorTaskId: 'root-definition',
      condition: DependencyCondition.SUCCESS,
    }));

    const transaction = {
      taskExecution: {
        findMany: vi
          .fn()
          .mockResolvedValueOnce(blockedTasks)
          .mockResolvedValueOnce([
            {
              workflowVersionId,
              taskDefinitionId: 'root-definition',
              status: TaskExecutionStatus.COMPLETED,
            },
          ]),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      taskDependency: { findMany: vi.fn().mockResolvedValue(dependencies) },
      approvalRequest: {
        create: vi.fn().mockResolvedValue({ id: 'approval-1' }),
      },
      workflowEvent: { create: vi.fn().mockResolvedValue({ id: 'event-1' }) },
    };
    const service = new DependencyService({} as PrismaService);

    const changed = await service.evaluateBlockedTaskDependencies(
      transaction as never,
      workflowExecutionId,
    );

    expect(changed).toBe(taskCount);
    expect(transaction.taskExecution.findMany).toHaveBeenCalledTimes(2);
    expect(transaction.taskDependency.findMany).toHaveBeenCalledTimes(1);
    expect(transaction.taskExecution.updateMany).toHaveBeenCalledTimes(
      taskCount,
    );
    expect(transaction.approvalRequest.create).toHaveBeenCalledTimes(1);
    expect(transaction.workflowEvent.create).toHaveBeenCalledTimes(taskCount);
    expect(
      transaction.workflowEvent.create.mock.calls[0]?.[0]?.data?.payload,
    ).toMatchObject({
      correlationId: 'corr-wide',
      traceId: TRACE_ID,
    });
  });

  it('does not issue per-task writes when every predecessor is still running', async () => {
    const workflowExecutionId = 'execution-pending';
    const workflowVersionId = 'version-pending';
    const taskCount = 150;
    const blockedTasks = Array.from({ length: taskCount }, (_, index) => ({
      id: `pending-task-${index}`,
      workflowExecutionId,
      workflowVersionId,
      taskDefinitionId: `pending-definition-${index}`,
      taskDefinition: { handlerKey: 'example.echo' },
      workflowExecution: { correlationId: 'corr-pending', traceId: TRACE_ID },
    }));
    const transaction = {
      taskExecution: {
        findMany: vi
          .fn()
          .mockResolvedValueOnce(blockedTasks)
          .mockResolvedValueOnce(
            blockedTasks.map((task) => ({
              workflowVersionId,
              taskDefinitionId: task.taskDefinitionId,
              status: TaskExecutionStatus.RUNNING,
            })),
          ),
        updateMany: vi.fn(),
      },
      taskDependency: {
        findMany: vi.fn().mockResolvedValue(
          blockedTasks.map((task) => ({
            workflowVersionId,
            dependentTaskId: task.taskDefinitionId,
            predecessorTaskId: task.taskDefinitionId,
            condition: DependencyCondition.SUCCESS,
          })),
        ),
      },
      approvalRequest: { create: vi.fn() },
      workflowEvent: { create: vi.fn() },
    };
    const service = new DependencyService({} as PrismaService);

    await expect(
      service.evaluateBlockedTaskDependencies(
        transaction as never,
        workflowExecutionId,
      ),
    ).resolves.toBe(0);
    expect(transaction.taskExecution.findMany).toHaveBeenCalledTimes(2);
    expect(transaction.taskDependency.findMany).toHaveBeenCalledTimes(1);
    expect(transaction.taskExecution.updateMany).not.toHaveBeenCalled();
    expect(transaction.approvalRequest.create).not.toHaveBeenCalled();
    expect(transaction.workflowEvent.create).not.toHaveBeenCalled();
  });

  it('cascades skipped branches through a deep graph in linear queries per pass', async () => {
    const depth = 60;
    const workflowExecutionId = 'execution-deep';
    const workflowVersionId = 'version-deep';
    const statuses = new Map<string, TaskExecutionStatus>();
    const tasks = new Map<
      string,
      {
        id: string;
        workflowExecutionId: string;
        workflowVersionId: string;
        taskDefinitionId: string;
        taskDefinition: { handlerKey: string };
        workflowExecution: { correlationId: string; traceId: string };
      }
    >();
    statuses.set('definition-0', TaskExecutionStatus.FAILED);
    tasks.set('definition-0', {
      id: 'task-0',
      workflowExecutionId,
      workflowVersionId,
      taskDefinitionId: 'definition-0',
      taskDefinition: { handlerKey: 'example.fail' },
      workflowExecution: { correlationId: 'corr-deep', traceId: TRACE_ID },
    });
    for (let index = 1; index <= depth; index += 1) {
      statuses.set(`definition-${index}`, TaskExecutionStatus.BLOCKED);
      tasks.set(`definition-${index}`, {
        id: `task-${index}`,
        workflowExecutionId,
        workflowVersionId,
        taskDefinitionId: `definition-${index}`,
        taskDefinition: { handlerKey: 'example.echo' },
        workflowExecution: { correlationId: 'corr-deep', traceId: TRACE_ID },
      });
    }
    const dependencies = Array.from({ length: depth }, (_, index) => ({
      workflowVersionId,
      dependentTaskId: `definition-${index + 1}`,
      predecessorTaskId: `definition-${index}`,
      condition: DependencyCondition.SUCCESS,
    }));
    const taskById = new Map(
      [...tasks.values()].map((task) => [task.id, task] as const),
    );
    const createEvent = vi.fn().mockResolvedValue({ id: 'event' });
    const updateMany = vi.fn(
      async (args: {
        where: { id: string; status?: TaskExecutionStatus };
        data: { status: TaskExecutionStatus };
      }) => {
        const task = taskById.get(args.where.id);
        if (!task) return { count: 0 };
        if (
          args.where.status !== undefined &&
          statuses.get(task.taskDefinitionId) !== args.where.status
        ) {
          return { count: 0 };
        }
        statuses.set(task.taskDefinitionId, args.data.status);
        return { count: 1 };
      },
    );
    const findMany = vi.fn(
      async (args: {
        where?: {
          status?: TaskExecutionStatus;
          workflowExecutionId?: string;
          workflowVersionId?: { in: string[] };
          taskDefinitionId?: { in: string[] };
        };
      }) => {
        if (args.where?.status === TaskExecutionStatus.BLOCKED) {
          return [...tasks.values()].filter(
            (task) =>
              task.workflowExecutionId === args.where?.workflowExecutionId &&
              statuses.get(task.taskDefinitionId) ===
                TaskExecutionStatus.BLOCKED,
          );
        }
        const ids = args.where?.taskDefinitionId?.in ?? [];
        return ids.flatMap((taskDefinitionId) => {
          const task = tasks.get(taskDefinitionId);
          if (!task) return [];
          return [
            {
              workflowVersionId: task.workflowVersionId,
              taskDefinitionId,
              status: statuses.get(taskDefinitionId),
            },
          ];
        });
      },
    );
    const findDependencies = vi.fn(
      async (args: { where?: { dependentTaskId?: { in: string[] } } }) => {
        const requested = new Set(args.where?.dependentTaskId?.in ?? []);
        return dependencies.filter((dependency) =>
          requested.has(dependency.dependentTaskId),
        );
      },
    );
    const transaction = {
      taskExecution: { findMany, updateMany },
      taskDependency: { findMany: findDependencies },
      approvalRequest: { create: vi.fn() },
      workflowEvent: { create: createEvent },
    };
    const service = new DependencyService({} as PrismaService);

    let passes = 0;
    for (;;) {
      passes += 1;
      const changed = await service.evaluateBlockedTaskDependencies(
        transaction as never,
        workflowExecutionId,
      );
      if (changed === 0) break;
      if (passes > depth + 5) {
        throw new Error('Skipped branch cascade did not converge');
      }
    }

    expect(passes).toBe(depth + 1);
    for (let index = 1; index <= depth; index += 1) {
      expect(statuses.get(`definition-${index}`)).toBe(
        TaskExecutionStatus.SKIPPED,
      );
    }
    // One dependency read per pass instead of O(depth^2) per-task reads.
    expect(findDependencies).toHaveBeenCalledTimes(depth);
    expect(findMany).toHaveBeenCalledTimes(depth * 2 + 1);
    expect(updateMany).toHaveBeenCalledTimes(depth);
    expect(createEvent).toHaveBeenCalledTimes(depth);
    expect(updateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: TaskExecutionStatus.READY }),
      }),
    );
  });
});

describe('phase 9 metrics cardinality and telemetry safety', () => {
  it('caps series per metric and keeps incrementing existing series', () => {
    const registry = new MetricsRegistry();
    for (let index = 0; index < 1200; index += 1) {
      registry.increment(
        'flowforge_phase9_cap_total',
        { operation: `operation-${index}` },
        1,
        'cap test',
      );
    }
    const rendered = registry.render();
    expect(rendered).toContain(
      'flowforge_phase9_cap_total{operation="operation-0"} 1',
    );
    expect(rendered).toContain(
      'flowforge_phase9_cap_total{operation="operation-999"} 1',
    );
    expect(rendered).not.toContain(
      'flowforge_phase9_cap_total{operation="operation-1000"}',
    );
    expect(rendered).toContain(
      'flowforge_telemetry_dropped_observations_total{service="api",environment="test"} 200',
    );

    registry.increment(
      'flowforge_phase9_cap_total',
      { operation: 'operation-0' },
      1,
      'cap test',
    );
    expect(registry.render()).toContain(
      'flowforge_phase9_cap_total{operation="operation-0"} 2',
    );
  });

  it('drops disallowed high-cardinality labels and survives invalid observations', () => {
    const registry = new MetricsRegistry();
    registry.increment('flowforge_phase9_labels_total', {
      outcome: 'ok',
      workflowExecutionId: 'per-execution-id',
      taskExecutionId: 'per-task-id',
    });
    registry.increment('invalid metric name', { outcome: 'ok' });
    registry.observe(
      'flowforge_phase9_histogram_seconds',
      { operation: 'x' },
      -1,
    );
    registry.observe(
      'flowforge_phase9_histogram_seconds',
      { operation: 'x' },
      Number.NaN,
    );
    registry.setGauge(
      'flowforge_phase9_gauge',
      { operation: 'x' },
      Number.POSITIVE_INFINITY,
    );

    const rendered = registry.render();
    expect(rendered).toContain('flowforge_phase9_labels_total{outcome="ok"} 1');
    expect(rendered).not.toContain('per-execution-id');
    expect(rendered).not.toContain('per-task-id');
    expect(rendered).not.toContain('invalid metric name');
    expect(rendered).not.toContain('flowforge_phase9_histogram_seconds_bucket');
    expect(rendered).toContain('flowforge_process_uptime_seconds');
  });
});

describe('phase 9 workflow event batching', () => {
  it('writes many events with a single createMany call and sanitized correlation metadata', async () => {
    const createMany = vi.fn().mockResolvedValue({ count: 300 });
    const create = vi.fn();
    const events = Array.from({ length: 300 }, (_, index) => ({
      workflowExecutionId: 'execution-batch',
      taskExecutionId: `task-${index}`,
      eventType: 'task.queued',
      payload: {
        attemptCount: index,
        token: 'must-not-be-stored',
        input: { secret: 'must-not-be-stored' },
      },
    }));

    await runWithObservabilityContext(
      { correlationId: 'corr-batch', traceId: TRACE_ID },
      () =>
        appendWorkflowEvents(
          { workflowEvent: { createMany, create } as never },
          events,
        ),
    );

    expect(createMany).toHaveBeenCalledTimes(1);
    expect(create).not.toHaveBeenCalled();
    const rows = createMany.mock.calls[0]?.[0]?.data as Array<{
      payload: Record<string, unknown>;
    }>;
    expect(rows).toHaveLength(300);
    expect(rows[0]?.payload).toMatchObject({
      attemptCount: 0,
      correlationId: 'corr-batch',
      traceId: TRACE_ID,
    });
    expect(rows[0]?.payload).not.toHaveProperty('token');
    expect(rows[0]?.payload).not.toHaveProperty('input');
  });

  it('falls back to create for partial transaction mocks and no-ops for empty batches', async () => {
    const create = vi.fn().mockResolvedValue({ id: 'event' });
    await appendWorkflowEvents({ workflowEvent: { create } as never }, [
      {
        workflowExecutionId: 'execution-1',
        eventType: 'task.ready',
      },
      {
        workflowExecutionId: 'execution-1',
        eventType: 'task.queued',
      },
    ]);
    expect(create).toHaveBeenCalledTimes(2);
    expect(create.mock.calls[0]?.[0]?.data).toMatchObject({
      workflowExecutionId: 'execution-1',
      eventType: 'task.ready',
    });

    const emptyCreate = vi.fn();
    await appendWorkflowEvents(
      { workflowEvent: { create: emptyCreate } as never },
      [],
    );
    expect(emptyCreate).not.toHaveBeenCalled();
  });
});

describe('phase 9 outbox batch publication', () => {
  function createBatchHarness(count: number) {
    const now = new Date('2026-12-30T00:00:00.000Z');
    const records = Array.from({ length: count }, (_, index) => ({
      id: `outbox-${index}`,
      eventType: 'task.execution.dispatch',
      aggregateType: 'TaskExecution',
      aggregateId: `task-${index}`,
      payload: {
        taskExecutionId: `task-${index}`,
        workflowExecutionId: 'pipeline-execution',
        correlationId: 'corr-pipeline',
        traceId: TRACE_ID,
      },
      status: OutboxStatus.PENDING,
      attempts: 0,
      nextAttemptAt: null,
      lockedAt: null,
      createdAt: new Date(now.getTime() - (count - index) * 1000),
      updatedAt: now,
      publishedAt: null,
      lastError: null,
    }));
    const taskExecution = {
      findMany: vi.fn().mockResolvedValue(
        records.map((record) => ({
          id: record.aggregateId,
          status: TaskExecutionStatus.QUEUED,
          workflowExecution: { status: WorkflowExecutionStatus.RUNNING },
        })),
      ),
      findUnique: vi.fn(),
    };
    const transaction = {
      outbox: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
      workflowEvent: {
        createMany: vi.fn().mockResolvedValue({ count }),
      },
    };
    const prisma = {
      outbox: {
        findMany: vi.fn().mockResolvedValue(records),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      taskExecution,
      $transaction: vi.fn(
        async (callback: (client: typeof transaction) => Promise<unknown>) =>
          callback(transaction),
      ),
    };
    const queue = { add: vi.fn().mockResolvedValue({}) };
    const config = {
      get: vi.fn((_key: string, fallback: unknown) => fallback),
    } as unknown as ConfigService;
    return {
      publisher: new OutboxPublisherService(
        prisma as unknown as PrismaService,
        queue as never,
        config,
      ),
      prisma,
      transaction,
      queue,
      now,
      records,
    };
  }

  it('publishes 80 rows with one task lookup and one acknowledgement transaction', async () => {
    const { publisher, prisma, transaction, queue, now } =
      createBatchHarness(80);

    await expect(publisher.publishBatch(now)).resolves.toEqual({
      published: 80,
      failed: 0,
    });

    expect(prisma.outbox.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.taskExecution.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.taskExecution.findUnique).not.toHaveBeenCalled();
    expect(prisma.outbox.updateMany).toHaveBeenCalledTimes(80);
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(transaction.outbox.updateMany).toHaveBeenCalledTimes(80);
    expect(transaction.workflowEvent.createMany).toHaveBeenCalledTimes(1);
    const events = transaction.workflowEvent.createMany.mock.calls[0]?.[0]
      ?.data as Array<{
      eventType: string;
      payload: Record<string, unknown>;
    }>;
    expect(events).toHaveLength(80);
    expect(events[0]).toMatchObject({
      eventType: 'task.dispatch_published',
      payload: {
        outboxId: 'outbox-0',
        attempt: 1,
        jobId: 'outbox-0',
        correlationId: 'corr-pipeline',
        traceId: TRACE_ID,
      },
    });
    expect(queue.add).toHaveBeenCalledTimes(80);
    expect(queue.add).toHaveBeenNthCalledWith(
      1,
      'execute-task',
      {
        taskExecutionId: 'task-0',
        workflowExecutionId: 'pipeline-execution',
        correlationId: 'corr-pipeline',
        traceId: TRACE_ID,
      },
      { jobId: 'outbox-0' },
    );
  });

  it('skips non-dispatchable rows before claiming them in a batch', async () => {
    const { publisher, prisma, transaction, queue, now, records } =
      createBatchHarness(20);
    prisma.taskExecution.findMany.mockResolvedValue(
      records.map((record, index) => ({
        id: record.aggregateId,
        status:
          index < 5
            ? TaskExecutionStatus.CANCELLED
            : TaskExecutionStatus.QUEUED,
        workflowExecution: { status: WorkflowExecutionStatus.RUNNING },
      })),
    );

    await expect(publisher.publishBatch(now)).resolves.toEqual({
      published: 15,
      failed: 0,
    });

    expect(prisma.outbox.updateMany).toHaveBeenCalledTimes(5 + 15);
    expect(
      prisma.outbox.updateMany.mock.calls
        .slice(0, 5)
        .map((call) => call[0].data),
    ).toEqual(
      Array.from({ length: 5 }, () => ({
        status: OutboxStatus.CANCELLED,
        nextAttemptAt: null,
        lockedAt: null,
        lastError: 'Task execution is no longer dispatchable',
      })),
    );
    expect(queue.add).toHaveBeenCalledTimes(15);
    expect(transaction.workflowEvent.createMany).toHaveBeenCalledTimes(1);
    expect(
      transaction.workflowEvent.createMany.mock.calls[0]?.[0]?.data,
    ).toHaveLength(15);
  });
});

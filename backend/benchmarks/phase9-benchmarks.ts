import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import pg from 'pg';
import { Logger } from '@nestjs/common';
import { Queue, Worker } from 'bullmq';
import {
  DependencyCondition,
  OrganizationRole,
  TaskAttemptStatus,
  TaskExecutionStatus,
  WorkflowExecutionStatus,
  WorkflowVersionStatus,
} from '../src/generated/prisma/client.js';
import { PrismaService } from '../src/prisma/services/prisma.service.js';
import { DependencyService } from '../src/dependency/services/dependency.service.js';
import { evaluateDependencySet } from '../src/dependency/evaluators/dependency-evaluator.js';
import { ExecutionsService } from '../src/executions/services/executions.service.js';
import { ListExecutionEventsDto } from '../src/executions/dto/list-execution-events.dto.js';
import { ListExecutionTasksDto } from '../src/executions/dto/list-execution-tasks.dto.js';
import { GraphService } from '../src/graph/services/graph.service.js';
import { WorkflowGraphService } from '../src/graph/services/workflowGraph.service.js';
import { SchedulerLoopService } from '../src/scheduler/engine/scheduler-loop.service.js';
import { OutboxPublisherService } from '../src/scheduler/outbox/outbox-publisher.service.js';
import { SchedulerService } from '../src/scheduler/engine/scheduler.service.js';
import { TaskExecutionService } from '../src/worker/execution/task-execution.service.js';

// Benchmarks are intentionally noisy at the service layer; suppress Nest logs
// so the generated report stays readable.
const silentLogger = {
  log: () => undefined,
  error: () => undefined,
  warn: () => undefined,
  debug: () => undefined,
  verbose: () => undefined,
  fatal: () => undefined,
};
Logger.overrideLogger(silentLogger as never);

const rawDatabaseUrl = process.env.DATABASE_URL;
if (!rawDatabaseUrl) {
  throw new Error('DATABASE_URL is required to run Phase 9 benchmarks');
}

const runId = randomUUID().slice(0, 8);
const benchmarkDatabaseName = `flowforge_bench_${process.pid}_${Date.now()}`;
const benchmarkUrl = (() => {
  const url = new URL(rawDatabaseUrl);
  url.pathname = `/${benchmarkDatabaseName}`;
  return url.toString();
})();
const adminUrl = (() => {
  const url = new URL(rawDatabaseUrl);
  url.pathname = '/postgres';
  return url.toString();
})();

interface SampleSummary {
  count: number;
  totalMs: number;
  meanMs: number;
  minMs: number;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
  opsPerSec: number;
}

function summarize(samples: number[]): SampleSummary {
  if (samples.length === 0) {
    return {
      count: 0,
      totalMs: 0,
      meanMs: 0,
      minMs: 0,
      p50Ms: 0,
      p95Ms: 0,
      maxMs: 0,
      opsPerSec: 0,
    };
  }
  const sorted = [...samples].sort((left, right) => left - right);
  const totalMs = sorted.reduce((sum, value) => sum + value, 0);
  const percentile = (fraction: number) => {
    const index = Math.min(
      sorted.length - 1,
      Math.max(0, Math.ceil(fraction * sorted.length) - 1),
    );
    return sorted[index] ?? 0;
  };
  return {
    count: sorted.length,
    totalMs: round(totalMs),
    meanMs: round(totalMs / sorted.length),
    minMs: round(sorted[0] ?? 0),
    p50Ms: round(percentile(0.5)),
    p95Ms: round(percentile(0.95)),
    maxMs: round(sorted[sorted.length - 1] ?? 0),
    opsPerSec: totalMs > 0 ? round((sorted.length / totalMs) * 1000) : 0,
  };
}

function round(value: number, digits = 3): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function nowMs(): number {
  return Number(process.hrtime.bigint()) / 1e6;
}

async function timeMs<T>(callback: () => Promise<T>): Promise<{
  result: T;
  durationMs: number;
}> {
  const started = nowMs();
  const result = await callback();
  return { result, durationMs: nowMs() - started };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createConfig(values: Record<string, unknown>) {
  return {
    get: (key: string, fallback?: unknown) =>
      key in values ? values[key] : fallback,
    getOrThrow: (key: string) => {
      if (!(key in values)) throw new Error(`Missing config key ${key}`);
      return values[key];
    },
  } as never;
}

interface QueryStats {
  queries: number;
  queryMs: number;
  byOperation: Record<string, number>;
  transactions: number;
  transactionMs: number;
  transactionDurationsMs: number[];
}

function createStatistics(): QueryStats {
  return {
    queries: 0,
    queryMs: 0,
    byOperation: {},
    transactions: 0,
    transactionMs: 0,
    transactionDurationsMs: [],
  };
}

function resetStatistics(stats: QueryStats): void {
  stats.queries = 0;
  stats.queryMs = 0;
  stats.byOperation = {};
  stats.transactions = 0;
  stats.transactionMs = 0;
  stats.transactionDurationsMs = [];
}

function statisticsSnapshot(stats: QueryStats) {
  return {
    queries: stats.queries,
    queryMs: round(stats.queryMs),
    byOperation: { ...stats.byOperation },
    transactions: stats.transactions,
    transactionMs: round(stats.transactionMs),
    transactionDurations: summarize(stats.transactionDurationsMs),
  };
}

function instrumentPrisma<T extends object>(base: T, stats: QueryStats): T {
  const record = (operation: string, started: number): void => {
    stats.queries += 1;
    stats.queryMs += nowMs() - started;
    stats.byOperation[operation] = (stats.byOperation[operation] ?? 0) + 1;
  };
  const settle = (
    operation: string,
    started: number,
    result: unknown,
  ): unknown => {
    if (
      result !== null &&
      (typeof result === 'object' || typeof result === 'function') &&
      typeof (result as PromiseLike<unknown>).then === 'function'
    ) {
      return Promise.resolve(result).finally(() => record(operation, started));
    }
    record(operation, started);
    return result;
  };

  const wrapClient = (client: object): object => {
    const delegateCache = new WeakMap<object, Map<string, object>>();
    const proxyCache = new WeakMap<object, object>();

    const wrapDelegate = (delegate: object, model: string): object => {
      let modelCache = delegateCache.get(delegate);
      if (!modelCache) {
        modelCache = new Map();
        delegateCache.set(delegate, modelCache);
      }
      const existing = modelCache.get(model);
      if (existing) return existing;
      const proxy = new Proxy(delegate, {
        get(target, property) {
          if (property === 'then') return undefined;
          const value = Reflect.get(target, property, target);
          if (typeof value !== 'function') return value;
          return (...args: unknown[]) => {
            const started = nowMs();
            const operation = `${model}.${String(property)}`;
            try {
              return settle(
                operation,
                started,
                (value as (...inner: unknown[]) => unknown).apply(target, args),
              );
            } catch (error) {
              record(operation, started);
              throw error;
            }
          };
        },
      });
      modelCache.set(model, proxy);
      return proxy;
    };

    const wrapNested = (nested: object): object => {
      const cached = proxyCache.get(nested);
      if (cached) return cached;
      const proxy = new Proxy(nested, {
        get(target, property) {
          if (property === 'then') return undefined;
          if (property === '$transaction') {
            return async (...args: unknown[]) => {
              const transactionStart = nowMs();
              try {
                const transaction = Reflect.get(
                  target,
                  '$transaction',
                  target,
                ) as (...inner: unknown[]) => Promise<unknown>;
                if (typeof args[0] === 'function') {
                  return await transaction.call(
                    target,
                    (transactionClient: object) =>
                      (args[0] as (tx: object) => unknown)(
                        wrapNested(transactionClient),
                      ),
                    args[1],
                  );
                }
                return await transaction.apply(target, args);
              } finally {
                const duration = nowMs() - transactionStart;
                stats.transactions += 1;
                stats.transactionMs += duration;
                stats.transactionDurationsMs.push(duration);
              }
            };
          }
          const value = Reflect.get(target, property, target);
          if (typeof value === 'function') {
            if (
              property === '$queryRaw' ||
              property === '$queryRawUnsafe' ||
              property === '$executeRaw' ||
              property === '$executeRawUnsafe'
            ) {
              return (...args: unknown[]) => {
                const started = nowMs();
                try {
                  return settle(
                    String(property),
                    started,
                    (value as (...inner: unknown[]) => unknown).apply(
                      target,
                      args,
                    ),
                  );
                } catch (error) {
                  record(String(property), started);
                  throw error;
                }
              };
            }
            return value.bind(target);
          }
          if (
            value !== null &&
            typeof value === 'object' &&
            typeof property === 'string' &&
            /^[a-z]/.test(property)
          ) {
            return wrapDelegate(value, property);
          }
          return value;
        },
      });
      proxyCache.set(nested, proxy);
      return proxy;
    };
    return wrapNested(client);
  };

  return wrapClient(base) as T;
}

type GraphKind = 'deep' | 'wide' | 'diamond' | 'large';

interface GraphSpec {
  kind: GraphKind;
  keys: string[];
  edges: Array<[string, string]>;
}

function createGraphSpec(kind: GraphKind): GraphSpec {
  if (kind === 'deep') {
    const keys = Array.from({ length: 100 }, (_, index) => `t-${index}`);
    const edges: Array<[string, string]> = [];
    for (let index = 0; index < keys.length - 1; index += 1) {
      edges.push([keys[index]!, keys[index + 1]!]);
    }
    return { kind, keys, edges };
  }
  if (kind === 'wide') {
    return {
      kind,
      keys: Array.from({ length: 200 }, (_, index) => `w-${index}`),
      edges: [],
    };
  }
  if (kind === 'diamond') {
    const branches = 25;
    const keys = ['root'];
    for (let index = 0; index < branches; index += 1) {
      keys.push(`b-${index}`);
    }
    keys.push('join');
    const edges: Array<[string, string]> = [];
    for (let index = 0; index < branches; index += 1) {
      edges.push(['root', `b-${index}`]);
      edges.push([`b-${index}`, 'join']);
    }
    return { kind, keys, edges };
  }
  const layers = 20;
  const width = 25;
  const keys: string[] = [];
  for (let layer = 0; layer < layers; layer += 1) {
    for (let column = 0; column < width; column += 1) {
      keys.push(`l${layer}-c${column}`);
    }
  }
  const edges: Array<[string, string]> = [];
  for (let layer = 0; layer < layers - 1; layer += 1) {
    for (let column = 0; column < width; column += 1) {
      edges.push([`l${layer}-c${column}`, `l${layer + 1}-c${column}`]);
      edges.push([
        `l${layer}-c${column}`,
        `l${layer + 1}-c${(column + 1) % width}`,
      ]);
    }
  }
  return { kind, keys, edges };
}

interface BaseFixture {
  userId: string;
  organizationId: string;
}

interface GraphFixture {
  id: string;
  name: string;
  workflowId: string;
  versionId: string;
  spec: GraphSpec;
  taskDefinitionIds: Map<string, string>;
}

interface ExecutionFixture {
  id: string;
  workflowId: string;
  versionId: string;
  taskExecutions: Array<{ id: string; taskDefinitionId: string }>;
}

const scenarioResults: Array<Record<string, unknown>> = [];
const processStartMemory = process.memoryUsage();
let peakRss = processStartMemory.rss;
const globalStarted = nowMs();

function trackMemory(): void {
  const current = process.memoryUsage();
  if (current.rss > peakRss) peakRss = current.rss;
}

function recordScenario(
  name: string,
  category: string,
  durationMs: number,
  details: Record<string, unknown>,
): void {
  trackMemory();
  scenarioResults.push({
    name,
    category,
    durationMs: round(durationMs),
    ...details,
  });
}

async function main(): Promise<void> {
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query(`CREATE DATABASE "${benchmarkDatabaseName}"`);
  let prismaRaw: PrismaService | undefined;
  try {
    execFileSync('npx', ['prisma', 'migrate', 'deploy'], {
      env: { ...process.env, DATABASE_URL: benchmarkUrl },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    prismaRaw = new PrismaService(createConfig({ DATABASE_URL: benchmarkUrl }));
    await prismaRaw.$connect();

    const stats = createStatistics();
    const prisma = instrumentPrisma(prismaRaw, stats) as PrismaService;

    const migrations = await prismaRaw
      .$queryRawUnsafe<Array<{ migration_name: string }>>(
        'SELECT migration_name FROM "_prisma_migrations" ORDER BY finished_at ASC',
      )
      .catch(() => []);

    const base = await createBaseFixture(prismaRaw);
    const config = createConfig({
      DATABASE_URL: benchmarkUrl,
      SCHEDULER_POLL_INTERVAL_MS: 5000,
      SCHEDULER_BATCH_SIZE: 100,
      OUTBOX_PUBLISH_TIMEOUT_MS: 5000,
      WORKER_LEASE_DURATION_MS: 30000,
      WORKER_HEARTBEAT_INTERVAL_MS: 10000,
      HEALTH_CACHE_TTL_MS: 5000,
      HEALTH_CHECK_TIMEOUT_MS: 2000,
    });
    const executions = new ExecutionsService(prisma);
    const dependencies = new DependencyService(prisma);
    const scheduler = new SchedulerService(prisma, dependencies);
    const taskExecutions = new TaskExecutionService(prisma, config);
    const graphService = new GraphService();
    const workflowGraph = new WorkflowGraphService(prisma, graphService);

    // ------------------------------------------------------------------
    // Polling overhead on an empty database (no pending/running rows).
    // ------------------------------------------------------------------
    {
      const loopConfig = createConfig({
        SCHEDULER_POLL_INTERVAL_MS: 1,
        SCHEDULER_BATCH_SIZE: 100,
      });
      const schedulerStub = {
        initializeExecution: async () => false,
        reconcileExecution: async () => null,
      } as unknown as SchedulerService;
      const loop = new SchedulerLoopService(
        prismaRaw,
        schedulerStub,
        loopConfig,
      );
      const cycleSamples: number[] = [];
      resetStatistics(stats);
      for (let index = 0; index < 10; index += 1) {
        const { durationMs } = await timeMs(() => loop.poll());
        cycleSamples.push(durationMs);
        await delay(2);
      }
      const cycleStats = summarize(cycleSamples);
      const guardLoop = new SchedulerLoopService(
        prismaRaw,
        schedulerStub,
        createConfig({
          SCHEDULER_POLL_INTERVAL_MS: 60_000,
          SCHEDULER_BATCH_SIZE: 100,
        }),
      );
      await guardLoop.poll();
      const guardSamples: number[] = [];
      const guardStart = nowMs();
      for (let index = 0; index < 10_000; index += 1) {
        const sampleStart = nowMs();
        await guardLoop.poll();
        guardSamples.push(nowMs() - sampleStart);
      }
      const guardTotal = nowMs() - guardStart;
      recordScenario(
        'polling_empty_database_cycles',
        'polling',
        cycleStats.totalMs,
        {
          samples: cycleStats,
          queriesPerCycle: stats.queries / 10,
          note: 'SchedulerLoopService poll on an empty isolated database',
        },
      );
      recordScenario(
        'polling_interval_guard_10000_ticks',
        'polling',
        guardTotal,
        {
          totalTicks: 10_000,
          perTickMs: round(guardTotal / 10_000, 5),
          opsPerSec: round((10_000 / guardTotal) * 1000),
        },
      );
    }

    // ------------------------------------------------------------------
    // Graph compile / large graph algorithm benchmarks.
    // ------------------------------------------------------------------
    for (const nodeCount of [1000, 5000]) {
      const graph = graphService.createGraph();
      for (let index = 0; index < nodeCount; index += 1) {
        graphService.addNode(graph, `n-${index}`);
        if (index > 0)
          graphService.addEdge(graph, `n-${index - 1}`, `n-${index}`);
      }
      const iterations = nodeCount === 5000 ? 20 : 50;
      const samples: number[] = [];
      for (let index = 0; index < iterations; index += 1) {
        const started = nowMs();
        const order = graphService.topologicalSort(graph);
        samples.push(nowMs() - started);
        if (order.length !== nodeCount) throw new Error('Bad topological sort');
      }
      const summary = summarize(samples);
      recordScenario(
        `graph_topological_sort_chain_${nodeCount}`,
        'graph',
        summary.totalMs,
        { nodes: nodeCount, iterations, samples: summary },
      );
    }

    // ------------------------------------------------------------------
    // Create shape fixtures once and reuse across graph/initialize/dispatch.
    // ------------------------------------------------------------------
    const fixtures = new Map<GraphKind, GraphFixture>();
    for (const kind of ['deep', 'wide', 'diamond', 'large'] as GraphKind[]) {
      fixtures.set(kind, await createGraphFixture(prismaRaw, base, kind));
    }

    for (const [kind, fixture] of fixtures) {
      const samples: number[] = [];
      resetStatistics(stats);
      for (let index = 0; index < 3; index += 1) {
        const { durationMs } = await timeMs(() =>
          workflowGraph.buildGraph(fixture.versionId),
        );
        samples.push(durationMs);
      }
      const summary = summarize(samples);
      recordScenario(
        `graph_build_from_database_${kind}`,
        'graph',
        summary.totalMs,
        {
          tasks: fixture.spec.keys.length,
          edges: fixture.spec.edges.length,
          iterations: samples.length,
          samples: summary,
          queriesPerBuild: stats.queries / samples.length,
        },
      );
    }

    // ------------------------------------------------------------------
    // Workflow execution creation + scheduler initialization/dispatch.
    // ------------------------------------------------------------------
    {
      const smallWide = await createGraphFixture(prismaRaw, base, 'wide', 10);
      const samples: number[] = [];
      resetStatistics(stats);
      for (let index = 0; index < 10; index += 1) {
        const { durationMs } = await timeMs(() =>
          executions.create(
            base.organizationId,
            smallWide.workflowId,
            base.userId,
            { input: { benchmark: index } },
          ),
        );
        samples.push(durationMs);
      }
      const summary = summarize(samples);
      recordScenario(
        'execution_create_transaction_10_tasks',
        'initialization',
        summary.totalMs,
        {
          iterations: samples.length,
          tasks: 10,
          samples: summary,
          queriesPerCall: stats.queries / samples.length,
          transactionsPerCall: stats.transactions / samples.length,
        },
      );
    }

    for (const [kind, fixture] of fixtures) {
      const execution = await executions.create(
        base.organizationId,
        fixture.workflowId,
        base.userId,
        { input: { shape: kind } },
      );
      resetStatistics(stats);
      const initialize = await timeMs(() =>
        scheduler.initializeExecution(execution.id),
      );
      const initializeStats = statisticsSnapshot(stats);
      resetStatistics(stats);
      const dispatch = await timeMs(() =>
        scheduler.dispatchReadyTasks(execution.id),
      );
      const dispatchStats = statisticsSnapshot(stats);
      recordScenario(
        `scheduler_initialize_and_dispatch_${kind}`,
        'scheduler',
        initialize.durationMs + dispatch.durationMs,
        {
          tasks: fixture.spec.keys.length,
          edges: fixture.spec.edges.length,
          initializeMs: round(initialize.durationMs),
          initializeStats,
          dispatchMs: round(dispatch.durationMs),
          dispatchStats,
          dispatchResult: dispatch.result,
        },
      );
    }

    // ------------------------------------------------------------------
    // Scheduler reconciliation scenarios.
    // ------------------------------------------------------------------
    {
      const deep = fixtures.get('deep')!;
      const execution = await executions.create(
        base.organizationId,
        deep.workflowId,
        base.userId,
        { input: { scenario: 'reconcile-release' } },
      );
      await scheduler.initializeExecution(execution.id);
      await scheduler.dispatchReadyTasks(execution.id);
      const rootTask = await prismaRaw.taskExecution.findFirstOrThrow({
        where: { workflowExecutionId: execution.id },
        orderBy: { taskDefinition: { taskKey: 'asc' } },
      });
      await prismaRaw.taskExecution.update({
        where: { id: rootTask.id },
        data: {
          status: TaskExecutionStatus.COMPLETED,
          completedAt: new Date(),
        },
      });
      resetStatistics(stats);
      const reconciled = await timeMs(() =>
        scheduler.reconcileExecution(execution.id),
      );
      const successorStatus = await prismaRaw.taskExecution.findFirst({
        where: { workflowExecutionId: execution.id, id: { not: rootTask.id } },
        orderBy: { taskDefinition: { taskKey: 'asc' } },
        select: { status: true },
      });
      recordScenario(
        'scheduler_reconcile_release_successor',
        'scheduler',
        reconciled.durationMs,
        {
          resultStatus: reconciled.result,
          successorStatus: successorStatus?.status,
          stats: statisticsSnapshot(stats),
        },
      );

      const wide = fixtures.get('wide')!;
      const wideExecution = await executions.create(
        base.organizationId,
        wide.workflowId,
        base.userId,
        { input: { scenario: 'reconcile-aggregate' } },
      );
      await scheduler.initializeExecution(wideExecution.id);
      await prismaRaw.taskExecution.updateMany({
        where: { workflowExecutionId: wideExecution.id },
        data: {
          status: TaskExecutionStatus.COMPLETED,
          completedAt: new Date(),
        },
      });
      resetStatistics(stats);
      const aggregated = await timeMs(() =>
        scheduler.reconcileExecution(wideExecution.id),
      );
      recordScenario(
        'scheduler_reconcile_aggregate_wide_200',
        'scheduler',
        aggregated.durationMs,
        {
          resultStatus: aggregated.result,
          tasks: 200,
          stats: statisticsSnapshot(stats),
        },
      );

      const contentionExecution = await executions.create(
        base.organizationId,
        wide.workflowId,
        base.userId,
        { input: { scenario: 'lock-contention' } },
      );
      await scheduler.initializeExecution(contentionExecution.id);
      await scheduler.dispatchReadyTasks(contentionExecution.id);
      resetStatistics(stats);
      const callSamples: number[] = [];
      const contentionStart = nowMs();
      const results = await Promise.all(
        Array.from({ length: 8 }, async () => {
          const { durationMs, result } = await timeMs(() =>
            scheduler.reconcileExecution(contentionExecution.id),
          );
          callSamples.push(durationMs);
          return result;
        }),
      );
      recordScenario(
        'scheduler_reconcile_lock_contention_8_callers',
        'concurrency',
        nowMs() - contentionStart,
        {
          callers: 8,
          callSamples: summarize(callSamples),
          results,
          stats: statisticsSnapshot(stats),
        },
      );
    }

    // ------------------------------------------------------------------
    // Dependency evaluation (pure and database-backed).
    // ------------------------------------------------------------------
    for (const edgeCount of [1, 10, 100, 1000]) {
      const inputs = Array.from({ length: edgeCount }, (_, index) => ({
        predecessorTaskId: `p-${index}`,
        condition: DependencyCondition.SUCCESS,
        predecessorStatus: TaskExecutionStatus.COMPLETED,
      }));
      const iterations =
        edgeCount === 1
          ? 5000
          : edgeCount === 10
            ? 2000
            : edgeCount === 100
              ? 500
              : 100;
      const samples: number[] = [];
      for (let index = 0; index < iterations; index += 1) {
        const started = nowMs();
        const evaluation = evaluateDependencySet(inputs);
        samples.push(nowMs() - started);
        if (evaluation !== 'satisfied') throw new Error('Bad evaluation');
      }
      const summary = summarize(samples);
      recordScenario(
        `dependency_evaluate_set_${edgeCount}_edges`,
        'dependency',
        summary.totalMs,
        {
          edges: edgeCount,
          iterations,
          samples: summary,
          opsPerSec: summary.opsPerSec,
        },
      );
    }

    {
      const diamond = fixtures.get('diamond')!;
      const dbSamples: number[] = [];
      let lastStats: ReturnType<typeof statisticsSnapshot> | undefined;
      for (let iteration = 0; iteration < 5; iteration += 1) {
        const execution = await executions.create(
          base.organizationId,
          diamond.workflowId,
          base.userId,
          { input: { scenario: 'dependency-db', iteration } },
        );
        await scheduler.initializeExecution(execution.id);
        await prismaRaw.taskExecution.updateMany({
          where: {
            workflowExecutionId: execution.id,
            taskDefinitionId: {
              in: [...diamond.taskDefinitionIds.entries()]
                .filter(([key]) => key.startsWith('b-'))
                .map(([, id]) => id),
            },
          },
          data: {
            status: TaskExecutionStatus.COMPLETED,
            completedAt: new Date(),
          },
        });
        const joinDefinitionId = diamond.taskDefinitionIds.get('join')!;
        const joinTask = await prismaRaw.taskExecution.findFirstOrThrow({
          where: {
            workflowExecutionId: execution.id,
            taskDefinitionId: joinDefinitionId,
          },
          select: { id: true },
        });
        resetStatistics(stats);
        const evaluation = await timeMs(() =>
          dependencies.evaluateTaskDependencies(joinTask.id),
        );
        if (evaluation.result !== 'ready')
          throw new Error('Join did not become ready');
        dbSamples.push(evaluation.durationMs);
        lastStats = statisticsSnapshot(stats);
      }
      recordScenario(
        'dependency_evaluate_database_diamond_join_25_predecessors',
        'dependency',
        dbSamples.reduce((a, b) => a + b, 0),
        {
          iterations: dbSamples.length,
          samples: summarize(dbSamples),
          lastCallStats: lastStats,
        },
      );
    }

    // ------------------------------------------------------------------
    // Worker throughput (claim + complete) at multiple concurrency levels.
    // ------------------------------------------------------------------
    const workerFixture = await createGraphFixture(prismaRaw, base, 'wide', 80);
    let inspectionExecution:
      | {
          execution: ExecutionFixture;
          workflowId: string;
          taskExecutionId: string;
        }
      | undefined;
    for (const concurrency of [1, 4, 8]) {
      const execution = (await executions.create(
        base.organizationId,
        workerFixture.workflowId,
        base.userId,
        { input: { scenario: 'worker-throughput', concurrency } },
      )) as unknown as ExecutionFixture;
      await scheduler.initializeExecution(execution.id);
      await scheduler.dispatchReadyTasks(execution.id);
      const queued = await prismaRaw.taskExecution.findMany({
        where: {
          workflowExecutionId: execution.id,
          status: TaskExecutionStatus.QUEUED,
        },
        orderBy: [{ taskDefinition: { taskKey: 'asc' } }, { id: 'asc' }],
        select: { id: true },
      });
      let cursor = 0;
      let completed = 0;
      resetStatistics(stats);
      const started = nowMs();
      await Promise.all(
        Array.from({ length: concurrency }, async (_, workerIndex) => {
          const workerId = `bench-worker-${concurrency}-${workerIndex}-${runId}`;
          while (cursor < queued.length) {
            const job = queued[cursor]!;
            cursor += 1;
            const claim = await taskExecutions.claim(job.id, workerId);
            if (!claim.claimed) {
              throw new Error(`Claim failed for ${job.id}: ${claim.reason}`);
            }
            const finished = await taskExecutions.complete(
              job.id,
              claim.attempt,
              { workerId, ok: true },
              workerId,
            );
            if (!finished) throw new Error(`Complete failed for ${job.id}`);
            completed += 1;
            if (workerIndex === 0 && concurrency === 1) {
              // captured below for inspection fixtures
            }
          }
        }),
      );
      const duration = nowMs() - started;
      recordScenario(
        `worker_claim_complete_concurrency_${concurrency}`,
        'worker',
        duration,
        {
          tasks: queued.length,
          completed,
          concurrency,
          jobsPerSec: round((completed / duration) * 1000),
          stats: statisticsSnapshot(stats),
        },
      );
      if (concurrency === 8) {
        inspectionExecution = {
          execution,
          workflowId: workerFixture.workflowId,
          taskExecutionId: queued[0]!.id,
        };
      }
    }

    // Heartbeat overhead across a batch of running leased tasks.
    {
      const heartbeatFixture = await createGraphFixture(
        prismaRaw,
        base,
        'wide',
        20,
      );
      const execution = (await executions.create(
        base.organizationId,
        heartbeatFixture.workflowId,
        base.userId,
        { input: { scenario: 'heartbeat' } },
      )) as unknown as ExecutionFixture;
      await scheduler.initializeExecution(execution.id);
      await scheduler.dispatchReadyTasks(execution.id);
      const queued = await prismaRaw.taskExecution.findMany({
        where: { workflowExecutionId: execution.id },
        select: { id: true },
      });
      const workerId = `bench-heartbeat-worker-${runId}`;
      const claims: Array<{
        id: string;
        attempt: Extract<
          Awaited<ReturnType<TaskExecutionService['claim']>>,
          { claimed: true }
        >['attempt'];
      }> = [];
      for (const job of queued) {
        const claim = await taskExecutions.claim(job.id, workerId);
        if (!claim.claimed) throw new Error('Heartbeat setup claim failed');
        claims.push({ id: job.id, attempt: claim.attempt });
      }
      resetStatistics(stats);
      const heartbeatStart = nowMs();
      const heartbeats = await Promise.all(
        claims.map((claim) =>
          taskExecutions.heartbeat(claim.id, claim.attempt, workerId),
        ),
      );
      const heartbeatDuration = nowMs() - heartbeatStart;
      if (heartbeats.some((value) => !value))
        throw new Error('Heartbeat failed');
      recordScenario(
        'worker_heartbeat_concurrency_20',
        'worker',
        heartbeatDuration,
        {
          tasks: claims.length,
          renewalsPerSec: round((claims.length / heartbeatDuration) * 1000),
          stats: statisticsSnapshot(stats),
        },
      );
    }

    // Concurrency contention on a single queued task.
    {
      const contentionFixture = await createGraphFixture(
        prismaRaw,
        base,
        'wide',
        1,
      );
      const execution = (await executions.create(
        base.organizationId,
        contentionFixture.workflowId,
        base.userId,
        { input: { scenario: 'claim-contention' } },
      )) as unknown as ExecutionFixture;
      await scheduler.initializeExecution(execution.id);
      await scheduler.dispatchReadyTasks(execution.id);
      const task = await prismaRaw.taskExecution.findFirstOrThrow({
        where: { workflowExecutionId: execution.id },
        select: { id: true },
      });
      resetStatistics(stats);
      const claimSamples: number[] = [];
      const contentionStart = nowMs();
      const claimResults = await Promise.all(
        Array.from({ length: 8 }, async (_, index) => {
          const { durationMs, result } = await timeMs(() =>
            taskExecutions.claim(task.id, `bench-claim-${index}-${runId}`),
          );
          claimSamples.push(durationMs);
          return result.claimed;
        }),
      );
      recordScenario(
        'worker_claim_lock_contention_8_callers',
        'concurrency',
        nowMs() - contentionStart,
        {
          callers: 8,
          successfulClaims: claimResults.filter(Boolean).length,
          callSamples: summarize(claimSamples),
          stats: statisticsSnapshot(stats),
        },
      );
    }

    // Retry promotion and expired-lease recovery load.
    {
      const retryFixture = await createGraphFixture(
        prismaRaw,
        base,
        'wide',
        40,
      );
      const retryExecution = (await executions.create(
        base.organizationId,
        retryFixture.workflowId,
        base.userId,
        { input: { scenario: 'retry-promotion' } },
      )) as unknown as ExecutionFixture;
      await scheduler.initializeExecution(retryExecution.id);
      await prismaRaw.taskExecution.updateMany({
        where: { workflowExecutionId: retryExecution.id },
        data: {
          status: TaskExecutionStatus.RETRY_WAIT,
          attemptCount: 1,
          nextRetryAt: new Date(Date.now() - 1000),
        },
      });
      resetStatistics(stats);
      const retryReconcile = await timeMs(() =>
        scheduler.reconcileExecution(retryExecution.id),
      );
      const retryStatuses = await prismaRaw.taskExecution.groupBy({
        by: ['status'],
        where: { workflowExecutionId: retryExecution.id },
        _count: { _all: true },
      });
      recordScenario(
        'scheduler_retry_promotion_40_due_tasks',
        'recovery',
        retryReconcile.durationMs,
        {
          resultStatus: retryReconcile.result,
          statuses: Object.fromEntries(
            retryStatuses.map((entry) => [entry.status, entry._count._all]),
          ),
          stats: statisticsSnapshot(stats),
        },
      );

      const recoveryFixture = await createGraphFixture(
        prismaRaw,
        base,
        'wide',
        20,
      );
      const recoveryExecution = (await executions.create(
        base.organizationId,
        recoveryFixture.workflowId,
        base.userId,
        { input: { scenario: 'lease-recovery' } },
      )) as unknown as ExecutionFixture;
      await scheduler.initializeExecution(recoveryExecution.id);
      await scheduler.dispatchReadyTasks(recoveryExecution.id);
      const queued = await prismaRaw.taskExecution.findMany({
        where: { workflowExecutionId: recoveryExecution.id },
        select: { id: true },
      });
      for (let index = 0; index < queued.length; index += 1) {
        const claim = await taskExecutions.claim(
          queued[index]!.id,
          `bench-recovery-worker-${index}-${runId}`,
        );
        if (!claim.claimed) throw new Error('Recovery setup claim failed');
      }
      await prismaRaw.executionLease.updateMany({
        where: {
          taskExecutionId: { in: queued.map((task) => task.id) },
        },
        data: { expiresAt: new Date(Date.now() - 5000) },
      });
      resetStatistics(stats);
      const recovery = await timeMs(() =>
        scheduler.reconcileExecution(recoveryExecution.id),
      );
      const recoveryStatuses = await prismaRaw.taskExecution.groupBy({
        by: ['status'],
        where: { workflowExecutionId: recoveryExecution.id },
        _count: { _all: true },
      });
      const timedOutAttempts = await prismaRaw.taskAttempt.count({
        where: {
          taskExecution: { workflowExecutionId: recoveryExecution.id },
          status: TaskAttemptStatus.TIMED_OUT,
        },
      });
      recordScenario(
        'scheduler_expired_lease_recovery_20_tasks',
        'recovery',
        recovery.durationMs,
        {
          resultStatus: recovery.result,
          timedOutAttempts,
          statuses: Object.fromEntries(
            recoveryStatuses.map((entry) => [entry.status, entry._count._all]),
          ),
          stats: statisticsSnapshot(stats),
        },
      );
    }

    // ------------------------------------------------------------------
    // Outbox publication benchmark with a no-op queue transport.
    // ------------------------------------------------------------------
    {
      // Isolate outbox publication from rows created by earlier scenarios so
      // the batch size and empty-poll measurements are exact.
      await prismaRaw.outbox.deleteMany({});
      const outboxFixture = await createGraphFixture(
        prismaRaw,
        base,
        'wide',
        80,
      );
      const execution = await executions.create(
        base.organizationId,
        outboxFixture.workflowId,
        base.userId,
        { input: { scenario: 'outbox-publication' } },
      );
      await scheduler.initializeExecution(execution.id);
      await scheduler.dispatchReadyTasks(execution.id);
      let addedJobs = 0;
      const fakeQueue = {
        add: async () => {
          addedJobs += 1;
          return { id: `fake-${addedJobs}` };
        },
      };
      const publisher = new OutboxPublisherService(
        prisma,
        fakeQueue as never,
        createConfig({
          SCHEDULER_POLL_INTERVAL_MS: 5000,
          SCHEDULER_BATCH_SIZE: 100,
          OUTBOX_PUBLISH_TIMEOUT_MS: 5000,
        }),
      );
      resetStatistics(stats);
      const publish = await timeMs(() =>
        publisher.publishBatch(new Date(Date.now() + 1000)),
      );
      recordScenario(
        'outbox_publish_batch_80_rows',
        'outbox',
        publish.durationMs,
        {
          published: publish.result.published,
          failed: publish.result.failed,
          addedJobs,
          publicationsPerSec: round(
            (publish.result.published / publish.durationMs) * 1000,
          ),
          queriesPerPublication: round(
            stats.queries / Math.max(1, publish.result.published),
            2,
          ),
          stats: statisticsSnapshot(stats),
        },
      );
      resetStatistics(stats);
      const emptyPoll = await timeMs(() => publisher.publishBatch());
      recordScenario(
        'outbox_empty_batch_poll',
        'outbox',
        emptyPoll.durationMs,
        {
          result: emptyPoll.result,
          stats: statisticsSnapshot(stats),
        },
      );
    }

    // ------------------------------------------------------------------
    // Redis/BullMQ transport throughput on an isolated queue.
    // ------------------------------------------------------------------
    const redisHost = process.env.REDIS_HOST ?? 'localhost';
    const redisPort = Number(process.env.REDIS_PORT ?? 6379);
    const redisPassword = process.env.REDIS_PASSWORD || undefined;
    const queueName = `flowforge-bench-${runId}`;
    const connection = {
      host: redisHost,
      port: redisPort,
      ...(redisPassword ? { password: redisPassword } : {}),
      maxRetriesPerRequest: null,
    } as never;
    {
      const queue = new Queue(queueName + '-add', { connection });
      try {
        await queue.waitUntilReady();
        const jobs = 200;
        resetStatistics(stats);
        const sequentialStart = nowMs();
        for (let index = 0; index < jobs; index += 1) {
          await queue.add('bench.job', { index });
        }
        const sequentialDuration = nowMs() - sequentialStart;
        recordScenario(
          'bullmq_queue_add_sequential_200',
          'redis',
          sequentialDuration,
          {
            jobs,
            jobsPerSec: round((jobs / sequentialDuration) * 1000),
          },
        );
        await queue.obliterate({ force: true });
        const bulkStart = nowMs();
        await queue.addBulk(
          Array.from({ length: jobs }, (_, index) => ({
            name: 'bench.bulk',
            data: { index },
          })),
        );
        const bulkDuration = nowMs() - bulkStart;
        recordScenario('bullmq_queue_add_bulk_200', 'redis', bulkDuration, {
          jobs,
          jobsPerSec: round((jobs / bulkDuration) * 1000),
        });
      } catch (error) {
        recordScenario('bullmq_queue_add_benchmarks', 'redis', 0, {
          skipped: true,
          reason: error instanceof Error ? error.message : String(error),
        });
      } finally {
        await queue.obliterate({ force: true }).catch(() => undefined);
        await queue.close().catch(() => undefined);
      }
    }
    {
      const queue = new Queue(queueName + '-worker', { connection });
      let worker: Worker | undefined;
      try {
        await queue.waitUntilReady();
        const jobs = 200;
        for (let index = 0; index < jobs; index += 1) {
          await queue.add('bench.worker.job', { index });
        }
        let completed = 0;
        const allDone = new Promise<void>((resolve, reject) => {
          const timeout = setTimeout(
            () => reject(new Error('BullMQ benchmark worker timed out')),
            30_000,
          );
          worker = new Worker(queueName + '-worker', async (job) => job.data, {
            connection,
            concurrency: 10,
          });
          worker.on('completed', () => {
            completed += 1;
            if (completed === jobs) {
              clearTimeout(timeout);
              resolve();
            }
          });
          worker.on('failed', (_job, error) => {
            clearTimeout(timeout);
            reject(error);
          });
          worker.on('error', (error) => {
            clearTimeout(timeout);
            reject(error);
          });
        });
        const started = nowMs();
        await allDone;
        const duration = nowMs() - started;
        recordScenario(
          'bullmq_worker_consume_200_concurrency_10',
          'redis',
          duration,
          {
            jobs,
            completed,
            jobsPerSec: round((completed / duration) * 1000),
          },
        );
      } catch (error) {
        recordScenario('bullmq_worker_consume_benchmark', 'redis', 0, {
          skipped: true,
          reason: error instanceof Error ? error.message : String(error),
        });
      } finally {
        await worker?.close().catch(() => undefined);
        await queue.obliterate({ force: true }).catch(() => undefined);
        await queue.close().catch(() => undefined);
      }
    }

    // ------------------------------------------------------------------
    // Inspection APIs: query counts, latency, pagination, no N+1.
    // ------------------------------------------------------------------
    const inspection = inspectionExecution!;
    const completedExecutionId = inspection.execution.id;
    const inspectionWorkflowId = inspection.workflowId;
    const inspectionTaskExecutionId = inspection.taskExecutionId;
    const diamondExecution = await executions.create(
      base.organizationId,
      fixtures.get('diamond')!.workflowId,
      base.userId,
      { input: { scenario: 'inspection-branches' } },
    );
    await scheduler.initializeExecution(diamondExecution.id);
    await scheduler.dispatchReadyTasks(diamondExecution.id);

    const recordInspection = async (
      name: string,
      callback: () => Promise<unknown>,
      resultSummary: (result: unknown) => Record<string, unknown> = () => ({}),
    ) => {
      resetStatistics(stats);
      const { result, durationMs } = await timeMs(callback);
      recordScenario(name, 'inspection', durationMs, {
        queryCount: stats.queries,
        transactionCount: stats.transactions,
        result: resultSummary(result),
      });
      return { result, durationMs, queryCount: stats.queries };
    };

    await recordInspection(
      'inspection_summary',
      () =>
        executions.summary(
          base.organizationId,
          inspectionWorkflowId,
          completedExecutionId,
          base.userId,
        ),
      (result) => {
        const summary = result as {
          tasks: { total: number };
          attempts: { total: number };
        };
        return { tasks: summary.tasks.total, attempts: summary.attempts.total };
      },
    );
    await recordInspection(
      'inspection_tasks_limit_20',
      () =>
        executions.listTasks(
          base.organizationId,
          inspectionWorkflowId,
          completedExecutionId,
          base.userId,
          Object.assign(new ListExecutionTasksDto(), { page: 1, limit: 20 }),
        ),
      (result) => {
        const page = result as { data: unknown[]; total: number };
        return { returned: page.data.length, total: page.total };
      },
    );
    await recordInspection(
      'inspection_tasks_limit_80',
      () =>
        executions.listTasks(
          base.organizationId,
          inspectionWorkflowId,
          completedExecutionId,
          base.userId,
          Object.assign(new ListExecutionTasksDto(), { page: 1, limit: 80 }),
        ),
      (result) => {
        const page = result as { data: unknown[]; total: number };
        return { returned: page.data.length, total: page.total };
      },
    );
    await recordInspection(
      'inspection_task_attempts',
      () =>
        executions.listTaskAttempts(
          base.organizationId,
          inspectionWorkflowId,
          completedExecutionId,
          inspectionTaskExecutionId,
          base.userId,
        ),
      (result) => {
        const view = result as { task: { attempts: unknown[] } };
        return { attempts: view.task.attempts.length };
      },
    );
    await recordInspection(
      'inspection_branches_diamond',
      () =>
        executions.branches(
          base.organizationId,
          fixtures.get('diamond')!.workflowId,
          diamondExecution.id,
          base.userId,
        ),
      (result) => {
        const view = result as { branches: unknown[]; skipped: unknown[] };
        return { branches: view.branches.length, skipped: view.skipped.length };
      },
    );
    const firstEvents = await recordInspection(
      'inspection_events_page_limit_20',
      () =>
        executions.listEvents(
          base.organizationId,
          inspectionWorkflowId,
          completedExecutionId,
          base.userId,
          Object.assign(new ListExecutionEventsDto(), {
            page: 1,
            limit: 20,
            order: 'asc',
          }),
        ),
      (result) => {
        const page = result as {
          data: unknown[];
          total: number;
          hasMore: boolean;
          nextCursor: string | null;
        };
        return {
          returned: page.data.length,
          total: page.total,
          hasMore: page.hasMore,
          hasNextCursor: Boolean(page.nextCursor),
        };
      },
    );
    const nextCursor = (firstEvents.result as { nextCursor?: string | null })
      .nextCursor;
    if (nextCursor) {
      await recordInspection(
        'inspection_events_cursor_next_page',
        () =>
          executions.listEvents(
            base.organizationId,
            inspectionWorkflowId,
            completedExecutionId,
            base.userId,
            Object.assign(new ListExecutionEventsDto(), {
              limit: 20,
              order: 'asc',
              cursor: nextCursor,
            }),
          ),
        (result) => {
          const page = result as { data: unknown[]; hasMore: boolean };
          return { returned: page.data.length, hasMore: page.hasMore };
        },
      );
    }
    await recordInspection(
      'inspection_execution_get',
      () =>
        executions.get(
          base.organizationId,
          inspectionWorkflowId,
          completedExecutionId,
          base.userId,
        ),
      (result) => {
        const view = result as { taskExecutions: unknown[] };
        return { tasks: view.taskExecutions.length };
      },
    );

    // ------------------------------------------------------------------
    // Query plans, index usage, and index impact on event pagination.
    // ------------------------------------------------------------------
    const syntheticEvents = 5000;
    await prismaRaw.workflowEvent.createMany({
      data: Array.from({ length: syntheticEvents }, (_, index) => ({
        workflowExecutionId: completedExecutionId,
        eventType: 'bench.synthetic',
        payload: { sequence: index },
        occurredAt: new Date(Date.now() - (syntheticEvents - index) * 1000),
      })),
    });
    const eventRows = await prismaRaw.workflowEvent.findMany({
      where: { workflowExecutionId: completedExecutionId },
      orderBy: [{ occurredAt: 'asc' }, { id: 'asc' }],
      select: { id: true, occurredAt: true },
    });
    const firstEvent = eventRows[0]!;
    const middleEvent = eventRows[Math.floor(eventRows.length / 2)]!;
    const paginationSql = `SELECT "id", "workflowExecutionId", "taskExecutionId", "eventType", "payload", "occurredAt", "createdAt"
FROM "WorkflowEvent"
WHERE "workflowExecutionId" = '${completedExecutionId}'::uuid
ORDER BY "occurredAt" ASC, "id" ASC
LIMIT 21`;
    const cursorSql = `SELECT "id", "workflowExecutionId", "taskExecutionId", "eventType", "payload", "occurredAt", "createdAt"
FROM "WorkflowEvent"
WHERE "workflowExecutionId" = '${completedExecutionId}'::uuid
  AND (
    "occurredAt" > '${middleEvent.occurredAt.toISOString()}'::timestamptz
    OR ("occurredAt" = '${middleEvent.occurredAt.toISOString()}'::timestamptz AND "id" > '${middleEvent.id}'::uuid)
  )
ORDER BY "occurredAt" ASC, "id" ASC
LIMIT 21`;
    const eventTypeSql = `SELECT "id", "eventType", "occurredAt"
FROM "WorkflowEvent"
WHERE "workflowExecutionId" = '${completedExecutionId}'::uuid
  AND "eventType" = 'task.completed'
ORDER BY "occurredAt" ASC, "id" ASC
LIMIT 21`;
    const taskListSql = `SELECT te."id", te."status"
FROM "TaskExecution" te
INNER JOIN "TaskDefinition" td
  ON td."id" = te."taskDefinitionId" AND td."workflowVersionId" = te."workflowVersionId"
WHERE te."workflowExecutionId" = '${completedExecutionId}'::uuid
ORDER BY td."taskKey" ASC, te."id" ASC
LIMIT 50`;
    const outboxSql = `SELECT "id", "status", "nextAttemptAt", "createdAt"
FROM "Outbox"
WHERE "eventType" = 'task.execution.dispatch'
  AND (
    ("status" = 'PENDING' AND ("nextAttemptAt" IS NULL OR "nextAttemptAt" <= now()))
    OR ("status" = 'FAILED' AND ("nextAttemptAt" IS NULL OR "nextAttemptAt" <= now()))
    OR ("status" = 'PROCESSING' AND ("lockedAt" IS NULL OR "lockedAt" <= now() - interval '5 minutes'))
  )
ORDER BY "createdAt" ASC
LIMIT 100`;
    const pollingSql = `SELECT "id", "correlationId", "traceId"
FROM "WorkflowExecution"
WHERE "status" = 'PENDING'
ORDER BY "id" ASC
LIMIT 100`;

    const indexesBefore = await prismaRaw.$queryRawUnsafe<
      Array<{ indexname: string; indexdef: string }>
    >(
      `SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'WorkflowEvent' ORDER BY indexname`,
    );

    const explain = async (label: string, sql: string, note?: string) => {
      const { result, durationMs } = await timeMs(() =>
        prismaRaw!.$queryRawUnsafe<Array<Record<string, unknown>>>(
          `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`,
        ),
      );
      const rawPlan = result[0]?.['QUERY PLAN'];
      const parsed: unknown =
        typeof rawPlan === 'string' ? JSON.parse(rawPlan) : rawPlan;
      const first = Array.isArray(parsed) ? parsed[0] : parsed;
      const plan =
        (first as { Plan?: Record<string, unknown> } | undefined)?.Plan ?? {};
      const nodes: Array<Record<string, unknown>> = [];
      const visit = (node: Record<string, unknown> | undefined) => {
        if (!node) return;
        nodes.push({
          nodeType: node['Node Type'],
          indexName: node['Index Name'],
          relationName: node['Relation Name'],
          actualRows: node['Actual Rows'],
          actualTotalTimeMs: node['Actual Total Time'],
          rowsRemovedByFilter: node['Rows Removed by Filter'],
        });
        for (const child of (node['Plans'] as
          Array<Record<string, unknown>> | undefined) ?? []) {
          visit(child);
        }
      };
      visit(plan);
      recordScenario(`query_plan_${label}`, 'query-plan', durationMs, {
        note,
        executionTimeMs: (first as { 'Execution Time'?: number } | undefined)?.[
          'Execution Time'
        ],
        planningTimeMs: (first as { 'Planning Time'?: number } | undefined)?.[
          'Planning Time'
        ],
        nodes,
      });
    };

    await explain('event_pagination_indexed', paginationSql);
    await explain('event_pagination_cursor_indexed', cursorSql);
    await explain('event_type_filter_indexed', eventTypeSql);
    await explain('task_list_indexed', taskListSql);
    await explain('outbox_due_candidates_indexed', outboxSql);
    await explain('scheduler_pending_poll_indexed', pollingSql);

    // Measure the same pagination query without the new composite event
    // index inside this disposable database only.
    await prismaRaw.$executeRawUnsafe(
      'DROP INDEX IF EXISTS "WorkflowEvent_workflowExecutionId_occurredAt_id_idx"',
    );
    await explain(
      'event_pagination_without_composite_index',
      paginationSql,
      'Measured after dropping the Phase 9 composite index in the temporary benchmark database',
    );

    recordScenario('workflow_event_indexes', 'query-plan', 0, {
      indexes: indexesBefore,
    });

    // ------------------------------------------------------------------
    // Summary report.
    // ------------------------------------------------------------------
    const finalMemory = process.memoryUsage();
    const report = {
      generatedAt: new Date().toISOString(),
      phase: 'Phase 9 observability and performance',
      runId,
      methodology: {
        database:
          'Temporary isolated PostgreSQL database created for this run, migrated with prisma migrate deploy, and dropped afterwards.',
        redis:
          'Isolated temporary BullMQ queues using the configured local Redis instance and obliterated afterwards.',
        runtime: {
          node: process.version,
          platform: process.platform,
          arch: process.arch,
          cpus: (await import('node:os')).cpus().length,
        },
        durationMs: round(nowMs() - globalStarted),
        migrationsApplied: migrations.length,
        caveats: [
          'Single-process local benchmark; results are not production SLOs.',
          'Outbox publication benchmark uses an in-memory no-op queue transport; Redis/BullMQ throughput is measured separately.',
          'Query plans were measured on a disposable dataset containing an additional 5,000 synthetic workflow events.',
        ],
      },
      memory: {
        start: processStartMemory,
        end: finalMemory,
        peakRss,
        rssDeltaBytes: finalMemory.rss - processStartMemory.rss,
        heapUsedDeltaBytes: finalMemory.heapUsed - processStartMemory.heapUsed,
      },
      scenarios: scenarioResults,
    };
    await mkdir('test-data', { recursive: true });
    const outputPath = 'test-data/phase9-benchmarks.json';
    await writeFile(outputPath, `${JSON.stringify(report, null, 2)}\n`);
    console.log(`Wrote ${outputPath}`);
    for (const scenario of scenarioResults) {
      const summaryBits = [
        `${scenario.category}`,
        `${scenario.name}`,
        `${String(scenario.durationMs)}ms`,
      ];
      if (scenario.opsPerSec !== undefined) {
        summaryBits.push(`${String(scenario.opsPerSec)} ops/s`);
      }
      if (scenario.jobsPerSec !== undefined) {
        summaryBits.push(`${String(scenario.jobsPerSec)} jobs/s`);
      }
      if (scenario.queryCount !== undefined) {
        summaryBits.push(`${String(scenario.queryCount)} queries`);
      }
      if (scenario.skipped === true) {
        summaryBits.push(`SKIPPED: ${String(scenario.reason)}`);
      }
      console.log(summaryBits.join(' | '));
    }
  } finally {
    await prismaRaw?.$disconnect().catch(() => undefined);
    await admin
      .query(`DROP DATABASE IF EXISTS "${benchmarkDatabaseName}" WITH (FORCE)`)
      .catch((error) => {
        console.error('Failed to drop benchmark database', error);
      });
    await admin.end().catch(() => undefined);
  }
}

async function createBaseFixture(prisma: PrismaService): Promise<BaseFixture> {
  const user = await prisma.user.create({
    data: {
      email: `benchmark-owner-${runId}@example.test`,
      name: 'Benchmark Owner',
      passwordHash: null,
    },
    select: { id: true },
  });
  const organization = await prisma.organization.create({
    data: {
      name: `Benchmark Org ${runId}`,
      slug: `benchmark-org-${runId}`,
    },
    select: { id: true },
  });
  await prisma.organizationMember.create({
    data: {
      userId: user.id,
      organizationId: organization.id,
      role: OrganizationRole.OWNER,
    },
  });
  return { userId: user.id, organizationId: organization.id };
}

async function createGraphFixture(
  prisma: PrismaService,
  base: BaseFixture,
  kind: GraphKind,
  overrideSize?: number,
): Promise<GraphFixture> {
  const spec = createGraphSpec(kind);
  if (overrideSize !== undefined) {
    if (kind === 'wide') {
      spec.keys = Array.from(
        { length: overrideSize },
        (_, index) => `w-${index}`,
      );
      spec.edges = [];
    } else if (kind === 'deep') {
      spec.keys = Array.from(
        { length: overrideSize },
        (_, index) => `t-${index}`,
      );
      spec.edges = [];
      for (let index = 0; index < spec.keys.length - 1; index += 1) {
        spec.edges.push([spec.keys[index]!, spec.keys[index + 1]!]);
      }
    }
  }
  const workflow = await prisma.workflow.create({
    data: {
      organizationId: base.organizationId,
      name: `Benchmark ${kind} ${overrideSize ?? ''} ${randomUUID().slice(0, 6)}`,
      description: 'Temporary Phase 9 benchmark fixture',
    },
    select: { id: true },
  });
  const version = await prisma.workflowVersion.create({
    data: {
      workflowId: workflow.id,
      organizationId: base.organizationId,
      versionNumber: 1,
      status: WorkflowVersionStatus.DRAFT,
    },
    select: { id: true },
  });
  await prisma.taskDefinition.createMany({
    data: spec.keys.map((taskKey, index) => ({
      workflowVersionId: version.id,
      taskKey,
      name: taskKey,
      handlerKey: 'bench.echo',
      configuration: { index },
      timeoutSeconds: 60,
      maxAttempts: 3,
      retryInitialDelaySeconds: 5,
      retryMaxDelaySeconds: 300,
      retryBackoffMultiplier: 2,
      retryJitterRatio: 0,
    })),
  });
  const definitions = await prisma.taskDefinition.findMany({
    where: { workflowVersionId: version.id },
    select: { id: true, taskKey: true },
  });
  const taskDefinitionIds = new Map(
    definitions.map((definition) => [definition.taskKey, definition.id]),
  );
  if (spec.edges.length > 0) {
    await prisma.taskDependency.createMany({
      data: spec.edges.map(([predecessor, dependent]) => ({
        workflowVersionId: version.id,
        predecessorTaskId: taskDefinitionIds.get(predecessor)!,
        dependentTaskId: taskDefinitionIds.get(dependent)!,
        condition: DependencyCondition.SUCCESS,
      })),
    });
  }
  await prisma.workflowVersion.update({
    where: { id: version.id },
    data: { status: WorkflowVersionStatus.PUBLISHED, publishedAt: new Date() },
  });
  return {
    id: workflow.id,
    name: workflow.id,
    workflowId: workflow.id,
    versionId: version.id,
    spec,
    taskDefinitionIds,
  };
}

await main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

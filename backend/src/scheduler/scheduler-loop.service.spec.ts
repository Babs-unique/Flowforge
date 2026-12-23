import {
  TaskExecutionStatus,
  WorkflowExecutionStatus,
} from '../generated/prisma/client.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import type { SchedulerService } from './scheduler.service.js';
import { SchedulerLoopService } from './scheduler-loop.service.js';

describe('SchedulerLoopService', () => {
  it('initializes pending executions and dispatches running executions with ready tasks in bounded batches', async () => {
    const prisma = {
      workflowExecution: {
        findMany: vi
          .fn()
          .mockResolvedValueOnce([{ id: 'pending-execution' }])
          .mockResolvedValueOnce([{ id: 'running-execution' }]),
      },
    };
    const scheduler = {
      initializeExecution: vi.fn().mockResolvedValue(true),
      dispatchReadyTasks: vi.fn().mockResolvedValue({
        selected: 1,
        dispatched: 1,
        failed: 0,
      }),
    };
    const config = { get: vi.fn((_key: string, fallback: number) => fallback) };
    const loop = new SchedulerLoopService(
      prisma as unknown as PrismaService,
      scheduler as unknown as SchedulerService,
      config as never,
    );

    await loop.poll();

    expect(prisma.workflowExecution.findMany).toHaveBeenNthCalledWith(1, {
      where: { status: WorkflowExecutionStatus.PENDING },
      orderBy: { createdAt: 'asc' },
      take: 100,
      select: { id: true },
    });
    expect(scheduler.initializeExecution).toHaveBeenCalledWith(
      'pending-execution',
    );
    expect(prisma.workflowExecution.findMany).toHaveBeenNthCalledWith(2, {
      where: {
        status: WorkflowExecutionStatus.RUNNING,
        taskExecutions: { some: { status: TaskExecutionStatus.READY } },
      },
      orderBy: { createdAt: 'asc' },
      take: 100,
      select: { id: true },
    });
    expect(scheduler.dispatchReadyTasks).toHaveBeenCalledWith(
      'running-execution',
    );
  });

  it('skips a poll while a previous cycle is still running', async () => {
    let resolvePending!: (rows: { id: string }[]) => void;
    const prisma = {
      workflowExecution: {
        findMany: vi
          .fn()
          .mockImplementationOnce(
            () =>
              new Promise<{ id: string }[]>((resolve) => {
                resolvePending = resolve;
              }),
          )
          .mockResolvedValueOnce([]),
      },
    };
    const scheduler = {
      initializeExecution: vi.fn(),
      dispatchReadyTasks: vi.fn(),
    };
    const config = { get: vi.fn((_key: string, fallback: number) => fallback) };
    const loop = new SchedulerLoopService(
      prisma as unknown as PrismaService,
      scheduler as unknown as SchedulerService,
      config as never,
    );

    const cycle = loop.poll();
    await loop.poll();
    expect(prisma.workflowExecution.findMany).toHaveBeenCalledTimes(1);

    resolvePending([]);
    await cycle;
  });
});

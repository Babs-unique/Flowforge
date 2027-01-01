import { WorkflowExecutionStatus } from '../../generated/prisma/client.js';
import type { PrismaService } from '../../prisma/services/prisma.service.js';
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
      reconcileExecution: vi
        .fn()
        .mockResolvedValue(WorkflowExecutionStatus.RUNNING),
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
      orderBy: { id: 'asc' },
      take: 100,
      select: { id: true, correlationId: true, traceId: true },
    });
    expect(scheduler.initializeExecution).toHaveBeenCalledWith(
      'pending-execution',
    );
    expect(prisma.workflowExecution.findMany).toHaveBeenNthCalledWith(2, {
      where: {
        status: {
          in: [
            WorkflowExecutionStatus.RUNNING,
            WorkflowExecutionStatus.CANCELLING,
          ],
        },
      },
      orderBy: { id: 'asc' },
      take: 100,
      select: { id: true, correlationId: true, traceId: true },
    });
    expect(scheduler.reconcileExecution).toHaveBeenCalledWith(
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
      reconcileExecution: vi.fn(),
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

  it('drains the active cycle and ignores further polls after stop', async () => {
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
          .mockResolvedValueOnce([])
          .mockResolvedValue([]),
      },
    };
    const scheduler = {
      initializeExecution: vi.fn().mockResolvedValue(true),
      reconcileExecution: vi.fn(),
    };
    const config = { get: vi.fn((_key: string, fallback: number) => fallback) };
    const loop = new SchedulerLoopService(
      prisma as unknown as PrismaService,
      scheduler as unknown as SchedulerService,
      config as never,
    );

    const cycle = loop.poll();
    const stopping = loop.stop();
    await loop.poll();
    expect(prisma.workflowExecution.findMany).toHaveBeenCalledTimes(1);

    resolvePending([{ id: 'pending-execution' }]);
    await cycle;
    await stopping;

    expect(scheduler.initializeExecution).toHaveBeenCalledTimes(1);
    expect(scheduler.reconcileExecution).not.toHaveBeenCalled();

    await loop.poll();
    expect(prisma.workflowExecution.findMany).toHaveBeenCalledTimes(2);
  });
});

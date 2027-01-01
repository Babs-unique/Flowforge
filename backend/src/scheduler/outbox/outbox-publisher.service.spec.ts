import { OutboxStatus } from '../../generated/prisma/client.js';
import type { PrismaService } from '../../prisma/services/prisma.service.js';
import { OutboxPublisherService } from './outbox-publisher.service.js';

function createHarness() {
  const record: {
    id: string;
    eventType: string;
    aggregateType: string;
    aggregateId: string;
    payload: { taskExecutionId: string };
    status: OutboxStatus;
    attempts: number;
    nextAttemptAt: Date | null;
    lockedAt: Date | null;
    createdAt: Date;
    updatedAt: Date;
    publishedAt: Date | null;
    lastError: string | null;
  } = {
    id: 'outbox-id',
    eventType: 'task.execution.dispatch',
    aggregateType: 'TaskExecution',
    aggregateId: 'task-execution-id',
    payload: { taskExecutionId: 'task-execution-id' },
    status: OutboxStatus.PENDING,
    attempts: 0,
    nextAttemptAt: null,
    lockedAt: null,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-01-01T00:00:00Z'),
    publishedAt: null,
    lastError: null,
  };
  const prisma = {
    outbox: {
      findMany: vi.fn().mockResolvedValue([record]),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
  };
  const queue = { add: vi.fn().mockResolvedValue({}) };
  const config = { get: vi.fn((_key: string, fallback: number) => fallback) };
  const publisher = new OutboxPublisherService(
    prisma as unknown as PrismaService,
    queue as never,
    config as never,
  );
  return { publisher, prisma, queue, record };
}

describe('OutboxPublisherService', () => {
  it('claims pending outbox records, publishes stable job ids, and acknowledges success', async () => {
    const { publisher, prisma, queue } = createHarness();
    const now = new Date('2026-12-24T00:00:00Z');

    await expect(publisher.publishBatch(now)).resolves.toEqual({
      published: 1,
      failed: 0,
    });

    const claimAt = prisma.outbox.updateMany.mock.calls[0]?.[0].data.lockedAt;

    expect(prisma.outbox.updateMany).toHaveBeenNthCalledWith(1, {
      where: {
        id: 'outbox-id',
        status: OutboxStatus.PENDING,
        OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }],
      },
      data: {
        status: OutboxStatus.PROCESSING,
        lockedAt: expect.any(Date),
        attempts: { increment: 1 },
        lastError: null,
      },
    });
    expect(queue.add).toHaveBeenCalledWith(
      'execute-task',
      { taskExecutionId: 'task-execution-id' },
      { jobId: 'outbox-id' },
    );
    expect(prisma.outbox.updateMany).toHaveBeenNthCalledWith(2, {
      where: {
        id: 'outbox-id',
        status: OutboxStatus.PROCESSING,
        lockedAt: claimAt,
        attempts: 1,
      },
      data: {
        status: OutboxStatus.PUBLISHED,
        publishedAt: expect.any(Date),
        lockedAt: null,
        nextAttemptAt: null,
        lastError: null,
      },
    });
  });

  it('stores publication failure details and a retry time without changing task state', async () => {
    const { publisher, prisma, queue } = createHarness();
    queue.add.mockRejectedValue(new Error('Redis unavailable'));
    const now = new Date('2026-12-24T00:00:00Z');

    await expect(publisher.publishBatch(now)).resolves.toEqual({
      published: 0,
      failed: 1,
    });

    expect(prisma.outbox.updateMany).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        where: expect.objectContaining({
          id: 'outbox-id',
          status: OutboxStatus.PROCESSING,
          lockedAt: expect.any(Date),
          attempts: 1,
        }),
        data: expect.objectContaining({
          status: OutboxStatus.FAILED,
          lastError: 'Redis unavailable',
          nextAttemptAt: new Date(now.getTime() + 1000),
          lockedAt: null,
        }),
      }),
    );
  });

  it('records a failed publication when Redis leaves queue publication pending', async () => {
    const { prisma, queue } = createHarness();
    const timeoutConfig = {
      get: vi.fn((key: string, fallback: number) =>
        key === 'OUTBOX_PUBLISH_TIMEOUT_MS' ? 5 : fallback,
      ),
    };
    const timeoutPublisher = new OutboxPublisherService(
      prisma as unknown as PrismaService,
      queue as never,
      timeoutConfig as never,
    );
    queue.add.mockReturnValue(new Promise(() => {}));
    const now = new Date('2026-12-24T00:00:00Z');

    await expect(timeoutPublisher.publishBatch(now)).resolves.toEqual({
      published: 0,
      failed: 1,
    });

    expect(prisma.outbox.updateMany).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        data: expect.objectContaining({
          status: OutboxStatus.FAILED,
          lastError: 'Redis queue publication timed out after 5ms',
          nextAttemptAt: new Date(now.getTime() + 1000),
          lockedAt: null,
        }),
      }),
    );
  });

  it('does not publish a record claimed by another publisher', async () => {
    const { publisher, prisma, queue } = createHarness();
    prisma.outbox.updateMany.mockResolvedValue({ count: 0 });

    await expect(publisher.publishBatch()).resolves.toEqual({
      published: 0,
      failed: 0,
    });
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('reclaims a processing record left without a lock by a previous publisher', async () => {
    const { publisher, prisma, queue, record } = createHarness();
    record.status = OutboxStatus.PROCESSING;
    record.attempts = 2;
    record.lockedAt = null;

    await expect(publisher.publishBatch()).resolves.toEqual({
      published: 1,
      failed: 0,
    });

    expect(prisma.outbox.updateMany).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        where: expect.objectContaining({
          id: 'outbox-id',
          status: OutboxStatus.PROCESSING,
          OR: expect.arrayContaining([{ lockedAt: null }]),
        }),
      }),
    );
    expect(queue.add).toHaveBeenCalledTimes(1);
  });

  it('derives the stale-claim cutoff from the timestamp written for that claim', async () => {
    const { publisher, prisma, record } = createHarness();
    record.status = OutboxStatus.PROCESSING;
    record.lockedAt = new Date(Date.now() - 6 * 60 * 1000);

    await publisher.publishBatch();

    const claim = prisma.outbox.updateMany.mock.calls[0]?.[0];
    const claimedAt = claim?.data.lockedAt;
    const staleCutoff = claim?.where.OR?.[1]?.lockedAt?.lte;
    expect(claimedAt).toBeInstanceOf(Date);
    expect(staleCutoff).toBeInstanceOf(Date);
    expect(
      (claimedAt as Date).getTime() - (staleCutoff as Date).getTime(),
    ).toBe(5 * 60 * 1000);
  });

  it('does not report success or overwrite state after another publisher takes over the claim', async () => {
    const { publisher, prisma, queue } = createHarness();
    prisma.outbox.updateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 });

    await expect(publisher.publishBatch()).resolves.toEqual({
      published: 0,
      failed: 0,
    });

    const claimAt = prisma.outbox.updateMany.mock.calls[0]?.[0].data.lockedAt;
    expect(prisma.outbox.updateMany).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        where: {
          id: 'outbox-id',
          status: OutboxStatus.PROCESSING,
          lockedAt: claimAt,
          attempts: 1,
        },
      }),
    );
    expect(queue.add).toHaveBeenCalledTimes(1);
    expect(prisma.outbox.updateMany).toHaveBeenCalledTimes(2);
  });

  it('drains an active publication cycle and ignores further cron runs after stop', async () => {
    const { publisher, prisma } = createHarness();
    let resolveCandidates!: (rows: never[]) => void;
    prisma.outbox.findMany.mockImplementationOnce(
      () =>
        new Promise<never[]>((resolve) => {
          resolveCandidates = resolve;
        }),
    );

    const cycle = publisher.publishPending();
    const stopping = publisher.stop();
    await publisher.publishPending();
    expect(prisma.outbox.findMany).toHaveBeenCalledTimes(1);

    resolveCandidates([]);
    await cycle;
    await stopping;

    await publisher.publishPending();
    expect(prisma.outbox.findMany).toHaveBeenCalledTimes(1);
  });

  it('does not record a stale failure after another publisher takes over the claim', async () => {
    const { publisher, prisma, queue } = createHarness();
    queue.add.mockRejectedValue(new Error('Redis unavailable'));
    prisma.outbox.updateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 });

    await expect(publisher.publishBatch()).resolves.toEqual({
      published: 0,
      failed: 0,
    });

    const claimAt = prisma.outbox.updateMany.mock.calls[0]?.[0].data.lockedAt;
    expect(prisma.outbox.updateMany).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        where: {
          id: 'outbox-id',
          status: OutboxStatus.PROCESSING,
          lockedAt: claimAt,
          attempts: 1,
        },
      }),
    );
  });

  it('republishes a failed record with the same stable job id and records recovery', async () => {
    const { publisher, prisma, queue, record } = createHarness();
    const now = new Date('2026-12-24T00:00:00Z');
    record.status = OutboxStatus.FAILED;
    record.attempts = 1;
    record.nextAttemptAt = new Date(now.getTime() - 1000);
    record.lastError = 'Redis unavailable';

    await expect(publisher.publishBatch(now)).resolves.toEqual({
      published: 1,
      failed: 0,
    });

    expect(prisma.outbox.updateMany).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        where: expect.objectContaining({
          id: 'outbox-id',
          status: OutboxStatus.FAILED,
          OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }],
        }),
      }),
    );
    expect(queue.add).toHaveBeenCalledWith(
      'execute-task',
      { taskExecutionId: 'task-execution-id' },
      { jobId: 'outbox-id' },
    );
    expect(prisma.outbox.updateMany).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        data: expect.objectContaining({
          status: OutboxStatus.PUBLISHED,
          lastError: null,
          nextAttemptAt: null,
        }),
      }),
    );
  });

  it('logs PostgreSQL connectivity failures without rejecting the cron cycle', async () => {
    const { publisher, prisma } = createHarness();
    const logger = (
      publisher as unknown as {
        logger: { error: (value: string) => void };
      }
    ).logger;
    const errorLog = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    prisma.outbox.findMany.mockRejectedValue(new Error('database unavailable'));

    await expect(publisher.publishPending()).resolves.toBeUndefined();

    expect(errorLog).toHaveBeenCalledWith(
      expect.stringContaining('"event":"outbox.connectivity.failure"'),
    );
    expect(errorLog).toHaveBeenCalledWith(
      expect.stringContaining('"dependency":"postgresql"'),
    );
  });
});

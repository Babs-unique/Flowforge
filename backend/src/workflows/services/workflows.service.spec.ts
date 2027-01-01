import {
  ConflictException,
  ForbiddenException,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import {
  OrganizationRole,
  Prisma,
  WorkflowVersionStatus,
} from '../../generated/prisma/client.js';
import { GraphService } from '../../graph/services/graph.service.js';
import type { PrismaService } from '../../prisma/services/prisma.service.js';
import { TasksService } from '../../tasks/services/tasks.service.js';
import { WorkflowsService } from './workflows.service.js';

function createHarness(role: OrganizationRole = OrganizationRole.OWNER) {
  const transaction = {
    organizationMember: { findUnique: vi.fn() },
    workflow: {
      create: vi.fn(),
      updateMany: vi.fn(),
      findFirst: vi.fn(),
      findFirstOrThrow: vi.fn(),
    },
    workflowVersion: {
      create: vi.fn(),
      findFirst: vi.fn(),
      findFirstOrThrow: vi.fn(),
      updateMany: vi.fn(),
    },
    taskDefinition: {
      create: vi.fn(),
      findMany: vi.fn(),
      updateMany: vi.fn(),
      deleteMany: vi.fn(),
    },
    taskDependency: {
      findMany: vi.fn(),
      createMany: vi.fn(),
      updateMany: vi.fn(),
      deleteMany: vi.fn(),
    },
    outbox: {
      create: vi.fn(),
    },
    $queryRaw: vi.fn().mockResolvedValue([
      {
        id: 'workflow-id',
        status: WorkflowVersionStatus.DRAFT,
        archivedAt: null,
      },
    ]),
  };
  transaction.organizationMember.findUnique.mockResolvedValue({ role });

  const prisma = {
    organizationMember: {
      findUnique: vi.fn().mockResolvedValue({ role }),
    },
    workflow: {
      findMany: vi.fn(),
      count: vi.fn(),
      findFirst: vi.fn(),
    },
    workflowVersion: {
      findFirst: vi.fn(),
    },
    $transaction: vi.fn(
      async <T>(callback: (client: typeof transaction) => Promise<T>) =>
        callback(transaction),
    ),
  };

  return { prisma, transaction };
}

describe('WorkflowsService', () => {
  it('creates a workflow and its first draft version transactionally', async () => {
    const { prisma, transaction } = createHarness();
    transaction.workflow.create.mockResolvedValue({
      id: 'workflow-id',
      organizationId: 'org-id',
      name: 'Daily report',
      description: null,
    });
    transaction.workflowVersion.create.mockResolvedValue({
      id: 'version-id',
      versionNumber: 1,
      status: WorkflowVersionStatus.DRAFT,
      createdAt: new Date(),
    });
    const service = new WorkflowsService(prisma as unknown as PrismaService);

    const result = await service.create('org-id', 'user-id', {
      name: 'Daily report',
    });

    expect(transaction.workflow.create).toHaveBeenCalledWith({
      data: {
        organizationId: 'org-id',
        name: 'Daily report',
        description: null,
      },
    });
    expect(transaction.workflowVersion.create).toHaveBeenCalledWith({
      data: {
        workflowId: 'workflow-id',
        organizationId: 'org-id',
        versionNumber: 1,
        status: WorkflowVersionStatus.DRAFT,
      },
      select: expect.any(Object),
    });
    expect(result.initialVersion.versionNumber).toBe(1);
  });

  it('requires OWNER or ADMIN to create workflows', async () => {
    const { prisma, transaction } = createHarness(OrganizationRole.MEMBER);
    const service = new WorkflowsService(prisma as unknown as PrismaService);

    await expect(
      service.create('org-id', 'user-id', { name: 'Daily report' }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(transaction.workflow.create).not.toHaveBeenCalled();
  });

  it('lists only active workflows within the organization with pagination and search', async () => {
    const { prisma } = createHarness();
    prisma.workflow.findMany.mockResolvedValue([]);
    prisma.workflow.count.mockResolvedValue(0);
    const service = new WorkflowsService(prisma as unknown as PrismaService);

    const result = await service.list('org-id', 'user-id', {
      page: 2,
      limit: 10,
      search: 'daily',
    });

    expect(prisma.workflow.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          organizationId: 'org-id',
          archivedAt: null,
          name: { contains: 'daily', mode: 'insensitive' },
        },
        skip: 10,
        take: 10,
      }),
    );
    expect(result).toMatchObject({
      page: 2,
      limit: 10,
      total: 0,
      totalPages: 0,
      data: [],
    });
  });

  it('requires membership before listing workflows', async () => {
    const { prisma } = createHarness();
    prisma.organizationMember.findUnique.mockResolvedValue(null);
    const service = new WorkflowsService(prisma as unknown as PrismaService);

    await expect(
      service.list('org-id', 'outsider-id', { page: 1, limit: 20 }),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.workflow.findMany).not.toHaveBeenCalled();
  });

  it('retrieves a workflow scoped by organization and its latest-version metadata', async () => {
    const { prisma } = createHarness();
    prisma.organizationMember.findUnique.mockResolvedValue({
      role: OrganizationRole.MEMBER,
    });
    prisma.workflow.findFirst.mockResolvedValue({
      id: 'workflow-id',
      organizationId: 'org-id',
      _count: { versions: 2 },
      versions: [{ id: 'version-2', versionNumber: 2 }],
    });
    const service = new WorkflowsService(prisma as unknown as PrismaService);

    const result = await service.get('org-id', 'workflow-id', 'user-id');

    expect(prisma.workflow.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'workflow-id', organizationId: 'org-id' },
      }),
    );
    expect(result.latestVersion).toEqual({
      id: 'version-2',
      versionNumber: 2,
    });
  });

  it('retrieves an exact workflow version with status and published timestamp', async () => {
    const { prisma } = createHarness();
    const publishedAt = new Date('2026-12-19T00:00:00.000Z');
    prisma.organizationMember.findUnique.mockResolvedValue({
      role: OrganizationRole.MEMBER,
    });
    prisma.workflowVersion.findFirst.mockResolvedValue({
      id: 'version-1',
      workflowId: 'workflow-id',
      organizationId: 'org-id',
      versionNumber: 1,
      status: WorkflowVersionStatus.PUBLISHED,
      createdAt: new Date('2026-12-18T00:00:00.000Z'),
      publishedAt,
    });
    const service = new WorkflowsService(prisma as unknown as PrismaService);

    const result = await service.getVersion(
      'org-id',
      'workflow-id',
      'version-1',
      'user-id',
    );

    expect(prisma.workflowVersion.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: 'version-1',
          workflowId: 'workflow-id',
          organizationId: 'org-id',
        },
      }),
    );
    expect(result).toMatchObject({
      id: 'version-1',
      status: WorkflowVersionStatus.PUBLISHED,
      publishedAt,
    });
  });

  it('does not return a workflow from another organization', async () => {
    const { prisma } = createHarness();
    prisma.workflow.findFirst.mockResolvedValue(null);
    const service = new WorkflowsService(prisma as unknown as PrismaService);

    await expect(
      service.get('org-id', 'foreign-workflow-id', 'user-id'),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('updates workflow metadata without changing versions', async () => {
    const { prisma, transaction } = createHarness();
    transaction.workflow.updateMany.mockResolvedValue({ count: 1 });
    transaction.workflow.findFirst.mockResolvedValue({
      id: 'workflow-id',
      name: 'Renamed',
      description: 'Updated',
    });
    const service = new WorkflowsService(prisma as unknown as PrismaService);

    await service.update('org-id', 'workflow-id', 'user-id', {
      name: 'Renamed',
      description: 'Updated',
    });

    expect(transaction.workflow.updateMany).toHaveBeenCalledWith({
      where: { id: 'workflow-id', organizationId: 'org-id', archivedAt: null },
      data: { name: 'Renamed', description: 'Updated' },
    });
    expect(transaction.workflowVersion.create).not.toHaveBeenCalled();
    expect(transaction.workflowVersion.updateMany).not.toHaveBeenCalled();
  });

  it('archives instead of deleting a workflow', async () => {
    const { prisma, transaction } = createHarness();
    transaction.workflow.updateMany.mockResolvedValue({ count: 1 });
    transaction.workflow.findFirstOrThrow.mockResolvedValue({
      id: 'workflow-id',
      archivedAt: new Date(),
    });
    const service = new WorkflowsService(prisma as unknown as PrismaService);

    const result = await service.archive('org-id', 'workflow-id', 'user-id');

    expect(transaction.workflow.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: 'workflow-id',
          organizationId: 'org-id',
          archivedAt: null,
        },
        data: { archivedAt: expect.any(Date) },
      }),
    );
    expect(transaction.workflowVersion.updateMany).not.toHaveBeenCalled();
    expect(transaction.workflowVersion.create).not.toHaveBeenCalled();
    expect(result.archivedAt).toBeInstanceOf(Date);
  });

  it('creates version 1 without tasks when the workflow has no versions', async () => {
    const { prisma, transaction } = createHarness();
    transaction.workflowVersion.findFirst.mockResolvedValue(null);
    transaction.workflowVersion.create.mockResolvedValue({
      id: 'version-1',
      workflowId: 'workflow-id',
      organizationId: 'org-id',
      versionNumber: 1,
      status: WorkflowVersionStatus.DRAFT,
      createdAt: new Date(),
    });
    const service = new WorkflowsService(prisma as unknown as PrismaService);

    const result = await service.createVersion(
      'org-id',
      'workflow-id',
      'user-id',
    );

    expect(result).toMatchObject({
      versionNumber: 1,
      status: WorkflowVersionStatus.DRAFT,
      taskDefinitions: [],
      dependencies: [],
    });
    expect(transaction.taskDefinition.create).not.toHaveBeenCalled();
    expect(transaction.taskDependency.createMany).not.toHaveBeenCalled();
    expect(transaction.$queryRaw).toHaveBeenCalledOnce();
  });

  it('clones the highest archived version with new task IDs and rewired dependencies', async () => {
    const { prisma, transaction } = createHarness();
    transaction.workflowVersion.findFirst.mockResolvedValue({
      id: 'archived-version-3',
      versionNumber: 3,
      status: WorkflowVersionStatus.ARCHIVED,
      taskDefinitions: [
        {
          id: 'old-task-a',
          taskKey: 'load-data',
          name: 'Load data',
          description: 'Fetch source records',
          handlerKey: 'http.fetch',
          configuration: { url: 'https://example.test/data' },
          timeoutSeconds: 30,
          maxAttempts: 7,
          retryInitialDelaySeconds: 4,
          retryMaxDelaySeconds: 90,
          retryBackoffMultiplier: 1.5,
          retryJitterRatio: 0.25,
        },
        {
          id: 'old-task-b',
          taskKey: 'transform',
          name: 'Transform',
          description: null,
          handlerKey: 'data.transform',
          configuration: { mode: 'safe' },
          timeoutSeconds: null,
          maxAttempts: 3,
          retryInitialDelaySeconds: 5,
          retryMaxDelaySeconds: 300,
          retryBackoffMultiplier: 2,
          retryJitterRatio: 0.2,
        },
      ],
    });
    transaction.workflowVersion.create.mockResolvedValue({
      id: 'version-4',
      workflowId: 'workflow-id',
      organizationId: 'org-id',
      versionNumber: 4,
      status: WorkflowVersionStatus.DRAFT,
      createdAt: new Date(),
    });
    transaction.taskDefinition.create.mockImplementation(({ data }) =>
      Promise.resolve({ ...data, id: `new-${data.taskKey}` }),
    );
    transaction.taskDependency.findMany.mockResolvedValue([
      {
        predecessorTaskId: 'old-task-a',
        dependentTaskId: 'old-task-b',
        condition: 'SUCCESS',
      },
    ]);
    const service = new WorkflowsService(prisma as unknown as PrismaService);

    const result = await service.createVersion(
      'org-id',
      'workflow-id',
      'user-id',
    );

    expect(transaction.workflowVersion.findFirst).toHaveBeenCalledWith({
      where: { workflowId: 'workflow-id', organizationId: 'org-id' },
      orderBy: { versionNumber: 'desc' },
      select: expect.objectContaining({ taskDefinitions: expect.any(Object) }),
    });
    expect(transaction.workflowVersion.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: {
          workflowId: 'workflow-id',
          organizationId: 'org-id',
          versionNumber: 4,
          status: WorkflowVersionStatus.DRAFT,
        },
      }),
    );
    expect(transaction.taskDefinition.create).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        data: expect.objectContaining({
          workflowVersionId: 'version-4',
          taskKey: 'load-data',
          description: 'Fetch source records',
          handlerKey: 'http.fetch',
          configuration: { url: 'https://example.test/data' },
          timeoutSeconds: 30,
          maxAttempts: 7,
          retryInitialDelaySeconds: 4,
          retryMaxDelaySeconds: 90,
          retryBackoffMultiplier: 1.5,
          retryJitterRatio: 0.25,
        }),
      }),
    );
    expect(transaction.taskDependency.createMany).toHaveBeenCalledWith({
      data: [
        {
          workflowVersionId: 'version-4',
          predecessorTaskId: 'new-load-data',
          dependentTaskId: 'new-transform',
          condition: 'SUCCESS',
        },
      ],
    });
    expect(result.taskDefinitions.map(({ id }) => id)).toEqual([
      'new-load-data',
      'new-transform',
    ]);
    expect(result.dependencies).toEqual([
      {
        predecessorTaskId: 'new-load-data',
        dependentTaskId: 'new-transform',
        condition: 'SUCCESS',
      },
    ]);
    expect(transaction.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
      transaction.workflowVersion.findFirst.mock.invocationCallOrder[0],
    );
    expect(transaction.$queryRaw.mock.calls[0][0].join(' ')).toContain(
      'FOR UPDATE',
    );
  });

  it('returns not found when the workflow is outside the requested organization', async () => {
    const { prisma, transaction } = createHarness();
    transaction.$queryRaw.mockResolvedValue([]);
    const service = new WorkflowsService(prisma as unknown as PrismaService);

    await expect(
      service.createVersion('org-id', 'foreign-workflow-id', 'user-id'),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(transaction.workflowVersion.create).not.toHaveBeenCalled();
  });

  it('does not create versions for archived workflows', async () => {
    const { prisma, transaction } = createHarness();
    transaction.$queryRaw.mockResolvedValue([
      { id: 'workflow-id', archivedAt: new Date() },
    ]);
    const service = new WorkflowsService(prisma as unknown as PrismaService);

    await expect(
      service.createVersion('org-id', 'workflow-id', 'user-id'),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(transaction.workflowVersion.create).not.toHaveBeenCalled();
  });

  it('maps a version-number uniqueness violation to conflict', async () => {
    const { prisma, transaction } = createHarness();
    transaction.workflowVersion.findFirst.mockResolvedValue(null);
    transaction.workflowVersion.create.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('Duplicate version number', {
        code: 'P2002',
        clientVersion: 'test',
      }),
    );
    const service = new WorkflowsService(prisma as unknown as PrismaService);

    await expect(
      service.createVersion('org-id', 'workflow-id', 'user-id'),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  describe('publish', () => {
    const tasks = [
      {
        id: 'task-a',
        taskKey: 'load-data',
        name: 'Load data',
        description: null,
        handlerKey: 'data.load',
        configuration: { source: 'daily' },
        timeoutSeconds: null,
        maxAttempts: 3,
        retryInitialDelaySeconds: 5,
        retryMaxDelaySeconds: 300,
        retryBackoffMultiplier: 2,
        retryJitterRatio: 0.2,
      },
      {
        id: 'task-b',
        taskKey: 'summarize',
        name: 'Summarize',
        description: 'Summarize imported text',
        handlerKey: 'text.summarize',
        configuration: { format: 'plain' },
        timeoutSeconds: 60,
        maxAttempts: 4,
        retryInitialDelaySeconds: 10,
        retryMaxDelaySeconds: 120,
        retryBackoffMultiplier: 1.5,
        retryJitterRatio: 0.1,
      },
    ];
    const dependencies = [
      { predecessorTaskId: 'task-a', dependentTaskId: 'task-b' },
    ];

    function setupPublish() {
      const { prisma, transaction } = createHarness();
      transaction.taskDefinition.findMany.mockResolvedValue(tasks);
      transaction.taskDependency.findMany.mockResolvedValue(dependencies);
      transaction.workflowVersion.updateMany.mockResolvedValue({ count: 1 });
      transaction.workflowVersion.findFirstOrThrow.mockImplementation(
        async () => ({
          id: 'version-id',
          workflowId: 'workflow-id',
          organizationId: 'org-id',
          versionNumber: 1,
          status: WorkflowVersionStatus.PUBLISHED,
          createdAt: new Date('2026-01-01T00:00:00.000Z'),
          publishedAt: new Date(),
        }),
      );
      const graph = {
        buildGraph: vi.fn().mockReturnValue({
          adjacencyList: new Map([
            ['load-data', new Set(['summarize'])],
            ['summarize', new Set()],
          ]),
        }),
        hasCycle: vi.fn().mockReturnValue(false),
      };
      return {
        prisma,
        transaction,
        graph,
        service: new WorkflowsService(
          prisma as unknown as PrismaService,
          graph as unknown as GraphService,
        ),
      };
    }

    it('publishes a valid linear DAG and only updates version status metadata', async () => {
      const { prisma, transaction, graph, service } = setupPublish();
      let transactionOpen = false;
      let rowLockHeld = false;
      prisma.$transaction.mockImplementation(async (callback) => {
        transactionOpen = true;
        try {
          return await callback(transaction);
        } finally {
          transactionOpen = false;
          rowLockHeld = false;
        }
      });
      transaction.$queryRaw.mockImplementation(async () => {
        expect(transactionOpen).toBe(true);
        rowLockHeld = true;
        return [
          { status: WorkflowVersionStatus.DRAFT, archivedAt: null },
        ] as never;
      });
      transaction.taskDefinition.findMany.mockImplementation(async () => {
        expect(rowLockHeld).toBe(true);
        return tasks;
      });
      graph.buildGraph.mockImplementation((...args) => {
        expect(transactionOpen).toBe(true);
        expect(rowLockHeld).toBe(true);
        expect(args).toEqual([tasks, dependencies]);
        return { adjacencyList: new Map() };
      });
      transaction.workflowVersion.updateMany.mockImplementation(async () => {
        expect(transactionOpen).toBe(true);
        expect(rowLockHeld).toBe(true);
        return { count: 1 };
      });

      const result = await service.publish(
        'org-id',
        'workflow-id',
        'version-id',
        'user-id',
      );

      expect(result.status).toBe(WorkflowVersionStatus.PUBLISHED);
      expect(result.publishedAt).toBeInstanceOf(Date);
      expect(graph.buildGraph).toHaveBeenCalledOnce();
      expect(graph.hasCycle).toHaveBeenCalledOnce();
      expect(transaction.taskDefinition.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { workflowVersionId: 'version-id' },
        }),
      );
      expect(transaction.taskDependency.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { workflowVersionId: 'version-id' },
        }),
      );
      expect(transaction.workflowVersion.updateMany).toHaveBeenCalledWith({
        where: {
          id: 'version-id',
          workflowId: 'workflow-id',
          organizationId: 'org-id',
          status: WorkflowVersionStatus.DRAFT,
        },
        data: {
          status: WorkflowVersionStatus.PUBLISHED,
          publishedAt: expect.any(Date),
        },
      });
      expect(transaction.outbox.create).toHaveBeenCalledWith({
        data: {
          eventType: 'workflow.version.published',
          aggregateType: 'WorkflowVersion',
          aggregateId: 'version-id',
          payload: {
            organizationId: 'org-id',
            workflowId: 'workflow-id',
            workflowVersionId: 'version-id',
            status: WorkflowVersionStatus.PUBLISHED,
            publishedAt: expect.any(String),
          },
        },
      });
      expect(transaction.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
        transaction.taskDefinition.findMany.mock.invocationCallOrder[0],
      );
      expect(
        transaction.taskDefinition.findMany.mock.invocationCallOrder[0],
      ).toBeLessThan(
        transaction.workflowVersion.updateMany.mock.invocationCallOrder[0],
      );
      expect(transaction.$queryRaw.mock.calls[0][0].join(' ')).toContain(
        'FOR UPDATE OF v, w',
      );
      expect(transaction.$queryRaw.mock.calls[0][1]).toBe('version-id');
      expect(transaction.$queryRaw.mock.calls[0][2]).toBe('workflow-id');
      expect(transaction.$queryRaw.mock.calls[0][3]).toBe('org-id');
      expect(transaction.taskDefinition.create).not.toHaveBeenCalled();
      expect(transaction.taskDefinition.updateMany).not.toHaveBeenCalled();
      expect(transaction.taskDefinition.deleteMany).not.toHaveBeenCalled();
      expect(transaction.taskDependency.createMany).not.toHaveBeenCalled();
      expect(transaction.taskDependency.updateMany).not.toHaveBeenCalled();
      expect(transaction.taskDependency.deleteMany).not.toHaveBeenCalled();
      expect(transactionOpen).toBe(false);
      expect(rowLockHeld).toBe(false);
    });

    it('accepts Unicode task names and descriptions by code point length', async () => {
      const { transaction, service } = setupPublish();
      transaction.taskDefinition.findMany.mockResolvedValue([
        {
          ...tasks[0],
          name: '😀' + 'x',
          description: '😀'.repeat(10_000),
        },
      ]);

      await expect(
        service.publish('org-id', 'workflow-id', 'version-id', 'user-id'),
      ).resolves.toBeDefined();
    });

    it('rejects a cycle without changing the version status', async () => {
      const { transaction, graph, service } = setupPublish();
      graph.hasCycle.mockReturnValue(true);

      await expect(
        service.publish('org-id', 'workflow-id', 'version-id', 'user-id'),
      ).rejects.toBeInstanceOf(UnprocessableEntityException);

      expect(graph.buildGraph).toHaveBeenCalledOnce();
      expect(transaction.workflowVersion.updateMany).not.toHaveBeenCalled();
      expect(
        transaction.workflowVersion.findFirstOrThrow,
      ).not.toHaveBeenCalled();
    });

    it.each([
      ['invalid task key', { taskKey: 'Bad Key' }],
      ['blank task name', { name: '' }],
      ['oversized task description', { description: 'x'.repeat(10_001) }],
      ['oversized Unicode task name', { name: '😀'.repeat(256) }],
      [
        'oversized Unicode task description',
        { description: '😀'.repeat(10_001) },
      ],
      ['invalid handler key', { handlerKey: 'Text Summarize' }],
      ['null configuration', { configuration: null }],
      ['array configuration', { configuration: [] }],
      ['invalid timeout', { timeoutSeconds: 0 }],
      ['invalid attempts', { maxAttempts: 101 }],
      [
        'inconsistent retry delays',
        { retryInitialDelaySeconds: 20, retryMaxDelaySeconds: 10 },
      ],
      ['invalid backoff multiplier', { retryBackoffMultiplier: 10.01 }],
      ['invalid jitter ratio', { retryJitterRatio: 1.01 }],
      ['overly precise jitter ratio', { retryJitterRatio: 0.12345 }],
    ])('rejects stored task data with a %s', async (_label, invalidFields) => {
      const { transaction, graph, service } = setupPublish();
      transaction.taskDefinition.findMany.mockResolvedValue([
        { ...tasks[0], ...invalidFields },
      ]);

      await expect(
        service.publish('org-id', 'workflow-id', 'version-id', 'user-id'),
      ).rejects.toBeInstanceOf(UnprocessableEntityException);

      expect(graph.buildGraph).not.toHaveBeenCalled();
      expect(transaction.workflowVersion.updateMany).not.toHaveBeenCalled();
    });

    it('returns not found for a missing or cross-organization version', async () => {
      const { transaction, graph, service } = setupPublish();
      transaction.$queryRaw.mockResolvedValue([]);

      await expect(
        service.publish('org-id', 'workflow-id', 'foreign-version', 'user-id'),
      ).rejects.toBeInstanceOf(NotFoundException);

      expect(transaction.taskDefinition.findMany).not.toHaveBeenCalled();
      expect(graph.buildGraph).not.toHaveBeenCalled();
      expect(transaction.workflowVersion.updateMany).not.toHaveBeenCalled();
    });

    it.each([WorkflowVersionStatus.PUBLISHED, WorkflowVersionStatus.ARCHIVED])(
      'rejects a version already in %s status',
      async (status) => {
        const { transaction, graph, service } = setupPublish();
        transaction.$queryRaw.mockResolvedValue([{ status, archivedAt: null }]);

        await expect(
          service.publish('org-id', 'workflow-id', 'version-id', 'user-id'),
        ).rejects.toBeInstanceOf(ConflictException);

        expect(transaction.taskDefinition.findMany).not.toHaveBeenCalled();
        expect(graph.buildGraph).not.toHaveBeenCalled();
        expect(transaction.workflowVersion.updateMany).not.toHaveBeenCalled();
      },
    );

    it('serializes simultaneous publishing and rejects the second request', async () => {
      const { prisma, transaction, graph, service } = setupPublish();
      let status = WorkflowVersionStatus.DRAFT;
      let lockTail = Promise.resolve();
      const lockReleases: (() => void)[] = [];
      transaction.$queryRaw.mockImplementation(async () => {
        const previousLock = lockTail;
        let release!: () => void;
        lockTail = new Promise<void>((resolve) => {
          release = resolve;
        });
        lockReleases.push(release);
        await previousLock;
        return [{ status, archivedAt: null }] as never;
      });
      transaction.workflowVersion.updateMany.mockImplementation(async () => {
        status = WorkflowVersionStatus.PUBLISHED;
        return { count: 1 };
      });
      prisma.$transaction.mockImplementation(async (callback) => {
        try {
          return await callback(transaction);
        } finally {
          lockReleases.shift()?.();
        }
      });

      const outcomes = await Promise.allSettled([
        service.publish('org-id', 'workflow-id', 'version-id', 'user-a'),
        service.publish('org-id', 'workflow-id', 'version-id', 'user-b'),
      ]);

      expect(
        outcomes.filter(({ status: result }) => result === 'fulfilled'),
      ).toHaveLength(1);
      expect(
        outcomes.filter(({ status: result }) => result === 'rejected'),
      ).toHaveLength(1);
      expect(
        outcomes.find(({ status: result }) => result === 'rejected'),
      ).toMatchObject({
        reason: expect.any(ConflictException),
      });
      expect(graph.buildGraph).toHaveBeenCalledOnce();
      expect(transaction.workflowVersion.updateMany).toHaveBeenCalledOnce();
    });

    it('serializes a draft edit behind publishing and rejects the edit after publish commits', async () => {
      const { prisma, transaction, service: workflows } = setupPublish();
      let status = WorkflowVersionStatus.DRAFT;
      let lockTail = Promise.resolve();
      let releasePublishLock: (() => void) | undefined;
      let releaseTaskLock: (() => void) | undefined;
      let publishLockAcquired!: () => void;
      let taskLockRequested!: () => void;
      let allowPublish!: () => void;
      const publishLockAcquiredPromise = new Promise<void>((resolve) => {
        publishLockAcquired = resolve;
      });
      const taskLockRequestedPromise = new Promise<void>((resolve) => {
        taskLockRequested = resolve;
      });
      const publishGate = new Promise<void>((resolve) => {
        allowPublish = resolve;
      });
      const lockQuery = (
        setRelease: (release: () => void) => void,
        onRequested?: () => void,
        onAcquired?: () => void,
      ) =>
        vi.fn(async () => {
          const previousLock = lockTail;
          let release!: () => void;
          lockTail = new Promise<void>((resolve) => {
            release = resolve;
          });
          setRelease(release);
          onRequested?.();
          await previousLock;
          onAcquired?.();
          return [{ status, archivedAt: null }] as never;
        });

      transaction.$queryRaw = lockQuery(
        (release) => {
          releasePublishLock = release;
        },
        undefined,
        publishLockAcquired,
      );
      transaction.workflowVersion.updateMany.mockImplementation(async () => {
        await publishGate;
        status = WorkflowVersionStatus.PUBLISHED;
        return { count: 1 };
      });
      prisma.$transaction.mockImplementation(async (callback) => {
        try {
          return await callback(transaction);
        } finally {
          releasePublishLock?.();
        }
      });

      const taskTransaction = {
        organizationMember: {
          findUnique: vi
            .fn()
            .mockResolvedValue({ role: OrganizationRole.OWNER }),
        },
        $queryRaw: lockQuery((release) => {
          releaseTaskLock = release;
        }, taskLockRequested),
        taskDefinition: { create: vi.fn() },
      };
      const taskPrisma = {
        $transaction: vi.fn(async (callback) => {
          try {
            return await callback(taskTransaction);
          } finally {
            releaseTaskLock?.();
          }
        }),
      };
      const tasks = new TasksService(taskPrisma as unknown as PrismaService);

      const publishRequest = workflows.publish(
        'org-id',
        'workflow-id',
        'version-id',
        'user-id',
      );
      await publishLockAcquiredPromise;

      const editRequest = tasks.create(
        'org-id',
        'workflow-id',
        'version-id',
        'user-id',
        {
          taskKey: 'late-task',
          name: 'Late task',
          handlerKey: 'task.late',
          configuration: {},
        },
      );
      await taskLockRequestedPromise;
      expect(taskTransaction.taskDefinition.create).not.toHaveBeenCalled();

      allowPublish();
      await publishRequest;
      await expect(editRequest).rejects.toBeInstanceOf(ConflictException);
      expect(taskTransaction.taskDefinition.create).not.toHaveBeenCalled();
      expect(status).toBe(WorkflowVersionStatus.PUBLISHED);
    });
  });

  it('serializes concurrent version creation through the workflow row lock', async () => {
    let latestVersionNumber = 1;
    let transactionLock = Promise.resolve();

    const prisma = {
      $transaction: vi.fn(
        async <T>(
          callback: (client: Prisma.TransactionClient) => Promise<T>,
        ) => {
          let releaseLock: (() => void) | undefined;
          const transaction = {
            organizationMember: {
              findUnique: vi.fn().mockResolvedValue({
                role: OrganizationRole.OWNER,
              }),
            },
            $queryRaw: vi.fn(async () => {
              const previousLock = transactionLock;
              let releaseCurrentLock!: () => void;
              transactionLock = new Promise<void>((resolve) => {
                releaseCurrentLock = resolve;
              });
              await previousLock;
              releaseLock = releaseCurrentLock;
              return [{ id: 'workflow-id', archivedAt: null }];
            }),
            workflowVersion: {
              findFirst: vi.fn(async () => ({
                id: `version-${latestVersionNumber}`,
                versionNumber: latestVersionNumber,
                taskDefinitions: [],
              })),
              create: vi.fn(
                async ({
                  data,
                }: {
                  data: {
                    workflowId: string;
                    organizationId: string;
                    versionNumber: number;
                    status: WorkflowVersionStatus;
                  };
                }) => {
                  latestVersionNumber = data.versionNumber;
                  return {
                    ...data,
                    id: `version-${data.versionNumber}`,
                    createdAt: new Date(),
                  };
                },
              ),
            },
            taskDefinition: { create: vi.fn() },
            taskDependency: {
              findMany: vi.fn().mockResolvedValue([]),
              createMany: vi.fn(),
            },
          };

          try {
            return await callback(
              transaction as unknown as Prisma.TransactionClient,
            );
          } finally {
            releaseLock?.();
          }
        },
      ),
    };
    const service = new WorkflowsService(prisma as unknown as PrismaService);

    // Start both requests together; the mocked row lock releases them serially.
    const versions = await Promise.all([
      service.createVersion('org-id', 'workflow-id', 'user-a'),
      service.createVersion('org-id', 'workflow-id', 'user-b'),
    ]);

    // Confirm each request receives a distinct next version number.
    expect(
      versions
        .map(({ versionNumber }) => versionNumber)
        .sort((left, right) => left - right),
    ).toEqual([2, 3]);
  });
});

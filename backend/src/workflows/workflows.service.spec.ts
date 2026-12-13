import {
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import {
  OrganizationRole,
  Prisma,
  WorkflowVersionStatus,
} from '../generated/prisma/client.js';
import type { PrismaService } from '../prisma/prisma.service.js';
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
    workflowVersion: { create: vi.fn(), findFirst: vi.fn() },
    taskDefinition: { create: vi.fn() },
    taskDependency: { findMany: vi.fn(), createMany: vi.fn() },
    $queryRaw: vi
      .fn()
      .mockResolvedValue([{ id: 'workflow-id', archivedAt: null }]),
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

import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import {
  DependencyCondition,
  OrganizationRole,
  Prisma,
  WorkflowVersionStatus,
} from '../../generated/prisma/client.js';
import type { PrismaService } from '../../prisma/services/prisma.service.js';
import { TasksService } from './tasks.service.js';

function createHarness(role = OrganizationRole.OWNER) {
  const draftVersion = {
    id: 'version-id',
    status: WorkflowVersionStatus.DRAFT,
    workflow: { archivedAt: null },
  };
  const transaction = {
    organizationMember: { findUnique: vi.fn() },
    $queryRaw: vi.fn(),
    workflowVersion: { findFirst: vi.fn() },
    taskDefinition: {
      create: vi.fn(),
      findFirst: vi.fn(),
      findFirstOrThrow: vi.fn(),
      findMany: vi.fn(),
      count: vi.fn(),
      updateMany: vi.fn(),
      delete: vi.fn(),
    },
    taskDependency: {
      count: vi.fn(),
      create: vi.fn(),
      findFirst: vi.fn(),
      findFirstOrThrow: vi.fn(),
      updateMany: vi.fn(),
      deleteMany: vi.fn(),
    },
    taskExecution: { count: vi.fn() },
  };
  transaction.organizationMember.findUnique.mockResolvedValue({ role });
  transaction.$queryRaw.mockResolvedValue([
    { status: WorkflowVersionStatus.DRAFT, archivedAt: null },
  ]);
  transaction.taskDefinition.findMany.mockResolvedValue([]);
  transaction.workflowVersion.findFirst.mockResolvedValue(draftVersion);
  transaction.taskDependency.count.mockResolvedValue(0);
  transaction.taskDependency.deleteMany.mockResolvedValue({ count: 0 });
  transaction.taskExecution.count.mockResolvedValue(0);

  const prisma = {
    organizationMember: { findUnique: vi.fn() },
    $queryRaw: vi.fn(),
    workflowVersion: { findFirst: vi.fn() },
    taskDefinition: {
      findFirst: vi.fn(),
      findMany: vi.fn(),
      count: vi.fn(),
    },
    $transaction: vi.fn(
      async <T>(callback: (client: typeof transaction) => Promise<T>) =>
        callback(transaction),
    ),
  };
  prisma.organizationMember.findUnique.mockResolvedValue({ role });
  prisma.$queryRaw.mockResolvedValue([
    { status: WorkflowVersionStatus.DRAFT, archivedAt: null },
  ]);
  prisma.workflowVersion.findFirst.mockResolvedValue(draftVersion);

  return { prisma, transaction };
}

const createDto = {
  taskKey: 'send-email',
  name: 'Send email',
  handlerKey: 'email.send',
  configuration: { template: 'welcome' },
};

const createDependencyDto = {
  predecessorTaskId: 'task-a',
  dependentTaskId: 'task-b',
  condition: DependencyCondition.SUCCESS,
};

describe('TasksService', () => {
  it('creates a task in the requested draft version', async () => {
    const { prisma, transaction } = createHarness();
    transaction.taskDefinition.create.mockResolvedValue({
      id: 'task-id',
      workflowVersionId: 'version-id',
      ...createDto,
    });
    const service = new TasksService(prisma as unknown as PrismaService);

    await service.create(
      'org-id',
      'workflow-id',
      'version-id',
      'user-id',
      createDto,
    );

    const lockCall = transaction.$queryRaw.mock.calls[0];
    expect(lockCall[0].join(' ')).toContain('FOR UPDATE OF v, w');
    expect(lockCall).toContain('version-id');
    expect(lockCall).toContain('workflow-id');
    expect(lockCall).toContain('org-id');
    expect(transaction.taskDefinition.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          workflowVersionId: 'version-id',
          taskKey: 'send-email',
          configuration: { template: 'welcome' },
        }),
      }),
    );
  });

  it('maps duplicate task keys to conflict', async () => {
    const { prisma, transaction } = createHarness();
    transaction.taskDefinition.create.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('Duplicate task key', {
        code: 'P2002',
        clientVersion: 'test',
      }),
    );
    const service = new TasksService(prisma as unknown as PrismaService);

    await expect(
      service.create(
        'org-id',
        'workflow-id',
        'version-id',
        'user-id',
        createDto,
      ),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('rejects unauthorized writes and versions outside the organization path', async () => {
    const { prisma, transaction } = createHarness(OrganizationRole.MEMBER);
    const service = new TasksService(prisma as unknown as PrismaService);

    await expect(
      service.create(
        'org-id',
        'workflow-id',
        'version-id',
        'user-id',
        createDto,
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(transaction.taskDefinition.create).not.toHaveBeenCalled();

    transaction.organizationMember.findUnique.mockResolvedValue({
      role: OrganizationRole.OWNER,
    });
    transaction.$queryRaw.mockResolvedValue([]);
    await expect(
      service.create(
        'org-id',
        'foreign-workflow-id',
        'version-id',
        'user-id',
        createDto,
      ),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('rejects task mutations on published versions', async () => {
    const { prisma, transaction } = createHarness();
    transaction.$queryRaw.mockResolvedValue([
      { status: WorkflowVersionStatus.PUBLISHED, archivedAt: null },
    ]);
    const service = new TasksService(prisma as unknown as PrismaService);

    await expect(
      service.create(
        'org-id',
        'workflow-id',
        'version-id',
        'user-id',
        createDto,
      ),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(transaction.taskDefinition.create).not.toHaveBeenCalled();
    await expect(
      service.update(
        'org-id',
        'workflow-id',
        'version-id',
        'task-id',
        'user-id',
        { name: 'Changed' },
      ),
    ).rejects.toBeInstanceOf(ConflictException);
    await expect(
      service.delete(
        'org-id',
        'workflow-id',
        'version-id',
        'task-id',
        'user-id',
      ),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('lists tasks with version scoping and pagination', async () => {
    const { prisma } = createHarness();
    prisma.taskDefinition.findMany.mockResolvedValue([]);
    prisma.taskDefinition.count.mockResolvedValue(0);
    const service = new TasksService(prisma as unknown as PrismaService);

    await service.list('org-id', 'workflow-id', 'version-id', 'user-id', {
      page: 2,
      limit: 10,
    });

    expect(prisma.taskDefinition.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { workflowVersionId: 'version-id' },
        skip: 10,
        take: 10,
      }),
    );
  });

  it('retrieves a task only within its version', async () => {
    const { prisma } = createHarness();
    prisma.taskDefinition.findFirst.mockResolvedValue(null);
    const service = new TasksService(prisma as unknown as PrismaService);

    await expect(
      service.get(
        'org-id',
        'workflow-id',
        'version-id',
        'foreign-task-id',
        'user-id',
      ),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.taskDefinition.findFirst).toHaveBeenCalledWith({
      where: { id: 'foreign-task-id', workflowVersionId: 'version-id' },
    });
  });

  it('updates draft task fields and checks retry delays against existing values', async () => {
    const { prisma, transaction } = createHarness();
    transaction.taskDefinition.findFirst.mockResolvedValue({
      id: 'task-id',
      retryInitialDelaySeconds: 5,
      retryMaxDelaySeconds: 300,
    });
    transaction.taskDefinition.updateMany.mockResolvedValue({ count: 1 });
    transaction.taskDefinition.findFirstOrThrow.mockResolvedValue({
      id: 'task-id',
      name: 'Updated',
    });
    const service = new TasksService(prisma as unknown as PrismaService);

    await service.update(
      'org-id',
      'workflow-id',
      'version-id',
      'task-id',
      'user-id',
      { name: 'Updated' },
    );
    expect(transaction.taskDefinition.updateMany).toHaveBeenCalledWith({
      where: { id: 'task-id', workflowVersionId: 'version-id' },
      data: { name: 'Updated' },
    });

    await expect(
      service.update(
        'org-id',
        'workflow-id',
        'version-id',
        'task-id',
        'user-id',
        { retryInitialDelaySeconds: 400 },
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('deletes an unreferenced draft task and rejects dependency references', async () => {
    const { prisma, transaction } = createHarness();
    transaction.taskDefinition.findFirst.mockResolvedValue({ id: 'task-id' });
    const service = new TasksService(prisma as unknown as PrismaService);

    await service.delete(
      'org-id',
      'workflow-id',
      'version-id',
      'task-id',
      'user-id',
    );
    expect(transaction.taskDefinition.delete).toHaveBeenCalledWith({
      where: { id: 'task-id' },
    });

    transaction.taskDependency.count.mockResolvedValue(1);
    await expect(
      service.delete(
        'org-id',
        'workflow-id',
        'version-id',
        'task-id',
        'user-id',
      ),
    ).rejects.toBeInstanceOf(ConflictException);

    transaction.taskDependency.count.mockResolvedValue(0);
    transaction.taskExecution.count.mockResolvedValue(1);
    await expect(
      service.delete(
        'org-id',
        'workflow-id',
        'version-id',
        'task-id',
        'user-id',
      ),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('creates, updates, and deletes dependencies in a draft version', async () => {
    const { prisma, transaction } = createHarness();
    transaction.taskDefinition.findMany.mockResolvedValue([
      { id: 'task-a' },
      { id: 'task-b' },
    ]);
    transaction.taskDependency.create.mockResolvedValue({
      id: 'dependency-id',
      workflowVersionId: 'version-id',
      ...createDependencyDto,
    });
    transaction.taskDependency.findFirst.mockResolvedValue({
      predecessorTaskId: 'task-a',
      dependentTaskId: 'task-b',
    });
    transaction.taskDependency.updateMany.mockResolvedValue({ count: 1 });
    transaction.taskDependency.findFirstOrThrow.mockResolvedValue({
      id: 'dependency-id',
      condition: DependencyCondition.SUCCESS,
    });
    transaction.taskDependency.deleteMany.mockResolvedValue({ count: 1 });
    const service = new TasksService(prisma as unknown as PrismaService);

    await expect(
      service.createDependency(
        'org-id',
        'workflow-id',
        'version-id',
        'user-id',
        createDependencyDto,
      ),
    ).resolves.toMatchObject({ id: 'dependency-id' });
    expect(transaction.taskDependency.create).toHaveBeenCalledWith({
      data: {
        workflowVersionId: 'version-id',
        ...createDependencyDto,
      },
    });

    await expect(
      service.updateDependency(
        'org-id',
        'workflow-id',
        'version-id',
        'dependency-id',
        'user-id',
        { condition: DependencyCondition.SUCCESS },
      ),
    ).resolves.toMatchObject({ id: 'dependency-id' });
    expect(transaction.taskDependency.updateMany).toHaveBeenCalledWith({
      where: { id: 'dependency-id', workflowVersionId: 'version-id' },
      data: { condition: DependencyCondition.SUCCESS },
    });

    await expect(
      service.deleteDependency(
        'org-id',
        'workflow-id',
        'version-id',
        'dependency-id',
        'user-id',
      ),
    ).resolves.toBeUndefined();
    expect(transaction.taskDependency.deleteMany).toHaveBeenCalledWith({
      where: { id: 'dependency-id', workflowVersionId: 'version-id' },
    });
  });

  it.each([WorkflowVersionStatus.PUBLISHED, WorkflowVersionStatus.ARCHIVED])(
    'rejects every mutation on a %s version before changing records',
    async (status) => {
      const { prisma, transaction } = createHarness();
      transaction.$queryRaw.mockResolvedValue([{ status, archivedAt: null }]);
      const service = new TasksService(prisma as unknown as PrismaService);
      const mutations = [
        () =>
          service.create(
            'org-id',
            'workflow-id',
            'version-id',
            'user-id',
            createDto,
          ),
        () =>
          service.update(
            'org-id',
            'workflow-id',
            'version-id',
            'task-id',
            'user-id',
            { name: 'Updated' },
          ),
        () =>
          service.delete(
            'org-id',
            'workflow-id',
            'version-id',
            'task-id',
            'user-id',
          ),
        () =>
          service.createDependency(
            'org-id',
            'workflow-id',
            'version-id',
            'user-id',
            createDependencyDto,
          ),
        () =>
          service.updateDependency(
            'org-id',
            'workflow-id',
            'version-id',
            'dependency-id',
            'user-id',
            { condition: DependencyCondition.SUCCESS },
          ),
        () =>
          service.deleteDependency(
            'org-id',
            'workflow-id',
            'version-id',
            'dependency-id',
            'user-id',
          ),
      ];

      for (const mutate of mutations) {
        await expect(mutate()).rejects.toBeInstanceOf(ConflictException);
      }

      expect(transaction.taskDefinition.create).not.toHaveBeenCalled();
      expect(transaction.taskDefinition.updateMany).not.toHaveBeenCalled();
      expect(transaction.taskDefinition.delete).not.toHaveBeenCalled();
      expect(transaction.taskDependency.create).not.toHaveBeenCalled();
      expect(transaction.taskDependency.updateMany).not.toHaveBeenCalled();
      expect(transaction.taskDependency.deleteMany).not.toHaveBeenCalled();
      expect(transaction.$queryRaw).toHaveBeenCalledTimes(mutations.length);
    },
  );

  it('rejects mutations when the selected version or its workflow is out of scope or archived', async () => {
    const { prisma, transaction } = createHarness();
    const service = new TasksService(prisma as unknown as PrismaService);

    transaction.$queryRaw.mockResolvedValue([]);
    await expect(
      service.create(
        'other-org-id',
        'workflow-id',
        'version-id',
        'user-id',
        createDto,
      ),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(transaction.taskDefinition.create).not.toHaveBeenCalled();
    const lockCall = transaction.$queryRaw.mock.calls[0];
    expect(lockCall[0].join(' ')).toContain('FOR UPDATE OF v, w');
    expect(lockCall).toContain('other-org-id');
    expect(lockCall).toContain('workflow-id');
    expect(lockCall).toContain('version-id');

    transaction.$queryRaw.mockResolvedValue([
      { status: WorkflowVersionStatus.DRAFT, archivedAt: new Date() },
    ]);
    await expect(
      service.createDependency(
        'org-id',
        'workflow-id',
        'version-id',
        'user-id',
        createDependencyDto,
      ),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(transaction.taskDependency.create).not.toHaveBeenCalled();
  });

  it('keeps dependency endpoints scoped to tasks and dependencies in the selected version', async () => {
    const { prisma, transaction } = createHarness();
    const service = new TasksService(prisma as unknown as PrismaService);
    transaction.taskDefinition.findMany.mockResolvedValue([{ id: 'task-a' }]);

    await expect(
      service.createDependency(
        'org-id',
        'workflow-id',
        'version-id',
        'user-id',
        createDependencyDto,
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(transaction.taskDefinition.findMany).toHaveBeenCalledWith({
      where: {
        id: { in: ['task-a', 'task-b'] },
        workflowVersionId: 'version-id',
      },
      select: { id: true },
    });
    expect(transaction.taskDependency.create).not.toHaveBeenCalled();

    await expect(
      service.createDependency(
        'org-id',
        'workflow-id',
        'version-id',
        'user-id',
        {
          predecessorTaskId: 'task-a',
          dependentTaskId: 'task-a',
        },
      ),
    ).rejects.toBeInstanceOf(BadRequestException);

    transaction.taskDependency.findFirst.mockResolvedValue(null);
    await expect(
      service.updateDependency(
        'org-id',
        'workflow-id',
        'version-id',
        'foreign-dependency-id',
        'user-id',
        { condition: DependencyCondition.SUCCESS },
      ),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(transaction.taskDependency.findFirst).toHaveBeenCalledWith({
      where: {
        id: 'foreign-dependency-id',
        workflowVersionId: 'version-id',
      },
      select: {
        predecessorTaskId: true,
        dependentTaskId: true,
      },
    });
    await expect(
      service.deleteDependency(
        'org-id',
        'workflow-id',
        'version-id',
        'foreign-dependency-id',
        'user-id',
      ),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('does not update or delete tasks outside the selected version', async () => {
    const { prisma, transaction } = createHarness();
    const service = new TasksService(prisma as unknown as PrismaService);
    transaction.taskDefinition.findFirst.mockResolvedValue(null);

    await expect(
      service.update(
        'org-id',
        'workflow-id',
        'version-id',
        'foreign-task-id',
        'user-id',
        { name: 'Changed' },
      ),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(transaction.taskDefinition.updateMany).not.toHaveBeenCalled();

    await expect(
      service.delete(
        'org-id',
        'workflow-id',
        'version-id',
        'foreign-task-id',
        'user-id',
      ),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(transaction.taskDefinition.delete).not.toHaveBeenCalled();
  });

  it('maps duplicate dependency edges to conflicts', async () => {
    const { prisma, transaction } = createHarness();
    transaction.taskDefinition.findMany.mockResolvedValue([
      { id: 'task-a' },
      { id: 'task-b' },
    ]);
    transaction.taskDependency.create.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('Duplicate dependency', {
        code: 'P2002',
        clientVersion: 'test',
      }),
    );
    const service = new TasksService(prisma as unknown as PrismaService);

    await expect(
      service.createDependency(
        'org-id',
        'workflow-id',
        'version-id',
        'user-id',
        createDependencyDto,
      ),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('waits for the scoped row-lock query before mutating and checks its returned status', async () => {
    const { prisma, transaction } = createHarness();
    let releaseLock:
      | ((value: { status: WorkflowVersionStatus; archivedAt: null }[]) => void)
      | undefined;
    const lock = new Promise<
      { status: WorkflowVersionStatus; archivedAt: null }[]
    >((resolve) => {
      releaseLock = resolve;
    });
    transaction.$queryRaw.mockImplementation(() => lock);
    transaction.taskDefinition.create.mockResolvedValue({ id: 'task-id' });
    const service = new TasksService(prisma as unknown as PrismaService);
    const mutation = service.create(
      'org-id',
      'workflow-id',
      'version-id',
      'user-id',
      createDto,
    );

    await vi.waitFor(() =>
      expect(transaction.$queryRaw).toHaveBeenCalledTimes(1),
    );
    expect(transaction.taskDefinition.create).not.toHaveBeenCalled();
    const query = transaction.$queryRaw.mock.calls[0][0].join(' ');
    expect(query).toContain('FOR UPDATE OF v, w');
    expect(query).toContain('v."id" = ');
    expect(query).toContain('v."workflowId" = ');
    expect(query).toContain('v."organizationId" = ');

    releaseLock?.([{ status: WorkflowVersionStatus.DRAFT, archivedAt: null }]);
    await mutation;
    expect(transaction.taskDefinition.create).toHaveBeenCalledTimes(1);
  });
});

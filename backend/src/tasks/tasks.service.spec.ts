import {
  BadRequestException,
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
import { TasksService } from './tasks.service.js';

function createHarness(role = OrganizationRole.OWNER) {
  const draftVersion = {
    id: 'version-id',
    status: WorkflowVersionStatus.DRAFT,
    workflow: { archivedAt: null },
  };
  const transaction = {
    organizationMember: { findUnique: vi.fn() },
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
    taskDependency: { count: vi.fn() },
    taskExecution: { count: vi.fn() },
  };
  transaction.organizationMember.findUnique.mockResolvedValue({ role });
  transaction.workflowVersion.findFirst.mockResolvedValue(draftVersion);
  transaction.taskDependency.count.mockResolvedValue(0);
  transaction.taskExecution.count.mockResolvedValue(0);

  const prisma = {
    organizationMember: { findUnique: vi.fn() },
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
  prisma.workflowVersion.findFirst.mockResolvedValue(draftVersion);

  return { prisma, transaction };
}

const createDto = {
  taskKey: 'send-email',
  name: 'Send email',
  handlerKey: 'email.send',
  configuration: { template: 'welcome' },
};

describe('TasksService', () => {
  it('creates a task in the requested draft version', async () => {
    const { prisma, transaction } = createHarness();
    transaction.taskDefinition.create.mockResolvedValue({
      id: 'task-id',
      workflowVersionId: 'version-id',
      ...createDto,
    });
    const service = new TasksService(
      prisma as unknown as PrismaService,
    );

    await service.create(
      'org-id',
      'workflow-id',
      'version-id',
      'user-id',
      createDto,
    );

    expect(transaction.workflowVersion.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: 'version-id',
          workflowId: 'workflow-id',
          organizationId: 'org-id',
        },
      }),
    );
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
    const service = new TasksService(
      prisma as unknown as PrismaService,
    );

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
    const service = new TasksService(
      prisma as unknown as PrismaService,
    );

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
    transaction.workflowVersion.findFirst.mockResolvedValue(null);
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
    transaction.workflowVersion.findFirst.mockResolvedValue({
      id: 'version-id',
      status: WorkflowVersionStatus.PUBLISHED,
      workflow: { archivedAt: null },
    });
    const service = new TasksService(
      prisma as unknown as PrismaService,
    );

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
    const service = new TasksService(
      prisma as unknown as PrismaService,
    );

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
    const service = new TasksService(
      prisma as unknown as PrismaService,
    );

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
    const service = new TasksService(
      prisma as unknown as PrismaService,
    );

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
    const service = new TasksService(
      prisma as unknown as PrismaService,
    );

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
});

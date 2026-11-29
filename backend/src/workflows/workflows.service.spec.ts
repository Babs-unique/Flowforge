import { ForbiddenException, NotFoundException } from '@nestjs/common';
import {
  OrganizationRole,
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
    workflowVersion: { create: vi.fn() },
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
});

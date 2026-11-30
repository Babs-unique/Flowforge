import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  OrganizationRole,
  Prisma,
  WorkflowVersionStatus,
} from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import type { CreateWorkflowDto } from './dto/create-workflow.dto.js';
import type { ListWorkflowsDto } from './dto/list-workflows.dto.js';
import type { UpdateWorkflowDto } from './dto/update-workflow.dto.js';

const EDIT_ROLES = [OrganizationRole.OWNER, OrganizationRole.ADMIN];

@Injectable()
export class WorkflowsService {
  constructor(private readonly prisma: PrismaService) {}

  async create(organizationId: string, userId: string, dto: CreateWorkflowDto) {
    return this.prisma.$transaction(async (transaction) => {
      await this.requireRole(transaction, organizationId, userId, EDIT_ROLES);

      const workflow = await transaction.workflow.create({
        data: {
          organizationId,
          name: dto.name,
          description: dto.description ?? null,
        },
      });
      const version = await transaction.workflowVersion.create({
        data: {
          workflowId: workflow.id,
          organizationId,
          versionNumber: 1,
          status: WorkflowVersionStatus.DRAFT,
        },
        select: {
          id: true,
          versionNumber: true,
          status: true,
          createdAt: true,
        },
      });

      return { ...workflow, initialVersion: version };
    });
  }

  async list(organizationId: string, userId: string, query: ListWorkflowsDto) {
    await this.requireMembership(this.prisma, organizationId, userId);

    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const where: Prisma.WorkflowWhereInput = {
      organizationId,
      archivedAt: null,
      ...(query.search
        ? { name: { contains: query.search, mode: 'insensitive' } }
        : {}),
    };
    const [data, total] = await Promise.all([
      this.prisma.workflow.findMany({
        where,
        orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }],
        skip: (page - 1) * limit,
        take: limit,
        select: {
          id: true,
          organizationId: true,
          name: true,
          description: true,
          createdAt: true,
          updatedAt: true,
          archivedAt: true,
          _count: { select: { versions: true } },
        },
      }),
      this.prisma.workflow.count({ where }),
    ]);

    return {
      data,
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit),
    };
  }

  async get(organizationId: string, workflowId: string, userId: string) {
    await this.requireMembership(this.prisma, organizationId, userId);
    const workflow = await this.prisma.workflow.findFirst({
      where: { id: workflowId, organizationId },
      select: {
        id: true,
        organizationId: true,
        name: true,
        description: true,
        createdAt: true,
        updatedAt: true,
        archivedAt: true,
        _count: { select: { versions: true } },
        versions: {
          orderBy: { versionNumber: 'desc' },
          take: 1,
          select: {
            id: true,
            versionNumber: true,
            status: true,
            createdAt: true,
            publishedAt: true,
          },
        },
      },
    });
    if (!workflow) {
      throw new NotFoundException('Workflow not found');
    }

    const { versions, ...metadata } = workflow;
    return { ...metadata, latestVersion: versions[0] ?? null };
  }

  async update(
    organizationId: string,
    workflowId: string,
    userId: string,
    dto: UpdateWorkflowDto,
  ) {
    return this.prisma.$transaction(async (transaction) => {
      await this.requireRole(transaction, organizationId, userId, EDIT_ROLES);
      const update = await transaction.workflow.updateMany({
        where: { id: workflowId, organizationId, archivedAt: null },
        data: {
          ...(dto.name !== undefined ? { name: dto.name } : {}),
          ...(dto.description !== undefined
            ? { description: dto.description }
            : {}),
        },
      });
      if (update.count === 0) {
        const exists = await transaction.workflow.findFirst({
          where: { id: workflowId, organizationId },
          select: { id: true },
        });
        if (!exists) {
          throw new NotFoundException('Workflow not found');
        }
        throw new ConflictException('Archived workflows cannot be updated');
      }

      return transaction.workflow.findFirst({
        where: { id: workflowId, organizationId },
        select: {
          id: true,
          organizationId: true,
          name: true,
          description: true,
          createdAt: true,
          updatedAt: true,
          archivedAt: true,
        },
      });
    });
  }

  async archive(organizationId: string, workflowId: string, userId: string) {
    return this.prisma.$transaction(async (transaction) => {
      await this.requireRole(transaction, organizationId, userId, EDIT_ROLES);
      const archivedAt = new Date();
      const result = await transaction.workflow.updateMany({
        where: { id: workflowId, organizationId, archivedAt: null },
        data: { archivedAt },
      });
      if (result.count === 0) {
        const workflow = await transaction.workflow.findFirst({
          where: { id: workflowId, organizationId },
          select: {
            id: true,
            organizationId: true,
            name: true,
            description: true,
            createdAt: true,
            updatedAt: true,
            archivedAt: true,
          },
        });
        if (!workflow) {
          throw new NotFoundException('Workflow not found');
        }
        return workflow;
      }

      return transaction.workflow.findFirstOrThrow({
        where: { id: workflowId, organizationId },
        select: {
          id: true,
          organizationId: true,
          name: true,
          description: true,
          createdAt: true,
          updatedAt: true,
          archivedAt: true,
        },
      });
    });
  }

  private async requireMembership(
    client: Prisma.TransactionClient | PrismaService,
    organizationId: string,
    userId: string,
  ) {
    const membership = await client.organizationMember.findUnique({
      where: {
        userId_organizationId: { userId, organizationId },
      },
      select: { role: true },
    });
    if (!membership) {
      throw new NotFoundException('Organization not found');
    }
    return membership;
  }

  private async requireRole(
    transaction: Prisma.TransactionClient,
    organizationId: string,
    userId: string,
    roles: OrganizationRole[],
  ) {
    const membership = await this.requireMembership(
      transaction,
      organizationId,
      userId,
    );
    if (!roles.includes(membership.role)) {
      throw new ForbiddenException(
        'You do not have permission to manage workflows',
      );
    }
  }
}

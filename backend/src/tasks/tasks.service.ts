import {
  BadRequestException,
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
import type { CreateTaskDto } from './dto/create-task.dto.js';
import type { ListTasksDto } from './dto/list-tasks.dto.js';
import type { UpdateTaskDto } from './dto/update-task.dto.js';

const EDIT_ROLES: OrganizationRole[] = [
  OrganizationRole.OWNER,
  OrganizationRole.ADMIN,
];

@Injectable()
export class TasksService {
  constructor(private readonly prisma: PrismaService) {}

  async create(
    organizationId: string,
    workflowId: string,
    versionId: string,
    userId: string,
    dto: CreateTaskDto,
  ) {
    validateRetryDelays(
      dto.retryInitialDelaySeconds ?? 5,
      dto.retryMaxDelaySeconds ?? 300,
    );

    try {
      return await this.prisma.$transaction(async (transaction) => {
        await this.requireRole(transaction, organizationId, userId);
        await this.requireVersion(
          transaction,
          organizationId,
          workflowId,
          versionId,
          true,
        );

        return transaction.taskDefinition.create({
          data: {
            workflowVersionId: versionId,
            taskKey: dto.taskKey,
            name: dto.name,
            description: dto.description ?? null,
            handlerKey: dto.handlerKey,
            configuration: dto.configuration,
            timeoutSeconds: dto.timeoutSeconds ?? null,
            ...(dto.maxAttempts !== undefined
              ? { maxAttempts: dto.maxAttempts }
              : {}),
            ...(dto.retryInitialDelaySeconds !== undefined
              ? { retryInitialDelaySeconds: dto.retryInitialDelaySeconds }
              : {}),
            ...(dto.retryMaxDelaySeconds !== undefined
              ? { retryMaxDelaySeconds: dto.retryMaxDelaySeconds }
              : {}),
            ...(dto.retryBackoffMultiplier !== undefined
              ? { retryBackoffMultiplier: dto.retryBackoffMultiplier }
              : {}),
          },
        });
      });
    } catch (error) {
      if (isPrismaCode(error, 'P2002')) {
        throw new ConflictException(
          'A task with this key already exists in the workflow version',
        );
      }
      throw error;
    }
  }

  async list(
    organizationId: string,
    workflowId: string,
    versionId: string,
    userId: string,
    query: ListTasksDto,
  ) {
    await this.requireMembership(this.prisma, organizationId, userId);
    await this.requireVersion(
      this.prisma,
      organizationId,
      workflowId,
      versionId,
      false,
    );

    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const where = { workflowVersionId: versionId };
    const [data, total] = await Promise.all([
      this.prisma.taskDefinition.findMany({
        where,
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.taskDefinition.count({ where }),
    ]);

    return {
      data,
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit),
    };
  }

  async get(
    organizationId: string,
    workflowId: string,
    versionId: string,
    taskId: string,
    userId: string,
  ) {
    await this.requireMembership(this.prisma, organizationId, userId);
    await this.requireVersion(
      this.prisma,
      organizationId,
      workflowId,
      versionId,
      false,
    );

    const task = await this.prisma.taskDefinition.findFirst({
      where: { id: taskId, workflowVersionId: versionId },
    });
    if (!task) {
      throw new NotFoundException('Task definition not found');
    }
    return task;
  }

  async update(
    organizationId: string,
    workflowId: string,
    versionId: string,
    taskId: string,
    userId: string,
    dto: UpdateTaskDto,
  ) {
    try {
      return await this.prisma.$transaction(async (transaction) => {
        await this.requireRole(transaction, organizationId, userId);
        await this.requireVersion(
          transaction,
          organizationId,
          workflowId,
          versionId,
          true,
        );

        const existing = await transaction.taskDefinition.findFirst({
          where: { id: taskId, workflowVersionId: versionId },
          select: {
            id: true,
            retryInitialDelaySeconds: true,
            retryMaxDelaySeconds: true,
          },
        });
        if (!existing) {
          throw new NotFoundException('Task definition not found');
        }

        validateRetryDelays(
          dto.retryInitialDelaySeconds ?? existing.retryInitialDelaySeconds,
          dto.retryMaxDelaySeconds ?? existing.retryMaxDelaySeconds,
        );

        const data: Prisma.TaskDefinitionUpdateManyMutationInput = {
          ...(dto.taskKey !== undefined ? { taskKey: dto.taskKey } : {}),
          ...(dto.name !== undefined ? { name: dto.name } : {}),
          ...(dto.description !== undefined
            ? { description: dto.description }
            : {}),
          ...(dto.handlerKey !== undefined
            ? { handlerKey: dto.handlerKey }
            : {}),
          ...(dto.configuration !== undefined
            ? { configuration: dto.configuration }
            : {}),
          ...(dto.timeoutSeconds !== undefined
            ? { timeoutSeconds: dto.timeoutSeconds }
            : {}),
          ...(dto.maxAttempts !== undefined
            ? { maxAttempts: dto.maxAttempts }
            : {}),
          ...(dto.retryInitialDelaySeconds !== undefined
            ? { retryInitialDelaySeconds: dto.retryInitialDelaySeconds }
            : {}),
          ...(dto.retryMaxDelaySeconds !== undefined
            ? { retryMaxDelaySeconds: dto.retryMaxDelaySeconds }
            : {}),
          ...(dto.retryBackoffMultiplier !== undefined
            ? { retryBackoffMultiplier: dto.retryBackoffMultiplier }
            : {}),
        };
        const result = await transaction.taskDefinition.updateMany({
          where: { id: taskId, workflowVersionId: versionId },
          data,
        });
        if (result.count !== 1) {
          throw new NotFoundException('Task definition not found');
        }
        return transaction.taskDefinition.findFirstOrThrow({
          where: { id: taskId, workflowVersionId: versionId },
        });
      });
    } catch (error) {
      if (isPrismaCode(error, 'P2002')) {
        throw new ConflictException(
          'A task with this key already exists in the workflow version',
        );
      }
      throw error;
    }
  }

  async delete(
    organizationId: string,
    workflowId: string,
    versionId: string,
    taskId: string,
    userId: string,
  ): Promise<void> {
    try {
      await this.prisma.$transaction(async (transaction) => {
        await this.requireRole(transaction, organizationId, userId);
        await this.requireVersion(
          transaction,
          organizationId,
          workflowId,
          versionId,
          true,
        );

        const task = await transaction.taskDefinition.findFirst({
          where: { id: taskId, workflowVersionId: versionId },
          select: { id: true },
        });
        if (!task) {
          throw new NotFoundException('Task definition not found');
        }

        const [dependencyCount, executionCount] = await Promise.all([
          transaction.taskDependency.count({
            where: {
              workflowVersionId: versionId,
              OR: [{ predecessorTaskId: taskId }, { dependentTaskId: taskId }],
            },
          }),
          transaction.taskExecution.count({
            where: { taskDefinitionId: taskId, workflowVersionId: versionId },
          }),
        ]);
        if (dependencyCount > 0 || executionCount > 0) {
          throw new ConflictException(
            'Task definition is referenced by dependencies or executions',
          );
        }

        await transaction.taskDefinition.delete({
          where: { id: taskId },
        });
      });
    } catch (error) {
      if (isPrismaCode(error, 'P2003')) {
        throw new ConflictException(
          'Task definition is referenced by other records',
        );
      }
      throw error;
    }
  }

  private async requireRole(
    transaction: Prisma.TransactionClient,
    organizationId: string,
    userId: string,
  ): Promise<void> {
    const membership = await this.requireMembership(
      transaction,
      organizationId,
      userId,
    );
    if (!EDIT_ROLES.includes(membership.role)) {
      throw new ForbiddenException(
        'You do not have permission to manage task definitions',
      );
    }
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

  private async requireVersion(
    client: Prisma.TransactionClient | PrismaService,
    organizationId: string,
    workflowId: string,
    versionId: string,
    requireDraft: boolean,
  ) {
    const version = await client.workflowVersion.findFirst({
      where: {
        id: versionId,
        workflowId,
        organizationId,
      },
      select: {
        id: true,
        status: true,
        workflow: { select: { archivedAt: true } },
      },
    });
    if (!version) {
      throw new NotFoundException('Workflow version not found');
    }
    if (requireDraft && version.workflow.archivedAt !== null) {
      throw new ConflictException('Archived workflows cannot be modified');
    }
    if (requireDraft && version.status !== WorkflowVersionStatus.DRAFT) {
      throw new ConflictException(
        'Task definitions can only be modified in DRAFT versions',
      );
    }
    return version;
  }
}

function validateRetryDelays(
  initialDelaySeconds: number,
  maxDelaySeconds: number,
): void {
  if (maxDelaySeconds < initialDelaySeconds) {
    throw new BadRequestException(
      'retryMaxDelaySeconds must be greater than or equal to retryInitialDelaySeconds',
    );
  }
}

function isPrismaCode(error: unknown, code: string): boolean {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError && error.code === code
  );
}

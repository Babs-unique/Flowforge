import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import {
  OrganizationRole,
  Prisma,
  WorkflowVersionStatus,
} from '../../generated/prisma/client.js';
import {
  GraphService,
  GraphValidationError,
} from '../../graph/services/graph.service.js';
import type { Graph } from '../../graph/interfaces/graph.interface.js';
import { PrismaService } from '../../prisma/services/prisma.service.js';
import { lockDraftWorkflowVersion } from '../helpers/workflow-version-mutations.js';
import type { CreateWorkflowDto } from '../dto/create-workflow.dto.js';
import type { ListWorkflowsDto } from '../dto/list-workflows.dto.js';
import type { UpdateWorkflowDto } from '../dto/update-workflow.dto.js';

const EDIT_ROLES = [OrganizationRole.OWNER, OrganizationRole.ADMIN];

@Injectable()
export class WorkflowsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly graph: GraphService = new GraphService(),
  ) {}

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

  async publish(
    organizationId: string,
    workflowId: string,
    versionId: string,
    userId: string,
  ) {
    // Lock the draft and its workflow before validating the task snapshot so
    // mutations cannot slip between DAG validation and publication.
    return this.prisma.$transaction(async (transaction) => {
      await this.requireRole(transaction, organizationId, userId, EDIT_ROLES);
      await lockDraftWorkflowVersion(
        transaction,
        organizationId,
        workflowId,
        versionId,
      );

      const taskDefinitions = await transaction.taskDefinition.findMany({
        where: { workflowVersionId: versionId },
        orderBy: { taskKey: 'asc' },
        select: {
          id: true,
          taskKey: true,
          name: true,
          description: true,
          handlerKey: true,
          configuration: true,
          timeoutSeconds: true,
          maxAttempts: true,
          retryInitialDelaySeconds: true,
          retryMaxDelaySeconds: true,
          retryBackoffMultiplier: true,
          retryJitterRatio: true,
        },
      });
      const dependencies = await transaction.taskDependency.findMany({
        where: { workflowVersionId: versionId },
        orderBy: [{ predecessorTaskId: 'asc' }, { dependentTaskId: 'asc' }],
        select: {
          predecessorTaskId: true,
          dependentTaskId: true,
        },
      });

      for (const task of taskDefinitions) {
        this.validatePublishableTask(task);
      }

      let graph: Graph;
      try {
        graph = this.graph.buildGraph(taskDefinitions, dependencies);
      } catch (error) {
        if (!(error instanceof GraphValidationError)) {
          throw error;
        }
        throw new UnprocessableEntityException(
          'Workflow version contains invalid task dependencies',
        );
      }
      if (this.graph.hasCycle(graph)) {
        throw new UnprocessableEntityException(
          'Workflow version dependencies contain a cycle.',
        );
      }

      const publishedAt = new Date();
      // The conditional transition protects against a stale publisher even
      // after the row lock and keeps the publication event transactional.
      const update = await transaction.workflowVersion.updateMany({
        where: {
          id: versionId,
          workflowId,
          organizationId,
          status: WorkflowVersionStatus.DRAFT,
        },
        data: {
          status: WorkflowVersionStatus.PUBLISHED,
          publishedAt,
        },
      });
      if (update.count !== 1) {
        throw new ConflictException(
          'Workflow version is no longer a DRAFT version',
        );
      }

      await transaction.outbox.create({
        data: {
          eventType: 'workflow.version.published',
          aggregateType: 'WorkflowVersion',
          aggregateId: versionId,
          payload: {
            organizationId,
            workflowId,
            workflowVersionId: versionId,
            status: WorkflowVersionStatus.PUBLISHED,
            publishedAt: publishedAt.toISOString(),
          },
        },
      });

      return transaction.workflowVersion.findFirstOrThrow({
        where: { id: versionId, workflowId, organizationId },
        select: {
          id: true,
          workflowId: true,
          organizationId: true,
          versionNumber: true,
          status: true,
          createdAt: true,
          publishedAt: true,
        },
      });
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

  async getVersion(
    organizationId: string,
    workflowId: string,
    versionId: string,
    userId: string,
  ) {
    await this.requireMembership(this.prisma, organizationId, userId);
    const version = await this.prisma.workflowVersion.findFirst({
      where: { id: versionId, workflowId, organizationId },
      select: {
        id: true,
        workflowId: true,
        organizationId: true,
        versionNumber: true,
        status: true,
        createdAt: true,
        publishedAt: true,
      },
    });
    if (!version) {
      throw new NotFoundException('Workflow version not found');
    }
    return version;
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

  async createVersion(
    organizationId: string,
    workflowId: string,
    userId: string,
  ) {
    return this.prisma.$transaction(async (transaction) => {
      await this.requireRole(transaction, organizationId, userId, EDIT_ROLES);

      const workflows = await transaction.$queryRaw<
        { id: string; archivedAt: Date | null }[]
      >`
        SELECT "id", "archivedAt"
        FROM "Workflow"
        WHERE "id" = ${workflowId}::uuid
          AND "organizationId" = ${organizationId}::uuid
        FOR UPDATE
      `;
      const workflow = workflows[0];
      if (!workflow) {
        throw new NotFoundException('Workflow not found');
      }
      if (workflow.archivedAt) {
        throw new ConflictException(
          'Archived workflows cannot have new versions',
        );
      }

      const source = await transaction.workflowVersion.findFirst({
        where: { workflowId, organizationId },
        orderBy: { versionNumber: 'desc' },
        select: {
          id: true,
          versionNumber: true,
          taskDefinitions: {
            select: {
              id: true,
              taskKey: true,
              name: true,
              description: true,
              handlerKey: true,
              configuration: true,
              timeoutSeconds: true,
              maxAttempts: true,
              retryInitialDelaySeconds: true,
              retryMaxDelaySeconds: true,
              retryBackoffMultiplier: true,
              retryJitterRatio: true,
            },
          },
        },
      });

      const version = await transaction.workflowVersion.create({
        data: {
          workflowId,
          organizationId,
          versionNumber: (source?.versionNumber ?? 0) + 1,
          status: WorkflowVersionStatus.DRAFT,
        },
        select: {
          id: true,
          workflowId: true,
          organizationId: true,
          versionNumber: true,
          status: true,
          createdAt: true,
        },
      }).catch((error: unknown) => {
        if (
          error instanceof Prisma.PrismaClientKnownRequestError &&
          error.code === 'P2002'
        ) {
          throw new ConflictException(
            'A workflow version with this number already exists',
          );
        }
        throw error;
      });

      const taskIdMap = new Map<string, string>();
      const taskDefinitions = [];
      for (const task of source?.taskDefinitions ?? []) {
        const createdTask = await transaction.taskDefinition.create({
          data: {
            workflowVersionId: version.id,
            taskKey: task.taskKey,
            name: task.name,
            description: task.description,
            handlerKey: task.handlerKey,
            configuration: task.configuration as Prisma.InputJsonValue,
            timeoutSeconds: task.timeoutSeconds,
            maxAttempts: task.maxAttempts,
            retryInitialDelaySeconds: task.retryInitialDelaySeconds,
            retryMaxDelaySeconds: task.retryMaxDelaySeconds,
            retryBackoffMultiplier: task.retryBackoffMultiplier,
            retryJitterRatio: task.retryJitterRatio,
          },
        });
        taskIdMap.set(task.id, createdTask.id);
        taskDefinitions.push(createdTask);
      }

      const dependencies = source
        ? await transaction.taskDependency.findMany({
            where: { workflowVersionId: source.id },
            select: {
              predecessorTaskId: true,
              dependentTaskId: true,
              condition: true,
            },
          })
        : [];
      const clonedDependencies = dependencies.map((dependency) => {
        const predecessorTaskId = taskIdMap.get(dependency.predecessorTaskId);
        const dependentTaskId = taskIdMap.get(dependency.dependentTaskId);
        if (!predecessorTaskId || !dependentTaskId) {
          throw new ConflictException(
            'Workflow version contains an invalid task dependency',
          );
        }
        return {
          workflowVersionId: version.id,
          predecessorTaskId,
          dependentTaskId,
          condition: dependency.condition,
        };
      });
      if (clonedDependencies.length > 0) {
        await transaction.taskDependency.createMany({
          data: clonedDependencies,
        });
      }

      return {
        ...version,
        taskDefinitions,
        dependencies: clonedDependencies.map(
          ({ predecessorTaskId, dependentTaskId, condition }) => ({
            predecessorTaskId,
            dependentTaskId,
            condition,
          }),
        ),
      };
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

  private validatePublishableTask(task: {
    taskKey: string;
    name: string;
    description: string | null;
    handlerKey: string;
    configuration: Prisma.JsonValue;
    timeoutSeconds: number | null;
    maxAttempts: number;
    retryInitialDelaySeconds: number;
    retryMaxDelaySeconds: number;
    retryBackoffMultiplier: number;
    retryJitterRatio: number;
  }): void {
    const taskLabel = `Task "${task.taskKey}"`;

    if (!/^[a-z][a-z0-9-]{0,127}$/.test(task.taskKey)) {
      throw new UnprocessableEntityException(
        `${taskLabel} must have a valid lowercase kebab-case task key`,
      );
    }
    const nameLength = Array.from(task.name.trim()).length;
    if (nameLength < 2 || nameLength > 255) {
      throw new UnprocessableEntityException(
        `${taskLabel} must have a name between 2 and 255 characters`,
      );
    }
    if (
      task.description !== null &&
      Array.from(task.description).length > 10_000
    ) {
      throw new UnprocessableEntityException(
        `${taskLabel} description must not exceed 10000 characters`,
      );
    }
    if (!/^[a-z][a-z0-9._-]{0,127}$/.test(task.handlerKey)) {
      throw new UnprocessableEntityException(
        `${taskLabel} must have a valid handler key`,
      );
    }
    if (
      task.configuration === null ||
      typeof task.configuration !== 'object' ||
      Array.isArray(task.configuration)
    ) {
      throw new UnprocessableEntityException(
        `${taskLabel} configuration must be a JSON object`,
      );
    }

    const maxDelaySeconds = 604_800;
    if (
      task.timeoutSeconds !== null &&
      (!Number.isInteger(task.timeoutSeconds) ||
        task.timeoutSeconds < 1 ||
        task.timeoutSeconds > maxDelaySeconds)
    ) {
      throw new UnprocessableEntityException(
        `${taskLabel} timeout must be between 1 and ${maxDelaySeconds} seconds`,
      );
    }
    if (
      !Number.isInteger(task.maxAttempts) ||
      task.maxAttempts < 1 ||
      task.maxAttempts > 100
    ) {
      throw new UnprocessableEntityException(
        `${taskLabel} maxAttempts must be between 1 and 100`,
      );
    }
    if (
      !Number.isInteger(task.retryInitialDelaySeconds) ||
      task.retryInitialDelaySeconds < 0 ||
      task.retryInitialDelaySeconds > maxDelaySeconds
    ) {
      throw new UnprocessableEntityException(
        `${taskLabel} retryInitialDelaySeconds is out of range`,
      );
    }
    if (
      !Number.isInteger(task.retryMaxDelaySeconds) ||
      task.retryMaxDelaySeconds < 0 ||
      task.retryMaxDelaySeconds > maxDelaySeconds ||
      task.retryMaxDelaySeconds < task.retryInitialDelaySeconds
    ) {
      throw new UnprocessableEntityException(
        `${taskLabel} retryMaxDelaySeconds is invalid`,
      );
    }
    if (
      !Number.isFinite(task.retryBackoffMultiplier) ||
      task.retryBackoffMultiplier < 1 ||
      task.retryBackoffMultiplier > 10 ||
      Number(task.retryBackoffMultiplier.toFixed(2)) !==
        task.retryBackoffMultiplier
    ) {
      throw new UnprocessableEntityException(
        `${taskLabel} retryBackoffMultiplier must be between 1 and 10 with at most 2 decimal places`,
      );
    }
    if (
      !Number.isFinite(task.retryJitterRatio) ||
      task.retryJitterRatio < 0 ||
      task.retryJitterRatio > 1 ||
      Number(task.retryJitterRatio.toFixed(4)) !== task.retryJitterRatio
    ) {
      throw new UnprocessableEntityException(
        `${taskLabel} retryJitterRatio must be between 0 and 1 with at most 4 decimal places`,
      );
    }
  }
}

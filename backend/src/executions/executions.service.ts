import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  TaskExecutionStatus,
  WorkflowExecutionStatus,
  WorkflowVersionStatus,
} from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import type { CreateExecutionDto } from './dto/create-execution.dto.js';

@Injectable()
export class ExecutionsService {
  constructor(private readonly prisma: PrismaService) {}

  async create(
    organizationId: string,
    workflowId: string,
    userId: string,
    dto: CreateExecutionDto,
  ) {
    // Version selection, execution creation, task snapshots, and the creation
    // event commit together so each accepted request is durably schedulable.
    return this.prisma.$transaction(async (transaction) => {
      const membership = await transaction.organizationMember.findUnique({
        where: { userId_organizationId: { userId, organizationId } },
        select: { role: true },
      });
      if (!membership) {
        throw new NotFoundException('Organization not found');
      }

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
      if (workflow.archivedAt !== null) {
        throw new ConflictException(
          'Archived workflows cannot start new executions',
        );
      }

      // Pin to the latest published version inside this transaction; clients
      // cannot select a draft or race a concurrent publication.
      const version = await transaction.workflowVersion.findFirst({
        where: {
          workflowId,
          organizationId,
          status: WorkflowVersionStatus.PUBLISHED,
        },
        orderBy: { versionNumber: 'desc' },
        select: {
          id: true,
          taskDefinitions: {
            select: {
              id: true,
              maxAttempts: true,
              retryInitialDelaySeconds: true,
              retryMaxDelaySeconds: true,
              retryBackoffMultiplier: true,
              retryJitterRatio: true,
            },
          },
        },
      });
      if (!version) {
        throw new ConflictException(
          'Workflow has no published version to execute',
        );
      }

      const execution = await transaction.workflowExecution.create({
        data: {
          organizationId,
          workflowVersionId: version.id,
          status: WorkflowExecutionStatus.PENDING,
          ...(dto.input !== undefined ? { input: dto.input } : {}),
        },
        select: {
          id: true,
          organizationId: true,
          workflowVersionId: true,
          status: true,
          input: true,
          createdAt: true,
        },
      });

      if (version.taskDefinitions.length > 0) {
        await transaction.taskExecution.createMany({
          data: version.taskDefinitions.map((task) => ({
            workflowExecutionId: execution.id,
            workflowVersionId: version.id,
            taskDefinitionId: task.id,
            status: TaskExecutionStatus.BLOCKED,
            maxAttempts: task.maxAttempts,
            retryInitialDelaySeconds: task.retryInitialDelaySeconds,
            retryMaxDelaySeconds: task.retryMaxDelaySeconds,
            retryBackoffMultiplier: task.retryBackoffMultiplier,
            retryJitterRatio: task.retryJitterRatio,
          })),
        });
      }

      const taskExecutions = await transaction.taskExecution.findMany({
        where: {
          workflowExecutionId: execution.id,
          workflowVersionId: version.id,
        },
        orderBy: { taskDefinitionId: 'asc' },
      });

      await transaction.outbox.create({
        data: {
          eventType: 'workflow.execution.created',
          aggregateType: 'WorkflowExecution',
          aggregateId: execution.id,
          payload: {
            organizationId,
            workflowId,
            workflowVersionId: version.id,
            workflowExecutionId: execution.id,
          },
        },
      });

      return { ...execution, taskExecutions };
    });
  }

  async get(
    organizationId: string,
    workflowId: string,
    executionId: string,
    userId: string,
  ) {
    const membership = await this.prisma.organizationMember.findUnique({
      where: { userId_organizationId: { userId, organizationId } },
      select: { id: true },
    });
    if (!membership) {
      throw new NotFoundException('Organization not found');
    }

    // Scope the read to the organization and workflow so another tenant or
    // workflow cannot inspect execution internals by guessing an ID.
    const execution = await this.prisma.workflowExecution.findFirst({
      where: {
        id: executionId,
        organizationId,
        workflowVersion: { workflowId },
      },
      select: {
        id: true,
        organizationId: true,
        workflowVersionId: true,
        status: true,
        input: true,
        result: true,
        error: true,
        createdAt: true,
        startedAt: true,
        completedAt: true,
        updatedAt: true,
        taskExecutions: {
          orderBy: { taskDefinitionId: 'asc' },
          select: {
            id: true,
            workflowExecutionId: true,
            workflowVersionId: true,
            taskDefinitionId: true,
            status: true,
            input: true,
            result: true,
            error: true,
            attemptCount: true,
            maxAttempts: true,
            retryInitialDelaySeconds: true,
            retryMaxDelaySeconds: true,
            retryBackoffMultiplier: true,
            retryJitterRatio: true,
            nextRetryAt: true,
            createdAt: true,
            updatedAt: true,
            startedAt: true,
            completedAt: true,
            taskDefinition: {
              select: { taskKey: true, name: true, handlerKey: true },
            },
            attempts: {
              orderBy: { attemptNumber: 'asc' },
              select: {
                id: true,
                attemptNumber: true,
                status: true,
                workerId: true,
                startedAt: true,
                lastHeartbeatAt: true,
                completedAt: true,
                error: true,
                result: true,
                createdAt: true,
              },
            },
          },
        },
      },
    });
    if (!execution) {
      throw new NotFoundException('Workflow execution not found');
    }

    const taskExecutionIds = execution.taskExecutions.map((task) => task.id);
    const outbox = await this.prisma.outbox.findMany({
      where: {
        OR: [
          { aggregateType: 'WorkflowExecution', aggregateId: execution.id },
          ...(taskExecutionIds.length > 0
            ? [
                {
                  aggregateType: 'TaskExecution',
                  aggregateId: { in: taskExecutionIds },
                },
              ]
            : []),
        ],
      },
      orderBy: { createdAt: 'asc' },
      select: {
        id: true,
        eventType: true,
        aggregateType: true,
        aggregateId: true,
        status: true,
        attempts: true,
        lastError: true,
        createdAt: true,
        updatedAt: true,
        publishedAt: true,
      },
    });

    return { ...execution, outbox };
  }
}
